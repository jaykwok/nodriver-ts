import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CommandBlockedError,
  composeBeforeSend,
  createCommandGuard,
  createInputScope,
  InputActionError,
  Mouse,
  parseDOMSnapshot,
  READ_ONLY_BLOCKED_COMMANDS,
  type MouseWheelNotchContext,
  type MouseWheelOptions,
} from '../../src/index.ts';
import { ScriptedChrome, type RecordedCommand } from '../../src/testing/index.ts';
import type { Protocol } from 'devtools-protocol';

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function wheelTarget() {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({ attach: 'none' });
  const session = await browser.attachSession(browser.pageTargets[0]!.targetId);
  chrome.handle(
    'Page.getLayoutMetrics',
    () =>
      ({
        cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0, scale: 1 },
        cssLayoutViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 },
      }) as Protocol.Page.GetLayoutMetricsResponse,
  );
  chrome.handle('Input.dispatchMouseEvent', () => {});
  return {
    chrome,
    browser,
    session,
    wheels: () =>
      (
        chrome.commands.filter(
          (c) =>
            c.method === 'Input.dispatchMouseEvent' &&
            (c.params as Protocol.Input.DispatchMouseEventRequest).type === 'mouseWheel',
        ) as RecordedCommand<'Input.dispatchMouseEvent'>[]
      ).map((c) => c.params),
    async [Symbol.asyncDispose]() {
      await browser.close();
      await chrome.close();
    },
  };
}

test('Mouse.wheel onNotch awaits each acknowledged notch and reports deltas and remaining counts', async () => {
  await using t = await wheelTarget();
  const mouse = new Mouse(t.session);
  mouse.behavior.configure({
    mode: 'human',
    wheelProfile: 'wheel',
    wheelNotch: 100,
    pause: [0, 0],
  });
  const sent = deferred();
  const reply = deferred();
  const reading = deferred();
  const read = deferred();
  t.chrome.replyOnce('Input.dispatchMouseEvent', async () => {
    sent.resolve();
    await reply.promise;
  });
  const seen: Array<{
    index: number;
    deltaX: number;
    deltaY: number;
    remaining: number;
    remainingX: number;
    remainingY: number;
  }> = [];
  const options: MouseWheelOptions = {
    onNotch: async (index, ctx) => {
      seen.push({
        index,
        deltaX: ctx.deltaX,
        deltaY: ctx.deltaY,
        remaining: ctx.remaining,
        remainingX: ctx.remainingX,
        remainingY: ctx.remainingY,
      });
      assert.equal(t.wheels().length, index + 1);
      if (index === 0) {
        reading.resolve();
        await read.promise;
      }
    },
  };
  const scrolling = mouse.wheel(100, 200, options);
  await sent.promise;
  assert.deepEqual(seen, []);
  reply.resolve();
  await reading.promise;
  assert.equal(t.wheels().length, 1);
  read.resolve();
  const report = await scrolling;
  assert.equal(report.status, 'completed');
  assert.equal(report.sent.wheels, 3);
  assert.deepEqual(seen, [
    { index: 0, deltaX: 0, deltaY: 100, remaining: 2, remainingX: 100, remainingY: 100 },
    { index: 1, deltaX: 0, deltaY: 100, remaining: 1, remainingX: 100, remainingY: 0 },
    { index: 2, deltaX: 100, deltaY: 0, remaining: 0, remainingX: 0, remainingY: 0 },
  ]);
  // Two inter-notch pauses (45ms each), zero trailing pause after the final notch.
  assert.equal(report.plannedMs, 90);
});

for (const asynchronous of [false, true])
  test(`Mouse.wheel onNotch returning false stops cleanly and skips unconsumed delay, async=${asynchronous}`, async () => {
    await using t = await wheelTarget();
    const mouse = new Mouse(t.session);
    mouse.behavior.configure({
      mode: 'human',
      wheelProfile: 'wheel',
      wheelNotch: 100,
      pause: [400, 400],
    });
    const indices: number[] = [];
    const started = performance.now();
    const report = await mouse.wheel(0, 400, {
      onNotch: (index) => {
        indices.push(index);
        const decision = index === 0 ? false : true;
        return asynchronous ? Promise.resolve(decision) : decision;
      },
    });
    const elapsed = performance.now() - started;
    assert.equal(report.status, 'completed');
    assert.equal(report.sent.wheels, 1);
    assert.equal(report.plannedMs, 0);
    assert.ok(elapsed < 350, `trailing notch pause was not skipped (${elapsed}ms)`);
    assert.deepEqual(indices, [0]);
  });

