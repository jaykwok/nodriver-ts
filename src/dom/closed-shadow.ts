import type { Protocol } from 'devtools-protocol';
import { positiveInt } from '../utils.ts';

/** One discovered author shadow root inside a single frame (never user-agent shadow DOM). */
export interface ClosedShadowRootEntry {
  readonly hostBackendNodeId: Protocol.DOM.BackendNodeId;
  readonly shadowRootBackendNodeId: Protocol.DOM.BackendNodeId;
  readonly shadowRootType: 'closed' | 'open';
  readonly hostTag: string;
  readonly parentShadowRootBackendNodeId?: Protocol.DOM.BackendNodeId;
  readonly depth: number;
}

/** Frame-scoped shadow root discovery result returned by `IsolatedWorld.discoverClosedShadowRoots()`. */
export interface ClosedShadowDiscovery {
  readonly frameId: string;
  readonly entries: readonly ClosedShadowRootEntry[];
}

/**
 * Live read-only closed Shadow DOM lookup passed as the first argument to
 * `IsolatedWorld.withClosedShadowRoots()` callbacks. Never writes to `globalThis` and works
 * identically across `'strict'`, `'guard'` and `'none'` verification modes.
 */
export interface BrowserClosedShadowLookup {
  /** Discovered shadow roots resolved in this isolated world, in document order. */
  readonly roots: readonly ShadowRoot[];
  /** Read-only `WeakMap` mapping each discovered host `Element` to its `ShadowRoot`. */
  readonly hosts: WeakMap<Element, ShadowRoot>;
  /**
   * Read-only `WeakMap` mapping each slotted node (`Element` or `Text`) to its immediate assigned
   * `<slot>` across discovered closed shadow roots (built via non-flattened `slot.assignedNodes()`
   * so nested `<slot>` chains preserve every intermediate slot).
   */
  readonly slots: WeakMap<Node, HTMLSlotElement>;
  /** Returns `el.shadowRoot ?? hosts.get(el) ?? null` (open or closed). */
  shadowRootOf(el: Element | null | undefined): ShadowRoot | null;
  /** Returns `node.assignedSlot ?? slots.get(node) ?? null` (open or closed). */
  assignedSlotOf(node: Node | null | undefined): HTMLSlotElement | null;
  /** Flat-tree composed parent: `assignedSlotOf(node) ?? node.parentNode ?? node.host ?? null`. */
  composedParent(node: Node | null | undefined): Node | null;
  /** True when `target` is `ancestor` or a flat-tree descendant of `ancestor`. */
  isInComposedTree(target: Node | null | undefined, ancestor: Node | null | undefined): boolean;
}

/**
 * @internal Walks a single frame's `DOM.describeNode({ depth: -1, pierce: true })` tree without
 * crossing into `contentDocument` (child iframes belong to separate frames/execution contexts).
 * Always descends into open shadow roots so closed shadow roots nested inside open ones are found.
 */
export function collectShadowRootEntries(
  root: Protocol.DOM.Node | undefined,
  includeOpen = false,
): ClosedShadowRootEntry[] {
  if (!root) return [];
  const entries: ClosedShadowRootEntry[] = [];
  type StackFrame =
    | {
        readonly kind: 'node';
        readonly node: Protocol.DOM.Node;
        readonly parentShadowRoot: Protocol.DOM.BackendNodeId | undefined;
        readonly depth: number;
      }
    | {
        readonly kind: 'shadow';
        readonly hostId: Protocol.DOM.BackendNodeId;
        readonly hostTag: string;
        readonly shadow: Protocol.DOM.Node;
        readonly parentShadowRoot: Protocol.DOM.BackendNodeId | undefined;
        readonly depth: number;
      };
  const stack: StackFrame[] = [{ kind: 'node', node: root, parentShadowRoot: undefined, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'shadow') {
      const { hostId, hostTag, shadow, parentShadowRoot, depth } = frame;
      const type =
        shadow.shadowRootType === 'closed'
          ? 'closed'
          : shadow.shadowRootType === 'open'
            ? 'open'
            : undefined;
      if (type && (type === 'closed' || includeOpen) && hostId > 0 && shadow.backendNodeId > 0) {
        entries.push({
          hostBackendNodeId: hostId,
          shadowRootBackendNodeId: shadow.backendNodeId,
          shadowRootType: type,
          hostTag,
          ...(parentShadowRoot !== undefined
            ? { parentShadowRootBackendNodeId: parentShadowRoot }
            : {}),
          depth,
        });
      }
      const shadowChildren = shadow.children;
      if (shadowChildren?.length) {
        const nextParent = shadow.backendNodeId > 0 ? shadow.backendNodeId : parentShadowRoot;
        for (let i = shadowChildren.length - 1; i >= 0; i--) {
          stack.push({
            kind: 'node',
            node: shadowChildren[i]!,
            parentShadowRoot: nextParent,
            depth: depth + 1,
          });
        }
      }
      continue;
    }
    const { node, parentShadowRoot, depth } = frame;
    const children = node.children;
    if (children?.length) {
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ kind: 'node', node: children[i]!, parentShadowRoot, depth });
      }
    }
    const shadowRoots = node.shadowRoots;
    if (shadowRoots?.length) {
      const hostId = node.backendNodeId;
      const hostTag = (node.localName || node.nodeName || '').toLowerCase();
      for (let i = shadowRoots.length - 1; i >= 0; i--) {
        const shadow = shadowRoots[i]!;
        if (shadow.shadowRootType === 'user-agent') continue;
        stack.push({ kind: 'shadow', hostId, hostTag, shadow, parentShadowRoot, depth });
      }
    }
  }
  return entries;
}

