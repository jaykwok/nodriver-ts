import type { Protocol } from 'devtools-protocol';
import {
  ON_LATE_REPLY,
  TargetSession,
  type LedgerOptions,
  type Session,
} from '../protocol/connection.ts';
import { EvaluationError, StaleElementError } from '../errors.ts';
import { isNodeGone } from '../protocol/errors.ts';
import { budget, positiveInt, type WaitOptions } from '../utils.ts';
import {
  createProbeWorld,
  type IsolatedWorld,
  type IsolatedWorldPool,
} from '../page/isolated-world.ts';
import {
  formatExceptionDetails,
  releaseObjectGroup,
  releaseRemoteObjects,
} from '../page/runtime.ts';
import {
  BUILD_CLOSED_SHADOW_LOOKUP_BODY,
  collectShadowRootEntries,
  normalizeDiscoveredShadowRoots,
  type ClosedShadowDiscovery,
  type ClosedShadowRootEntry,
} from './closed-shadow.ts';

/** Embedded frame or plugin host tags that act as opaque boundaries in native hit testing. */
export type OpaqueFrameHostTag = 'iframe' | 'frame' | 'fencedframe' | 'object' | 'embed' | 'portal';

const OPAQUE_FRAME_HOST_TAGS = new Set<string>([
  'iframe',
  'frame',
  'fencedframe',
  'object',
  'embed',
  'portal',
]);

const WHEEL_MUTABLE_INPUT_TYPES = new Set<string>(['number', 'range']);

/** Axis-aligned rectangle in CSS pixels. */
export interface ViewportRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Scrollable ancestor (or document scrolling element) metadata for an inspected node. */
export interface ScrollContainerInfo {
  /** True when the scroll container is the frame's document scrolling element (`<html>`/`<body>`). */
  readonly isDocument: boolean;
  /**
   * Stable CDP backend node ID of the scroll container element, when resolvable, enabling direct
   * container-ownership identity comparisons (e.g., between unnamed `<div>` panels).
   */
  readonly backendNodeId?: Protocol.DOM.BackendNodeId;
  readonly tag: string;
  readonly id?: string;
  readonly overflowX: string;
  readonly overflowY: string;
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly canScrollX: boolean;
  readonly canScrollY: boolean;
  /** Container bounding box in its own frame's viewport CSS pixels. */
  readonly rect: ViewportRect;
}

/** Read-only scroll container and viewport clip geometry for a DOM node. */
export interface ScrollContextInfo {
  readonly frameId: string;
  readonly backendNodeId: Protocol.DOM.BackendNodeId;
  readonly tag: string;
  readonly wheelMutable: boolean;
  /** Element bounding box in its own frame's viewport CSS pixels. */
  readonly elementRect: ViewportRect;
  /** Nearest scrollable composed ancestor (or document scrolling element). */
  readonly scrollContainer: ScrollContainerInfo;
  /**
   * Effective clip box of `elementRect` intersected through all clipping composed ancestors and
   * accessible same-origin ancestor frames up to the viewport (`width === 0 || height === 0` when
   * fully clipped).
   */
  readonly viewportClip: ViewportRect;
  /**
   * Effective visible clip box of `scrollContainer.rect` intersected through clipping ancestors
   * and accessible same-origin ancestor frames, useful for choosing safe wheel anchor coordinates.
   */
  readonly containerViewportClip: ViewportRect;
  /** True when `viewportClip.width > 0 && viewportClip.height > 0`. */
  readonly inViewport: boolean;
  /** True when same-origin `frameElement` traversal reached the top-level window. */
  readonly reachedTopViewport: boolean;
  /** Number of ancestor frame offsets already included in both clip rectangles. */
  readonly projectedAncestors: number;
}

export interface InspectScrollContextTarget {
  readonly backendNodeId: Protocol.DOM.BackendNodeId;
  /** Owning frame ID. Defaults to `world.frameId` or `session.targetId` on a `TargetSession`. */
  readonly frameId?: string;
}

export interface InspectScrollContextOptions extends WaitOptions {
  /** Existing isolated world for the target node's frame (reused without creating a new world). */
  world?: IsolatedWorld;
  /** Multi-frame isolated world pool used to resolve the target node in its own frame. */
  worldPool?: IsolatedWorldPool;
  /**
   * Whether the target element itself is eligible to be reported as `scrollContainer` (for example,
   * a directly hit scrollable `<textarea>` or `overflow: auto` panel). Set to `false` when querying
   * which *outer* container scrolls a scrollable target element into view. Defaults to `true`.
   */
  includeSelf?: boolean;
  /**
   * Discover closed shadow roots in the target frame (and accessible same-origin ancestor frames
   * when clipping across `<iframe>` boundaries) so composed ancestor / clipping / scroll container
   * walks cross closed `<slot>` boundaries too. Defaults to `false` (or `true` when `discovered`
   * is supplied and `includeClosedShadow` is omitted).
   */
  includeClosedShadow?: boolean;
  /**
   * Optional pre-discovered `ClosedShadowDiscovery` (or entries) from
   * `discoverClosedShadowRoots()` to reuse without issuing another `DOM.describeNode(depth=-1)`
   * scan. Ignored when `includeClosedShadow: false`.
   */
  discovered?: ClosedShadowDiscovery | readonly ClosedShadowRootEntry[];
}