test('Mouse.wheel context.pace() consumes boundary delay once, handles explicit ms, final notch, and stale calls', async () => {
  await using t = await wheelTarget();
  const mouse = new Mouse(t.session);
  mouse.behavior.configure({
    mode: 'human',
    wheelProfile: 'wheel',
    wheelNotch: 100,
    pause: [10, 10],
  });
  let escaped!: MouseWheelNotchContext;
  const order: string[] = [];
  const report = await mouse.wheel(0, 300, {
    onNotch: async (index, ctx) => {
      escaped = ctx;
      if (index === 0) {
        order.push('before-auto-pace');
        await ctx.pace();
        // Second no-arg call is an idempotent no-op.
        await ctx.pace();
        order.push('after-auto-pace');
      } else if (index === 1) {
        await assert.rejects(() => ctx.pace(-1), RangeError);
        await assert.rejects(() => ctx.pace(NaN), RangeError);
        await assert.rejects(() => ctx.pace(Infinity), RangeError);
        await ctx.pace(20);
        order.push('after-explicit-pace');
      } else {
        // Last notch resolves in 0 ms.
        assert.equal(ctx.remaining, 0);
        await ctx.pace();
        order.push('after-last-pace');
      }
    },
  });
  assert.equal(report.status, 'completed');
  assert.equal(report.sent.wheels, 3);
  // Boundary 0: 45 + 10 = 55ms (once); boundary 1: explicit 20ms; boundary 2 (last): 0ms.
  assert.equal(report.plannedMs, 75);
  assert.deepEqual(order, [
    'before-auto-pace',
    'after-auto-pace',
    'after-explicit-pace',
    'after-last-pace',
  ]);
  await assert.rejects(() => escaped.pace(), /already completed/i);
});

test('Mouse.wheel onNotch works inside InputScope.run(), propagates errors as InputActionError, and respects abort/timeout', async () => {
  await using t = await wheelTarget();
  const scope = createInputScope(t.session, {
    pageEvents: false,
    pointer: { x: 200, y: 200 },
    policy: { mode: 'human', scrollSteps: [3, 3], pause: [0, 0] },
  });
  const indices: number[] = [];
  const report = await scope.run(async ({ mouse }) => {
    await mouse.wheel(0, 90, {
      onNotch: (index) => {
        indices.push(index);
        return index < 1;
      },
    });
    await mouse.wheel(0, 90, {
      onNotch: (index) => {
        indices.push(index);
        return false;
      },
    });
  });
  assert.equal(report.status, 'completed');
  assert.deepEqual(indices, [0, 1, 0]);
  assert.equal(report.sent.wheels, 3);

  // Sync/async throw in onNotch wraps in InputActionError without replaying the packet.
  const boom = new Error('overlay detected');
  for (const asynchronous of [false, true]) {
    const error = await scope
      .run(async ({ mouse }) => {
        await mouse.wheel(0, 90, {
          onNotch: () => {
            if (asynchronous) return Promise.reject(boom);
            throw boom;
          },
        });
      })
      .catch((e: unknown) => e);
    assert.ok(error instanceof InputActionError);
    assert.equal(error.cause, boom);
    assert.equal(error.report.sent.wheels, 1);
    assert.equal((await error.cleanup).status, 'completed');
  }

  // Abort during pending onNotch stops immediately and never dispatches later notches.
  const controller = new AbortController();
  const entered = deferred();
  const gate = deferred();
  const stopReason = new Error('cancel scroll');
  const pending = scope
    .run(async ({ mouse }) => {
      await mouse.wheel(0, 90, {
        signal: controller.signal,
        onNotch: async () => {
          entered.resolve();
          await gate.promise;
        },
      });
    })
    .catch((e: unknown) => e);
  await entered.promise;
  controller.abort(stopReason);
  const aborted = await pending;
  assert.ok(aborted instanceof InputActionError);
  assert.equal(aborted.cause, stopReason);
  assert.equal(aborted.report.sent.wheels, 1);
  assert.equal((await aborted.cleanup).status, 'completed');
  gate.resolve();

  // Instant mode invokes onNotch once with remaining === 0 when wheelNotch is unset;
  // when wheelNotch IS configured, instant + onNotch uses notchPlan with 0 ms delay for the same
  // per-notch guard path as human mode (while instant without onNotch keeps a single packet).
  const instantMouse = new Mouse(t.session);
  let instantCalls = 0;
  await instantMouse.wheel(0, 120, {
    onNotch: async (index, ctx) => {
      instantCalls++;
      assert.equal(index, 0);
      assert.equal(ctx.deltaY, 120);
      assert.equal(ctx.remaining, 0);
      assert.equal(ctx.remainingY, 0);
      await ctx.pace();
    },
  });
  assert.equal(instantCalls, 1);

  instantMouse.behavior.configure({ mode: 'instant', wheelProfile: 'wheel', wheelNotch: 100 });
  const instantNotches: Array<[number, number, number]> = [];
  const notchInstantReport = await instantMouse.wheel(0, 300, {
    onNotch: async (index, ctx) => {
      instantNotches.push([index, ctx.deltaY, ctx.remaining]);
      await ctx.pace();
      if (index === 1) return false;
    },
  });
  assert.equal(notchInstantReport.status, 'completed');
  assert.equal(notchInstantReport.sent.wheels, 2);
  assert.equal(notchInstantReport.plannedMs, 0);
  assert.deepEqual(instantNotches, [
    [0, 100, 2],
    [1, 100, 1],
  ]);

  const wheelsBeforeSingle = t.wheels().length;
  const singleInstantReport = await instantMouse.wheel(0, 300);
  assert.equal(singleInstantReport.sent.wheels, 1);
  assert.equal(t.wheels().length, wheelsBeforeSingle + 1);
  assert.equal(t.wheels().at(-1)!.deltaY, 300);

  assert.throws(
    () => instantMouse.wheel(0, 50, { onNotch: 'bad' as unknown as MouseWheelOptions['onNotch'] }),
    TypeError,
  );
});

