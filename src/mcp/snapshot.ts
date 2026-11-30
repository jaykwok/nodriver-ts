import type { Protocol } from 'devtools-protocol';
import type { Frame } from '../page/frames.ts';
import { hitTestPoint, inspectScrollContext, type ScrollContextInfo } from '../dom/hit-test.ts';
import { parseDOMSnapshot } from '../dom/snapshot.ts';
import { budget, type WaitOptions } from '../utils.ts';

export interface SnapshotOptions {
  frameId?: string;
  limit: number;
  offset?: number;
  interactiveOnly?: boolean;
  /** Only nodes whose box intersects the tab viewport. */
  viewportOnly?: boolean;
  /** Include layout boxes (`@x,y WxH` and `node.box`). Defaults to `true`. */
  includeBoxes?: boolean;
  /** Ref of an element whose subtree is returned instead of the whole frame. */
  root?: string;
}
/** CSS pixels in the coordinates of the tab viewport; x and y are the top-left corner. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface SnapshotScroll {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface SnapshotNode {
  ref: string | null;
  role: string;
  name: string;
  depth: number;
  states: Record<string, unknown>;
  value?: string;
  url?: string;
  /** Layout box; null for nodes without layout (such as hidden elements) or when `includeBoxes: false`. */
  box: Box | null;
  /** Present and `true` when `includeBoxes: false` hid a layout box that is outside the viewport. */
  offscreen?: boolean;
}
export interface SnapshotLandmark {
  ref: string | null;
  role: string;
  name: string;
  offscreen?: boolean;
}
export type Snapshot = {
  tabId: string;
  url: string;
  title?: string;
  dialog: { type: string; message: string; defaultPrompt: string } | null;
  frames: Array<{
    frameId: string;
    parentId?: string | null;
    url: string;
    generation?: number;
  }>;
  frameId: string;
  generation: number;
  /** Size of the tab viewport in CSS pixels; null when Chrome did not report layout. */
  viewport: { width: number; height: number } | null;
  /** Physical pixels per CSS pixel derived from layout metrics, when available. */
  deviceScaleFactor?: number;
  /** Document scroll offset and scrollable content size in CSS pixels, when available. */
  scroll?: SnapshotScroll | null;
  includeBoxes?: boolean;
  /** Top-level semantic landmarks across the full frame when the node list is truncated. */
  landmarks?: SnapshotLandmark[];
  nodes: SnapshotNode[];
  offset: number;
  truncated: boolean;
  nextOffset: number | null;
  totalNodes: number;
  capped: boolean;
};
export interface SnapshotDiff {
  tabId: string;
  frameId: string;
  url: string;
  title?: string;
  generation: number;
  dialog: Snapshot['dialog'];
  viewport: Snapshot['viewport'];
  scroll?: SnapshotScroll | null;
  baselineNodes: number;
  currentNodes: number;
  unchangedCount: number;
  added: SnapshotNode[];
  changed: Array<{ node: SnapshotNode; changes: string[] }>;
  removed: Array<{ ref: string | null; role: string; name: string }>;
}

export interface FrameGeometry {
  boxes: Map<number, Box>;
  viewport: { width: number; height: number } | null;
  /** Physical pixels per CSS pixel derived from layout metrics (defaults to `1`). */
  deviceScaleFactor?: number;
  scroll: SnapshotScroll | null;
  title: string | null;
  /**
   * Lowercased `type` attribute for every node present in the captured `DOMSnapshot` document
   * (`null` when the node had no `type` attribute). `undefined` when `DOMSnapshot` did not cover
   * the frame; callers MUST fail closed for any node absent from this map.
   */
  snapshotInputTypes?: Map<number, string | null>;
}

const INTERACTIVE = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'option',
  'listbox',
  'treeitem',
  'ListBoxOption',
  'MenuListOption',
  'PopUpButton',
]);
const FEEDBACK_ROLES = new Set(['alert', 'alertdialog', 'status']);
export const LANDMARK_ROLES = new Set([
  'banner',
  'navigation',
  'main',
  'complementary',
  'contentinfo',
  'search',
  'form',
  'region',
  'dialog',
  'alertdialog',
]);
const MAX_SNAPSHOT_NODES = 20_000;
type AXNode = Protocol.Accessibility.AXNode;
export const axProperty = (node: AXNode, name: string) =>
  node.properties?.find((p) => p.name === name)?.value.value;

