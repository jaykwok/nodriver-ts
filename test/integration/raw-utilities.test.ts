import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Browser,
  CommandBlockedError,
  composeBeforeSend,
  createCommandGuard,
  createInputScope,
  createIsolatedWorld,
  createIsolatedWorldPool,
  createObjectGroup,
  discoverClosedShadowRoots,
  evaluateAcrossFrames,
  getNodeEventListeners,
  hitTestPoint,
  inspectScrollContext,
  isFrameGone,
  parseDOMSnapshot,
  setWindowState,
  waitForFrame,
  withClosedShadowRoots,
  withClosedShadowRootsAcrossFrames,
} from '../../src/index.ts';
import { poll } from '../../src/utils.ts';

test('raw-session utilities work end-to-end on real Chrome with zero *.enable commands', async () => {
  const sends: string[] = [];
  await using browser = await Browser.launch({
    headless: true,
    attach: 'none',
    beforeSend(method) {
      if (/^(DOM|Runtime|Page|Debugger)\.enable$/.test(method))
        throw new Error(`Forbidden enable command: ${method}`);
      sends.push(method);
    },
  });

  const html = `<!doctype html>
<html>
  <head><title>raw-utils</title></head>
  <body>
    <button id="action" style="width:120px;height:40px;cursor:pointer">Click Me</button>
    <div id="shadow-host"></div>
    <iframe id="child" srcdoc="<button id='inner'>Inside</button><script>document.getElementById('inner').addEventListener('click', function onIframeClick() {});</script>"></iframe>
    <script>
      document.getElementById('action').addEventListener('click', function onActionClick() {}, { passive: true });
      const sr = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
      const sb = document.createElement('button');
      sb.id = 'shadow-btn';
      sb.textContent = 'Shadow';
      sb.addEventListener('mousedown', function onShadowDown() {});
      sr.appendChild(sb);
      window.__ready = true;
    </script>
  </body>
</html>`;
  const url = 'data:text/html,' + encodeURIComponent(html);
  const { targetId } = await browser.cdp.send('Target.createTarget', { url });
  const session = await browser.attachSession(targetId);

  const world = createIsolatedWorld(session, {
    worldName: 'raw-utils-world',
    scope: 'target',
    verification: 'guard',
  });

  // Wait for document + iframe to finish loading via the isolated world.
  await poll(
    async () => {
      const ready = await world.evaluate<boolean>(
        () =>
          document.readyState === 'complete' &&
          Boolean(document.getElementById('action')) &&
          Boolean(
            (
              document.getElementById('child') as HTMLIFrameElement | null
            )?.contentDocument?.getElementById('inner'),
          ),
      );
      return ready || undefined;
    },
    { timeout: 5000 },
    'raw-utils document ready',
  );

  // 1) DOMSnapshot.captureSnapshot + parseDOMSnapshot (zero DOM.enable).
  const rawSnapshot = await session.send('DOMSnapshot.captureSnapshot', {
    computedStyles: ['display', 'visibility', 'cursor'],
    includeDOMRects: true,
  });
  const snap = parseDOMSnapshot(rawSnapshot, {
    computedStyles: ['display', 'visibility', 'cursor'],
  });
  assert.ok(snap.documents.length >= 2);
  let buttonBackendId: number | undefined;
  for (const node of snap.rootDocument!.nodes()) {
    if (node.tag === 'button' && node.attribute('id') === 'action') {
      buttonBackendId = node.backendNodeId;
      assert.ok(node.bounds && node.bounds.width >= 100 && node.bounds.height >= 30);
      assert.equal(node.style('cursor'), 'pointer');
      break;
    }
  }
  assert.ok(buttonBackendId && buttonBackendId > 0, 'button backendNodeId found in snapshot');

  // 2) getNodeEventListeners with default { backendNodeId } (DOM.resolveNode without
  // executionContextId -> read-only main-world handle) returns main-world listeners cleanly in O(1)
  // via Runtime.releaseObjectGroup (zero Runtime.releaseObject commands), and types filter works.
  const releaseObjBefore = sends.filter((m) => m === 'Runtime.releaseObject').length;
  const releaseGroupBefore = sends.filter((m) => m === 'Runtime.releaseObjectGroup').length;
  const mainListeners = await getNodeEventListeners(session, { backendNodeId: buttonBackendId });
  await session.drain();
  const clickListener = mainListeners.find((l) => l.type === 'click');
  assert.ok(clickListener, 'expected main-world click listener from default main-world handle');
  assert.equal(clickListener.passive, true);
  assert.match(clickListener.handlerDescription ?? '', /onActionClick/);
  assert.equal(
    sends.filter((m) => m === 'Runtime.releaseObject').length,
    releaseObjBefore,
    'backendNodeId path must release listeners in O(1) via objectGroup with zero releaseObject commands',
  );
  assert.equal(
    sends.filter((m) => m === 'Runtime.releaseObjectGroup').length,
    releaseGroupBefore + 1,
  );

  // Confirm on real Blink that single Runtime.releaseObjectGroup invalidates all returned handler
  // objectIds across main document, shadow DOM and same-process iframe with depth:-1, pierce:true.
  const docBackendId = snap.rootDocument!.node(0)!.backendNodeId!;
  const allDocListeners = await getNodeEventListeners(
    session,
    { backendNodeId: docBackendId },
    { depth: -1, pierce: true, types: ['click', 'mousedown'] },
  );
  await session.drain();
  assert.ok(allDocListeners.some((l) => (l.handlerDescription ?? '').includes('onActionClick')));
  assert.ok(allDocListeners.some((l) => (l.handlerDescription ?? '').includes('onShadowDown')));
  assert.ok(allDocListeners.some((l) => (l.handlerDescription ?? '').includes('onIframeClick')));
  assert.equal(sends.filter((m) => m === 'Runtime.releaseObject').length, releaseObjBefore);

  // Direct proof that Blink places DOMDebugger.getEventListeners handler handles in the input objectGroup:
  const proofGroup = createObjectGroup(session);
  const { object: docObj } = await session.send('DOM.resolveNode', {
    backendNodeId: docBackendId,
    objectGroup: proofGroup.name,
  });
  const rawList = await session.send('DOMDebugger.getEventListeners', {
    objectId: docObj.objectId!,
    depth: -1,
    pierce: true,
  });
  const handlerIds = rawList.listeners
    .flatMap((l) => [l.handler?.objectId, l.originalHandler?.objectId])
    .filter((id): id is string => Boolean(id));
  assert.ok(handlerIds.length >= 3, 'expected handler handles across document, shadow and iframe');
  await proofGroup.release();
  for (const handlerId of handlerIds) {
    await assert.rejects(
      session.send('Runtime.getProperties', { objectId: handlerId }),
      /Could not find object with given id/i,
    );
  }

  const isoBefore = await getNodeEventListeners(
    session,
    { backendNodeId: buttonBackendId },
    { world },
  );
  assert.equal(
    isoBefore.some((l) => (l.handlerDescription ?? '').includes('onActionClick')),
    false,
    'isolated-world handle must not return main-world listeners',
  );
  await world.evaluate(() => {
    document.getElementById('action')!.addEventListener('pointerenter', function onIsoEnter() {});
  });
  const isoAfter = await getNodeEventListeners(
    session,
    { backendNodeId: buttonBackendId },
    { world },
  );
  assert.ok(
    isoAfter.some(
      (l) => l.type === 'pointerenter' && (l.handlerDescription ?? '').includes('onIsoEnter'),
    ),
    'isolated-world handle returns listeners registered inside that isolated world',
  );

  // 3) IsolatedWorld.callOnNodes with throwOnSideEffect: true on real V8.
  const batch = await world.callOnNodes(
    [buttonBackendId],
    (el, tagPrefix) => `${tagPrefix}:${el.tagName}:${el.id}`,
    'btn',
    { throwOnSideEffect: true },
  );
  assert.deepEqual(batch, [
    { ok: true, backendNodeId: buttonBackendId, value: 'btn:BUTTON:action' },
  ]);

  // 4) evaluateAcrossFrames across main + child + nonexistent frame.
  const frameIds = snap.documents.map((d) => d.frameId).filter(Boolean);
  assert.ok(frameIds.length >= 2);
  const outcomes = await evaluateAcrossFrames<string>(
    session,
    [...frameIds, 'nonexistent-frame-id'],
    () => document.body?.textContent?.trim() ?? '',
    undefined,
    { scope: 'target', verification: 'guard', worldName: 'raw-utils-world', concurrency: 2 },
  );
  assert.equal(outcomes[0]!.status, 'ok');
  assert.equal(outcomes[1]!.status, 'ok');
  const lastOutcome = outcomes.at(-1)!;
  assert.equal(lastOutcome.status, 'detached');
  assert.ok(isFrameGone(lastOutcome.error));

  // 5) setWindowState with waitForState: true.
  const bounds = await setWindowState(
    browser.cdp,
    targetId,
    { windowState: 'normal', width: 920, height: 640 },
    { waitForState: true, timeout: 3000 },
  );
  assert.equal(bounds.windowState, 'normal');

  await session.detach();
  await browser.drain();
  assert.equal(
    sends.some((m) => /^(DOM|Runtime|Page|Debugger)\.enable$/.test(m)),
    false,
  );
});