export interface HitTestPointOptions extends WaitOptions {
  /**
   * Coordinate space of `(x, y)`:
   * - `'viewport'` (default): viewport CSS coordinates, converted to page coordinates via
   *   `Page.getLayoutMetrics` (`cssVisualViewport ?? cssLayoutViewport`, accounting for visual
   *   viewport `scale`).
   * - `'page'`: root-frame document/page CSS coordinates passed straight to `DOM.getNodeForLocation`.
   */
  coordinateSpace?: 'viewport' | 'page';
  /** Optional pre-fetched `Page.getLayoutMetrics` response to avoid an extra RTT in hot loops. */
  layoutMetrics?: Protocol.Page.GetLayoutMetricsResponse;
  /** Forwarded to `DOM.getNodeForLocation`. Defaults to `false`. */
  includeUserAgentShadowDOM?: boolean;
  /** Forwarded to `DOM.getNodeForLocation` when defined. */
  ignorePointerEventsNone?: boolean;
  /**
   * Call `DOM.describeNode({ backendNodeId })` to populate `tag`, `nodeName`, `nodeType`,
   * `attributes`, `opaqueHost` and `wheelMutable`. Defaults to `true`.
   */
  describe?: boolean;
  /**
   * Also inspect the hit node's scroll container and viewport clip box inside `hit.frameId`'s own
   * isolated world. Defaults to `false`.
   */
  includeScrollContext?: boolean;
  /** Discover closed shadow roots when `includeScrollContext: true`. Defaults to `false`. */
  includeClosedShadow?: boolean;
  /**
   * Optional pre-discovered `ClosedShadowDiscovery` (or entries) forwarded to
   * `inspectScrollContext()` when `includeScrollContext: true`. A `ClosedShadowDiscovery` is
   * reused only when its `frameId` matches `hit.frameId`; a bare `ClosedShadowRootEntry[]`
   * (without `frameId`) is reused only when `options.world?.frameId === hit.frameId`. Otherwise
   * `inspectScrollContext()` discovers closed shadow roots for `hit.frameId` itself so cross-frame
   * hits never reuse another frame's shadow roots.
   */
  discovered?: ClosedShadowDiscovery | readonly ClosedShadowRootEntry[];
  /** Optional isolated world (used when `world.frameId === hit.frameId`). */
  world?: IsolatedWorld;
  /** Optional multi-frame isolated world pool (used to resolve `hit.frameId` in its own frame). */
  worldPool?: IsolatedWorldPool;
}

/** Result of `hitTestPoint()`: native CDP hit test enriched with node metadata and frame safety. */
export interface HitTestResult {
  readonly frameId: string;
  readonly backendNodeId: Protocol.DOM.BackendNodeId;
  readonly nodeId?: Protocol.DOM.NodeId;
  /** Document/page X coordinate passed to `DOM.getNodeForLocation`. */
  readonly pageX: number;
  /** Document/page Y coordinate passed to `DOM.getNodeForLocation`. */
  readonly pageY: number;
  readonly nodeType?: number;
  readonly nodeName?: string;
  /** Lowercase tag name when `nodeType === 1`, or `''`. */
  readonly tag?: string;
  readonly attributes?: Readonly<Record<string, string>>;
  /**
   * True when the hit landed on an embedded frame/plugin host (`iframe`, `frame`, `fencedframe`,
   * `object`, `embed`, `portal`) rather than an inner document node.
   */
  readonly opaqueHost: boolean;
  /** True when the hit landed on a wheel-mutable control (`<input type="number"|"range">`). */
  readonly wheelMutable: boolean;
  /** Present when `includeScrollContext: true` and the hit node was still mounted for inspection. */
  readonly scrollContext?: ScrollContextInfo;
}

/**
 * @internal Converts viewport CSS coordinates into root-frame page CSS coordinates using
 * `cssVisualViewport ?? cssLayoutViewport` (and `cssVisualViewport.scale` when pinch-zoomed).
 */
export function viewportPointToPage(
  metrics: Protocol.Page.GetLayoutMetricsResponse | undefined,
  x: number,
  y: number,
): { pageX: number; pageY: number } {
  const visual = metrics?.cssVisualViewport;
  const layout = metrics?.cssLayoutViewport;
  const originX =
    typeof visual?.pageX === 'number' && Number.isFinite(visual.pageX)
      ? visual.pageX
      : typeof layout?.pageX === 'number' && Number.isFinite(layout.pageX)
        ? layout.pageX
        : 0;
  const originY =
    typeof visual?.pageY === 'number' && Number.isFinite(visual.pageY)
      ? visual.pageY
      : typeof layout?.pageY === 'number' && Number.isFinite(layout.pageY)
        ? layout.pageY
        : 0;
  const scale = visual?.scale;
  const divisor = typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? scale : 1;
  return {
    pageX: originX + x / divisor,
    pageY: originY + y / divisor,
  };
}