test('createCommandGuard and composeBeforeSend block commands pre-wire with zero wire debt', async () => {
  assert.deepEqual(READ_ONLY_BLOCKED_COMMANDS, [
    'Runtime.enable',
    'Debugger.enable',
    'Page.addScriptToEvaluateOnNewDocument',
  ]);
  const blockedLog: Array<[string, string | undefined]> = [];
  const observedSends: string[] = [];
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect({
    attach: 'none',
    beforeSend: composeBeforeSend(
      undefined,
      createCommandGuard({
        extraBlocked: ['DOM.enable', 'Profiler.*'],
        onBlocked: (method, _params, sessionId) => {
          blockedLog.push([method, sessionId]);
        },
      }),
      (method) => {
        if (method === 'Page.reload') throw new Error('custom reload block');
      },
    ),
    observe: {
      onSend: ({ method }) => {
        observedSends.push(method);
      },
    },
  });
  try {
    const session = await browser.attachSession(browser.pageTargets[0]!.targetId);
    for (const method of [
      'Runtime.enable',
      'Debugger.enable',
      'Page.addScriptToEvaluateOnNewDocument',
      'DOM.enable',
      'Profiler.start',
    ] as const) {
      await assert.rejects(
        session.send(method as 'Runtime.enable'),
        (err: unknown) =>
          err instanceof CommandBlockedError &&
          err.method === method &&
          err.sessionId === session.id,
      );
    }
    await assert.rejects(session.send('Page.reload'), /custom reload block/);
    assert.equal(browser.cdp.connection.unansweredCount, 0);
    assert.equal(browser.cdp.connection.pendingCount, 0);
    assert.deepEqual(
      blockedLog.map(([m]) => m),
      [
        'Runtime.enable',
        'Debugger.enable',
        'Page.addScriptToEvaluateOnNewDocument',
        'DOM.enable',
        'Profiler.start',
      ],
    );
    assert.ok(!observedSends.includes('Runtime.enable'));
    assert.ok(!chrome.commands.some((c) => c.method === 'Runtime.enable'));
    assert.ok(!chrome.commands.some((c) => c.method === 'Page.reload'));

    // Wildcard suffix + allow override + custom onBlocked throw + eager validation.
    const suffixGuard = createCommandGuard({
      blocked: ['*.enable'],
      allow: ['Page.enable'],
    });
    assert.doesNotThrow(() => suffixGuard('Page.enable', undefined, 's1'));
    assert.throws(() => suffixGuard('DOM.enable', undefined, 's1'), CommandBlockedError);

    const allowlistGuard = createCommandGuard({
      blocked: ['*'],
      allow: ['DOM.describeNode', 'Runtime.*'],
    });
    assert.doesNotThrow(() => allowlistGuard('DOM.describeNode', undefined, 's1'));
    assert.doesNotThrow(() => allowlistGuard('Runtime.evaluate', undefined, 's1'));
    assert.throws(() => allowlistGuard('Page.navigate', undefined, 's1'), CommandBlockedError);

    assert.throws(() => createCommandGuard({ blocked: [''] }), TypeError);
    assert.throws(() => createCommandGuard({ blocked: ['Runtime.*.foo'] }), TypeError);
    assert.throws(() => createCommandGuard({ onBlocked: 'nope' as never }), TypeError);
    assert.throws(() => composeBeforeSend('bad' as never), TypeError);
  } finally {
    await browser.close();
    await chrome.close();
  }
});