/**
 * @internal Validates a pre-discovered `ClosedShadowDiscovery` or `ClosedShadowRootEntry` array
 * and returns its entries. When `expectedFrameId` is provided and `discovered` carries a
 * `frameId`, throws `TypeError` on a cross-frame mismatch.
 */
export function normalizeDiscoveredShadowRoots(
  discovered: ClosedShadowDiscovery | readonly ClosedShadowRootEntry[],
  expectedFrameId?: string,
): readonly ClosedShadowRootEntry[] {
  let list: readonly ClosedShadowRootEntry[] | undefined;
  let frameId: string | undefined;
  if (Array.isArray(discovered)) {
    list = discovered;
  } else if (
    discovered &&
    typeof discovered === 'object' &&
    'entries' in discovered &&
    Array.isArray(discovered.entries)
  ) {
    const discovery = discovered as ClosedShadowDiscovery;
    list = discovery.entries;
    if (typeof discovery.frameId === 'string' && discovery.frameId) frameId = discovery.frameId;
  }
  if (!list)
    throw new TypeError(
      'discovered must be a ClosedShadowDiscovery or ClosedShadowRootEntry array',
    );
  if (expectedFrameId && frameId && frameId !== expectedFrameId)
    throw new TypeError(
      `discovered.frameId (${frameId}) does not match target frameId (${expectedFrameId})`,
    );
  for (const item of list) {
    if (!item || typeof item !== 'object')
      throw new TypeError('discovered entries must be objects');
    positiveInt(item.shadowRootBackendNodeId, 'shadowRootBackendNodeId');
  }
  return list;
}

/**
 * @internal Browser-side snippet that builds a frozen `BrowserClosedShadowLookup` from resolved
 * `ShadowRoot` arguments starting at `startIndex` of `__nd_a`.
 */
export const BUILD_CLOSED_SHADOW_LOOKUP_BODY = `
const __nd_roots = [];
const __nd_hosts = new WeakMap();
const __nd_slots = new WeakMap();
for (let __nd_i = __nd_start; __nd_i < __nd_a.length; __nd_i++) {
  const __nd_sr = __nd_a[__nd_i];
  if (!__nd_sr || __nd_sr.nodeType !== 11) continue;
  __nd_roots.push(__nd_sr);
  if (__nd_sr.host) __nd_hosts.set(__nd_sr.host, __nd_sr);
  if (typeof __nd_sr.querySelectorAll === 'function') {
    const __nd_slotList = __nd_sr.querySelectorAll('slot');
    for (let __nd_j = 0; __nd_j < __nd_slotList.length; __nd_j++) {
      const __nd_slot = __nd_slotList[__nd_j];
      if (typeof __nd_slot.assignedNodes === 'function') {
        const __nd_assigned = __nd_slot.assignedNodes();
        for (let __nd_k = 0; __nd_k < __nd_assigned.length; __nd_k++) {
          __nd_slots.set(__nd_assigned[__nd_k], __nd_slot);
        }
      }
    }
  }
}
const __nd_shadowRootOf = (el) => (el ? (el.shadowRoot ?? __nd_hosts.get(el) ?? null) : null);
const __nd_assignedSlotOf = (node) => (node ? (node.assignedSlot ?? __nd_slots.get(node) ?? null) : null);
const __nd_composedParent = (node) => {
  if (!node) return null;
  const __nd_slot = __nd_assignedSlotOf(node);
  if (__nd_slot) return __nd_slot;
  const __nd_parent = node.parentNode;
  if (__nd_parent) {
    if (__nd_parent.nodeType === 1) {
      if (__nd_shadowRootOf(__nd_parent)) return null;
      if (
        (__nd_parent.tagName || '').toLowerCase() === 'slot' &&
        typeof __nd_parent.assignedNodes === 'function' &&
        __nd_parent.assignedNodes().length > 0
      )
        return null;
    }
    return __nd_parent;
  }
  return node.host ?? null;
};
const __nd_isInComposedTree = (target, ancestor) => {
  if (!target || !ancestor) return false;
  for (let __nd_n = target; __nd_n; __nd_n = __nd_composedParent(__nd_n)) {
    if (__nd_n === ancestor) return true;
  }
  return false;
};
const __nd_lookup = Object.freeze({
  roots: Object.freeze(__nd_roots),
  hosts: __nd_hosts,
  slots: __nd_slots,
  shadowRootOf: __nd_shadowRootOf,
  assignedSlotOf: __nd_assignedSlotOf,
  composedParent: __nd_composedParent,
  isInComposedTree: __nd_isInComposedTree,
});
`;