/** @internal Decodes CDP flat `[name, value, ...]` attributes array into a frozen null-prototype map. */
export function decodeAttributes(
  raw: readonly string[] | undefined,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = Object.create(null);
  if (raw) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = raw[i];
      if (name) out[name.toLowerCase()] = raw[i + 1] ?? '';
    }
  }
  return Object.freeze(out);
}

/** @internal True when tag + attributes describe a wheel-mutable form control (`number` / `range`). */
export function isWheelMutableTag(
  tag: string,
  attributes: Readonly<Record<string, string>> | undefined,
): boolean {
  if (tag !== 'input') return false;
  const type = (attributes?.type ?? '').toLowerCase();
  return WHEEL_MUTABLE_INPUT_TYPES.has(type);
}

/** @internal True when tag is an opaque embedded frame or plugin host. */
export function isOpaqueFrameHostTag(tag: string): boolean {
  return OPAQUE_FRAME_HOST_TAGS.has(tag);
}

/** @internal Browser-side inspection function for `inspectScrollContext()`. */
export const INSPECT_SCROLL_CONTEXT_FN = `function(...__nd_a) {
  const __nd_target = __nd_a[0];
  const __nd_includeSelf = __nd_a[1] !== false;
  const __nd_collectAncestorDocs = __nd_a[2] === true;
  const __nd_start = 3;
  ${BUILD_CLOSED_SHADOW_LOOKUP_BODY}
  let el = __nd_target && __nd_target.nodeType === 1 ? __nd_target : null;
  if (!el && __nd_target) {
    let firstEl = null;
    for (let p = __nd_composedParent(__nd_target); p; p = __nd_composedParent(p)) {
      if (p.nodeType !== 1) continue;
      if (!firstEl) firstEl = p;
      if ((p.tagName || '').toLowerCase() !== 'slot') {
        el = p;
        break;
      }
    }
    if (!el) el = firstEl || __nd_target.parentElement || null;
  }
  if (!el || !el.isConnected) return null;

  const toRect = (x, y, width, height) => ({
    x,
    y,
    width: Math.max(0, width),
    height: Math.max(0, height),
  });
  const fromDomRect = (r) => toRect(r.left, r.top, r.width, r.height);
  const intersect = (a, b) => {
    const left = Math.max(a.x, b.x);
    const top = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    if (right <= left || bottom <= top) return toRect(left, top, 0, 0);
    return toRect(left, top, right - left, bottom - top);
  };
  const clipX = (o) => o === 'hidden' || o === 'clip' || o === 'scroll' || o === 'auto' || o === 'overlay';
  const scrollOverflow = (o) => o === 'auto' || o === 'scroll' || o === 'overlay';
  const isFixedContainingBlock = (style) =>
    Boolean(
      (style.transform && style.transform !== 'none') ||
      (style.perspective && style.perspective !== 'none') ||
      (style.filter && style.filter !== 'none') ||
      (style.backdropFilter && style.backdropFilter !== 'none') ||
      /\\b(layout|paint|strict|content)\\b/.test(style.contain || '') ||
      /\\b(transform|perspective|filter|backdrop-filter)\\b/.test(style.willChange || ''),
    );
  const isViewportPropagated = (node, ownerDoc, ownerWin) => {
    const html = ownerDoc && ownerDoc.documentElement;
    if (node === html) return true;
    if (ownerDoc && node === ownerDoc.body && html) {
      const hs = ownerWin.getComputedStyle(html);
      const hox = hs.overflowX || hs.overflow || 'visible';
      const hoy = hs.overflowY || hs.overflow || 'visible';
      return hox === 'visible' && hoy === 'visible';
    }
    return false;
  };
  const clipByAncestors = (rect, startNode, ownerWin) => {
    let out = rect;
    const ownerDoc = startNode.ownerDocument || ownerWin.document;
    let escapingFixed = false;
    if (startNode.nodeType === 1) {
      try {
        escapingFixed = ownerWin.getComputedStyle(startNode).position === 'fixed';
      } catch {}
    }
    for (let n = __nd_composedParent(startNode); n; n = __nd_composedParent(n)) {
      if (n.nodeType !== 1) continue;
      const style = ownerWin.getComputedStyle(n);
      if (escapingFixed) {
        if (!isFixedContainingBlock(style)) continue;
        escapingFixed = false;
      }
      if (!isViewportPropagated(n, ownerDoc, ownerWin)) {
        const ox = style.overflowX || style.overflow || 'visible';
        const oy = style.overflowY || style.overflow || 'visible';
        if (clipX(ox) || clipX(oy)) {
          const cr = n.getBoundingClientRect();
          const cw =
            n.clientWidth > 0
              ? n.clientWidth
              : Math.max(
                  0,
                  cr.width -
                    (parseFloat(style.borderLeftWidth) || 0) -
                    (parseFloat(style.borderRightWidth) || 0),
                );
          const ch =
            n.clientHeight > 0
              ? n.clientHeight
              : Math.max(
                  0,
                  cr.height -
                    (parseFloat(style.borderTopWidth) || 0) -
                    (parseFloat(style.borderBottomWidth) || 0),
                );
          const box = toRect(
            clipX(ox) ? cr.left + (n.clientLeft || 0) : -1e9,
            clipX(oy) ? cr.top + (n.clientTop || 0) : -1e9,
            clipX(ox) ? cw : 2e9,
            clipX(oy) ? ch : 2e9,
          );
          out = intersect(out, box);
        }
      }
      if (style.position === 'fixed') escapingFixed = true;
    }
    return out;
  };

  const doc = el.ownerDocument || document;
  const scrollingEl = doc.scrollingElement || doc.documentElement || doc.body;
  const rawElRect = el.getBoundingClientRect();
  const elementRect = fromDomRect(rawElRect);

  let scrollEl = null;
  // When includeSelf is true (default), check the target element itself first for scroll
  // container ownership (e.g. a directly hit scrollable <div> or <textarea>); when false, start
  // strictly from the composed parent to find which outer container scrolls the target into view.
  const scrollWalkStart = __nd_includeSelf
    ? (__nd_target.nodeType === 1 ? el : __nd_composedParent(__nd_target))
    : __nd_composedParent(el);
  let scrollEscapingFixed = !__nd_includeSelf && getComputedStyle(el).position === 'fixed';
  for (let n = scrollWalkStart; n; n = __nd_composedParent(n)) {
    if (n.nodeType !== 1) continue;
    const style = getComputedStyle(n);
    if (scrollEscapingFixed) {
      if (!isFixedContainingBlock(style)) continue;
      scrollEscapingFixed = false;
    }
    const ox = style.overflowX || style.overflow || 'visible';
    const oy = style.overflowY || style.overflow || 'visible';
    if (n !== scrollingEl) {
      const canX = scrollOverflow(ox) && n.scrollWidth > n.clientWidth + 1;
      const canY = scrollOverflow(oy) && n.scrollHeight > n.clientHeight + 1;
      if (canX || canY) {
        scrollEl = n;
        break;
      }
    }
    if (style.position === 'fixed') scrollEscapingFixed = true;
  }

  const container = scrollEl || scrollingEl || el;
  const isDocument = container === scrollingEl || container === doc.documentElement || container === doc.body;
  const cStyle = getComputedStyle(container);
  const cOx = cStyle.overflowX || cStyle.overflow || 'visible';
  const cOy = cStyle.overflowY || cStyle.overflow || 'visible';
  const cRawRect = isDocument
    ? toRect(0, 0, innerWidth, innerHeight)
    : fromDomRect(container.getBoundingClientRect());
  const cCanX = isDocument
    ? container.scrollWidth > innerWidth + 1
    : scrollOverflow(cOx) && container.scrollWidth > container.clientWidth + 1;
  const cCanY = isDocument
    ? container.scrollHeight > innerHeight + 1
    : scrollOverflow(cOy) && container.scrollHeight > container.clientHeight + 1;

  let clipped = clipByAncestors(elementRect, el, window);
  let containerClip = isDocument ? cRawRect : clipByAncestors(cRawRect, container, window);

  const ownViewport = toRect(0, 0, innerWidth, innerHeight);
  clipped = intersect(clipped, ownViewport);
  containerClip = intersect(containerClip, ownViewport);

  // Project through accessible same-origin ancestor frames up to window.top, clipping against
  // each frameElement's own box, its clipping composed ancestors in parentWin, and parentWin's viewport.
  const ancestorDocs = __nd_collectAncestorDocs ? [] : null;
  let reachedTopViewport = true;
  let projectedAncestors = 0;
  let win = window;
  while (win !== win.top) {
    let frameEl = null;
    try {
      frameEl = win.frameElement;
    } catch {
      reachedTopViewport = false;
      break;
    }
    if (!frameEl || !win.parent || win.parent === win) {
      reachedTopViewport = false;
      break;
    }
    const parentWin = win.parent;
    if (ancestorDocs) {
      const parentDoc = parentWin.document;
      const parentDocEl = parentDoc && (parentDoc.documentElement || parentDoc);
      if (parentDocEl) ancestorDocs.push(parentDocEl);
    }
    const fr = frameEl.getBoundingClientRect();
    const fs = parentWin.getComputedStyle(frameEl);
    const bl = parseFloat(fs.borderLeftWidth) || 0;
    const bt = parseFloat(fs.borderTopWidth) || 0;
    const pl = parseFloat(fs.paddingLeft) || 0;
    const pt = parseFloat(fs.paddingTop) || 0;
    const ox = fr.left + bl + pl;
    const oy = fr.top + bt + pt;
    const frameClip = toRect(ox, oy, win.innerWidth, win.innerHeight);
    const parentViewport = toRect(0, 0, parentWin.innerWidth, parentWin.innerHeight);
    clipped = intersect(
      toRect(clipped.x + ox, clipped.y + oy, clipped.width, clipped.height),
      frameClip,
    );
    clipped = intersect(clipByAncestors(clipped, frameEl, parentWin), parentViewport);
    containerClip = intersect(
      toRect(containerClip.x + ox, containerClip.y + oy, containerClip.width, containerClip.height),
      frameClip,
    );
    containerClip = intersect(clipByAncestors(containerClip, frameEl, parentWin), parentViewport);
    win = parentWin;
    projectedAncestors++;
  }

  const tag = (el.tagName || '').toLowerCase();
  const inputType = tag === 'input' ? String(el.getAttribute('type') || '').toLowerCase() : '';
  const payload = {
    tag,
    wheelMutable: tag === 'input' && (inputType === 'number' || inputType === 'range'),
    elementRect,
    containerIsTarget: container === __nd_target,
    scrollContainer: {
      isDocument,
      tag: (container.tagName || '').toLowerCase(),
      ...(container.id ? { id: container.id } : {}),
      overflowX: cOx,
      overflowY: cOy,
      scrollLeft: container.scrollLeft || 0,
      scrollTop: container.scrollTop || 0,
      scrollWidth: container.scrollWidth || 0,
      scrollHeight: container.scrollHeight || 0,
      clientWidth: isDocument ? innerWidth : container.clientWidth || 0,
      clientHeight: isDocument ? innerHeight : container.clientHeight || 0,
      canScrollX: cCanX,
      canScrollY: cCanY,
      rect: cRawRect,
    },
    viewportClip: clipped,
    containerViewportClip: containerClip,
    inViewport: clipped.width > 0 && clipped.height > 0,
    reachedTopViewport,
    projectedAncestors,
  };
  return {
    data: JSON.stringify(payload),
    container: container === __nd_target ? null : container,
    ancestorDocs: ancestorDocs && ancestorDocs.length ? ancestorDocs : null,
  };
}`;