test('DOMSnapshotDocumentView.ownerNode and parentDocument provide O(1) reverse frame lookup', () => {
  const raw: Protocol.DOMSnapshot.CaptureSnapshotResponse = {
    strings: [
      '',
      'HTML',
      'IFRAME',
      'DIV',
      'https://top.example/',
      'https://mid.example/',
      'https://leaf.example/',
      'frame-top',
      'frame-mid',
      'frame-leaf',
      'id',
      'mid-frame',
      'leaf-frame',
    ],
    documents: [
      {
        documentURL: 4,
        title: 0,
        baseURL: 4,
        contentLanguage: 0,
        encodingName: 0,
        publicId: 0,
        systemId: 0,
        frameId: 7,
        nodes: {
          parentIndex: [-1, 0],
          nodeType: [1, 1],
          nodeName: [1, 2],
          nodeValue: [0, 0],
          backendNodeId: [10, 11],
          attributes: [[], [10, 11]],
          contentDocumentIndex: { index: [1, 0, 99], value: [1, 0, 42] },
        },
        layout: {
          nodeIndex: [],
          styles: [],
          bounds: [],
          text: [],
          stackingContexts: { index: [] },
        },
        textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] },
      },
      {
        documentURL: 5,
        title: 0,
        baseURL: 5,
        contentLanguage: 0,
        encodingName: 0,
        publicId: 0,
        systemId: 0,
        frameId: 8,
        nodes: {
          parentIndex: [-1, 0],
          nodeType: [1, 1],
          nodeName: [1, 2],
          nodeValue: [0, 0],
          backendNodeId: [20, 21],
          attributes: [[], [10, 12]],
          contentDocumentIndex: { index: [1], value: [2] },
        },
        layout: {
          nodeIndex: [],
          styles: [],
          bounds: [],
          text: [],
          stackingContexts: { index: [] },
        },
        textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] },
      },
      {
        documentURL: 6,
        title: 0,
        baseURL: 6,
        contentLanguage: 0,
        encodingName: 0,
        publicId: 0,
        systemId: 0,
        frameId: 9,
        nodes: {
          parentIndex: [-1, 0],
          nodeType: [1, 1],
          nodeName: [1, 3],
          nodeValue: [0, 0],
          backendNodeId: [30, 31],
        },
        layout: {
          nodeIndex: [],
          styles: [],
          bounds: [],
          text: [],
          stackingContexts: { index: [] },
        },
        textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] },
      },
    ],
  };

  const snap = parseDOMSnapshot(raw);
  const top = snap.documents[0]!;
  const mid = snap.documents[1]!;
  const leaf = snap.documents[2]!;

  assert.equal(top.ownerNode, undefined);
  assert.equal(top.parentDocument, undefined);

  assert.equal(mid.ownerNode?.backendNodeId, 11);
  assert.equal(mid.ownerNode?.attribute('id'), 'mid-frame');
  assert.equal(mid.ownerNode?.childDocument, mid);
  assert.equal(mid.parentDocument, top);

  assert.equal(leaf.ownerNode?.backendNodeId, 21);
  assert.equal(leaf.ownerNode?.attribute('id'), 'leaf-frame');
  assert.equal(leaf.ownerNode?.childDocument, leaf);
  assert.equal(leaf.parentDocument, mid);
  assert.equal(leaf.parentDocument?.parentDocument, top);
});