test('closed Shadow DOM discovery, hitTestPoint/inspectScrollContext, DOMSnapshot.ownerNode, Mouse.wheel(onNotch), and createCommandGuard work on real Chrome', async () => {
  const sends: string[] = [];
  await using browser = await Browser.launch({
    headless: true,
    attach: 'none',
    beforeSend: composeBeforeSend(
      createCommandGuard({ extraBlocked: ['DOM.enable', 'Page.enable'] }),
      (method) => {
        sends.push(method);
      },
    ),
  });

  const html = `<!doctype html>
<html>
  <head><style>
    body { margin: 0; height: 2400px; }
    #qty { position: fixed; top: 8px; left: 8px; width: 120px; height: 32px; }
    #scroller { position: fixed; top: 60px; left: 8px; width: 220px; height: 120px; overflow: auto; border: 1px solid #999; }
    #scroller-inner { height: 900px; padding-top: 20px; }
    #box-in-scroller { width: 100px; height: 30px; background: #eee; }
    .anon-panel { position: fixed; top: 60px; width: 90px; height: 80px; overflow: auto; }
    #panel-a-wrap { left: 260px; }
    #panel-b-wrap { left: 360px; }
    #clipped-iframe-wrap { position: fixed; top: 200px; left: 260px; width: 180px; height: 50px; overflow: hidden; }
    #clipped-iframe { width: 180px; height: 160px; border: 0; }
    #same-iframe { position: fixed; top: 200px; left: 8px; width: 220px; height: 90px; border: 0; }
    #notes { position: fixed; top: 8px; left: 260px; width: 180px; height: 80px; overflow: auto; }
    #x-closed { display: block; margin-top: 320px; }
  </style></head>
  <body>
    <input id="qty" type="number" value="7" />
    <textarea id="notes">line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10</textarea>
    <div id="scroller"><div id="scroller-inner"><div id="box-in-scroller">Item</div></div></div>
    <div class="anon-panel" id="panel-a-wrap"><div style="height:400px"><span id="item-a">A</span></div></div>
    <div class="anon-panel" id="panel-b-wrap"><div style="height:400px"><span id="item-b">B</span></div></div>
    <iframe id="same-iframe" srcdoc="<style>body{margin:0}#inner-btn{width:120px;height:40px}</style><button id='inner-btn'>Inner</button><div id='iframe-closed-host'></div><script>document.getElementById('iframe-closed-host').attachShadow({mode:'closed'}).innerHTML='<i id=if-secret>iframe-ok</i>';</script>"></iframe>
    <div id="clipped-iframe-wrap"><iframe id="clipped-iframe" srcdoc="<style>body{margin:0}#below-clip{position:absolute;top:90px;left:10px;width:100px;height:30px}</style><button id='below-clip'>Hidden</button>"></iframe></div>
    <div id="x-closed"><span id="slotted-label">Slotted Label</span></div>
    <div id="x-open"></div>
    <script>
      const closedHost = document.getElementById('x-closed');
      const csr = closedHost.attachShadow({ mode: 'closed' });
      const closedBtn = document.createElement('button');
      closedBtn.id = 'closed-btn';
      closedBtn.innerHTML = '<slot></slot>';
      csr.appendChild(closedBtn);

      const nestedHost = document.createElement('div');
      nestedHost.id = 'nested-host';
      const nestedCsr = nestedHost.attachShadow({ mode: 'closed' });
      nestedCsr.innerHTML = '<span id="deep-secret">deep</span>';
      csr.appendChild(nestedHost);

      const openSr = document.getElementById('x-open').attachShadow({ mode: 'open' });
      const insideOpen = document.createElement('div');
      insideOpen.id = 'closed-in-open';
      insideOpen.attachShadow({ mode: 'closed' }).innerHTML = '<em id="secret-em">ok</em>';
      openSr.appendChild(insideOpen);
      window.__ready = true;
    </script>
  </body>
</html>`;
  const url = 'data:text/html,' + encodeURIComponent(html);
  const { targetId } = await browser.cdp.send('Target.createTarget', { url });
  const session = await browser.attachSession(targetId);

  // Guard blocks Runtime.enable pre-wire with CommandBlockedError.
  await assert.rejects(
    session.send('Runtime.enable'),
    (e: unknown) => e instanceof CommandBlockedError && e.method === 'Runtime.enable',
  );

  const world = createIsolatedWorld(session, {
    worldName: 'closed-shadow-e2e',
    scope: 'target',
    verification: 'none',
  });
  await poll(
    async () => {
      const ok = await world.evaluate<boolean>(
        () =>
          document.readyState === 'complete' &&
          Boolean(
            (
              document.getElementById('same-iframe') as HTMLIFrameElement | null
            )?.contentDocument?.getElementById('inner-btn'),
          ) &&
          Boolean(
            (
              document.getElementById('clipped-iframe') as HTMLIFrameElement | null
            )?.contentDocument?.getElementById('below-clip'),
          ),
      );
      return ok || undefined;
    },
    { timeout: 5000 },
    'page and iframes ready',
  );

  // 1) DOMSnapshotDocumentView.ownerNode & parentDocument.
  const rawSnap = await session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
  const snap = parseDOMSnapshot(rawSnap);
  assert.ok(snap.documents.length >= 3);
  assert.equal(snap.documents[0]!.ownerNode, undefined);
  const childDoc = snap.documents.find((d) => d.ownerNode?.attribute('id') === 'same-iframe')!;
  assert.ok(childDoc);
  assert.equal(childDoc.ownerNode?.tag, 'iframe');
  assert.equal(childDoc.ownerNode?.attribute('id'), 'same-iframe');
  assert.equal(childDoc.ownerNode?.childDocument, childDoc);
  assert.equal(childDoc.parentDocument, snap.documents[0]);

  // 2) discoverClosedShadowRoots + withClosedShadowRoots with verification: 'none' (zero globalThis writes).
  const globalsBefore = await world.evaluate<string[]>(() =>
    Object.getOwnPropertyNames(globalThis).sort(),
  );
  const discovery = await discoverClosedShadowRoots(world);
  assert.equal(discovery.entries.length, 3);
  const shadowCheck = await withClosedShadowRoots(
    world,
    (shadow) => {
      const host = document.getElementById('x-closed')!;
      const label = document.getElementById('slotted-label')!;
      const sr = shadow.shadowRootOf(host);
      const btn = sr?.getElementById('closed-btn') ?? null;
      const slot = shadow.assignedSlotOf(label);
      const nestedHost = sr?.getElementById('nested-host') ?? null;
      const deepText = shadow.shadowRootOf(nestedHost)?.getElementById('deep-secret')?.textContent;
      const openHost = document.getElementById('x-open')!;
      const closedInOpen = openHost.shadowRoot?.getElementById('closed-in-open') ?? null;
      const emText = shadow.shadowRootOf(closedInOpen)?.getElementById('secret-em')?.textContent;
      return {
        hasSr: Boolean(sr),
        slotTag: slot?.tagName ?? null,
        inClosedBtn: shadow.isInComposedTree(label, btn),
        inHost: shadow.isInComposedTree(label, host),
        deepText,
        emText,
      };
    },
    undefined,
    { discovered: discovery },
  );
  assert.deepEqual(shadowCheck, {
    hasSr: true,
    slotTag: 'SLOT',
    inClosedBtn: true,
    inHost: true,
    deepText: 'deep',
    emText: 'ok',
  });
  const globalsAfter = await world.evaluate<string[]>(() =>
    Object.getOwnPropertyNames(globalThis).sort(),
  );
  assert.deepEqual(globalsAfter, globalsBefore);

  // 3) hitTestPoint + inspectScrollContext across main frame, <input type="number"> and same-origin iframe.
  const pool = createIsolatedWorldPool(session, { verification: 'none', worldName: 'hit-pool' });
  const numHit = await hitTestPoint(session, 40, 20);
  assert.equal(numHit?.tag, 'input');
  assert.equal(numHit?.wheelMutable, true);
  assert.equal(numHit?.opaqueHost, false);

  const scrollerHit = await hitTestPoint(session, 50, 95, {
    worldPool: pool,
    includeScrollContext: true,
    includeClosedShadow: true,
    discovered: discovery,
  });
  assert.equal(scrollerHit?.scrollContext?.scrollContainer.id, 'scroller');
  assert.equal(scrollerHit?.scrollContext?.scrollContainer.canScrollY, true);
  assert.equal(scrollerHit?.scrollContext?.inViewport, true);

  // Direct hit on a scrollable <textarea> reports the <textarea> itself as scrollContainer.
  const textareaHit = await hitTestPoint(session, 300, 40, {
    worldPool: pool,
    includeScrollContext: true,
    discovered: discovery,
  });
  assert.equal(textareaHit?.tag, 'textarea');
  assert.equal(textareaHit?.scrollContext?.scrollContainer.tag, 'textarea');
  assert.equal(textareaHit?.scrollContext?.scrollContainer.id, 'notes');
  assert.equal(textareaHit?.scrollContext?.scrollContainer.canScrollY, true);

  const iframeHit = await hitTestPoint(session, 40, 215, {
    worldPool: pool,
    includeScrollContext: true,
  });
  assert.equal(iframeHit?.frameId, childDoc.frameId);
  assert.equal(iframeHit?.tag, 'button');
  assert.equal(iframeHit?.scrollContext?.frameId, childDoc.frameId);
  assert.equal(iframeHit?.scrollContext?.reachedTopViewport, true);
  assert.ok((iframeHit?.scrollContext?.viewportClip.y ?? 0) >= 200);

  // Direct inspectScrollContext on #box-in-scroller.
  const boxNode = snap.rootDocument!.nodes();
  let boxId: number | undefined;
  for (const n of boxNode) {
    if (n.attribute('id') === 'box-in-scroller') {
      boxId = n.backendNodeId;
      break;
    }
  }
  assert.ok(boxId);
  const directScroll = await inspectScrollContext(
    session,
    { backendNodeId: boxId, frameId: targetId },
    { world },
  );
  assert.equal(directScroll.scrollContainer.id, 'scroller');
  assert.ok(
    typeof directScroll.scrollContainer.backendNodeId === 'number' &&
      directScroll.scrollContainer.backendNodeId > 0,
  );
  assert.equal(
    scrollerHit?.scrollContext?.scrollContainer.backendNodeId,
    directScroll.scrollContainer.backendNodeId,
  );

  // includeSelf: false on scrollable <textarea id="notes"> returns the outer document container.
  const outerOfTextarea = await inspectScrollContext(
    session,
    { backendNodeId: textareaHit!.backendNodeId, frameId: targetId },
    { world, includeSelf: false },
  );
  assert.equal(outerOfTextarea.scrollContainer.isDocument, true);
  assert.notEqual(
    outerOfTextarea.scrollContainer.backendNodeId,
    textareaHit!.scrollContext!.scrollContainer.backendNodeId,
  );

  // Two distinct scroll panels have distinct scrollContainer.backendNodeId values.
  const panelAHit = await hitTestPoint(session, 280, 80, {
    worldPool: pool,
    includeScrollContext: true,
  });
  const panelBHit = await hitTestPoint(session, 380, 80, {
    worldPool: pool,
    includeScrollContext: true,
  });
  assert.ok(panelAHit?.scrollContext?.scrollContainer.backendNodeId);
  assert.ok(panelBHit?.scrollContext?.scrollContainer.backendNodeId);
  assert.notEqual(
    panelAHit!.scrollContext!.scrollContainer.backendNodeId,
    panelBHit!.scrollContext!.scrollContainer.backendNodeId,
  );

  // Parent-frame overflow:hidden ancestor clips child iframe node (#below-clip) out of viewport.
  const clippedDoc = snap.documents.find((d) => d.ownerNode?.attribute('id') === 'clipped-iframe');
  assert.ok(clippedDoc);
  let belowClipId: number | undefined;
  for (const n of clippedDoc.nodes()) {
    if (n.attribute('id') === 'below-clip') {
      belowClipId = n.backendNodeId;
      break;
    }
  }
  assert.ok(belowClipId);
  const clippedIframeCtx = await inspectScrollContext(
    session,
    { backendNodeId: belowClipId, frameId: clippedDoc.frameId },
    { worldPool: pool },
  );
  assert.equal(clippedIframeCtx.reachedTopViewport, true);
  assert.equal(clippedIframeCtx.inViewport, false);
  assert.ok(clippedIframeCtx.containerViewportClip.height <= 51);

  // withClosedShadowRoots({ nodeBackendIds }) & callOnNodes({ includeClosedShadow: true }) with zero globalThis writes.
  let slottedLabelId: number | undefined;
  for (const n of snap.rootDocument!.nodes()) {
    if (n.attribute('id') === 'slotted-label') {
      slottedLabelId = n.backendNodeId;
      break;
    }
  }
  assert.ok(slottedLabelId);
  const combo = await withClosedShadowRoots(
    world,
    (shadow, _arg, nodes) => ({
      nodeTag: (nodes[0] as globalThis.Element | null)?.tagName ?? null,
      slotTag: shadow.assignedSlotOf(nodes[0])?.tagName ?? null,
    }),
    undefined,
    { discovered: discovery, nodeBackendIds: [slottedLabelId] },
  );
  assert.deepEqual(combo, { nodeTag: 'SPAN', slotTag: 'SLOT' });

  const batchWithShadow = await world.callOnNodes(
    [slottedLabelId],
    (el, _arg, shadow) => shadow.assignedSlotOf(el)?.tagName ?? null,
    undefined,
    { includeClosedShadow: true, discovered: discovery },
  );
  assert.deepEqual(batchWithShadow, [{ ok: true, backendNodeId: slottedLabelId, value: 'SLOT' }]);

  // withClosedShadowRootsAcrossFrames across main frame + child iframe with closed shadow roots in both.
  const multiFrameShadow = await withClosedShadowRootsAcrossFrames<number>(
    session,
    [targetId, childDoc.frameId],
    (shadow) => shadow.roots.length,
    undefined,
    { verification: 'none' },
  );
  assert.equal(multiFrameShadow[0]!.status, 'ok');
  assert.equal(multiFrameShadow[1]!.status, 'ok');
  if (multiFrameShadow[0]!.status === 'ok') assert.equal(multiFrameShadow[0]!.value, 3);
  if (multiFrameShadow[1]!.status === 'ok') assert.equal(multiFrameShadow[1]!.value, 1);

  // waitForFrame settles cleanly with zero *.enable and zero globalThis writes.
  const frameWait = await waitForFrame(session, { world });
  assert.ok(['raf', 'raf-timeout', 'hidden-timer'].includes(frameWait.mode));

  // 4) Mouse.wheel(onNotch) stops early inside InputScope.run() once #scroller scrolls past 100px.
  const scope = createInputScope(session, {
    pageEvents: false,
    pointer: { x: 100, y: 110 },
    policy: { mode: 'human', wheelProfile: 'wheel', wheelNotch: 100, pause: [0, 0] },
  });
  let observedNotches = 0;
  const wheelReport = await scope.run(async ({ mouse }) => {
    await mouse.wheel(0, 1200, {
      onNotch: async (_index, ctx) => {
        observedNotches++;
        await waitForFrame(session, { world });
        await ctx.pace();
        const top = await world.evaluate<number>(
          () => document.getElementById('scroller')!.scrollTop,
        );
        if (top >= 100) return false;
      },
    });
  });
  assert.equal(wheelReport.status, 'completed');
  assert.ok(observedNotches >= 1 && observedNotches < 12);

  await session.detach();
  await browser.drain();
  assert.equal(
    sends.some((m) => /^(DOM|Runtime|Page|Debugger)\.enable$/.test(m)),
    false,
  );
});

