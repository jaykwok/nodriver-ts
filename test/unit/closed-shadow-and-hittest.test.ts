import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import type { Protocol } from 'devtools-protocol';
import {
  createCommandGuard,
  createIsolatedWorld,
  createIsolatedWorldPool,
  discoverClosedShadowRoots,
  Element,
  hitTestPoint,
  inspectScrollContext,
  isFrameGone,
  ProtocolError,
  StaleElementError,
  waitForFrame,
  withClosedShadowRoots,
  withClosedShadowRootsAcrossFrames,
} from '../../src/index.ts';
import { collectShadowRootEntries } from '../../src/dom/closed-shadow.ts';
import { INSPECT_SCROLL_CONTEXT_FN } from '../../src/dom/hit-test.ts';
import { WAIT_FOR_FRAME_FN } from '../../src/page/wait-for-frame.ts';
import { isInComposedTree } from '../../src/dom/predicates.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';

function domNode(
  backendNodeId: number,
  nodeType: number,
  localName: string,
  extra: Partial<Protocol.DOM.Node> = {},
): Protocol.DOM.Node {
  return {
    nodeId: backendNodeId,
    backendNodeId,
    nodeType,
    nodeName: nodeType === 1 ? localName.toUpperCase() : localName,
    localName,
    nodeValue: '',
    ...extra,
  };
}

test('isInComposedTree traverses assignedSlot chains across open and nested slots', () => {
  const shadowBtn: Record<string, unknown> = { parentNode: null };
  const innerSlot: Record<string, unknown> = { parentNode: shadowBtn };
  const outerSlot: Record<string, unknown> = { assignedSlot: innerSlot, parentNode: {} };
  const lightSpan: Record<string, unknown> = { assignedSlot: outerSlot, parentNode: {} };
  const lightText: Record<string, unknown> = { assignedSlot: null, parentNode: lightSpan };
  const unrelated: Record<string, unknown> = { assignedSlot: null, parentNode: {} };

  assert.equal(isInComposedTree(lightText as unknown as Node, shadowBtn as unknown as Node), true);
  assert.equal(isInComposedTree(lightSpan as unknown as Node, shadowBtn as unknown as Node), true);
  assert.equal(isInComposedTree(unrelated as unknown as Node, shadowBtn as unknown as Node), false);
});