/**
 * Selects the nodes a snapshot shows, in document order with their display depth. Unnamed
 * wrappers and static text repeating its parent's name are left out. In `interactiveOnly` mode,
 * semantic feedback containers (`alert`, `alertdialog`, `status` and live regions) and their
 * descendant `StaticText` messages are preserved so validation errors and toasts stay visible.
 * Stops at MAX_SNAPSHOT_NODES and reports `capped`.
 */
export function selectNodes(
  nodes: AXNode[],
  options: { root?: number; interactiveOnly?: boolean },
): { selected: Array<{ node: AXNode; depth: number }>; capped: boolean; rootFound: boolean } {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const starts =
    options.root !== undefined
      ? nodes.filter((n) => n.backendDOMNodeId === options.root).slice(0, 1)
      : nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
  const selected: Array<{ node: AXNode; depth: number }> = [];
  const seen = new Set<string>();
  let capped = false;
  // Depth first in document order, on an explicit stack: a page can nest deeper than the call
  // stack allows.
  const stack = starts
    .map((node) => ({ node, depth: 0, parentName: '', inFeedback: false }))
    .reverse();
  for (let item = stack.pop(); item; item = stack.pop()) {
    const { node, depth, parentName, inFeedback } = item;
    if (seen.has(node.nodeId)) continue;
    if (selected.length >= MAX_SNAPSHOT_NODES) {
      capped = true;
      continue;
    }
    seen.add(node.nodeId);
    const role = String(node.role?.value ?? '');
    const name = String(node.name?.value ?? '');
    const live = axProperty(node, 'live');
    const entersFeedback = FEEDBACK_ROLES.has(role) || live === 'polite' || live === 'assertive';
    const nextInFeedback = inFeedback || entersFeedback;
    let include = !node.ignored && role !== 'InlineTextBox';
    // Unnamed wrappers add depth without information; text repeating its parent's name is noise.
    if (include && ['generic', 'none', 'presentation', 'LineBreak'].includes(role) && !name)
      include = false;
    if (include && role === 'StaticText' && (!name.trim() || name === parentName)) include = false;
    if (include && options.interactiveOnly)
      include =
        INTERACTIVE.has(role) ||
        axProperty(node, 'focusable') === true ||
        entersFeedback ||
        (inFeedback && role === 'StaticText' && Boolean(name.trim()));
    if (include) selected.push({ node, depth });
    const children = node.childIds ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = byId.get(children[i]!);
      if (child)
        stack.push({
          node: child,
          depth: include ? depth + 1 : depth,
          parentName: include ? name : parentName,
          inFeedback: nextInFeedback,
        });
    }
  }
  return { selected, capped, rootFound: starts.length > 0 };
}

/** Whether a box overlaps the viewport by any area. */
export function inViewport(box: Box, viewport: { width: number; height: number }): boolean {
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.x < viewport.width &&
    box.y < viewport.height &&
    box.x + box.width > 0 &&
    box.y + box.height > 0
  );
}

function extractDocumentLayout(
  document: ReturnType<ReturnType<typeof parseDOMSnapshot>['documentByFrameId']>,
  origin: { x: number; y: number },
  scroll?: { x: number; y: number },
  withInputTypes = false,
): { boxes: Map<number, Box>; snapshotInputTypes?: Map<number, string | null> } {
  const boxes = new Map<number, Box>();
  if (!document) return { boxes };
  const dx = origin.x - (scroll?.x ?? document.scrollOffsetX);
  const dy = origin.y - (scroll?.y ?? document.scrollOffsetY);
  const rawAttributes = withInputTypes ? document.raw.nodes.attributes : undefined;
  const snapshotInputTypes = Array.isArray(rawAttributes)
    ? new Map<number, string | null>()
    : undefined;
  for (const node of document.nodes()) {
    const id = node.backendNodeId;
    if (id === undefined) continue;
    if (!boxes.has(id)) {
      const rect = node.bounds;
      if (rect)
        boxes.set(id, {
          x: rect.x + dx,
          y: rect.y + dy,
          width: rect.width,
          height: rect.height,
        });
    }
    if (
      snapshotInputTypes &&
      !snapshotInputTypes.has(id) &&
      node.nodeIndex < rawAttributes!.length
    ) {
      const typeAttr = node.attribute('type');
      snapshotInputTypes.set(id, typeAttr !== undefined ? typeAttr.toLowerCase() : null);
    }
  }
  return { boxes, snapshotInputTypes };
}