interface RawInspectScrollPayload extends Omit<ScrollContextInfo, 'frameId' | 'backendNodeId'> {
  readonly containerIsTarget?: boolean;
}

/**
 * Inspects a DOM node's nearest scrollable composed ancestor and viewport clip geometry inside its
 * own frame's isolated world without enabling `DOM`, `Runtime` or `Page` and without touching
 * `globalThis`.
 */
export async function inspectScrollContext(
  session: Session,
  target: InspectScrollContextTarget,
  options: InspectScrollContextOptions = {},
): Promise<ScrollContextInfo> {
  if (!target || typeof target !== 'object')
    throw new TypeError('target must be an object with backendNodeId');
  positiveInt(target.backendNodeId, 'backendNodeId');
  if (options.world && options.worldPool)
    throw new TypeError('Specify either world or worldPool, not both');
  if (options.world && options.world.session !== session)
    throw new TypeError('options.world must belong to the same session');
  if (options.worldPool && options.worldPool.session !== session)
    throw new TypeError('options.worldPool must belong to the same session');
  if (options.includeSelf !== undefined && typeof options.includeSelf !== 'boolean')
    throw new TypeError('includeSelf must be a boolean');
  if (options.includeClosedShadow !== undefined && typeof options.includeClosedShadow !== 'boolean')
    throw new TypeError('includeClosedShadow must be a boolean');
  if (options.includeClosedShadow !== false && options.discovered !== undefined)
    normalizeDiscoveredShadowRoots(options.discovered);

  const frameId =
    target.frameId ??
    options.world?.frameId ??
    (session instanceof TargetSession ? session.targetId : undefined);
  if (!frameId)
    throw new TypeError('frameId is required when not using a TargetSession or options.world');
  if (options.world && options.world.frameId !== frameId)
    throw new TypeError(
      `options.world.frameId (${options.world.frameId}) does not match target.frameId (${frameId})`,
    );

  const includeSelf = options.includeSelf ?? true;
  const useClosedShadow = options.includeClosedShadow ?? options.discovered !== undefined;
  const prediscovered =
    useClosedShadow && options.discovered !== undefined
      ? normalizeDiscoveredShadowRoots(options.discovered, frameId)
      : undefined;

  const step = budget(options, 'inspectScrollContext');
  let ephemeralWorld: IsolatedWorld | undefined;
  const world =
    options.world ??
    options.worldPool?.world(frameId) ??
    (ephemeralWorld = createProbeWorld(session, frameId));

  try {
    const closedEntries = prediscovered
      ? prediscovered
      : useClosedShadow
        ? (await world.discoverClosedShadowRoots(step())).entries
        : undefined;

    return await world.withObjectGroup(async (group, contextId, worldStep) => {
      const resolveWait: LedgerOptions = {
        ...worldStep(),
        [ON_LATE_REPLY]: (reply) => {
          const lateId = (reply as Protocol.DOM.ResolveNodeResponse | undefined)?.object?.objectId;
          if (lateId && group.released && !session.closed)
            void releaseObjectGroup(session, group.name);
        },
      };
      let targetObjectId: Protocol.Runtime.RemoteObjectId | undefined;
      try {
        const { object } = await session.sendWith('DOM.resolveNode', resolveWait, {
          backendNodeId: target.backendNodeId,
          executionContextId: contextId,
          objectGroup: group.name,
        });
        targetObjectId = object.objectId;
      } catch (error) {
        if (isNodeGone(error))
          throw new StaleElementError('Node no longer exists', {
            cause: error,
            reason: 'node-detached',
          });
        throw error;
      }
      if (!targetObjectId)
        throw new StaleElementError('Node no longer exists', { reason: 'node-detached' });

      const seenShadowBackendIds = new Set<number>();
      const shadowObjectIds: Protocol.Runtime.RemoteObjectId[] = [];
      if (closedEntries?.length) {
        const resolved = await Promise.all(
          closedEntries.map(async (entry) => {
            seenShadowBackendIds.add(entry.shadowRootBackendNodeId);
            try {
              const { object } = await session.sendWith('DOM.resolveNode', resolveWait, {
                backendNodeId: entry.shadowRootBackendNodeId,
                executionContextId: contextId,
                objectGroup: group.name,
              });
              return object.objectId;
            } catch (error) {
              if (isNodeGone(error)) return undefined;
              throw error;
            }
          }),
        );
        for (const id of resolved) if (id) shadowObjectIds.push(id);
      }

      const propsWait = (): LedgerOptions => ({
        ...worldStep(),
        [ON_LATE_REPLY]: (reply) => {
          const res = reply as Protocol.Runtime.GetPropertiesResponse | undefined;
          if (!res?.result?.length || !group.released || session.closed) return;
          if (res.result.some((prop) => prop.value?.objectId))
            void releaseObjectGroup(session, group.name);
        },
      });

      const runInspect = async (
        extraShadowIds: readonly Protocol.Runtime.RemoteObjectId[],
        collectAncestorDocs: boolean,
      ): Promise<{
        payload: RawInspectScrollPayload;
        containerObjectId?: Protocol.Runtime.RemoteObjectId;
        ancestorDocsObjectId?: Protocol.Runtime.RemoteObjectId;
      }> => {
        if (group.releasing)
          throw new StaleElementError('Inspection object group was released before completion', {
            reason: 'disposed',
          });
        const callWait: LedgerOptions = {
          ...worldStep(),
          [ON_LATE_REPLY]: (reply) => {
            const res = reply as Protocol.Runtime.CallFunctionOnResponse | undefined;
            if (!res || session.closed) return;
            if (res.result?.objectId && group.released)
              void releaseObjectGroup(session, group.name);
            releaseRemoteObjects(session, [res.exceptionDetails?.exception?.objectId]);
          },
        };
        const res = await session.sendWith('Runtime.callFunctionOn', callWait, {
          executionContextId: contextId,
          objectGroup: group.name,
          functionDeclaration: INSPECT_SCROLL_CONTEXT_FN,
          arguments: [
            { objectId: targetObjectId },
            { value: includeSelf },
            { value: collectAncestorDocs },
            ...shadowObjectIds.map((objectId) => ({ objectId })),
            ...extraShadowIds.map((objectId) => ({ objectId })),
          ],
          returnByValue: false,
          silent: true,
        });
        if (res.exceptionDetails) {
          releaseRemoteObjects(session, [res.exceptionDetails.exception?.objectId]);
          throw new EvaluationError(formatExceptionDetails(res.exceptionDetails));
        }
        const wrapperId = res.result.objectId;
        if (!wrapperId) {
          // Support direct value responses (null -> detached node).
          const direct = res.result.value as RawInspectScrollPayload | null | undefined;
          if (!direct)
            throw new StaleElementError('Node is disconnected or no longer an element', {
              reason: 'node-detached',
            });
          return { payload: direct };
        }
        const { result: props } = await session.sendWith('Runtime.getProperties', propsWait(), {
          objectId: wrapperId,
          ownProperties: true,
          generatePreview: false,
        });
        let rawData: string | undefined;
        let containerObjectId: Protocol.Runtime.RemoteObjectId | undefined;
        let ancestorDocsObjectId: Protocol.Runtime.RemoteObjectId | undefined;
        for (const prop of props) {
          if (prop.name === 'data' && typeof prop.value?.value === 'string') {
            rawData = prop.value.value;
          } else if (prop.name === 'container' && prop.value?.objectId) {
            containerObjectId = prop.value.objectId;
          } else if (prop.name === 'ancestorDocs' && prop.value?.objectId) {
            ancestorDocsObjectId = prop.value.objectId;
          }
        }
        if (!rawData)
          throw new StaleElementError('Node is disconnected or no longer an element', {
            reason: 'node-detached',
          });
        return {
          payload: JSON.parse(rawData) as RawInspectScrollPayload,
          containerObjectId,
          ancestorDocsObjectId,
        };
      };

      let inspected = await runInspect([], useClosedShadow);

      // When inspecting a node inside a same-origin child frame with closed shadow enabled, also
      // discover any closed shadow roots in accessible ancestor frames so parent-frame clipping
      // crosses closed <slot> boundaries around the <iframe>.
      if (useClosedShadow && inspected.ancestorDocsObjectId && !group.releasing) {
        const { result: docProps } = await session.sendWith('Runtime.getProperties', propsWait(), {
          objectId: inspected.ancestorDocsObjectId,
          ownProperties: true,
          generatePreview: false,
        });
        const ancestorDocIds: Protocol.Runtime.RemoteObjectId[] = [];
        for (const prop of docProps) {
          if (/^\d+$/.test(prop.name) && prop.value?.objectId)
            ancestorDocIds.push(prop.value.objectId);
        }
        const ancestorShadowBackendIds: Protocol.DOM.BackendNodeId[] = [];
        for (const docObjectId of ancestorDocIds) {
          if (group.releasing) break;
          try {
            const { node } = await session.sendWith('DOM.describeNode', worldStep(), {
              objectId: docObjectId,
              depth: -1,
              pierce: true,
            });
            for (const entry of collectShadowRootEntries(node, false)) {
              if (!seenShadowBackendIds.has(entry.shadowRootBackendNodeId)) {
                seenShadowBackendIds.add(entry.shadowRootBackendNodeId);
                ancestorShadowBackendIds.push(entry.shadowRootBackendNodeId);
              }
            }
          } catch (error) {
            if (!isNodeGone(error)) throw error;
          }
        }
        if (ancestorShadowBackendIds.length && !group.releasing) {
          const resolvedExtra = await Promise.all(
            ancestorShadowBackendIds.map(async (backendNodeId) => {
              try {
                const { object } = await session.sendWith('DOM.resolveNode', resolveWait, {
                  backendNodeId,
                  executionContextId: contextId,
                  objectGroup: group.name,
                });
                return object.objectId;
              } catch (error) {
                if (isNodeGone(error) || error instanceof Error) return undefined;
                throw error;
              }
            }),
          );
          const extraShadowObjectIds = resolvedExtra.filter(
            (id): id is Protocol.Runtime.RemoteObjectId => Boolean(id),
          );
          if (extraShadowObjectIds.length) {
            inspected = await runInspect(extraShadowObjectIds, false);
          }
        }
      }

      let containerBackendNodeId: Protocol.DOM.BackendNodeId | undefined = inspected.payload
        .containerIsTarget
        ? target.backendNodeId
        : inspected.payload.scrollContainer.backendNodeId;
      if (containerBackendNodeId === undefined && inspected.containerObjectId && !group.releasing) {
        try {
          const { node } = await session.sendWith('DOM.describeNode', worldStep(), {
            objectId: inspected.containerObjectId,
            depth: 0,
          });
          if (node.backendNodeId > 0) containerBackendNodeId = node.backendNodeId;
        } catch (error) {
          if (!isNodeGone(error)) throw error;
        }
      }

      const { containerIsTarget: _ignore, scrollContainer, ...rest } = inspected.payload;
      return {
        frameId,
        backendNodeId: target.backendNodeId,
        ...rest,
        scrollContainer: {
          ...scrollContainer,
          ...(containerBackendNodeId !== undefined
            ? { backendNodeId: containerBackendNodeId }
            : {}),
        },
      };
    }, step());
  } finally {
    ephemeralWorld?.dispose();
  }
}