test('discoverClosedShadowRoots and withClosedShadowRoots run with zero *.enable, zero DOM.getDocument and zero globalThis writes', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({
    attach: 'none',
    beforeSend: createCommandGuard({
      extraBlocked: ['DOM.enable', 'Page.enable', 'DOM.getDocument'],
    }),
  });
  try {
    const targetId = browser.pageTargets[0]!.targetId;
    const session = await browser.attachSession(targetId);

    const tree = domNode(1, 1, 'html', {
      children: [
        domNode(2, 1, 'body', {
          children: [
            // Closed host with a nested closed shadow root inside it.
            domNode(10, 1, 'x-card', {
              shadowRoots: [
                domNode(11, 11, '#document-fragment', {
                  shadowRootType: 'closed',
                  children: [
                    domNode(12, 1, 'x-inner', {
                      shadowRoots: [
                        domNode(13, 11, '#document-fragment', { shadowRootType: 'closed' }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
            // Open shadow root hosting a nested closed shadow root + a user-agent shadow root.
            domNode(20, 1, 'x-shell', {
              shadowRoots: [
                domNode(21, 11, '#document-fragment', {
                  shadowRootType: 'open',
                  children: [
                    domNode(22, 1, 'x-secret', {
                      shadowRoots: [
                        domNode(23, 11, '#document-fragment', { shadowRootType: 'closed' }),
                      ],
                    }),
                    domNode(24, 1, 'input', {
                      shadowRoots: [
                        domNode(25, 11, '#document-fragment', { shadowRootType: 'user-agent' }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
            // Same-process iframe contentDocument must be skipped so discovery stays frame-scoped.
            domNode(30, 1, 'iframe', {
              contentDocument: domNode(31, 9, '#document', {
                children: [
                  domNode(32, 1, 'x-child-frame-closed', {
                    shadowRoots: [
                      domNode(33, 11, '#document-fragment', { shadowRootType: 'closed' }),
                    ],
                  }),
                ],
              }),
            }),
          ],
        }),
      ],
    });

    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 42 }));
    chrome.handle('DOM.describeNode', (params) => {
      assert.equal(params?.depth, -1);
      assert.equal(params?.pierce, true);
      return { node: tree };
    });
    chrome.handle('DOM.resolveNode', (params) => {
      if (params?.backendNodeId === 13)
        throw new ProtocolError('DOM.resolveNode', -32000, 'No node with given id found');
      return { object: { type: 'object', objectId: `sr-${params?.backendNodeId}` } };
    });
    chrome.handle('Runtime.releaseObjectGroup', () => {});

    const receivedArgs: Array<Array<Protocol.Runtime.CallArgument>> = [];
    chrome.handle('Runtime.callFunctionOn', (params) => {
      if (params?.functionDeclaration.includes('document.documentElement||document')) {
        return { result: { type: 'object', objectId: 'doc-el' } };
      }
      receivedArgs.push(params?.arguments ?? []);
      // Verify the wrapper builds lookup and invokes fn without writing to globalThis.
      assert.ok(!params?.functionDeclaration.includes('globalThis['));
      assert.ok(params?.functionDeclaration.includes('new WeakMap()'));
      assert.ok(params?.functionDeclaration.includes('assignedNodes()'));
      return {
        result: { type: 'object', value: { resolvedCount: (params?.arguments?.length ?? 1) - 1 } },
      };
    });

    const world = createIsolatedWorld(session, {
      scope: 'target',
      verification: 'none',
      worldName: 'closed-shadow-test',
    });

    // 1) discoverClosedShadowRoots (closed only): finds 11, 13 (nested), 23 (inside open); skips 21 (open), 25 (UA), 33 (iframe).
    const discovery = await discoverClosedShadowRoots(world);
    assert.equal(discovery.frameId, targetId);
    assert.deepEqual(
      discovery.entries.map((e) => [
        e.hostBackendNodeId,
        e.shadowRootBackendNodeId,
        e.shadowRootType,
        e.hostTag,
        e.parentShadowRootBackendNodeId,
        e.depth,
      ]),
      [
        [10, 11, 'closed', 'x-card', undefined, 0],
        [12, 13, 'closed', 'x-inner', 11, 1],
        [22, 23, 'closed', 'x-secret', 21, 1],
      ],
    );

    // 2) includeOpen: true also includes open shadow root 21, still skips UA 25 and iframe 33.
    const withOpen = await world.discoverClosedShadowRoots({ includeOpen: true });
    assert.deepEqual(
      withOpen.entries.map((e) => [e.shadowRootBackendNodeId, e.shadowRootType]),
      [
        [11, 'closed'],
        [13, 'closed'],
        [21, 'open'],
        [23, 'closed'],
      ],
    );

    // 3) withClosedShadowRoots reusing `{ discovered }` skips redundant DOM.describeNode,
    // tolerates a missing shadow root (13) gracefully, and passes the 2 resolved handles.
    const describesBefore = chrome.commands.filter((c) => c.method === 'DOM.describeNode').length;
    const out = await withClosedShadowRoots(
      world,
      (shadow, label) => ({ label, count: shadow.roots.length }),
      'reuse-check',
      { discovered: discovery },
    );
    assert.equal(
      chrome.commands.filter((c) => c.method === 'DOM.describeNode').length,
      describesBefore,
    );
    assert.deepEqual(out, { resolvedCount: 2 });
    assert.deepEqual(receivedArgs.at(-1), [
      { value: 'reuse-check' },
      { objectId: 'sr-11' },
      { objectId: 'sr-23' },
    ]);

    // 4) Zero per-node Runtime.releaseObject; O(1) Runtime.releaseObjectGroup cleanup.
    await session.drain();
    assert.equal(chrome.commands.filter((c) => c.method === 'Runtime.releaseObject').length, 0);
    assert.ok(chrome.commands.filter((c) => c.method === 'Runtime.releaseObjectGroup').length >= 3);
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('withClosedShadowRoots retries on pre-call context loss but never replays after post-call context loss', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({ attach: 'none' });
  try {
    const session = await browser.attachSession(browser.pageTargets[0]!.targetId);
    let nextCtx = 10;
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: ++nextCtx }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});

    let callCount = 0;
    chrome.handle('Runtime.callFunctionOn', (params) => {
      if (params?.functionDeclaration.includes('document.documentElement||document')) {
        return { result: { type: 'object', objectId: 'doc-el' } };
      }
      callCount++;
      if (callCount === 1)
        throw new ProtocolError(
          'Runtime.callFunctionOn',
          -32000,
          'Cannot find context with specified id',
        );
      if (callCount === 2) return { result: { type: 'string', value: 'recovered' } };
      throw new ProtocolError('Runtime.callFunctionOn', -32000, 'Execution context was destroyed.');
    });
    chrome.handle('DOM.describeNode', () => ({ node: domNode(1, 1, 'html') }));

    const world = createIsolatedWorld(session, { verification: 'none' });
    assert.equal(await world.withClosedShadowRoots(() => 'ok'), 'recovered');
    assert.equal(callCount, 2);

    // Post-call "Execution context was destroyed" must NOT replay callback.
    await assert.rejects(
      world.withClosedShadowRoots(() => 'side-effect'),
      /Execution context was destroyed/,
    );
    assert.equal(callCount, 3);
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('hitTestPoint converts visualViewport + scale, flags opaqueHost/wheelMutable, and resolves scroll context in hit frame', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({
    attach: 'none',
    beforeSend: createCommandGuard({ extraBlocked: ['DOM.enable', 'Page.enable'] }),
  });
  try {
    const mainFrameId = browser.pageTargets[0]!.targetId;
    const childFrameId = 'child-frame-7';
    const session = await browser.attachSession(mainFrameId);

    const locations: Array<{ x: number; y: number }> = [];
    chrome.handle(
      'Page.getLayoutMetrics',
      () =>
        ({
          cssLayoutViewport: { pageX: 100, pageY: 200, clientWidth: 800, clientHeight: 600 },
          cssVisualViewport: {
            pageX: 140,
            pageY: 260,
            offsetX: 40,
            offsetY: 60,
            scale: 2,
            clientWidth: 400,
            clientHeight: 300,
          },
        }) as Protocol.Page.GetLayoutMetricsResponse,
    );

    let nextHit: Protocol.DOM.GetNodeForLocationResponse = {
      backendNodeId: 501,
      frameId: mainFrameId,
    };
    let nextNode: Protocol.DOM.Node = domNode(501, 1, 'input', {
      attributes: ['TYPE', 'Number', 'id', 'qty'],
    });
    chrome.handle('DOM.getNodeForLocation', (params) => {
      locations.push({ x: params!.x, y: params!.y });
      return nextHit;
    });
    chrome.handle('DOM.describeNode', () => ({ node: nextNode }));

    // 1) Visual viewport offset + scale=2: (100, 80) -> page (140 + 100/2 = 190, 260 + 80/2 = 300).
    const numHit = await hitTestPoint(session, 100, 80);
    assert.ok(numHit);
    assert.equal(numHit.pageX, 190);
    assert.equal(numHit.pageY, 300);
    assert.deepEqual(locations.at(-1), { x: 190, y: 300 });
    assert.equal(numHit.tag, 'input');
    assert.equal(numHit.attributes?.type, 'Number');
    assert.equal(numHit.opaqueHost, false);
    assert.equal(numHit.wheelMutable, true);

    // 2) Opaque frame hosts: iframe, frame, fencedframe, object, embed, portal.
    for (const hostTag of ['iframe', 'frame', 'fencedframe', 'object', 'embed', 'portal']) {
      nextHit = { backendNodeId: 600, frameId: mainFrameId };
      nextNode = domNode(600, 1, hostTag, { attributes: ['src', 'https://cross.example'] });
      const hit = await hitTestPoint(session, 10, 10, { coordinateSpace: 'page' });
      assert.equal(hit?.opaqueHost, true, `expected opaqueHost for <${hostTag}>`);
      assert.equal(hit?.wheelMutable, false);
    }

    // 3) Cross-frame hit + includeScrollContext resolves in hit.frameId's own world via worldPool.
    const worldFrames: string[] = [];
    chrome.handle('Page.createIsolatedWorld', (params) => {
      worldFrames.push(params!.frameId);
      return { executionContextId: params!.frameId === childFrameId ? 99 : 11 };
    });
    const resolvedContexts: number[] = [];
    chrome.handle('DOM.resolveNode', (params) => {
      resolvedContexts.push(params!.executionContextId!);
      return { object: { type: 'object', objectId: `node-${params!.backendNodeId}` } };
    });
    chrome.handle('Runtime.releaseObjectGroup', () => {});
    chrome.handle('Runtime.callFunctionOn', () => ({
      result: {
        type: 'object',
        value: {
          tag: 'div',
          wheelMutable: false,
          elementRect: { x: 10, y: 20, width: 100, height: 40 },
          scrollContainer: {
            isDocument: false,
            tag: 'section',
            id: 'scroller',
            overflowX: 'hidden',
            overflowY: 'auto',
            scrollLeft: 0,
            scrollTop: 50,
            scrollWidth: 300,
            scrollHeight: 900,
            clientWidth: 300,
            clientHeight: 200,
            canScrollX: false,
            canScrollY: true,
            rect: { x: 0, y: 0, width: 300, height: 200 },
          },
          viewportClip: { x: 60, y: 70, width: 100, height: 40 },
          containerViewportClip: { x: 50, y: 50, width: 300, height: 200 },
          inViewport: true,
          reachedTopViewport: true,
        },
      },
    }));

    const pool = createIsolatedWorldPool(session, { verification: 'none' });
    nextHit = { backendNodeId: 777, frameId: childFrameId };
    nextNode = domNode(777, 1, 'div');
    const childHit = await hitTestPoint(session, 65, 75, {
      coordinateSpace: 'page',
      worldPool: pool,
      includeScrollContext: true,
    });
    assert.equal(childHit?.frameId, childFrameId);
    assert.deepEqual(worldFrames, [childFrameId]);
    assert.deepEqual(resolvedContexts, [99]);
    assert.equal(childHit?.scrollContext?.scrollContainer.id, 'scroller');
    assert.equal(childHit?.scrollContext?.reachedTopViewport, true);

    // 4) Standalone inspectScrollContext rejects missing nodes with StaleElementError.
    chrome.replyOnce('DOM.resolveNode', () => {
      throw new ProtocolError('DOM.resolveNode', -32000, 'No node found');
    });
    await assert.rejects(
      inspectScrollContext(
        session,
        { backendNodeId: 999, frameId: mainFrameId },
        { worldPool: pool },
      ),
      (err: unknown) => err instanceof StaleElementError && err.reason === 'node-detached',
    );

    // 5) describe: false skips DOM.describeNode; No node found returns undefined.
    const describesBefore = chrome.commands.filter((c) => c.method === 'DOM.describeNode').length;
    const rawHit = await hitTestPoint(session, 15, 25, {
      coordinateSpace: 'page',
      describe: false,
    });
    assert.equal(rawHit?.backendNodeId, 777);
    assert.equal(rawHit?.opaqueHost, false);
    assert.equal(rawHit?.tag, undefined);
    assert.equal(
      chrome.commands.filter((c) => c.method === 'DOM.describeNode').length,
      describesBefore,
    );

    chrome.replyOnce('DOM.getNodeForLocation', () => {
      throw new ProtocolError('DOM.getNodeForLocation', -32000, 'No node found at given location');
    });
    assert.equal(await hitTestPoint(session, 15, 25, { coordinateSpace: 'page' }), undefined);

    // 6) inspectScrollContext / hitTestPoint reuse `discovered` without re-scanning DOM.describeNode(depth=-1),
    // while cross-frame hits skip a `ClosedShadowDiscovery` belonging to a different frame.
    const mainDiscovered = {
      frameId: mainFrameId,
      entries: [
        {
          hostBackendNodeId: 10,
          shadowRootBackendNodeId: 88,
          shadowRootType: 'closed' as const,
          hostTag: 'x-host',
          depth: 0,
        },
      ],
    };
    const deepDescribes = () =>
      chrome.commands.filter(
        (c) =>
          c.method === 'DOM.describeNode' &&
          (c.params as Protocol.DOM.DescribeNodeRequest | undefined)?.depth === -1,
      ).length;
    const callArgs: Array<Array<Protocol.Runtime.CallArgument>> = [];
    let inspectFnSource = '';
    chrome.handle('Runtime.callFunctionOn', (params) => {
      const code = params?.functionDeclaration ?? '';
      if (code.includes('document.documentElement||document'))
        return { result: { type: 'object', objectId: 'doc-el' } };
      inspectFnSource = code;
      callArgs.push(params?.arguments ?? []);
      return {
        result: {
          type: 'object',
          value: {
            tag: 'textarea',
            wheelMutable: false,
            elementRect: { x: 10, y: 10, width: 200, height: 100 },
            scrollContainer: {
              isDocument: false,
              tag: 'textarea',
              overflowX: 'hidden',
              overflowY: 'auto',
              scrollLeft: 0,
              scrollTop: 0,
              scrollWidth: 200,
              scrollHeight: 500,
              clientWidth: 200,
              clientHeight: 100,
              canScrollX: false,
              canScrollY: true,
              rect: { x: 10, y: 10, width: 200, height: 100 },
            },
            viewportClip: { x: 10, y: 10, width: 200, height: 100 },
            containerViewportClip: { x: 10, y: 10, width: 200, height: 100 },
            inViewport: true,
            reachedTopViewport: true,
          },
        },
      };
    });
    const deepBefore = deepDescribes();
    nextHit = { backendNodeId: 555, frameId: mainFrameId };
    nextNode = domNode(555, 1, 'textarea');
    await hitTestPoint(session, 20, 20, {
      coordinateSpace: 'page',
      worldPool: pool,
      includeScrollContext: true,
      includeClosedShadow: true,
      discovered: mainDiscovered,
    });
    assert.equal(deepDescribes(), deepBefore, 'reused discovered without depth=-1 describeNode');
    assert.deepEqual(callArgs.at(-1), [
      { objectId: 'node-555' },
      { value: true },
      { value: true },
      { objectId: 'node-88' },
    ]);

    // Verify the inspected browser function supports includeSelf and clips strictly from ancestors.
    assert.ok(inspectFnSource.includes('const __nd_includeSelf = __nd_a[1] !== false;'));
    assert.ok(inspectFnSource.includes('const clipByAncestors = (rect, startNode, ownerWin) =>'));

    // Cross-frame hit ignores mainFrameId's `discovered` and scans childFrameId itself.
    chrome.handle('DOM.describeNode', (params) => {
      if (params?.depth === -1) return { node: domNode(1, 1, 'html') };
      return { node: domNode(778, 1, 'div') };
    });
    nextHit = { backendNodeId: 778, frameId: childFrameId };
    await hitTestPoint(session, 20, 20, {
      coordinateSpace: 'page',
      worldPool: pool,
      includeScrollContext: true,
      includeClosedShadow: true,
      discovered: mainDiscovered,
    });
    assert.equal(
      deepDescribes(),
      deepBefore + 1,
      'cross-frame hit discovered child frame instead of reusing main frame shadow roots',
    );
    assert.deepEqual(callArgs.at(-1), [{ objectId: 'node-778' }, { value: true }, { value: true }]);

    // Bare ClosedShadowRootEntry[] without a matching `options.world` must NOT be forwarded
    // across frames (it carries no frameId); child frame must re-discover its own closed roots.
    const deepBeforeBare = deepDescribes();
    nextHit = { backendNodeId: 779, frameId: childFrameId };
    await hitTestPoint(session, 20, 20, {
      coordinateSpace: 'page',
      worldPool: pool,
      includeScrollContext: true,
      includeClosedShadow: true,
      discovered: mainDiscovered.entries,
    });
    assert.equal(
      deepDescribes(),
      deepBeforeBare + 1,
      'bare entries array without matching world.frameId must not skip child-frame discovery',
    );
    assert.deepEqual(callArgs.at(-1), [{ objectId: 'node-779' }, { value: true }, { value: true }]);

    // Bare ClosedShadowRootEntry[] WITH `options.world` whose frameId matches hit.frameId IS reused.
    const mainWorld = createIsolatedWorld(session, { frameId: mainFrameId, verification: 'none' });
    const deepBeforeWorldMatched = deepDescribes();
    nextHit = { backendNodeId: 556, frameId: mainFrameId };
    await hitTestPoint(session, 20, 20, {
      coordinateSpace: 'page',
      world: mainWorld,
      includeScrollContext: true,
      includeClosedShadow: true,
      discovered: mainDiscovered.entries,
    });
    assert.equal(
      deepDescribes(),
      deepBeforeWorldMatched,
      'bare entries array is reused when options.world.frameId matches hit.frameId',
    );
    assert.deepEqual(callArgs.at(-1), [
      { objectId: 'node-556' },
      { value: true },
      { value: true },
      { objectId: 'node-88' },
    ]);

    // Bare ClosedShadowRootEntry[] with mismatched options.world.frameId falls back to hit frame discovery.
    nextHit = { backendNodeId: 780, frameId: childFrameId };
    await hitTestPoint(session, 20, 20, {
      coordinateSpace: 'page',
      world: mainWorld,
      includeScrollContext: true,
      includeClosedShadow: true,
      discovered: mainDiscovered.entries,
    });
    assert.equal(
      deepDescribes(),
      deepBeforeWorldMatched + 1,
      'bare entries array with mismatched world.frameId triggers child-frame discovery',
    );
    assert.deepEqual(callArgs.at(-1), [{ objectId: 'node-780' }, { value: true }, { value: true }]);

    // Direct inspectScrollContext rejects mismatched discovered.frameId eagerly.
    await assert.rejects(
      inspectScrollContext(
        session,
        { backendNodeId: 778, frameId: childFrameId },
        { worldPool: pool, discovered: mainDiscovered },
      ),
      TypeError,
    );
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('Element.wheelIntoView moves off unsafe wheel targets (<input type="number"> / opaque iframe / wrong scroller) or falls back to DOM.scrollIntoViewIfNeeded', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({ timeout: 2000 });
  try {
    const tab = browser.tabs[0]!;
    tab.setInputPolicy({
      mode: 'human',
      scrollSteps: [1, 1],
      moveSteps: [1, 1],
      moveDuration: [0, 0],
      pause: [0, 0],
    });
    const frameId = tab.mainFrame.id;
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});
    chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
    chrome.handle(
      'Page.getLayoutMetrics',
      () =>
        ({
          cssVisualViewport: { clientWidth: 400, clientHeight: 300, pageX: 0, pageY: 0, scale: 1 },
          cssLayoutViewport: { clientWidth: 400, clientHeight: 300, pageX: 0, pageY: 0 },
        }) as Protocol.Page.GetLayoutMetricsResponse,
    );

    const mouseEvents: Protocol.Input.DispatchMouseEventRequest[] = [];
    chrome.handle('Input.dispatchMouseEvent', (params) => {
      mouseEvents.push(params!);
    });

    // Scenario A: pointer starts at (50, 50) over <input type="number">; center (200, 150) is safe <div>.
    chrome.handle('DOM.getNodeForLocation', (params) => ({
      backendNodeId: params!.x < 100 ? 10 : 20,
      frameId,
    }));
    chrome.handle('DOM.describeNode', (params) => ({
      node:
        params?.backendNodeId === 10
          ? domNode(10, 1, 'input', { attributes: ['type', 'number'] })
          : domNode(20, 1, 'div'),
    }));
    chrome.handle('DOM.resolveNode', (params) => ({
      object: { type: 'object', objectId: `obj-${params!.backendNodeId}` },
    }));
    chrome.handle('Runtime.callFunctionOn', (params) => {
      const code = params?.functionDeclaration ?? '';
      if (code.includes('w: innerWidth')) {
        return {
          result: {
            type: 'object',
            value: {
              x: 200,
              y: 900,
              w: 400,
              h: 300,
              hasBox: true,
              scrollArea: { x: 0, y: 0, w: 400, h: 300 },
            },
          },
        };
      }
      if (code.includes('targetScroller')) {
        // Only node 20 belongs to the same scroll container.
        const hitObj = params?.arguments?.[0]?.objectId;
        return { result: { type: 'boolean', value: hitObj === 'obj-20' } };
      }
      return { result: { type: 'boolean', value: true } };
    });

    await tab.mouse.move(50, 50);
    mouseEvents.length = 0;
    const element = new Element(tab.mainFrame, 1, tab.mainFrame.generation, tab.session);
    await element.scrollIntoView({ timeout: 2000 });

    const wheelsA = mouseEvents.filter((e) => e.type === 'mouseWheel');
    assert.equal(wheelsA.length, 1);
    assert.equal(
      wheelsA[0]!.x,
      200,
      'moved off <input type="number"> to safe anchor before wheeling',
    );
    assert.equal(wheelsA[0]!.y, 150);

    // Scenario B: every probe hits an opaque iframe -> 0 mouseWheel events, falls back straight to DOM.scrollIntoViewIfNeeded.
    chrome.handle('DOM.getNodeForLocation', () => ({ backendNodeId: 30, frameId }));
    chrome.handle('DOM.describeNode', () => ({ node: domNode(30, 1, 'iframe') }));
    mouseEvents.length = 0;
    const domScrollsBefore = chrome.commands.filter(
      (c) => c.method === 'DOM.scrollIntoViewIfNeeded',
    ).length;
    await element.scrollIntoView({ timeout: 2000 });
    assert.equal(mouseEvents.filter((e) => e.type === 'mouseWheel').length, 0);
    assert.equal(
      chrome.commands.filter((c) => c.method === 'DOM.scrollIntoViewIfNeeded').length,
      domScrollsBefore + 1,
    );
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('Element.unobscuredInSession uses cssVisualViewport offset and closed-shadow slot fallback with zero DOM.getDocument', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({ timeout: 2000 });
  try {
    const tab = browser.tabs[0]!;
    const frameId = tab.mainFrame.id;
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 5 }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});
    chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
    chrome.handle('DOM.getContentQuads', () => ({ quads: [[10, 10, 50, 10, 50, 50, 10, 50]] }));
    chrome.handle('Input.dispatchMouseEvent', () => {});
    chrome.handle(
      'Page.getLayoutMetrics',
      () =>
        ({
          cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
          cssVisualViewport: {
            pageX: 50,
            pageY: 75,
            offsetX: 50,
            offsetY: 75,
            scale: 1,
            clientWidth: 400,
            clientHeight: 300,
          },
        }) as Protocol.Page.GetLayoutMetricsResponse,
    );

    const hitLocations: Array<{ x: number; y: number }> = [];
    chrome.handle('DOM.getNodeForLocation', (params) => {
      hitLocations.push({ x: params!.x, y: params!.y });
      return { backendNodeId: 200, frameId };
    });
    chrome.handle('DOM.resolveNode', (params) => ({
      object: { type: 'object', objectId: `obj-${params!.backendNodeId}` },
    }));
    chrome.handle('DOM.describeNode', () => ({
      node: domNode(1, 1, 'html', {
        children: [
          domNode(10, 1, 'x-closed-btn', {
            shadowRoots: [domNode(11, 11, '#document-fragment', { shadowRootType: 'closed' })],
          }),
        ],
      }),
    }));

    let sawClosedFallbackCount = 0;
    let sawLocalPointClosedCheck = false;
    chrome.handle('Runtime.callFunctionOn', (params) => {
      const code = params?.functionDeclaration ?? '';
      if (code.includes('valid:'))
        return {
          result: {
            type: 'object',
            value: { valid: true, closedShadowHitCheck: true, hitX: 30, hitY: 30, u: 0.5, v: 0.5 },
          },
        };
      if (code.includes('elementFromPoint(x,y)')) {
        sawLocalPointClosedCheck = true;
        return { result: { type: 'object', objectId: 'obj-200' } };
      }
      if (code.includes('return "closed-shadow"')) {
        // Fast path couldn't walk closed assignedSlot -> signals fallback.
        return { result: { type: 'string', value: 'closed-shadow' } };
      }
      if (code.includes('document.documentElement||document')) {
        return { result: { type: 'object', objectId: 'doc-el' } };
      }
      if (code.includes('__nd_lookup.isInComposedTree(__nd_hit,this)')) {
        sawClosedFallbackCount++;
        assert.deepEqual(params?.arguments, [{ objectId: 'obj-200' }, { objectId: 'obj-11' }]);
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'boolean', value: true } };
    });

    const element = new Element(tab.mainFrame, 100, tab.mainFrame.generation, tab.session);
    await element.hover({ timeout: 2000 });

    assert.equal(sawLocalPointClosedCheck, true, 'localPoint closed shadow hit check executed');
    assert.ok(
      sawClosedFallbackCount >= 2,
      `expected closed shadow fallback in both localPoint and unobscuredInSession (got ${sawClosedFallbackCount})`,
    );
    // Quad center (30, 30) + visual viewport offset (50, 75) = (80, 105).
    assert.deepEqual(hitLocations[0], { x: 80, y: 105 });
    assert.equal(chrome.commands.filter((c) => c.method === 'DOM.getDocument').length, 0);
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('collectShadowRootEntries traverses arbitrarily deep DOM trees iteratively in pre-order without stack overflow', () => {
  // Build a 15,000-deep DOM chain (far beyond V8 call stack limits for recursion) with a closed
  // shadow root at the top, an open shadow root mid-way containing a closed shadow root, and a
  // closed shadow root at the bottom.
  let leaf = domNode(20_000, 1, 'x-leaf', {
    shadowRoots: [domNode(20_001, 11, '#document-fragment', { shadowRootType: 'closed' })],
  });
  for (let i = 15_000; i >= 1; i--) {
    const extra: Partial<Protocol.DOM.Node> = { children: [leaf] };
    if (i === 7_500) {
      extra.shadowRoots = [
        domNode(30_000, 11, '#document-fragment', {
          shadowRootType: 'open',
          children: [
            domNode(30_001, 1, 'x-mid-secret', {
              shadowRoots: [
                domNode(30_002, 11, '#document-fragment', { shadowRootType: 'closed' }),
              ],
            }),
          ],
        }),
      ];
    }
    leaf = domNode(i, 1, 'div', extra);
  }
  const root = domNode(99_000, 1, 'x-root', {
    shadowRoots: [
      domNode(99_001, 11, '#document-fragment', { shadowRootType: 'closed' }),
      domNode(99_002, 11, '#document-fragment', { shadowRootType: 'user-agent' }),
    ],
    children: [leaf],
  });

  const closedOnly = collectShadowRootEntries(root, false);
  assert.deepEqual(
    closedOnly.map((e) => [
      e.hostBackendNodeId,
      e.shadowRootBackendNodeId,
      e.shadowRootType,
      e.parentShadowRootBackendNodeId,
      e.depth,
    ]),
    [
      [99_000, 99_001, 'closed', undefined, 0],
      [30_001, 30_002, 'closed', 30_000, 1],
      [20_000, 20_001, 'closed', undefined, 0],
    ],
  );
  const withOpen = collectShadowRootEntries(root, true);
  assert.deepEqual(
    withOpen.map((e) => e.shadowRootBackendNodeId),
    [99_001, 30_000, 30_002, 20_001],
  );
});

test('INSPECT_SCROLL_CONTEXT_FN handles includeSelf, parent-frame overflow ancestors, parent closed slots, and fixed positioning', () => {
  interface FakeStyle {
    overflow?: string;
    overflowX?: string;
    overflowY?: string;
    position?: string;
    transform?: string;
    borderLeftWidth?: string;
    borderTopWidth?: string;
    borderRightWidth?: string;
    borderBottomWidth?: string;
    paddingLeft?: string;
    paddingTop?: string;
  }
  interface FakeEl {
    nodeType: number;
    tagName: string;
    id?: string;
    isConnected: boolean;
    ownerDocument?: FakeDoc;
    parentNode: FakeEl | FakeShadow | null;
    parentElement?: FakeEl | null;
    assignedSlot?: FakeEl | null;
    scrollLeft: number;
    scrollTop: number;
    scrollWidth: number;
    scrollHeight: number;
    clientLeft: number;
    clientTop: number;
    clientWidth: number;
    clientHeight: number;
    _rect: { left: number; top: number; width: number; height: number };
    _style: FakeStyle;
    _attrs?: Record<string, string>;
    _assignedNodes?: FakeEl[];
    getBoundingClientRect(): {
      left: number;
      top: number;
      right: number;
      bottom: number;
      width: number;
      height: number;
    };
    getAttribute(name: string): string | null;
    assignedNodes?(): FakeEl[];
  }
  interface FakeShadow {
    nodeType: 11;
    host: FakeEl;
    _slots: FakeEl[];
    querySelectorAll(sel: string): FakeEl[];
  }
  interface FakeDoc {
    documentElement: FakeEl;
    body: FakeEl;
    scrollingElement: FakeEl;
  }
  interface FakeWin {
    innerWidth: number;
    innerHeight: number;
    document: FakeDoc;
    top: FakeWin;
    parent: FakeWin;
    frameElement: FakeEl | null;
    getComputedStyle(el: FakeEl): FakeStyle;
  }

  function makeEl(
    tagName: string,
    opts: Partial<{
      id: string;
      parent: FakeEl | FakeShadow | null;
      doc: FakeDoc;
      rect: { left: number; top: number; width: number; height: number };
      style: FakeStyle;
      scrollWidth: number;
      scrollHeight: number;
      clientWidth: number;
      clientHeight: number;
      scrollTop: number;
      attrs: Record<string, string>;
      assignedNodes: FakeEl[];
    }> = {},
  ): FakeEl {
    const rect = opts.rect ?? { left: 0, top: 0, width: 100, height: 100 };
    const el: FakeEl = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: opts.id,
      isConnected: true,
      ownerDocument: opts.doc,
      parentNode: opts.parent ?? null,
      parentElement: opts.parent && opts.parent.nodeType === 1 ? (opts.parent as FakeEl) : null,
      assignedSlot: null,
      scrollLeft: 0,
      scrollTop: opts.scrollTop ?? 0,
      scrollWidth: opts.scrollWidth ?? rect.width,
      scrollHeight: opts.scrollHeight ?? rect.height,
      clientLeft: 0,
      clientTop: 0,
      clientWidth: opts.clientWidth ?? rect.width,
      clientHeight: opts.clientHeight ?? rect.height,
      _rect: rect,
      _style: opts.style ?? { overflow: 'visible', position: 'static', transform: 'none' },
      _attrs: opts.attrs,
      _assignedNodes: opts.assignedNodes,
      getBoundingClientRect() {
        return {
          ...this._rect,
          right: this._rect.left + this._rect.width,
          bottom: this._rect.top + this._rect.height,
        };
      },
      getAttribute(name: string) {
        return this._attrs?.[name] ?? null;
      },
      ...(opts.assignedNodes
        ? {
            assignedNodes() {
              return this._assignedNodes ?? [];
            },
          }
        : {}),
    };
    return el;
  }

  function runInspect(win: FakeWin, ...args: unknown[]) {
    const sandbox = {
      window: win,
      document: win.document,
      innerWidth: win.innerWidth,
      innerHeight: win.innerHeight,
      getComputedStyle: (el: FakeEl) => win.getComputedStyle(el),
      WeakMap,
      Object,
      Math,
      JSON,
      String,
      parseFloat,
      Boolean,
    };
    const fn = vm.runInNewContext(`(${INSPECT_SCROLL_CONTEXT_FN})`, sandbox) as (
      ...a: unknown[]
    ) => { data: string; container: FakeEl | null; ancestorDocs: FakeEl[] | null } | null;
    const raw = fn(...args);
    assert.ok(raw);
    return {
      payload: JSON.parse(raw.data) as {
        containerIsTarget: boolean;
        scrollContainer: { isDocument: boolean; tag: string; id?: string };
        viewportClip: { x: number; y: number; width: number; height: number };
        containerViewportClip: { x: number; y: number; width: number; height: number };
        inViewport: boolean;
        reachedTopViewport: boolean;
      },
      container: raw.container,
      ancestorDocs: raw.ancestorDocs,
    };
  }

  // 1) Scrollable <textarea> inside scrollable #outer-panel: includeSelf true vs false.
  const html = makeEl('html', {
    rect: { left: 0, top: -500, width: 800, height: 2000 },
    style: { overflowX: 'hidden', overflowY: 'auto', position: 'static' },
    clientWidth: 800,
    clientHeight: 600,
    scrollHeight: 2000,
  });
  const body = makeEl('body', {
    parent: html,
    rect: { left: 0, top: -500, width: 800, height: 2000 },
  });
  const doc: FakeDoc = { documentElement: html, body, scrollingElement: html };
  html.ownerDocument = doc;
  body.ownerDocument = doc;
  const outerPanel = makeEl('div', {
    id: 'outer-panel',
    parent: body,
    doc,
    rect: { left: 20, top: 20, width: 300, height: 200 },
    style: { overflowY: 'auto', overflowX: 'hidden', position: 'static' },
    scrollHeight: 900,
    clientHeight: 200,
  });
  const textarea = makeEl('textarea', {
    id: 'notes',
    parent: outerPanel,
    doc,
    rect: { left: 30, top: 40, width: 200, height: 100 },
    style: { overflowY: 'auto', overflowX: 'hidden', position: 'static' },
    scrollHeight: 500,
    clientHeight: 100,
  });
  const mainWin: FakeWin = {
    innerWidth: 800,
    innerHeight: 600,
    document: doc,
    top: null as unknown as FakeWin,
    parent: null as unknown as FakeWin,
    frameElement: null,
    getComputedStyle: (el) => el._style,
  };
  mainWin.top = mainWin;
  mainWin.parent = mainWin;

  // includeSelf = true -> textarea itself, containerIsTarget = true, container handle omitted (null).
  const selfRes = runInspect(mainWin, textarea, true, false);
  assert.equal(selfRes.payload.scrollContainer.id, 'notes');
  assert.equal(selfRes.payload.containerIsTarget, true);
  assert.equal(selfRes.container, null);
  // <html> with overflowY:auto & top:-500 must NOT falsely clip textarea!
  assert.equal(selfRes.payload.inViewport, true);
  assert.deepEqual(selfRes.payload.viewportClip, { x: 30, y: 40, width: 200, height: 100 });

  // includeSelf = false -> #outer-panel, containerIsTarget = false, container handle === outerPanel.
  const outerRes = runInspect(mainWin, textarea, false, false);
  assert.equal(outerRes.payload.scrollContainer.id, 'outer-panel');
  assert.equal(outerRes.payload.containerIsTarget, false);
  assert.equal(outerRes.container, outerPanel);

  // 2) Same-origin <iframe> clipped by parent overflow:hidden container AND parent closed <slot>.
  const topHtml = makeEl('html', {
    rect: { left: 0, top: 0, width: 800, height: 600 },
    style: { overflow: 'visible', position: 'static' },
  });
  const topBody = makeEl('body', { parent: topHtml });
  const topDoc: FakeDoc = { documentElement: topHtml, body: topBody, scrollingElement: topHtml };
  topHtml.ownerDocument = topDoc;
  topBody.ownerDocument = topDoc;

  const closedHost = makeEl('x-frame-shell', {
    parent: topBody,
    doc: topDoc,
    rect: { left: 20, top: 20, width: 300, height: 240 },
  });
  const closedSr: FakeShadow = {
    nodeType: 11,
    host: closedHost,
    _slots: [],
    querySelectorAll(sel: string) {
      return sel === 'slot' ? this._slots : [];
    },
  };
  const parentClipBox = makeEl('div', {
    id: 'parent-clip',
    parent: closedSr,
    doc: topDoc,
    rect: { left: 20, top: 20, width: 300, height: 240 },
    style: { overflow: 'hidden', position: 'static' },
    clientWidth: 300,
    clientHeight: 240,
  });
  const iframeEl = makeEl('iframe', {
    id: 'inner-frame',
    parent: closedHost,
    doc: topDoc,
    rect: { left: 20, top: 20, width: 300, height: 400 },
    style: { borderLeftWidth: '0', borderTopWidth: '0', paddingLeft: '0', paddingTop: '0' },
  });
  const closedSlot = makeEl('slot', {
    parent: parentClipBox,
    doc: topDoc,
    assignedNodes: [iframeEl],
  });
  closedSr._slots.push(closedSlot);

  const topWin: FakeWin = {
    innerWidth: 800,
    innerHeight: 600,
    document: topDoc,
    top: null as unknown as FakeWin,
    parent: null as unknown as FakeWin,
    frameElement: null,
    getComputedStyle: (el) => el._style,
  };
  topWin.top = topWin;
  topWin.parent = topWin;

  const childHtml = makeEl('html', {
    rect: { left: 0, top: 0, width: 300, height: 400 },
    style: { overflow: 'visible', position: 'static' },
    scrollHeight: 900,
  });
  const childBody = makeEl('body', { parent: childHtml });
  const childDoc: FakeDoc = {
    documentElement: childHtml,
    body: childBody,
    scrollingElement: childHtml,
  };
  childHtml.ownerDocument = childDoc;
  childBody.ownerDocument = childDoc;
  // Target is at y=260..300 in child frame -> y=280..320 in topWin -> OUTSIDE #parent-clip (y=20..260)!
  const childTarget = makeEl('button', {
    id: 'below-clip',
    parent: childBody,
    doc: childDoc,
    rect: { left: 10, top: 260, width: 100, height: 40 },
  });
  const childWin: FakeWin = {
    innerWidth: 300,
    innerHeight: 400,
    document: childDoc,
    top: topWin,
    parent: topWin,
    frameElement: iframeEl,
    getComputedStyle: (el) => el._style,
  };

  // Without closed shadow root, parent closed slot isn't crossed -> still reports ancestorDocs=[topHtml].
  const withoutShadow = runInspect(childWin, childTarget, true, true);
  assert.equal(withoutShadow.ancestorDocs?.length, 1);
  assert.equal(withoutShadow.ancestorDocs?.[0], topHtml);
  assert.equal(withoutShadow.payload.inViewport, true);

  // With parent closed shadow root supplied, #parent-clip clips BOTH target and containerViewportClip!
  const withParentShadow = runInspect(childWin, childTarget, true, false, closedSr);
  assert.equal(withParentShadow.payload.reachedTopViewport, true);
  assert.equal(withParentShadow.payload.inViewport, false);
  assert.equal(withParentShadow.payload.viewportClip.height, 0);
  assert.deepEqual(withParentShadow.payload.containerViewportClip, {
    x: 20,
    y: 20,
    width: 300,
    height: 240,
  });
});

test('inspectScrollContext resolves scrollContainer.backendNodeId inside the same object group and discovers parent-frame closed shadow roots', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({
    attach: 'none',
    beforeSend: createCommandGuard({ extraBlocked: ['DOM.enable', 'Page.enable'] }),
  });
  try {
    const mainFrameId = browser.pageTargets[0]!.targetId;
    const childFrameId = 'child-frame-2';
    const session = await browser.attachSession(mainFrameId);

    chrome.handle('Page.createIsolatedWorld', (params) => ({
      executionContextId: params!.frameId === childFrameId ? 77 : 55,
    }));
    chrome.handle('DOM.resolveNode', (params) => ({
      object: { type: 'object', objectId: `obj-${params!.backendNodeId}` },
    }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});

    const describeCalls: Protocol.DOM.DescribeNodeRequest[] = [];
    chrome.handle('DOM.describeNode', (params) => {
      describeCalls.push(params ?? {});
      if (params?.objectId === 'container-div') {
        assert.equal(params.depth, 0);
        return { node: domNode(888, 1, 'div') };
      }
      if (params?.objectId === 'parent-doc-el') {
        return {
          node: domNode(1, 1, 'html', {
            children: [
              domNode(50, 1, 'x-parent-host', {
                shadowRoots: [domNode(51, 11, '#document-fragment', { shadowRootType: 'closed' })],
              }),
            ],
          }),
        };
      }
      return { node: domNode(1, 1, 'html') };
    });

    const callArgLog: Array<Array<Protocol.Runtime.CallArgument>> = [];
    let inspectRun = 0;
    chrome.handle('Runtime.callFunctionOn', (params) => {
      const code = params?.functionDeclaration ?? '';
      if (code.includes('document.documentElement||document')) {
        return { result: { type: 'object', objectId: 'child-doc-el' } };
      }
      callArgLog.push(params?.arguments ?? []);
      inspectRun++;
      return { result: { type: 'object', objectId: `inspect-wrapper-${inspectRun}` } };
    });

    chrome.handle('Runtime.getProperties', (params) => {
      if (params?.objectId === 'ancestor-docs-arr') {
        return {
          result: [
            {
              name: '0',
              value: { type: 'object', objectId: 'parent-doc-el' },
              configurable: true,
              enumerable: true,
            },
          ],
        };
      }
      const isSecondPass = params?.objectId === 'inspect-wrapper-2';
      const isDirectSelf = params?.objectId === 'inspect-wrapper-3';
      const payload = {
        tag: isDirectSelf ? 'textarea' : 'button',
        wheelMutable: false,
        elementRect: { x: 10, y: 260, width: 100, height: 40 },
        containerIsTarget: isDirectSelf,
        scrollContainer: {
          isDocument: false,
          tag: isDirectSelf ? 'textarea' : 'div',
          overflowX: 'hidden',
          overflowY: 'auto',
          scrollLeft: 0,
          scrollTop: 0,
          scrollWidth: 300,
          scrollHeight: 900,
          clientWidth: 300,
          clientHeight: 200,
          canScrollX: false,
          canScrollY: true,
          rect: { x: 0, y: 0, width: 300, height: 200 },
        },
        viewportClip: isSecondPass
          ? { x: 30, y: 260, width: 0, height: 0 }
          : { x: 30, y: 280, width: 100, height: 40 },
        containerViewportClip: isSecondPass
          ? { x: 20, y: 20, width: 300, height: 240 }
          : { x: 20, y: 20, width: 300, height: 400 },
        inViewport: !isSecondPass,
        reachedTopViewport: true,
      };
      return {
        result: [
          {
            name: 'data',
            value: { type: 'string', value: JSON.stringify(payload) },
            configurable: true,
            enumerable: true,
          },
          {
            name: 'container',
            value: isDirectSelf
              ? { type: 'object', subtype: 'null', value: null }
              : { type: 'object', objectId: 'container-div' },
            configurable: true,
            enumerable: true,
          },
          {
            name: 'ancestorDocs',
            value:
              params?.objectId === 'inspect-wrapper-1'
                ? { type: 'object', objectId: 'ancestor-docs-arr' }
                : { type: 'object', subtype: 'null', value: null },
            configurable: true,
            enumerable: true,
          },
        ],
      };
    });

    // 1) Child iframe + includeSelf: false + includeClosedShadow: true discovers parent closed root 51,
    // re-runs inspection with obj-51, and resolves container backendNodeId = 888 via depth: 0.
    const res = await inspectScrollContext(
      session,
      { backendNodeId: 400, frameId: childFrameId },
      { includeSelf: false, includeClosedShadow: true },
    );
    assert.equal(res.scrollContainer.backendNodeId, 888);
    assert.equal(res.inViewport, false);
    assert.deepEqual(res.containerViewportClip, { x: 20, y: 20, width: 300, height: 240 });
    assert.deepEqual(callArgLog[0], [{ objectId: 'obj-400' }, { value: false }, { value: true }]);
    assert.deepEqual(callArgLog[1], [
      { objectId: 'obj-400' },
      { value: false },
      { value: false },
      { objectId: 'obj-51' },
    ]);

    // 2) When containerIsTarget is true, backendNodeId = target.backendNodeId with zero DOM.describeNode.
    const describesBeforeSelf = describeCalls.length;
    const selfRes = await inspectScrollContext(
      session,
      { backendNodeId: 401, frameId: mainFrameId },
      { includeSelf: true },
    );
    assert.equal(selfRes.scrollContainer.backendNodeId, 401);
    assert.equal(describeCalls.length, describesBeforeSelf);

    // 3) Invalid includeSelf throws TypeError eagerly.
    await assert.rejects(
      inspectScrollContext(
        session,
        { backendNodeId: 401, frameId: mainFrameId },
        { includeSelf: 'yes' as unknown as boolean },
      ),
      TypeError,
    );

    await session.drain();
    assert.equal(chrome.commands.filter((c) => c.method === 'Runtime.releaseObject').length, 0);
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('withClosedShadowRoots({ nodeBackendIds }) and callOnNodes({ includeClosedShadow }) resolve target nodes + closed shadow lookup in one call with zero globalThis writes', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({
    attach: 'none',
    beforeSend: createCommandGuard({
      extraBlocked: ['DOM.enable', 'Page.enable', 'DOM.getDocument'],
    }),
  });
  try {
    const targetId = browser.pageTargets[0]!.targetId;
    const session = await browser.attachSession(targetId);

    const tree = domNode(1, 1, 'html', {
      children: [
        domNode(10, 1, 'x-host', {
          shadowRoots: [domNode(11, 11, '#document-fragment', { shadowRootType: 'closed' })],
        }),
      ],
    });
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 61 }));
    chrome.handle('DOM.describeNode', () => ({ node: tree }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});

    const resolvedIds: number[] = [];
    chrome.handle('DOM.resolveNode', (params) => {
      resolvedIds.push(params!.backendNodeId!);
      if (params!.backendNodeId === 102)
        throw new ProtocolError('DOM.resolveNode', -32000, 'No node found');
      return { object: { type: 'object', objectId: `obj-${params!.backendNodeId}` } };
    });

    const recordedCalls: Array<{
      code: string;
      args: Protocol.Runtime.CallArgument[];
      objectGroup?: string;
    }> = [];
    chrome.handle('Runtime.callFunctionOn', (params) => {
      const code = params?.functionDeclaration ?? '';
      if (code.includes('document.documentElement||document')) {
        return { result: { type: 'object', objectId: 'doc-el' } };
      }
      recordedCalls.push({
        code,
        args: params?.arguments ?? [],
        objectGroup: params?.objectGroup,
      });
      // Execute the generated browser function in vm against synthetic DOM nodes + closed shadow root!
      const host = {
        nodeType: 1,
        tagName: 'X-HOST',
        id: 'host',
        isConnected: true,
        parentNode: null,
      };
      const slotted101 = {
        nodeType: 1,
        tagName: 'SPAN',
        id: 's101',
        isConnected: true,
        parentNode: host,
        assignedSlot: null,
      };
      const slotted103 = {
        nodeType: 1,
        tagName: 'SPAN',
        id: 's103',
        isConnected: true,
        parentNode: host,
        assignedSlot: null,
      };
      const slot = {
        nodeType: 1,
        tagName: 'SLOT',
        isConnected: true,
        parentNode: null as unknown,
        assignedNodes: () => [slotted101, slotted103],
      };
      const closedSr = {
        nodeType: 11,
        host,
        querySelectorAll: (sel: string) => (sel === 'slot' ? [slot] : []),
      };
      slot.parentNode = closedSr;
      const objMap: Record<string, unknown> = {
        'obj-11': closedSr,
        'obj-101': slotted101,
        'obj-103': slotted103,
        'obj-104': slotted101,
        'obj-105': slotted103,
      };
      const jsArgs = (params?.arguments ?? []).map((a) =>
        a.objectId ? objMap[a.objectId] : a.value,
      );
      const compiled = vm.runInNewContext(`(${code})`, { WeakMap, Object, Promise }) as (
        ...a: unknown[]
      ) => unknown;
      const value = compiled(...jsArgs);
      return { result: { type: 'object', value } };
    });

    const world = createIsolatedWorld(session, { verification: 'none' });
    const discovery = await world.discoverClosedShadowRoots();
    await session.drain();

    // 1) withClosedShadowRoots with nodeBackendIds: resolves nodes + shadow roots in one group,
    // missing node 102 becomes null at index 1, nodes is frozen, zero globalThis writes.
    const groupsBeforeWith = chrome.commands.filter(
      (c) => c.method === 'Runtime.releaseObjectGroup',
    ).length;
    const withResult = await world.withClosedShadowRoots(
      (shadow, label, nodes) => ({
        label,
        frozen: Object.isFrozen(nodes),
        ids: nodes.map((n) => (n ? (n as { id?: string }).id : null)),
        parent0: (shadow.composedParent(nodes[0]) as globalThis.Element | null)?.tagName ?? null,
        inHost2: shadow.isInComposedTree(nodes[2], shadow.roots[0]?.host),
      }),
      'combo',
      { discovered: discovery, nodeBackendIds: [101, 102, 103] },
    );
    await session.drain();
    assert.deepEqual(withResult, {
      label: 'combo',
      frozen: true,
      ids: ['s101', null, 's103'],
      parent0: 'SLOT',
      inHost2: true,
    });
    assert.deepEqual(recordedCalls.at(-1)!.args, [
      { value: 'combo' },
      { objectId: 'obj-101' },
      { value: null },
      { objectId: 'obj-103' },
      { objectId: 'obj-11' },
    ]);
    assert.equal(
      chrome.commands.filter((c) => c.method === 'Runtime.releaseObjectGroup').length,
      groupsBeforeWith + 1,
    );

    // 2) callOnNodes single chunk + includeClosedShadow: true shares one ObjectGroupScope.
    const groupsBeforeSingle = chrome.commands.filter(
      (c) => c.method === 'Runtime.releaseObjectGroup',
    ).length;
    const singleChunkRes = await world.callOnNodes(
      [101, 102, 103],
      (el, prefix, shadow) =>
        `${prefix}:${(el as unknown as { id: string }).id}:${shadow.assignedSlotOf(el)?.tagName ?? 'none'}`,
      'p',
      { includeClosedShadow: true, discovered: discovery },
    );
    await session.drain();
    assert.deepEqual(singleChunkRes, [
      { ok: true, backendNodeId: 101, value: 'p:s101:SLOT' },
      { ok: false, backendNodeId: 102, stale: true },
      { ok: true, backendNodeId: 103, value: 'p:s103:SLOT' },
    ]);
    assert.equal(
      chrome.commands.filter((c) => c.method === 'Runtime.releaseObjectGroup').length,
      groupsBeforeSingle + 1,
    );

    // 3) callOnNodes multi-chunk (chunkSize: 2 across 4 nodes): discovers & resolves shadow root 11
    // ONLY ONCE across both chunks!
    const describesBeforeMulti = chrome.commands.filter(
      (c) => c.method === 'DOM.describeNode',
    ).length;
    resolvedIds.length = 0;
    const multiChunkRes = await world.callOnNodes(
      [101, 103, 104, 105],
      (el, _arg, shadow) => shadow.assignedSlotOf(el)?.tagName ?? 'none',
      undefined,
      { includeClosedShadow: true, chunkSize: 2 },
    );
    assert.deepEqual(
      multiChunkRes.map((r) => (r.ok ? r.value : 'stale')),
      ['SLOT', 'SLOT', 'SLOT', 'SLOT'],
    );
    assert.equal(
      chrome.commands.filter((c) => c.method === 'DOM.describeNode').length,
      describesBeforeMulti + 1,
      'multi-chunk callOnNodes discovers closed shadow roots once per attempt',
    );
    assert.equal(
      resolvedIds.filter((id) => id === 11).length,
      1,
      'multi-chunk callOnNodes resolves each closed shadow root once across chunks',
    );

    // 4) Eager validation on invalid nodeBackendIds / includeClosedShadow.
    await assert.rejects(
      world.withClosedShadowRoots(() => 1, undefined, {
        nodeBackendIds: [0],
      }),
      RangeError,
    );
    await assert.rejects(
      world.withClosedShadowRoots(() => 1, undefined, {
        nodeBackendIds: 'bad' as unknown as number[],
      }),
      TypeError,
    );
    await assert.rejects(
      world.callOnNodes([], (el) => el.tagName, undefined, {
        includeClosedShadow: 'yes' as unknown as boolean,
      }),
      TypeError,
    );
    await session.drain();
    assert.equal(chrome.commands.filter((c) => c.method === 'Runtime.releaseObject').length, 0);
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('withClosedShadowRootsAcrossFrames fans out across frames with discoveredByFrame, nodeBackendIdsByFrame, and detached isolation', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({
    attach: 'none',
    beforeSend: createCommandGuard({ extraBlocked: ['DOM.enable', 'Page.enable'] }),
  });
  try {
    const mainFrameId = browser.pageTargets[0]!.targetId;
    const session = await browser.attachSession(mainFrameId);

    chrome.handle('Page.createIsolatedWorld', (params) => {
      if (params!.frameId === 'gone-frame')
        throw new ProtocolError('Page.createIsolatedWorld', -32000, 'No frame for given id found');
      return { executionContextId: params!.frameId === mainFrameId ? 10 : 20 };
    });
    chrome.handle('DOM.describeNode', () => ({ node: domNode(1, 1, 'html') }));
    chrome.handle('DOM.resolveNode', (params) => ({
      object: { type: 'object', objectId: `obj-${params!.backendNodeId}` },
    }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});
    chrome.handle('Runtime.callFunctionOn', (params) => {
      if (params?.functionDeclaration.includes('document.documentElement||document'))
        return { result: { type: 'object', objectId: 'doc-el' } };
      return {
        result: {
          type: 'object',
          value: {
            ctx: params?.executionContextId,
            argCount: params?.arguments?.length ?? 0,
            args: params?.arguments ?? [],
          },
        },
      };
    });

    const outcomes = await withClosedShadowRootsAcrossFrames<{
      ctx: number;
      argCount: number;
      args: Protocol.Runtime.CallArgument[];
    }>(
      session,
      [mainFrameId, 'child-frame', 'gone-frame'],
      (shadow, arg, nodes) =>
        ({ ctx: 0, argCount: shadow.roots.length + nodes.length, args: [arg] }) as never,
      'tag',
      {
        verification: 'none',
        concurrency: 2,
        discoveredByFrame: new Map([
          [
            mainFrameId,
            {
              frameId: mainFrameId,
              entries: [
                {
                  hostBackendNodeId: 10,
                  shadowRootBackendNodeId: 11,
                  shadowRootType: 'closed',
                  hostTag: 'x-a',
                  depth: 0,
                },
              ],
            },
          ],
        ]),
        nodeBackendIdsByFrame: {
          [mainFrameId]: [100],
          'child-frame': [200, 201],
        },
      },
    );

    assert.equal(outcomes[0]!.status, 'ok');
    assert.equal(outcomes[1]!.status, 'ok');
    assert.equal(outcomes[2]!.status, 'detached');
    assert.ok(isFrameGone(outcomes[2]!.error));
    if (outcomes[0]!.status === 'ok') {
      assert.deepEqual(outcomes[0]!.value.args, [
        { value: 'tag' },
        { objectId: 'obj-100' },
        { objectId: 'obj-11' },
      ]);
    }
    if (outcomes[1]!.status === 'ok') {
      assert.deepEqual(outcomes[1]!.value.args, [
        { value: 'tag' },
        { objectId: 'obj-200' },
        { objectId: 'obj-201' },
      ]);
    }

    // Eager validation on mismatched discoveredByFrame.frameId.
    await assert.rejects(
      withClosedShadowRootsAcrossFrames(session, [mainFrameId], () => 1, undefined, {
        verification: 'none',
        discoveredByFrame: {
          [mainFrameId]: { frameId: 'wrong-frame', entries: [] },
        },
      }),
      TypeError,
    );
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('waitForFrame runs zero *.enable / zero globalThis writes and settles cleanly for visible rAF, hidden timer, and occluded rAF timeout', async () => {
  // 1) Directly verify WAIT_FOR_FRAME_FN across all 3 browser states.
  const runWaitFn = async (
    env: {
      visibilityState: string;
      rafMode: 'tick' | 'hang' | 'missing';
    },
    arg: { frames: number; rafTimeoutMs: number; hiddenDelayMs: number },
  ) => {
    let rafCalls = 0;
    let cancelledRafId = 0;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const sandbox: Record<string, unknown> = {
      document: { visibilityState: env.visibilityState },
      performance,
      Date,
      Math,
      Promise,
      setTimeout,
      clearTimeout,
      ...(env.rafMode !== 'missing'
        ? {
            requestAnimationFrame: (cb: (t: number) => void) => {
              const id = ++rafCalls;
              if (env.rafMode === 'tick') {
                const t = setTimeout(() => cb(performance.now()), 5);
                timers.push(t);
              }
              return id;
            },
            cancelAnimationFrame: (id: number) => {
              cancelledRafId = id;
            },
          }
        : {}),
    };
    try {
      const fn = vm.runInNewContext(`(${WAIT_FOR_FRAME_FN.toString()})`, sandbox) as (
        a: typeof arg,
      ) => Promise<{ mode: string; frames: number; visibilityState: string; elapsedMs: number }>;
      const result = await fn(arg);
      return { result, rafCalls, cancelledRafId };
    } finally {
      for (const t of timers) clearTimeout(t);
    }
  };

  // Visible + rAF ticks (2 frames).
  const visible = await runWaitFn(
    { visibilityState: 'visible', rafMode: 'tick' },
    { frames: 2, rafTimeoutMs: 200, hiddenDelayMs: 10 },
  );
  assert.equal(visible.result.mode, 'raf');
  assert.equal(visible.result.frames, 2);
  assert.equal(visible.result.visibilityState, 'visible');
  assert.equal(visible.rafCalls, 2);

  // Hidden tab -> timer fallback, never calls rAF!
  const hidden = await runWaitFn(
    { visibilityState: 'hidden', rafMode: 'hang' },
    { frames: 1, rafTimeoutMs: 200, hiddenDelayMs: 5 },
  );
  assert.equal(hidden.result.mode, 'hidden-timer');
  assert.equal(hidden.result.frames, 0);
  assert.equal(hidden.result.visibilityState, 'hidden');
  assert.equal(hidden.rafCalls, 0);

  // Visible but occluded/minimized (rAF hangs) -> bounded raf-timeout & cancels pending rAF!
  const occluded = await runWaitFn(
    { visibilityState: 'visible', rafMode: 'hang' },
    { frames: 1, rafTimeoutMs: 20, hiddenDelayMs: 10 },
  );
  assert.equal(occluded.result.mode, 'raf-timeout');
  assert.equal(occluded.result.frames, 0);
  assert.equal(occluded.result.visibilityState, 'visible');
  assert.equal(occluded.cancelledRafId, 1);

  // 2) CDP integration via ScriptedChrome: zero *.enable, reuses world/worldPool, validates options.
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({
    attach: 'none',
    beforeSend: createCommandGuard({ extraBlocked: ['DOM.enable', 'Page.enable'] }),
  });
  try {
    const mainFrameId = browser.pageTargets[0]!.targetId;
    const session = await browser.attachSession(mainFrameId);
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 33 }));
    const receivedArgs: unknown[] = [];
    chrome.handle('Runtime.callFunctionOn', (params) => {
      receivedArgs.push(params?.arguments?.[0]?.value);
      return {
        result: {
          type: 'object',
          value: { mode: 'raf', frames: 2, visibilityState: 'visible', elapsedMs: 16 },
        },
      };
    });

    const world = createIsolatedWorld(session, { verification: 'none' });
    const res = await waitForFrame(session, { world, frames: 2 });
    assert.deepEqual(res, { mode: 'raf', frames: 2, visibilityState: 'visible', elapsedMs: 16 });
    assert.deepEqual(receivedArgs[0], { frames: 2, rafTimeoutMs: 80, hiddenDelayMs: 16 });

    // Reusing `world` avoids another Page.createIsolatedWorld.
    const createsBefore = chrome.commands.filter(
      (c) => c.method === 'Page.createIsolatedWorld',
    ).length;
    await waitForFrame(session, { world, rafTimeoutMs: 25, hiddenDelayMs: 5 });
    assert.equal(
      chrome.commands.filter((c) => c.method === 'Page.createIsolatedWorld').length,
      createsBefore,
    );
    assert.deepEqual(receivedArgs[1], { frames: 1, rafTimeoutMs: 25, hiddenDelayMs: 5 });

    // Validation errors.
    await assert.rejects(waitForFrame(session, { frames: 0 }), RangeError);
    await assert.rejects(waitForFrame(session, { rafTimeoutMs: -1 }), RangeError);
    await assert.rejects(waitForFrame(session, { hiddenDelayMs: -1 }), RangeError);
    await assert.rejects(waitForFrame(session, { world, frameId: 'other-frame' }), TypeError);
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('Element.wheelIntoView traverses closed Shadow slots and stops/relocates mid-batch via onNotch when an overlay or number input appears after notch 0', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({ timeout: 4000 });
  try {
    const tab = browser.tabs[0]!;
    tab.setInputPolicy({
      mode: 'human',
      wheelProfile: 'wheel',
      wheelNotch: 100,
      moveSteps: [1, 1],
      moveDuration: [0, 0],
      pause: [0, 0],
    });
    const frameId = tab.mainFrame.id;
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 9 }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});
    chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
    chrome.handle(
      'Page.getLayoutMetrics',
      () =>
        ({
          cssVisualViewport: { clientWidth: 400, clientHeight: 300, pageX: 0, pageY: 0, scale: 1 },
          cssLayoutViewport: { clientWidth: 400, clientHeight: 300, pageX: 0, pageY: 0 },
        }) as Protocol.Page.GetLayoutMetricsResponse,
    );

    // Closed shadow root 88 discovered once via DOM.describeNode(depth=-1, pierce=true).
    chrome.handle('DOM.describeNode', (params) => {
      if (params?.depth === -1) {
        return {
          node: domNode(1, 1, 'html', {
            children: [
              domNode(87, 1, 'x-panel', {
                shadowRoots: [domNode(88, 11, '#document-fragment', { shadowRootType: 'closed' })],
              }),
            ],
          }),
        };
      }
      // Node 20 is safe <div>; node 99 is <input type="number"> that scrolls under (200, 150) after notch 0!
      if (params?.backendNodeId === 99) {
        return { node: domNode(99, 1, 'input', { attributes: ['type', 'number'] }) };
      }
      return { node: domNode(params?.backendNodeId ?? 20, 1, 'div') };
    });
    chrome.handle('DOM.resolveNode', (params) => ({
      object: { type: 'object', objectId: `obj-${params!.backendNodeId}` },
    }));

    let wheelCount = 0;
    const wheelsSent: Array<{ x: number; y: number; deltaY: number }> = [];
    chrome.handle('Input.dispatchMouseEvent', (params) => {
      if (params?.type === 'mouseWheel') {
        wheelCount++;
        wheelsSent.push({ x: params.x, y: params.y, deltaY: params.deltaY ?? 0 });
      }
    });

    // Before notch 0: (200, 150) hits safe node 20.
    // After notch 0: (200, 150) now hits <input type="number"> (node 99), while (100, 150) hits safe node 20!
    chrome.handle('DOM.getNodeForLocation', (params) => {
      if (wheelCount >= 1 && params!.x >= 180) return { backendNodeId: 99, frameId };
      return { backendNodeId: 20, frameId };
    });

    const boxShadowArgs: Array<Array<Protocol.Runtime.CallArgument>> = [];
    const safeShadowArgs: Array<Array<Protocol.Runtime.CallArgument>> = [];
    chrome.handle('Runtime.callFunctionOn', (params) => {
      const code = params?.functionDeclaration ?? '';
      if (code.includes('.documentElement||document')) {
        return { result: { type: 'object', objectId: 'doc-el' } };
      }
      if (code.includes('requestAnimationFrame')) {
        return { result: { type: 'boolean', value: true } };
      }
      if (code.includes('w: innerWidth')) {
        boxShadowArgs.push(params?.arguments ?? []);
        // Move element into view once relocated wheel fires at x=100 (wheelCount >= 2).
        const y = wheelCount === 0 ? 700 : wheelCount === 1 ? 500 : 150;
        return {
          result: {
            type: 'object',
            value: {
              x: 200,
              y,
              w: 400,
              h: 300,
              hasBox: true,
              scrollArea: { x: 0, y: 0, w: 400, h: 300 },
            },
          },
        };
      }
      if (code.includes('targetScroller')) {
        safeShadowArgs.push(params?.arguments ?? []);
        return {
          result: { type: 'boolean', value: params?.arguments?.[0]?.objectId === 'obj-20' },
        };
      }
      return { result: { type: 'boolean', value: true } };
    });

    const element = new Element(tab.mainFrame, 1, tab.mainFrame.generation, tab.session);
    await element.scrollIntoView({ timeout: 4000 });

    // Closed shadow root handle obj-88 was passed into BOTH readWheelBox() AND checkWheelTargetSafe()!
    assert.ok(boxShadowArgs.length >= 2);
    assert.deepEqual(boxShadowArgs[0], [{ objectId: 'obj-88' }]);
    assert.ok(safeShadowArgs.length >= 2);
    assert.equal(safeShadowArgs[0]!.at(-1)?.objectId, 'obj-88');

    // Batch 1 planned multiple 100px notches at (200, 150), but onNotch aborted after notch 0 when
    // <input type="number"> scrolled under (200, 150)! Round 2 then relocated to (100, 150).
    assert.equal(wheelsSent[0]!.x, 200);
    assert.equal(
      wheelsSent.filter((w) => w.x === 200).length,
      1,
      'only 1 notch sent at (200, 150) before onNotch aborted the unsafe batch',
    );
    assert.ok(
      wheelsSent.some((w) => w.x < 180),
      'round 2 relocated pointer off <input type="number"> to safe anchor (100.5, 150)',
    );
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('Element.wheelIntoView refreshes closed shadow roots inside onNotch and across rounds when a scroll listener attaches a new closed ShadowRoot modal', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({ timeout: 4000 });
  try {
    const tab = browser.tabs[0]!;
    tab.setInputPolicy({
      mode: 'human',
      wheelProfile: 'wheel',
      wheelNotch: 100,
      moveSteps: [1, 1],
      moveDuration: [0, 0],
      pause: [0, 0],
    });
    const frameId = tab.mainFrame.id;
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 12 }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});
    chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
    chrome.handle(
      'Page.getLayoutMetrics',
      () =>
        ({
          cssVisualViewport: { clientWidth: 400, clientHeight: 300, pageX: 0, pageY: 0, scale: 1 },
          cssLayoutViewport: { clientWidth: 400, clientHeight: 300, pageX: 0, pageY: 0 },
        }) as Protocol.Page.GetLayoutMetricsResponse,
    );

    let wheelCount = 0;
    chrome.handle('Input.dispatchMouseEvent', (params) => {
      if (params?.type === 'mouseWheel') wheelCount++;
    });

    // Before notch 0: NO closed shadow roots exist.
    // After notch 0 (scroll listener fires): overlay host 900 dynamically attaches closed shadow root 901!
    chrome.handle('DOM.describeNode', (params) => {
      if (params?.depth === -1) {
        return {
          node:
            wheelCount === 0
              ? domNode(1, 1, 'html', { children: [domNode(900, 1, 'div')] })
              : domNode(1, 1, 'html', {
                  children: [
                    domNode(900, 1, 'div', {
                      shadowRoots: [
                        domNode(901, 11, '#document-fragment', { shadowRootType: 'closed' }),
                      ],
                    }),
                  ],
                }),
        };
      }
      return { node: domNode(params?.backendNodeId ?? 20, 1, 'div') };
    });
    chrome.handle('DOM.resolveNode', (params) => ({
      object: { type: 'object', objectId: `obj-${params!.backendNodeId}` },
    }));
    // Before notch 0: pointer hits main-page div 20. After notch 0: full-screen modal slotted content 902 covers viewport.
    chrome.handle('DOM.getNodeForLocation', () => ({
      backendNodeId: wheelCount === 0 ? 20 : 902,
      frameId,
    }));

    const postNotchShadowArgs: Array<Array<Protocol.Runtime.CallArgument>> = [];
    chrome.handle('Runtime.callFunctionOn', (params) => {
      const code = params?.functionDeclaration ?? '';
      if (code.includes('.documentElement||document')) {
        return { result: { type: 'object', objectId: 'doc-el' } };
      }
      if (code.includes('requestAnimationFrame')) {
        return { result: { type: 'boolean', value: true } };
      }
      if (code.includes('w: innerWidth')) {
        return {
          result: {
            type: 'object',
            value: {
              x: 200,
              y: wheelCount === 0 ? 900 : 800,
              w: 400,
              h: 300,
              hasBox: true,
              scrollArea: { x: 0, y: 0, w: 400, h: 300 },
            },
          },
        };
      }
      if (code.includes('targetScroller')) {
        const args = params?.arguments ?? [];
        const hitObj = args[0]?.objectId;
        if (wheelCount >= 1) postNotchShadowArgs.push(args);
        // Simulate real browser behavior: light-DOM node 902 projected through dynamically attached
        // closed shadow root 901 is ONLY recognized as belonging to the modal's separate scroller
        // (unsafe -> false) when obj-901 is passed in! Without obj-901 it would falsely return true!
        const hasNewClosedRoot = args.some((a) => a.objectId === 'obj-901');
        if (hitObj === 'obj-902') {
          return { result: { type: 'boolean', value: !hasNewClosedRoot } };
        }
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'boolean', value: true } };
    });

    const element = new Element(tab.mainFrame, 1, tab.mainFrame.generation, tab.session);
    await element.scrollIntoView({ timeout: 4000 });

    // Must stop immediately after notch 0 (1 wheel total, zero wheel events dispatched into modal)
    // and hand off to DOM.scrollIntoViewIfNeeded!
    assert.equal(
      wheelCount,
      1,
      'refreshed closedEntries detected dynamically attached closed modal after notch 0 and stopped batch',
    );
    assert.ok(postNotchShadowArgs.length >= 1);
    assert.ok(
      postNotchShadowArgs.every((args) => args.some((a) => a.objectId === 'obj-901')),
      'dynamically attached closed shadow root obj-901 was discovered and forwarded on notch 0 and round 2',
    );
  } finally {
    await browser.close();
    await chrome.close();
  }
});