/**
 * Layout boxes of one document of a DOMSnapshot capture, keyed by backend node ID, moved by
 * `origin` minus the document's scroll offset. `scroll` overrides the scroll offset the capture
 * reports, for the main document whose visual viewport may be pinch-zoomed.
 */
export function layoutBoxes(
  capture: Protocol.DOMSnapshot.CaptureSnapshotResponse,
  frameId: string,
  origin: { x: number; y: number },
  scroll?: { x: number; y: number },
): Map<number, Box> {
  return extractDocumentLayout(
    parseDOMSnapshot(capture).documentByFrameId(frameId),
    origin,
    scroll,
    false,
  ).boxes;
}

/** Intersection of two boxes in the same coordinate space, or `null` when disjoint. */
export function intersectBox(a: Box, b: Box): Box | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * Visible clip rectangle of `frame`'s viewport in tab viewport CSS coordinates, intersected
 * through every ancestor `<iframe>` content box (and best-effort ancestor overflow clipping via
 * `inspectScrollContext`). Returns `null` when the frame is completely clipped out of view.
 */
export async function frameViewportClip(
  frame: Frame,
  viewport: { width: number; height: number },
  step: () => WaitOptions,
): Promise<Box | null> {
  let clip: Box | null = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const chain: Frame[] = [];
  for (let cur: Frame | undefined = frame; cur?.parent; cur = cur.parent) chain.push(cur);
  chain.reverse();
  // Session local-root origin in tab viewport CSS pixels (starts at (0, 0) for main session).
  const sessionOrigin = new Map<unknown, { x: number; y: number }>();
  sessionOrigin.set(frame.tab.mainFrame.session, { x: 0, y: 0 });
  for (const child of chain) {
    const parent = child.parent!;
    const { backendNodeId } = await parent.session.sendWith('DOM.getFrameOwner', step(), {
      frameId: child.id,
    });
    const { model } = await parent.session.sendWith('DOM.getBoxModel', step(), { backendNodeId });
    const q = model.content;
    const xs = [q[0] ?? 0, q[2] ?? 0, q[4] ?? 0, q[6] ?? 0];
    const ys = [q[1] ?? 0, q[3] ?? 0, q[5] ?? 0, q[7] ?? 0];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const rootOrigin = sessionOrigin.get(parent.session) ?? { x: 0, y: 0 };
    const contentBox: Box = {
      x: rootOrigin.x + minX,
      y: rootOrigin.y + minY,
      width: Math.max(0, maxX - minX),
      height: Math.max(0, maxY - minY),
    };
    if (child.session !== parent.session)
      sessionOrigin.set(child.session, { x: contentBox.x, y: contentBox.y });
    clip = clip ? intersectBox(clip, contentBox) : null;
    if (!clip) return null;
    // Best-effort ancestor overflow / closed-slot clip of the <iframe> element inside its parent.
    const parentScroll = await inspectScrollContext(
      parent.session,
      { backendNodeId, frameId: parent.id },
      { includeClosedShadow: true, ...step() },
    ).catch(() => undefined);
    if (parentScroll) {
      const { tabOffset } = await scrollClipOrigins(parent, parentScroll, step);
      const parentBox: Box = {
        x: tabOffset.x + parentScroll.viewportClip.x,
        y: tabOffset.y + parentScroll.viewportClip.y,
        width: parentScroll.viewportClip.width,
        height: parentScroll.viewportClip.height,
      };
      clip = intersectBox(clip, parentBox);
      if (!clip) return null;
    }
  }
  return clip;
}

/**
 * Top-left corner of the frame's viewport in tab viewport coordinates. DOM.getBoxModel reports
 * same-process frames in the coordinates of the session's local root, so an iframe content box
 * is added for the frame itself and for each local root on the way to the main frame.
 */
async function frameOrigin(
  frame: Frame,
  step: () => WaitOptions,
): Promise<{ x: number; y: number }> {
  let x = 0,
    y = 0;
  for (
    let current = frame, parent = frame.parent;
    parent;
    current = parent, parent = parent.parent
  ) {
    if (current !== frame && current.session === parent.session) continue;
    const { backendNodeId } = await parent.session.sendWith('DOM.getFrameOwner', step(), {
      frameId: current.id,
    });
    const { model } = await parent.session.sendWith('DOM.getBoxModel', step(), { backendNodeId });
    x += model.content[0] ?? 0;
    y += model.content[1] ?? 0;
  }
  return { x, y };
}