/**
 * Performs a unified, zero-`*.enable` native CDP hit test at `(x, y)` via
 * `DOM.getNodeForLocation` + `DOM.describeNode` (identifying opaque embedded frame hosts such as
 * `iframe`/`frame`/`fencedframe`/`object`/`embed`/`portal` and wheel-mutable controls such as
 * `<input type="number"|"range">`).
 *
 * When `includeScrollContext: true`, resolves the hit node inside `hit.frameId`'s **own** isolated
 * world (never the wrong frame's world) to report its scroll container and viewport clip box.
 * Returns `undefined` when no node exists at `(x, y)` or the hit node disappears mid-inspection.
 */
export async function hitTestPoint(
  session: Session,
  x: number,
  y: number,
  options: HitTestPointOptions = {},
): Promise<HitTestResult | undefined> {
  if (!Number.isFinite(x) || !Number.isFinite(y))
    throw new RangeError('Invalid hit-test coordinates');
  const coordinateSpace = options.coordinateSpace ?? 'viewport';
  if (coordinateSpace !== 'viewport' && coordinateSpace !== 'page')
    throw new TypeError('coordinateSpace must be "viewport" or "page"');
  if (options.world && options.worldPool)
    throw new TypeError('Specify either world or worldPool, not both');
  if (options.world && options.world.session !== session)
    throw new TypeError('options.world must belong to the same session');
  if (options.worldPool && options.worldPool.session !== session)
    throw new TypeError('options.worldPool must belong to the same session');
  if (options.includeClosedShadow !== undefined && typeof options.includeClosedShadow !== 'boolean')
    throw new TypeError('includeClosedShadow must be a boolean');
  if (options.includeClosedShadow !== false && options.discovered !== undefined)
    normalizeDiscoveredShadowRoots(options.discovered);

  const step = budget(options, 'hitTestPoint');
  let pageX = x;
  let pageY = y;
  if (coordinateSpace === 'viewport') {
    const metrics =
      options.layoutMetrics ?? (await session.sendWith('Page.getLayoutMetrics', step()));
    ({ pageX, pageY } = viewportPointToPage(metrics, x, y));
  }

  let hit: Protocol.DOM.GetNodeForLocationResponse;
  try {
    hit = await session.sendWith('DOM.getNodeForLocation', step(), {
      x: Math.floor(pageX + 1e-9),
      y: Math.floor(pageY + 1e-9),
      includeUserAgentShadowDOM: options.includeUserAgentShadowDOM ?? false,
      ...(options.ignorePointerEventsNone !== undefined
        ? { ignorePointerEventsNone: options.ignorePointerEventsNone }
        : {}),
    });
  } catch (error) {
    if (isNodeGone(error)) return undefined;
    throw error;
  }

  let nodeType: number | undefined;
  let nodeName: string | undefined;
  let tag: string | undefined;
  let attributes: Readonly<Record<string, string>> | undefined;
  let opaqueHost = false;
  let wheelMutable = false;

  if (options.describe !== false) {
    try {
      const { node } = await session.sendWith('DOM.describeNode', step(), {
        backendNodeId: hit.backendNodeId,
      });
      nodeType = node.nodeType;
      nodeName = node.nodeName;
      tag = node.nodeType === 1 ? (node.localName || node.nodeName || '').toLowerCase() : '';
      attributes = decodeAttributes(node.attributes);
      opaqueHost = isOpaqueFrameHostTag(tag);
      wheelMutable = isWheelMutableTag(tag, attributes);
    } catch (error) {
      if (isNodeGone(error)) return undefined;
      throw error;
    }
  }

  let scrollContext: ScrollContextInfo | undefined;
  if (options.includeScrollContext) {
    const matchingWorld = options.world?.frameId === hit.frameId ? options.world : undefined;
    const wantClosedShadow =
      options.includeClosedShadow ?? (options.discovered !== undefined ? true : undefined);
    const discoveredMatchesFrame =
      options.discovered !== undefined &&
      (Array.isArray(options.discovered)
        ? matchingWorld !== undefined
        : Boolean((options.discovered as ClosedShadowDiscovery).frameId) &&
          (options.discovered as ClosedShadowDiscovery).frameId === hit.frameId);
    const forwardDiscovered =
      wantClosedShadow && discoveredMatchesFrame ? options.discovered : undefined;
    try {
      scrollContext = await inspectScrollContext(
        session,
        { backendNodeId: hit.backendNodeId, frameId: hit.frameId },
        {
          ...(matchingWorld ? { world: matchingWorld } : {}),
          ...(options.worldPool ? { worldPool: options.worldPool } : {}),
          ...(wantClosedShadow !== undefined ? { includeClosedShadow: wantClosedShadow } : {}),
          ...(forwardDiscovered !== undefined ? { discovered: forwardDiscovered } : {}),
          ...step(),
        },
      );
      if (scrollContext.wheelMutable) wheelMutable = true;
    } catch (error) {
      if (!(error instanceof StaleElementError)) throw error;
    }
  }

  return {
    frameId: hit.frameId,
    backendNodeId: hit.backendNodeId,
    ...(hit.nodeId !== undefined ? { nodeId: hit.nodeId } : {}),
    pageX,
    pageY,
    ...(nodeType !== undefined ? { nodeType } : {}),
    ...(nodeName !== undefined ? { nodeName } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(attributes !== undefined ? { attributes } : {}),
    opaqueHost,
    wheelMutable,
    ...(scrollContext !== undefined ? { scrollContext } : {}),
  };
}