test('Element.click() reaches slotted light-DOM children inside open and closed Shadow DOM, and human wheelIntoView avoids mutating <input type="number">', async () => {
  await using browser = await Browser.launch({ headless: true });
  const tab = await browser.newTab();
  await tab.setContent(`<!doctype html>
<html>
  <head><style>
    body { margin: 0; }
    #qty { position: fixed; top: 10px; left: 10px; width: 140px; height: 40px; }
    #open-host, #closed-host { display: block; margin-top: 80px; }
    #closed-panel-host { display: block; margin-top: 24px; }
    #far { margin-top: 1600px; width: 120px; height: 40px; }
  </style></head>
  <body>
    <input id="qty" type="number" value="5" />
    <div id="open-host"><span id="open-slotted">Open Click</span></div>
    <div id="closed-host"><span id="closed-slotted">Closed Click</span></div>
    <div id="closed-panel-host"><div style="height:600px"></div><button id="slotted-in-closed-panel">Slotted Deep</button></div>
    <button id="far">Far Target</button>
    <script>
      window.__clicks = [];
      for (const [id, mode] of [['open-host', 'open'], ['closed-host', 'closed']]) {
        const sr = document.getElementById(id).attachShadow({ mode });
        const btn = document.createElement('button');
        btn.id = mode + '-btn';
        btn.style.cssText = 'display:inline-block;padding:12px 24px';
        btn.innerHTML = '<slot></slot>';
        btn.addEventListener('click', () => window.__clicks.push(mode));
        sr.appendChild(btn);
      }
      const panelSr = document.getElementById('closed-panel-host').attachShadow({ mode: 'closed' });
      const panel = document.createElement('div');
      panel.id = 'closed-scroll-panel';
      panel.style.cssText = 'width:240px;height:120px;overflow:auto;border:1px solid #888';
      panel.innerHTML = '<slot></slot>';
      panelSr.appendChild(panel);
      window.__closedPanel = panel;
      document.getElementById('qty').addEventListener('input', () => window.__qtyChanged = true);
    </script>
  </body>
</html>`);

  // Clicking both open and closed shadow buttons (whose centers hit the projected light-DOM <span>) succeeds.
  await tab.locator('#open-btn').click({ timeout: 5000 });
  await tab.locator('#closed-btn').click({ timeout: 5000 });
  assert.deepEqual(
    await tab.evaluate(() => (window as unknown as { __clicks: string[] }).__clicks),
    ['open', 'closed'],
  );

  // Human-mode scrollIntoView on a light-DOM element projected through a closed <slot> scrolls the
  // closed shadow panel itself rather than falling back to the document viewport.
  tab.setInputPolicy({ mode: 'human', pause: [0, 0] });
  const slottedDeep = await tab.waitForSelector('#slotted-in-closed-panel', { timeout: 5000 });
  await slottedDeep.scrollIntoView({ timeout: 5000 });
  const panelScrollTop = await tab.evaluate(
    () => (window as unknown as { __closedPanel: HTMLElement }).__closedPanel.scrollTop,
  );
  assert.ok(panelScrollTop > 0, 'closed shadow scroll panel scrolled to reveal slotted target');

  // Human-mode scrollIntoView when pointer sits on <input type="number"> moves to safe anchor and keeps value = "5".
  await tab.mouse.move(60, 30);
  const far = await tab.waitForSelector('#far', { timeout: 5000 });
  await far.scrollIntoView({ timeout: 5000 });
  const state = await tab.evaluate(() => ({
    qty: (document.getElementById('qty') as HTMLInputElement).value,
    qtyChanged: Boolean((window as unknown as { __qtyChanged?: boolean }).__qtyChanged),
    farTop: document.getElementById('far')!.getBoundingClientRect().top,
  }));
  assert.equal(state.qty, '5');
  assert.equal(state.qtyChanged, false);
  assert.ok(state.farTop >= 0 && state.farTop < 1000);

  // Dynamically attaching a closed (or open) ShadowRoot scrollable modal on first scroll notch
  // must stop wheelIntoView immediately after notch 0 without scrolling inside the modal.
  for (const mode of ['open', 'closed'] as const) {
    const modalTab = await browser.newTab();
    await modalTab.setContent(`<!doctype html>
<html>
  <head><style>
    body { margin: 0; height: 3200px; }
    #modal-host { position: fixed; inset: 0; pointer-events: none; z-index: 9999; }
    #far-target { margin-top: 2400px; width: 120px; height: 40px; }
  </style></head>
  <body>
    <div id="modal-host"></div>
    <button id="far-target">Far Target</button>
    <script>
      window.__modalScrollEl = null;
      window.__attached = false;
      window.addEventListener('scroll', () => {
        if (window.__attached) return;
        window.__attached = true;
        const host = document.getElementById('modal-host');
        host.style.pointerEvents = 'auto';
        const sr = host.attachShadow({ mode: ${JSON.stringify(mode)} });
        const scroller = document.createElement('div');
        scroller.id = 'modal-scroll';
        scroller.style.cssText = 'position:fixed;inset:0;overflow:auto;background:rgba(0,0,0,0.2)';
        scroller.innerHTML = '<slot></slot>';
        sr.appendChild(scroller);
        const tall = document.createElement('div');
        tall.style.height = '4000px';
        tall.textContent = 'Modal Content';
        host.appendChild(tall);
        window.__modalScrollEl = scroller;
      });
    </script>
  </body>
</html>`);
    modalTab.setInputPolicy({
      mode: 'human',
      wheelProfile: 'wheel',
      wheelNotch: 100,
      pause: [0, 0],
    });
    const farTarget = await modalTab.waitForSelector('#far-target', { timeout: 5000 });
    await farTarget.scrollIntoView({ timeout: 5000 });
    const modalState = await modalTab.evaluate(() => ({
      attached: Boolean((window as unknown as { __attached?: boolean }).__attached),
      modalScrollTop:
        (window as unknown as { __modalScrollEl?: HTMLElement | null }).__modalScrollEl
          ?.scrollTop ?? 0,
    }));
    assert.equal(modalState.attached, true, `modal attached in ${mode} mode`);
    assert.equal(
      modalState.modalScrollTop,
      0,
      `wheelIntoView must not scroll dynamically attached ${mode}-shadow modal`,
    );
    await modalTab.close();
  }
});