function sessionRoot(frame: Frame): Frame {
  while (frame.parent?.session === frame.session) frame = frame.parent;
  return frame;
}

/** Translate an already projected scroll clip into tab and session viewport coordinates. */
export async function scrollClipOrigins(
  frame: Frame,
  ctx: ScrollContextInfo,
  step: () => WaitOptions,
) {
  let clipFrame = frame;
  for (let hop = 0; hop < ctx.projectedAncestors && clipFrame.parent; hop++)
    clipFrame = clipFrame.parent;
  const root = sessionRoot(frame);
  const tabOffset = ctx.reachedTopViewport ? { x: 0, y: 0 } : await frameOrigin(clipFrame, step);
  const rootOffset =
    root === clipFrame && !ctx.reachedTopViewport ? tabOffset : await frameOrigin(root, step);
  return {
    tabOffset,
    sessionOffset: { x: tabOffset.x - rootOffset.x, y: tabOffset.y - rootOffset.y },
  };
}

/** Check that every embedding session would deliver this tab-level point to the child frame. */
export async function hitsFrameOwners(
  frame: Frame,
  point: { x: number; y: number },
  step: () => WaitOptions,
) {
  let root = sessionRoot(frame);
  while (root.parent) {
    const parent = root.parent;
    const owner = await parent.session.sendWith('DOM.getFrameOwner', step(), { frameId: root.id });
    root = sessionRoot(parent);
    const origin = await frameOrigin(root, step);
    const hit = await hitTestPoint(parent.session, point.x - origin.x, point.y - origin.y, {
      describe: false,
      ...step(),
    });
    if (!hit || hit.backendNodeId !== owner.backendNodeId) return false;
  }
  return root === frame.tab.mainFrame;
}
/**
 * Layout boxes of a frame's nodes in tab viewport coordinates, tab viewport size, scroll geometry,
 * document title, and per-node input `type` attributes captured in one `DOMSnapshot` call without
 * running page script. Returns empty boxes when Chrome does not report layout for the frame.
 */
export async function frameGeometry(frame: Frame, wait: WaitOptions): Promise<FrameGeometry> {
  const step = budget(wait, 'Frame geometry');
  const main = frame.tab.mainFrame;
  const [capture, metrics, origin] = await Promise.all([
    frame.session.sendWith('DOMSnapshot.captureSnapshot', step(), { computedStyles: [] }),
    main.session.sendWith('Page.getLayoutMetrics', step()),
    frameOrigin(frame, step),
  ]);
  const visual = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
  const viewport = visual ? { width: visual.clientWidth, height: visual.clientHeight } : null;
  const cssW = metrics.cssLayoutViewport?.clientWidth;
  const rawW = metrics.layoutViewport?.clientWidth;
  const deviceScaleFactor =
    cssW && rawW && cssW > 0 && rawW > 0 && Number.isFinite(rawW / cssW) ? rawW / cssW : 1;
  const parsed = capture.documents ? parseDOMSnapshot(capture) : undefined;
  const doc = parsed?.documentByFrameId(frame.id);
  const scrollOverride =
    frame === main && metrics.cssVisualViewport
      ? { x: metrics.cssVisualViewport.pageX, y: metrics.cssVisualViewport.pageY }
      : undefined;
  const { boxes, snapshotInputTypes } = extractDocumentLayout(doc, origin, scrollOverride, true);
  let scroll: SnapshotScroll | null = null;
  if (frame === main) {
    const width = metrics.cssContentSize?.width ?? doc?.contentWidth;
    const height = metrics.cssContentSize?.height ?? doc?.contentHeight;
    if (typeof width === 'number' && typeof height === 'number') {
      scroll = {
        x:
          metrics.cssVisualViewport?.pageX ??
          metrics.cssLayoutViewport?.pageX ??
          doc?.scrollOffsetX ??
          0,
        y:
          metrics.cssVisualViewport?.pageY ??
          metrics.cssLayoutViewport?.pageY ??
          doc?.scrollOffsetY ??
          0,
        width,
        height,
      };
    }
  } else if (doc && typeof doc.contentWidth === 'number' && typeof doc.contentHeight === 'number') {
    scroll = {
      x: doc.scrollOffsetX,
      y: doc.scrollOffsetY,
      width: doc.contentWidth,
      height: doc.contentHeight,
    };
  }
  const title = doc?.title ? doc.title.slice(0, 500) : null;
  return { boxes, viewport, deviceScaleFactor, scroll, title, snapshotInputTypes };
}

const quote = (text: string) => JSON.stringify(text);
const round = (value: number) => Math.round(value);

/** Indented, model-friendly rendering of a snapshot, one node per line. */
export function renderSnapshot(snapshot: Snapshot): string {
  const title = snapshot.title ? ` (${quote(snapshot.title)})` : '';
  const lines = [`Tab ${snapshot.tabId} frame ${snapshot.frameId}: ${snapshot.url}${title}`];
  if (snapshot.viewport) {
    let header = `Viewport ${round(snapshot.viewport.width)}x${round(snapshot.viewport.height)}`;
    if (snapshot.scroll) {
      const maxY = Math.max(0, snapshot.scroll.height - snapshot.viewport.height);
      const maxX = Math.max(0, snapshot.scroll.width - snapshot.viewport.width);
      const hasY = maxY > 0 || snapshot.scroll.y > 0;
      const hasX = maxX > 0 || snapshot.scroll.x > 0;
      if (hasY || hasX) {
        const parts: string[] = [];
        if (hasY) {
          const pct =
            maxY > 0
              ? Math.min(100, Math.max(0, Math.round((snapshot.scroll.y / maxY) * 100)))
              : 100;
          parts.push(`y=${round(snapshot.scroll.y)}/${round(snapshot.scroll.height)} (${pct}%)`);
        }
        if (hasX) parts.push(`x=${round(snapshot.scroll.x)}/${round(snapshot.scroll.width)}`);
        header += ` | Scroll ${parts.join(' ')}`;
      }
    }
    lines.push(header);
  }
  if (snapshot.dialog)
    lines.push(`Dialog open (${snapshot.dialog.type}): ${quote(snapshot.dialog.message)}`);
  const showBoxes = snapshot.includeBoxes !== false;
  for (const node of snapshot.nodes) {
    let line = `${'  '.repeat(Math.min(node.depth, 40))}- ${node.role || 'node'}`;
    if (node.name) line += ` ${quote(node.name)}`;
    if (node.ref) line += ` [${node.ref}]`;
    if (node.box) {
      if (showBoxes) {
        const { x, y, width, height } = node.box;
        line += ` @${round(x)},${round(y)} ${round(width)}x${round(height)}`;
      }
      if (snapshot.viewport && !inViewport(node.box, snapshot.viewport)) line += ' offscreen';
    } else if (node.offscreen) {
      line += ' offscreen';
    }
    for (const [name, value] of Object.entries(node.states))
      if (value === true || value === 'true') line += ` ${name}`;
      else if (value !== false && value !== 'false' && value !== undefined && value !== '')
        line += ` ${name}=${String(value)}`;
    if (node.value !== undefined) line += ` value=${quote(node.value)}`;
    if (node.url) line += ` url=${node.url}`;
    lines.push(line);
  }
  const others = snapshot.frames.filter((f) => f.frameId !== snapshot.frameId);
  if (snapshot.landmarks?.length && !snapshot.offset) {
    const parts = snapshot.landmarks.map((lm) => {
      const name = lm.name ? ` ${quote(lm.name)}` : '';
      const ref = lm.ref ? ` [${lm.ref}]` : '';
      const off = lm.offscreen ? ' offscreen' : '';
      return `${lm.role}${name}${ref}${off}`;
    });
    lines.push(`Landmarks: ${parts.join('; ')}`);
  }
  if (others.length && !snapshot.offset)
    lines.push(
      `Other frames (snapshot with frameId): ${others.map((f) => `${f.frameId} ${f.url}`).join('; ')}`,
    );
  if (snapshot.nextOffset !== null)
    lines.push(
      `[${snapshot.offset + snapshot.nodes.length} of ${snapshot.totalNodes}${snapshot.capped ? '+' : ''} nodes; continue with offset=${snapshot.nextOffset}]`,
    );
  else if (snapshot.capped)
    lines.push(
      `[Stopped at the limit of ${snapshot.totalNodes} nodes; snapshot a root element or another frame for the rest]`,
    );
  return lines.join('\n');
}

function nodeKey(node: SnapshotNode, unreffedCounts: Map<string, number>): string {
  if (node.ref) return `ref:${node.ref}`;
  const sig = `${node.role}|${node.name}|${node.depth}`;
  const seq = (unreffedCounts.get(sig) ?? 0) + 1;
  unreffedCounts.set(sig, seq);
  return `anon:${sig}#${seq}`;
}

/** Computes a structural delta between two snapshots of the same document generation. */
export function diffSnapshots(prev: Snapshot, next: Snapshot): SnapshotDiff {
  const prevCounts = new Map<string, number>();
  const prevByKey = new Map<string, SnapshotNode>();
  for (const node of prev.nodes) prevByKey.set(nodeKey(node, prevCounts), node);

  const nextCounts = new Map<string, number>();
  const seenKeys = new Set<string>();
  const added: SnapshotNode[] = [];
  const changed: Array<{ node: SnapshotNode; changes: string[] }> = [];
  let unchangedCount = 0;

  for (const node of next.nodes) {
    const key = nodeKey(node, nextCounts);
    seenKeys.add(key);
    const old = prevByKey.get(key);
    if (!old) {
      added.push(node);
      continue;
    }
    const changes: string[] = [];
    if (old.role !== node.role) changes.push(`role:${old.role}->${node.role}`);
    if (old.name !== node.name) changes.push(`name:${quote(old.name)}->${quote(node.name)}`);
    if (old.value !== node.value)
      changes.push(`value:${quote(old.value ?? '')}->${quote(node.value ?? '')}`);
    if (old.url !== node.url) changes.push('url');
    if (Boolean(old.offscreen) !== Boolean(node.offscreen))
      changes.push(node.offscreen ? 'offscreen' : 'in-viewport');
    const allStates = new Set([...Object.keys(old.states), ...Object.keys(node.states)]);
    for (const s of allStates) {
      if (old.states[s] !== node.states[s]) changes.push(`state:${s}`);
    }
    if (changes.length) changed.push({ node, changes });
    else unchangedCount++;
  }

  const removed: Array<{ ref: string | null; role: string; name: string }> = [];
  for (const [key, old] of prevByKey) {
    if (!seenKeys.has(key)) removed.push({ ref: old.ref, role: old.role, name: old.name });
  }

  return {
    tabId: next.tabId,
    frameId: next.frameId,
    url: next.url,
    ...(next.title ? { title: next.title } : {}),
    generation: next.generation,
    dialog: next.dialog,
    viewport: next.viewport,
    ...(next.scroll !== undefined ? { scroll: next.scroll } : {}),
    baselineNodes: prev.nodes.length,
    currentNodes: next.nodes.length,
    unchangedCount,
    added,
    changed,
    removed,
  };
}

function renderDiffNodeLine(prefix: '+' | '~', node: SnapshotNode, suffix = ''): string {
  let line = `  ${prefix} ${node.role || 'node'}`;
  if (node.name) line += ` ${quote(node.name)}`;
  if (node.ref) line += ` [${node.ref}]`;
  if (node.offscreen) line += ' offscreen';
  for (const [name, value] of Object.entries(node.states))
    if (value === true || value === 'true') line += ` ${name}`;
    else if (value !== false && value !== 'false' && value !== undefined && value !== '')
      line += ` ${name}=${String(value)}`;
  if (node.value !== undefined) line += ` value=${quote(node.value)}`;
  if (suffix) line += ` (${suffix})`;
  return line;
}

/** Compact model-friendly rendering of an incremental snapshot diff. */
export function renderSnapshotDiff(diff: SnapshotDiff): string {
  const title = diff.title ? ` (${quote(diff.title)})` : '';
  const lines = [
    `Tab ${diff.tabId} frame ${diff.frameId} diff: ${diff.url}${title}`,
    `Summary: +${diff.added.length} added, ~${diff.changed.length} changed, -${diff.removed.length} removed, =${diff.unchangedCount} unchanged`,
  ];
  if (diff.dialog) lines.push(`Dialog open (${diff.dialog.type}): ${quote(diff.dialog.message)}`);
  for (const node of diff.added) lines.push(renderDiffNodeLine('+', node));
  for (const { node, changes } of diff.changed)
    lines.push(renderDiffNodeLine('~', node, changes.join(', ')));
  const maxRemoved = 50;
  for (const rem of diff.removed.slice(0, maxRemoved)) {
    const name = rem.name ? ` ${quote(rem.name)}` : '';
    const ref = rem.ref ? ` [${rem.ref}]` : '';
    lines.push(`  - ${rem.role || 'node'}${name}${ref}`);
  }
  if (diff.removed.length > maxRemoved)
    lines.push(`  [...${diff.removed.length - maxRemoved} more removed nodes]`);
  return lines.join('\n');
}
