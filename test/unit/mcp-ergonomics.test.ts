import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { expect } from '../fixtures/expect.ts';
import { Frame } from '../../src/page/frames.ts';
import { waitForFrame } from '../../src/page/wait-for-frame.ts';
import { Browser } from '../../src/browser/browser.ts';
import { Element } from '../../src/dom/element.ts';
import { ActionabilityError, StaleElementError, TimeoutError } from '../../src/errors.ts';
import { InputActionError } from '../../src/input/behavior.ts';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from '../../src/mcp/manager.ts';
import { OperationQueue } from '../../src/mcp/queue.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/mcp/session.ts';
import { encodePng } from '../../src/mcp/png.ts';
import { renderSnapshot, selectNodes } from '../../src/mcp/snapshot.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const reported = (reply: CallToolResult) => reply.structuredContent as Record<string, any>;
const replyText = (reply: CallToolResult) =>
  (reply.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text ?? '';

const domNode = (
  backendNodeId: number,
  nodeName = 'DIV',
  attributes?: string[],
): Protocol.DOM.Node => ({
  nodeId: backendNodeId,
  backendNodeId,
  nodeType: 1,
  nodeName,
  localName: nodeName.toLowerCase(),
  nodeValue: '',
  ...(attributes ? { attributes } : {}),
});

const frameTemplate = {
  loaderId: 'loader-1',
  url: 'https://child.test/frame',
  domainAndRegistry: '',
  securityOrigin: 'https://child.test',
  mimeType: 'text/html',
  secureContextType: 'Secure',
  crossOriginIsolatedContextType: 'NotIsolated',
  gatedAPIFeatures: [],
} satisfies Omit<Protocol.Page.Frame, 'id'>;

async function scriptedMcp(t: TestContext, options: BrowserSessionManagerOptions = {}) {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Network.enable', () => {});
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.insertText', () => {});
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.releaseObject', () => {});
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  const manager = new BrowserSessionManager(options);
  const { id } = manager.create('alice');
  const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  const client = new Client(
    { name: 'ergonomics', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => {
    await client.close();
    await manager.close();
    await browser.close().catch(() => {});
    await chrome.close();
  });
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const session = manager.session('alice', id);
  return { chrome, browser, manager, session, client, tool };
}

test('short t1/f1 aliases are emitted consistently, accept raw IDs, track titles, and never reuse closed aliases', async (t) => {
  const f = await scriptedMcp(t);
  const open1 = reported(await f.tool('browser_open'));
  expect(open1.tabId).toBe('t1');
  expect(open1.frames[0].frameId).toBe('f1');
  // Compact tabInfo on browser_open omits inputPolicy & lastInput.
  expect(open1.inputPolicy).toBeUndefined();
  expect(open1.lastInput).toBeUndefined();

  const rawTab1 = f.session.tab('t1');
  expect(rawTab1.id).not.toBe('t1');

  // Target.targetInfoChanged passively updates title with zero extra CDP calls.
  f.chrome.emit('Target.targetInfoChanged', {
    targetInfo: {
      targetId: rawTab1.id,
      type: 'page',
      title: 'Dashboard Home',
      url: 'about:blank',
      attached: true,
      canAccessOpener: false,
    },
  });
  await sleep(10);

  // browser_tabs returns full tabInfo including title & inputPolicy.
  const tabs = reported(await f.tool('browser_tabs'));
  const t1Info = tabs.tabs.find((x: any) => x.tabId === 't1');
  expect(t1Info).toMatchObject({
    tabId: 't1',
    title: 'Dashboard Home',
    inputPolicy: expect.objectContaining({ mode: 'instant' }),
  });

  // Raw CDP targetId and short alias resolve to the same internal state (network capture).
  expect(reported(await f.tool('browser_network', { tabId: rawTab1.id, action: 'start' }))).toEqual(
    { capturing: true },
  );
  expect(reported(await f.tool('browser_network', { tabId: 't1', action: 'read' }))).toMatchObject({
    capturing: true,
    total: 0,
  });

  // Closing via raw ID emits canonical short alias "t1".
  expect(reported(await f.tool('browser_close_tab', { tabId: rawTab1.id }))).toEqual({
    closed: 't1',
  });

  // Next opened tab gets monotonic "t2", never reusing "t1".
  const open2 = reported(await f.tool('browser_open'));
  expect(open2.tabId).toBe('t2');
  const staleClose = await f.tool('browser_close_tab', { tabId: 't1' });
  expect(staleClose.isError).toBe(true);
  expect(reported(staleClose).error).toBe('DisconnectedError');
});

test('interactiveOnly preserves alert/status/live feedback subtrees while filtering non-feedback static text', () => {
  const nodes: Protocol.Accessibility.AXNode[] = [
    {
      nodeId: 'root',
      ignored: false,
      role: { type: 'role', value: 'RootWebArea' },
      name: { type: 'computedString', value: 'Login' },
      childIds: ['p', 'alert', 'live', 'btn'],
    },
    {
      nodeId: 'p',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'paragraph' },
      childIds: ['p-txt'],
    },
    {
      nodeId: 'p-txt',
      parentId: 'p',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'Enter your credentials' },
    },
    {
      nodeId: 'alert',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'alert' },
      name: { type: 'computedString', value: '' },
      childIds: ['alert-p'],
    },
    {
      nodeId: 'alert-p',
      parentId: 'alert',
      ignored: false,
      role: { type: 'role', value: 'paragraph' },
      childIds: ['alert-txt'],
    },
    {
      nodeId: 'alert-txt',
      parentId: 'alert-p',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'Invalid password' },
    },
    {
      nodeId: 'live',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'generic' },
      name: { type: 'computedString', value: 'Toast' },
      properties: [{ name: 'live', value: { type: 'token', value: 'polite' } }],
      childIds: ['live-dup', 'live-msg'],
    },
    {
      nodeId: 'live-dup',
      parentId: 'live',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'Toast' },
    },
    {
      nodeId: 'live-msg',
      parentId: 'live',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'Saved 3 items' },
    },
    {
      nodeId: 'btn',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Sign in' },
    },
  ];
  const { selected } = selectNodes(nodes, { interactiveOnly: true });
  expect(selected.map(({ node }) => [node.role?.value, node.name?.value ?? ''])).toEqual([
    ['alert', ''],
    ['StaticText', 'Invalid password'],
    ['generic', 'Toast'],
    ['StaticText', 'Saved 3 items'],
    ['button', 'Sign in'],
  ]);
});

test('snapshot password masking uses DOMSnapshot attributes when present and fails closed on missing nodes', async () => {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  let describeCalls = 0;
  chrome.handle('Page.getLayoutMetrics', () => ({
    cssVisualViewport: {
      pageX: 0,
      pageY: 400,
      clientWidth: 800,
      clientHeight: 600,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssLayoutViewport: { pageX: 0, pageY: 400, clientWidth: 800, clientHeight: 600 },
    cssContentSize: { x: 0, y: 0, width: 800, height: 1600 },
    layoutViewport: {} as never,
    visualViewport: {} as never,
    contentSize: {} as never,
  }));
  // Node 10 (password) & 11 (text) are in DOMSnapshot; node 12 is omitted from DOMSnapshot (must fallback & fail closed).
  chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        strings: [tab.mainFrame.id, 'Login Page', 'type', 'password', 'text'],
        documents: [
          {
            frameId: 0,
            title: 1,
            nodes: {
              backendNodeId: [10, 11],
              attributes: [
                [2, 3],
                [2, 4],
              ],
            },
            layout: {
              nodeIndex: [0, 1],
              bounds: [
                [10, 500, 100, 20],
                [10, 1500, 100, 20],
              ],
            },
            scrollOffsetY: 400,
          },
        ],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Password' },
        value: { type: 'string', value: 'super-secret' },
        backendDOMNodeId: 10,
      },
      {
        nodeId: '2',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Username' },
        value: { type: 'string', value: 'alice' },
        backendDOMNodeId: 11,
      },
      {
        nodeId: '3',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Missing from snapshot' },
        value: { type: 'string', value: 'must-mask-on-error' },
        backendDOMNodeId: 12,
      },
    ],
  }));
  chrome.handle('DOM.describeNode', (params) => {
    describeCalls++;
    if (params?.backendNodeId === 12) throw new Error('Node vanished');
    return { node: domNode(params?.backendNodeId ?? 1, 'INPUT', ['type', 'text']) };
  });
  const session = new BrowserMcpSession({
    acquire: async () => ({ browser, queue: new OperationQueue(), release: async () => {} }),
  });
  try {
    await session.run(new AbortController().signal, async () => {}, true);
    const snap = await session.snapshot(tab.id, { limit: 20, includeBoxes: false }, {});
    // Only node 12 (missing from DOMSnapshot) triggered DOM.describeNode; nodes 10 & 11 needed 0 calls!
    expect(describeCalls).toBe(1);
    expect(snap.nodes.map((n) => n.value)).toEqual(['••••', 'alice', '••••']);
    expect(snap.title).toBe('Login Page');
    expect(snap.scroll).toEqual({ x: 0, y: 400, width: 800, height: 1600 });
    expect(snap.nodes[0]!.box).toBeNull();
    expect(snap.nodes[1]!.box).toBeNull();
    expect(snap.nodes[1]!.offscreen).toBe(true);
    const rendered = renderSnapshot(snap);
    expect(rendered).toContain('("Login Page")');
    expect(rendered).toContain('Viewport 800x600 | Scroll y=400/1600 (40%)');
    expect(rendered).not.toContain('@');
    expect(rendered).toContain('- textbox "Username" [e2] offscreen value="alice"');
  } finally {
    await session.dispose();
    await browser.close();
    await chrome.close();
  }
});

test('browser_dialog with snapshot:true waits for pending queued action to settle before snapshotting', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const order: string[] = [];
  const holdAction = deferred<void>();
  let handled = false;

  f.chrome.handle('Page.handleJavaScriptDialog', () => {
    handled = true;
    order.push('dialog-handled');
    // Unblock the queued action asynchronously as Chrome would.
    setTimeout(() => {
      f.chrome.emit(
        'Page.javascriptDialogClosed',
        { frameId: tab.mainFrame.id, result: true, userInput: '' },
        tab.session.id,
      );
      order.push('action-settled');
      holdAction.resolve();
    }, 20);
  });
  f.chrome.handle('Accessibility.getFullAXTree', () => {
    order.push('snapshot-taken');
    return {
      nodes: [
        {
          nodeId: '1',
          ignored: false,
          role: { type: 'role', value: 'button' },
          name: { type: 'computedString', value: 'After Dialog' },
          backendDOMNodeId: 1,
        },
      ],
    };
  });

  // Start an action that triggers a dialog and stays pending on the queue.
  const pending = f.session.run(new AbortController().signal, (signal) =>
    f.session.act(tab, { waitFor: 'none', timeout: 5000, signal }, () => {
      queueMicrotask(() =>
        f.chrome.emit(
          'Page.javascriptDialogOpening',
          {
            frameId: tab.mainFrame.id,
            url: 'about:blank',
            message: 'Confirm?',
            type: 'confirm',
            hasBrowserHandler: true,
          },
          tab.session.id,
        ),
      );
      return holdAction.promise;
    }),
  );
  const pendingResult = await pending;
  expect(pendingResult.summary.pending).toBe(true);

  const reply = await f.tool('browser_dialog', { tabId, accept: true, snapshot: true });
  expect(reply.isError).toBeFalsy();
  expect(handled).toBe(true);
  expect(reported(reply)).toMatchObject({ handled: true, tabId: 't1' });
  expect(reported(reply).snapshot.nodes[0].name).toBe('After Dialog');
  expect(order).toEqual(['dialog-handled', 'action-settled', 'snapshot-taken']);
});

test('action snapshot follows child iframe and falls back to main frame when iframe detaches', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const childReady = tab.session.waitFor('Page.frameNavigated');
  f.chrome.emit(
    'Page.frameNavigated',
    {
      frame: { ...frameTemplate, id: 'child-raw', parentId: tab.mainFrame.id },
      type: 'Navigation',
    },
    tab.session.id,
  );
  await childReady;
  const childFrame = tab.frames.find((fr) => fr.id === 'child-raw')!;
  const childRef = f.session.addRef(
    new Element(childFrame, 55, childFrame.generation, tab.session),
  );

  const axFrameIds: string[] = [];
  f.chrome.handle('Accessibility.getFullAXTree', (params) => {
    axFrameIds.push(params?.frameId ?? '');
    return {
      nodes: [
        {
          nodeId: '1',
          ignored: false,
          role: { type: 'role', value: 'button' },
          name: {
            type: 'computedString',
            value: params?.frameId === 'child-raw' ? 'Inside Frame' : 'Main Page',
          },
          backendDOMNodeId: 55,
        },
      ],
    };
  });

  // 1. Hover in child frame with snapshot:true follows the child frame!
  t.mock.method(Element.prototype, 'hover', async () => {});
  const inChild = await f.tool('browser_hover', {
    tabId,
    ref: childRef,
    snapshot: true,
    snapshotMode: 'interactive',
  });
  expect(inChild.isError).toBeFalsy();
  expect(axFrameIds.at(-1)).toBe('child-raw');
  expect(reported(inChild).snapshot.frameId).toBe('f2');
  expect(reported(inChild).snapshot.nodes[0].name).toBe('Inside Frame');

  // 2. If the action detaches the child frame, snapshot falls back to the main frame!
  t.mock.method(Element.prototype, 'hover', async () => {
    f.chrome.emit('Page.frameDetached', { frameId: 'child-raw', reason: 'remove' }, tab.session.id);
    await sleep(10);
  });
  const afterDetach = await f.tool('browser_hover', { tabId, ref: childRef, snapshot: true });
  expect(afterDetach.isError).toBeFalsy();
  expect(axFrameIds.at(-1)).toBe(tab.mainFrame.id);
  expect(reported(afterDetach).snapshot.frameId).toBe('f1');
  expect(reported(afterDetach).snapshot.nodes[0].name).toBe('Main Page');
});

test('browser_wait supports already-detached ref, dialog interruption, url glob, and networkidle without Network.enable', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);

  // 1. Already-detached ref (expired document generation) satisfies state:'detached' and 'hidden' immediately.
  const staleRef = f.session.addRef(
    new Element(tab.mainFrame, 77, tab.mainFrame.generation, tab.session),
  );
  tab.mainFrame.invalidate();
  const detached = await f.tool('browser_wait', { tabId, ref: staleRef, state: 'detached' });
  expect(detached.isError).toBeFalsy();
  expect(reported(detached)).toMatchObject({
    matched: true,
    ref: staleRef,
    state: 'detached',
    tabId: 't1',
  });

  // Unknown ref still throws StaleElementError.
  const unknown = await f.tool('browser_wait', { tabId, ref: 'e999', state: 'detached' });
  expect(unknown.isError).toBe(true);
  expect(reported(unknown)).toMatchObject({ error: 'StaleElementError', retryable: true });

  // 2. URL glob match.
  tab.mainFrame.url = 'https://app.test/orders/42/confirm';
  const urlWait = await f.tool('browser_wait', { tabId, url: 'https://app.test/orders/*/confirm' });
  expect(urlWait.isError).toBeFalsy();
  expect(reported(urlWait)).toMatchObject({
    matched: true,
    url: 'https://app.test/orders/42/confirm',
  });

  // 3. loadState:'networkidle' uses passive Page.lifecycleEvent (never sends Network.enable!).
  f.chrome.handle('Runtime.callFunctionOn', () => ({ result: { type: 'boolean', value: true } }));
  f.chrome.emit(
    'Page.lifecycleEvent',
    {
      frameId: tab.mainFrame.id,
      loaderId: tab.mainFrame.loaderId,
      name: 'networkIdle',
      timestamp: 1,
    },
    tab.session.id,
  );
  await sleep(10);
  const idleWait = await f.tool('browser_wait', { tabId, loadState: 'networkidle' });
  expect(idleWait.isError).toBeFalsy();
  expect(reported(idleWait)).toMatchObject({ matched: true, loadState: 'networkidle' });
  expect(f.chrome.commands.some((c) => c.method === 'Network.enable')).toBe(false);

  // 4. Mid-wait JS dialog interrupts immediately instead of timing out!
  setTimeout(() => {
    f.chrome.emit(
      'Page.javascriptDialogOpening',
      {
        frameId: tab.mainFrame.id,
        url: tab.url,
        message: 'Session expired',
        type: 'alert',
        hasBrowserHandler: true,
      },
      tab.session.id,
    );
  }, 20);
  const interrupted = await f.tool('browser_wait', {
    tabId,
    url: 'https://never.test/*',
    timeout: 5000,
  });
  expect(interrupted.isError).toBeFalsy();
  expect(reported(interrupted)).toMatchObject({
    matched: false,
    interruptedByDialog: true,
    tabId: 't1',
    dialog: { type: 'alert', message: 'Session expired' },
  });
});

test('text waits execute the serialized probe and selector filtering precedes limits', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const rect = (shown: boolean) => ({ width: shown ? 10 : 0, height: 10 });
  const items = Array.from({ length: 502 }, (_, id) => ({
    id,
    tagName: 'BUTTON',
    nodeType: 1,
    children: [],
    shadowRoot: null,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => rect(id === 501),
    querySelectorAll: () => [],
  }));
  const text = { nodeType: 3, nodeValue: 'Order "ready"', parentElement: items[501] };
  const body = {
    tagName: 'BODY',
    nodeType: 1,
    textContent: text.nodeValue,
    shadowRoot: null,
    childNodes: [text],
    children: [],
  };
  const doc = { body, querySelectorAll: () => items };
  const style = () => ({ display: 'block', visibility: 'visible' });
  f.chrome.handle('Runtime.evaluate', (p) => ({
    result: {
      type: 'boolean',
      value: Function(
        'document',
        'getComputedStyle',
        'HTMLInputElement',
        `return (${p.expression})`,
      )(doc, style, class {}),
    },
  }));
  expect(reported(await f.tool('browser_wait', { tabId, text: 'Order "ready"' })).matched).toBe(
    true,
  );
  body.textContent = text.nodeValue = '';
  expect(reported(await f.tool('browser_wait', { tabId, textGone: 'Order "ready"' })).matched).toBe(
    true,
  );

  f.chrome.handle('DOM.getDocument', () => ({ root: domNode(1, '#document') }));
  let selected: typeof items = [];
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const search = Function(
      'document',
      'getComputedStyle',
      `return (${p.functionDeclaration})`,
    )(doc, style);
    selected = search(...(p.arguments ?? []).map((a) => a.value));
    return { result: { type: 'object', objectId: 'matches' } };
  });
  f.chrome.handle('Runtime.getProperties', () => ({
    result: selected.map((el, i) => ({
      name: String(i),
      configurable: true,
      enumerable: true,
      value: { type: 'object', objectId: String(el.id) },
    })),
  }));
  f.chrome.handle('DOM.describeNode', (p) => ({ node: domNode(Number(p?.objectId)) }));
  t.mock.method(f.session, 'describeMany', async (els: Element[]) =>
    els.map((el) => ({ id: el.backendNodeId })),
  );
  t.mock.method(f.session, 'describe', async (el: Element) => ({ id: el.backendNodeId }));
  expect(
    reported(
      await f.tool('browser_find', {
        tabId,
        selector: 'button',
        visible: true,
        enabled: true,
        limit: 1,
      }),
    ).elements,
  ).toEqual([{ id: 501 }]);
  expect(
    reported(await f.tool('browser_wait', { tabId, selector: 'button', state: 'visible' })).id,
  ).toBe(501);
  // The last visible match prevents the hidden wait from reporting success.
  expect(
    (await f.tool('browser_wait', { tabId, selector: 'button', state: 'hidden', timeout: 100 }))
      .isError,
  ).toBe(true);
  expect(tab.closed).toBe(false);
});

test('browser_find supports {role, name}, pre-limit visible/enabled filtering, batched describeMany, and allFrames', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const childReady = tab.session.waitFor('Page.frameNavigated');
  f.chrome.emit(
    'Page.frameNavigated',
    { frame: { ...frameTemplate, id: 'child-2', parentId: tab.mainFrame.id }, type: 'Navigation' },
    tab.session.id,
  );
  await childReady;

  let partialAxCalls = 0;
  let batchDescribeCalls = 0;
  f.chrome.handle('Accessibility.getFullAXTree', (params) => ({
    nodes:
      params?.frameId === 'child-2'
        ? [
            {
              nodeId: 'c1',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Save Draft' },
              backendDOMNodeId: 201,
            },
          ]
        : [
            {
              nodeId: 'm1',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Save Hidden' },
              backendDOMNodeId: 101,
            },
            {
              nodeId: 'm2',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Save Disabled' },
              backendDOMNodeId: 102,
            },
            {
              nodeId: 'm3',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Save Primary' },
              backendDOMNodeId: 103,
            },
          ],
  }));
  f.chrome.handle('Accessibility.getPartialAXTree', () => {
    partialAxCalls++;
    return { nodes: [] };
  });
  f.chrome.handle('DOM.resolveNode', (params) => ({
    object: { type: 'object', objectId: `obj-${params?.backendNodeId}` },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String(params.functionDeclaration ?? '');
    const ids = (params.arguments ?? [])
      .slice(1)
      .map((a: any) => Number(String(a.objectId ?? '').replace('obj-', '')));
    // Probe filter call
    if (fn.includes('spec.visible')) {
      return {
        result: {
          type: 'object',
          value: ids.map((id) => ({
            ok: true,
            value: {
              visible: id !== 101,
              enabled: id !== 102,
            },
          })),
        },
      };
    }
    // Batched describeMany call
    batchDescribeCalls++;
    return {
      result: {
        type: 'object',
        value: ids.map((id) => ({
          ok: true,
          value: {
            tag: 'button',
            text: `Button ${id}`,
            visible: true,
            enabled: true,
            inViewport: true,
          },
        })),
      },
    };
  });

  // Pre-limit visible+enabled filter skips 101 (hidden) & 102 (disabled), finds 103 + child 201 across allFrames!
  const found = await f.tool('browser_find', {
    tabId,
    selector: { role: 'button', name: 'save' },
    visible: true,
    enabled: true,
    allFrames: true,
    limit: 2,
  });
  expect(found.isError).toBeFalsy();
  const elements = reported(found).elements;
  expect(elements).toHaveLength(2);
  expect(elements.map((e: any) => [e.frameId, e.role, e.name, e.visible, e.enabled])).toEqual([
    ['f1', 'button', 'Save Primary', true, true],
    ['f2', 'button', 'Save Draft', true, true],
  ]);
  // Role query supplies AX info directly: zero getPartialAXTree calls!
  expect(partialAxCalls).toBe(0);
  // One batched call per frame (2 frames -> 2 calls, not N).
  expect(batchDescribeCalls).toBe(2);
  expect(f.chrome.commands.some((c) => c.method === 'Runtime.enable')).toBe(false);
});

test('browser_evaluate supports ref bound as el and rejects mismatched frameId', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const childReady = tab.session.waitFor('Page.frameNavigated');
  f.chrome.emit(
    'Page.frameNavigated',
    {
      frame: { ...frameTemplate, id: 'child-eval', parentId: tab.mainFrame.id },
      type: 'Navigation',
    },
    tab.session.id,
  );
  await childReady;
  const elRef = f.session.addRef(
    new Element(tab.mainFrame, 42, tab.mainFrame.generation, tab.session),
  );

  // Mismatched frameId is rejected.
  const mismatch = await f.tool('browser_evaluate', {
    tabId,
    frameId: 'child-eval',
    ref: elRef,
    script: 'return el.tagName;',
  });
  expect(mismatch.isError).toBe(true);
  expect(reported(mismatch).error).toBe('StaleElementError');

  let resolvedGroup = '';
  const doc = new EventTarget();
  const node = { tagName: 'DIV', isConnected: true };
  f.chrome.handle('DOM.resolveNode', (params) => {
    resolvedGroup = params?.objectGroup ?? '';
    return { object: { type: 'object', objectId: 'el-42' } };
  });
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = Function('document', `return (${params.functionDeclaration})`)(doc);
    const value = fn.call(node, ...(params.arguments ?? []).map((a) => a.value));
    return { result: { type: typeof value === 'boolean' ? 'boolean' : 'undefined', value } };
  });
  f.chrome.handle('Runtime.evaluate', async (params) => {
    expect(params.timeout! > 0).toBe(true);
    const value = await Function('document', `return (${params.expression})`)(doc);
    return { result: { type: 'object', value } };
  });

  const ok = await f.tool('browser_evaluate', {
    tabId,
    ref: elRef,
    arg: { n: 7 },
    world: 'isolated',
    script: 'return { tag: el.tagName, n: arg.n };',
  });
  expect(ok.isError).toBeFalsy();
  expect(reported(ok)).toEqual({ type: 'json', value: { tag: 'DIV', n: 7 } });
  // ObjectGroup released after evaluation.
  expect(
    f.chrome.commands.some(
      (c) =>
        c.method === 'Runtime.releaseObjectGroup' &&
        (c.params as any)?.objectGroup === resolvedGroup,
    ),
  ).toBe(true);
});

test('browser_scroll supports container axis-aware traversal, offscreen refusal, safe wheel anchor, and boundary receipt', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const innerRef = f.session.addRef(
    new Element(tab.mainFrame, 300, tab.mainFrame.generation, tab.session),
  );

  f.chrome.handle('DOM.getDocument', () => ({ root: domNode(1, '#document') }));
  f.chrome.handle('DOM.resolveNode', (params) => ({
    object: { type: 'object', objectId: `node-${params?.backendNodeId}` },
  }));
  f.chrome.handle('Page.getLayoutMetrics', () => ({
    cssVisualViewport: {
      pageX: 0,
      pageY: 0,
      clientWidth: 800,
      clientHeight: 600,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
    cssContentSize: { x: 0, y: 0, width: 800, height: 2000 },
    layoutViewport: {} as never,
    visualViewport: {} as never,
    contentSize: {} as never,
  }));

  let wheelSent = false;
  let scrolled = false;
  let offscreenMode = true;
  let hitAttempt = 0;
  f.chrome.handle('Runtime.evaluate', () => ({
    result: { type: 'object', objectId: 'doc-root' },
  }));
  f.chrome.handle('DOM.getNodeForLocation', () => {
    hitAttempt++;
    // First candidate hits a wheel-mutable <input type="number"> (node 399), second hits container 302!
    return {
      backendNodeId: hitAttempt === 1 ? 399 : 302,
      frameId: tab.mainFrame.id,
      nodeId: 0,
    };
  });
  const payloadFor = (targetObjId: string) => {
    // Initial query on node-300 returns horizontal-only container 301!
    if (targetObjId === 'node-300') {
      return {
        containerObjectId: 'container-h',
        payload: {
          tag: 'div',
          wheelMutable: false,
          elementRect: { x: 50, y: 50, width: 100, height: 40 },
          viewportClip: { x: 50, y: 50, width: 100, height: 40 },
          containerViewportClip: { x: 10, y: 10, width: 400, height: 300 },
          inViewport: true,
          reachedTopViewport: true,
          scrollContainer: {
            isDocument: false,
            tag: 'div',
            overflowX: 'auto',
            overflowY: 'hidden',
            scrollLeft: 0,
            scrollTop: 0,
            scrollWidth: 1000,
            scrollHeight: 300,
            clientWidth: 400,
            clientHeight: 300,
            canScrollX: true,
            canScrollY: false,
            rect: { x: 10, y: 10, width: 400, height: 300 },
          },
        },
      };
    }
    // Second hop (node-301 includeSelf:false) or direct node-302 returns vertical container 302!
    const clip = offscreenMode
      ? { x: 0, y: 0, width: 0, height: 0 }
      : { x: 20, y: 40, width: 300, height: 250 };
    return {
      containerObjectId: targetObjId === 'node-302' ? undefined : 'container-v',
      payload: {
        tag: 'div',
        wheelMutable: false,
        containerIsTarget: targetObjId === 'node-302',
        elementRect: { x: 20, y: 40, width: 300, height: 250 },
        viewportClip: clip,
        containerViewportClip: clip,
        inViewport: !offscreenMode,
        reachedTopViewport: true,
        scrollContainer: {
          isDocument: false,
          tag: 'div',
          overflowX: 'hidden',
          overflowY: 'auto',
          scrollLeft: 0,
          scrollTop: scrolled ? 200 : 0,
          scrollWidth: 300,
          scrollHeight: 450,
          clientWidth: 300,
          clientHeight: 250,
          canScrollX: false,
          canScrollY: true,
          rect: { x: 20, y: 40, width: 300, height: 250 },
        },
      },
    };
  };
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String(params.functionDeclaration ?? '');
    if (fn.includes('requestAnimationFrame')) {
      scrolled = wheelSent;
      return { result: { type: 'string', value: 'raf' } };
    }
    if (fn.includes('document.readyState')) return { result: { type: 'boolean', value: true } };
    if (fn.includes('interactiveTags'))
      return {
        result: {
          type: 'object',
          value: { tag: 'button', role: 'button', name: 'Cover', text: 'Cover' },
        },
      };
    const targetObjId = String((params.arguments?.[0] as any)?.objectId ?? 'node-302');
    return { result: { type: 'object', objectId: `wrap:${targetObjId}` } };
  });
  f.chrome.handle('Runtime.getProperties', (params) => {
    const targetObjId = String(params.objectId ?? '').replace(/^wrap:/, '');
    const { payload, containerObjectId } = payloadFor(targetObjId);
    return {
      result: [
        {
          name: 'data',
          configurable: true,
          enumerable: true,
          value: { type: 'string', value: JSON.stringify(payload) },
        },
        {
          name: 'container',
          configurable: true,
          enumerable: true,
          value: containerObjectId
            ? { type: 'object', objectId: containerObjectId }
            : { type: 'object', subtype: 'null', value: null },
        },
        {
          name: 'ancestorDocs',
          configurable: true,
          enumerable: true,
          value: { type: 'object', subtype: 'null', value: null },
        },
      ],
    };
  });
  f.chrome.handle('Input.dispatchMouseEvent', (params) => {
    if (params.type === 'mouseWheel') wheelSent = true;
  });
  // Make node 399 wheelMutable (<input type="number">)
  f.chrome.handle('DOM.describeNode', (params) => {
    if (params?.objectId === 'container-h') return { node: domNode(301) };
    if (params?.objectId === 'container-v') return { node: domNode(302) };
    if (params?.backendNodeId === 399) return { node: domNode(399, 'INPUT', ['type', 'number']) };
    return { node: domNode(params?.backendNodeId ?? 302) };
  });

  // 1. Offscreen container is refused with ActionabilityError instead of scrolling outer page.
  const offscreen = await f.tool('browser_scroll', { tabId, ref: innerRef, direction: 'down' });
  expect(offscreen.isError).toBe(true);
  expect(reported(offscreen)).toMatchObject({
    error: 'ActionabilityError',
    retryable: true,
  });
  expect(reported(offscreen).message).toContain('outside the viewport');

  // 2. Visible container walks past horizontal-only 301 -> vertical 302, skips wheel-mutable hit 399, wheels, returns boundary receipt!
  offscreenMode = false;
  const ok = await f.tool('browser_scroll', {
    tabId,
    ref: innerRef,
    direction: 'down',
    pages: 0.8,
  });
  expect(ok.isError).toBeFalsy();
  expect(reported(ok)).toMatchObject({
    ref: innerRef,
    moved: true,
    scrollTop: 200,
    scrollHeight: 450,
    clientHeight: 250,
    atTop: false,
    atBottom: true,
  });
  expect(hitAttempt).toBe(2);
  expect(
    await f.session.diagnoseObstruction(
      f.session.element(tabId, innerRef),
      new AbortController().signal,
    ),
  ).toMatchObject({ tag: 'button', name: 'Cover' });

  const child = new Frame(tab.framesManager, 'embedded', tab.session);
  child.parentId = tab.mainFrame.id;
  tab.framesManager.frames.set(child.id, child);
  const childRef = () => f.session.addRef(new Element(child, 302, child.generation, child.session));
  f.chrome.handle('DOM.getFrameOwner', () => ({ backendNodeId: 701 }));
  f.chrome.handle('DOM.getBoxModel', () => ({
    model: { content: [80, 30, 380, 30, 380, 280, 80, 280] } as Protocol.DOM.BoxModel,
  }));
  const points: number[][] = [];
  f.chrome.handle('DOM.getNodeForLocation', (params) => {
    points.push([params.x, params.y]);
    return { backendNodeId: 302, frameId: child.id };
  });
  const sameOrigin = await f.tool('browser_scroll', { tabId, ref: childRef(), direction: 'down' });
  expect(sameOrigin.isError).toBeFalsy();
  expect(points[0]).toEqual([170, 165]); // Clip is already in the top viewport.

  child.invalidate();
  child.session = tab.session.connection.session('remote-embedded');
  tab.framesManager.track(child.session);
  child.loaderId = 'remote-loader';
  const idle = child.session.waitFor('Page.lifecycleEvent');
  f.chrome.emit(
    'Page.lifecycleEvent',
    { frameId: child.id, loaderId: child.loaderId, name: 'networkIdle', timestamp: 1 },
    child.session.id,
  );
  await idle;
  const settled = await f.tool('browser_wait', {
    tabId,
    frameId: child.id,
    loadState: 'networkidle',
    timeout: 500,
  });
  expect(reported(settled).matched).toBe(true);
  child.invalidate();
  expect(child.networkIdleLoader).toBeUndefined();
  const remoteRef = childRef();
  let covered = true;
  let ownerChecks = 0;
  f.chrome.handle('DOM.getNodeForLocation', (_params, cmd) => {
    if (cmd.sessionId === tab.session.id) {
      ownerChecks++;
      return { backendNodeId: covered ? 999 : 701, frameId: tab.mainFrame.id };
    }
    return { backendNodeId: 302, frameId: child.id };
  });
  wheelSent = false;
  const blocked = await f.tool('browser_scroll', { tabId, ref: remoteRef, direction: 'down' });
  expect(blocked.isError).toBe(true);
  expect(wheelSent).toBe(false);
  covered = false;
  ownerChecks = 0;
  const clear = await f.tool('browser_scroll', { tabId, ref: remoteRef, direction: 'down' });
  expect(clear.isError).toBeFalsy();
  expect(ownerChecks).toBe(2);
  expect(wheelSent).toBe(true);

  const start = f.chrome.commands.length;
  for (let i = 0; i < 3; i++) await waitForFrame(tab.session, { frameId: tab.mainFrame.id });
  const worlds = f.chrome.commands
    .slice(start)
    .filter((cmd) => cmd.method === 'Page.createIsolatedWorld');
  expect(worlds.length).toBeGreaterThan(0);
  expect(
    new Set(worlds.map((cmd) => (cmd.params as Protocol.Page.CreateIsolatedWorldRequest).worldName))
      .size,
  ).toBe(1);
});

test('browser_click modifiers release in reverse on failure, repeat reports partial progress, and fill/type submit', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const elRef = f.session.addRef(
    new Element(tab.mainFrame, 11, tab.mainFrame.generation, tab.session),
  );

  // 1. Modifiers are pressed before click and released in reverse even when click fails.
  const keyLog: string[] = [];
  t.mock.method(tab.keyboard, 'down', async (key: string) => {
    keyLog.push(`down:${key}`);
  });
  t.mock.method(tab.keyboard, 'up', async (key: string) => {
    keyLog.push(`up:${key}`);
  });
  t.mock.method(Element.prototype, 'click', async () => {
    keyLog.push('click-throw');
    throw new ActionabilityError('Element is obscured');
  });
  t.mock.method(f.session, 'diagnoseObstruction', async () => ({
    ref: 'e99',
    frameId: 'f1',
    tag: 'button',
    role: 'button',
    name: 'Accept cookies',
    text: 'Accept cookies',
  }));
  const failedClick = await f.tool('browser_click', {
    tabId,
    ref: elRef,
    modifiers: ['Shift', 'Control'],
  });
  expect(failedClick.isError).toBe(true);
  expect(keyLog).toEqual(['down:Shift', 'down:Control', 'click-throw', 'up:Control', 'up:Shift']);
  expect(reported(failedClick)).toMatchObject({
    error: 'ActionabilityError',
    retryable: true,
    obscuredBy: {
      ref: 'e99',
      frameId: 'f1',
      tag: 'button',
      name: 'Accept cookies',
    },
  });

  // 2. browser_press_key repeat reports partial progress without claiming retryable.
  let presses = 0;
  t.mock.method(tab.keyboard, 'press', async () => {
    presses++;
    if (presses === 2) throw new TimeoutError('Key press timed out');
  });
  const partialRepeat = await f.tool('browser_press_key', {
    tabId,
    key: 'ArrowDown',
    repeat: 3,
    waitFor: 'none',
  });
  expect(partialRepeat.isError).toBe(true);
  expect(reported(partialRepeat)).toMatchObject({
    error: 'TimeoutError',
    completedRepeats: 1,
    requestedRepeats: 3,
    retryable: false,
  });

  // 3. browser_fill(submit: true) & browser_type(replace: true, submit: true)
  const pressedKeys: string[] = [];
  t.mock.method(tab.keyboard, 'press', async (key: string) => {
    pressedKeys.push(key);
  });
  t.mock.method(Element.prototype, 'fill', async () => {});
  let seenReplace: boolean | undefined;
  t.mock.method(Element.prototype, 'type', async (_text: unknown, opts: any) => {
    seenReplace = opts?.replace;
    return { action: 'type', status: 'completed', events: 2, completedSegments: 2 } as any;
  });
  const fillRes = await f.tool('browser_fill', {
    tabId,
    ref: elRef,
    text: 'query',
    submit: true,
    waitFor: 'none',
  });
  expect(fillRes.isError).toBeFalsy();
  expect(reported(fillRes)).toMatchObject({ filled: elRef, submitted: true });

  const typeRes = await f.tool('browser_type', {
    tabId,
    ref: elRef,
    text: 'updated',
    replace: true,
    submit: true,
    waitFor: 'none',
  });
  expect(typeRes.isError).toBeFalsy();
  expect(seenReplace).toBe(true);
  expect(reported(typeRes)).toMatchObject({ submitted: true });
  expect(pressedKeys).toEqual(['Enter', 'Enter']);
});

test('browser_upload runs through action() and toolError classifies InputActionError retryability', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nodriver-upload-action-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'doc.txt'), 'hello');
  const f = await scriptedMcp(t, { uploadDir: dir });
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const elRef = f.session.addRef(
    new Element(tab.mainFrame, 88, tab.mainFrame.generation, tab.session),
  );

  t.mock.method(Element.prototype, 'upload', async () => {});
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'status' },
        name: { type: 'computedString', value: 'Uploaded doc.txt' },
        backendDOMNodeId: 89,
      },
    ],
  }));
  const uploaded = await f.tool('browser_upload', {
    tabId,
    ref: elRef,
    files: ['doc.txt'],
    snapshot: true,
  });
  expect(uploaded.isError).toBeFalsy();
  expect(reported(uploaded)).toMatchObject({
    uploaded: 1,
    tabId: 't1',
    navigated: false,
    dialog: null,
  });
  expect(replyText(uploaded)).toContain('Uploaded doc.txt');

  // InputActionError with 0 events -> retryable:true + reason; with >0 events -> retryable:false.
  t.mock.method(Element.prototype, 'click', async () => {
    throw new InputActionError(
      {
        action: 'click',
        status: 'interrupted',
        events: 0,
        sent: { text: 0 },
        completedSegments: 0,
      } as any,
      new StaleElementError('gone', { reason: 'node-detached' }),
    );
  });
  const zeroEvents = await f.tool('browser_click', { tabId, ref: elRef });
  expect(reported(zeroEvents)).toMatchObject({
    error: 'InputActionError',
    causeError: 'StaleElementError',
    reason: 'node-detached',
    retryable: true,
  });

  t.mock.method(Element.prototype, 'click', async () => {
    throw new InputActionError(
      { action: 'click', status: 'interrupted', events: 2, completedSegments: 1 } as any,
      new TimeoutError('mid-click timeout'),
    );
  });
  const partialEvents = await f.tool('browser_click', { tabId, ref: elRef });
  expect(reported(partialEvents)).toMatchObject({
    error: 'InputActionError',
    causeError: 'TimeoutError',
    retryable: false,
  });
});

test('MCP reports modifier release failures and unacknowledged input without inviting replay', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const keys: string[] = [];
  f.chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (p.type === 'keyUp') {
      keys.push(p.key ?? '');
      if (p.key === 'Shift') throw new Error('release refused');
    }
  });
  const clicked = await f.tool('browser_click_at', {
    tabId,
    x: 8,
    y: 8,
    modifiers: ['Control', 'Shift'],
    waitFor: 'none',
  });
  expect(clicked.isError).toBe(true);
  expect(reported(clicked)).toMatchObject({
    error: 'ModifierReleaseError',
    clickCompleted: true,
    retryable: false,
  });
  // Every release is attempted even if the library's cleanup guard blocks another wire send.
  expect(keys).toContain('Shift');

  const fresh = await scriptedMcp(t);
  const opened = reported(await fresh.tool('browser_open'));
  const second = fresh.session.tab(opened.tabId);
  const ref = fresh.session.addRef(
    new Element(second.mainFrame, 12, second.mainFrame.generation, second.session),
  );
  const reply = deferred();
  fresh.chrome.handle('Input.insertText', async () => {
    await reply.promise;
  });
  t.mock.method(Element.prototype, 'click', () =>
    second.keyboard.insertText('once', { timeout: 100 }),
  );
  try {
    const failed = await fresh.tool('browser_click', { tabId: opened.tabId, ref, waitFor: 'none' });
    expect(reported(failed)).toMatchObject({
      retryable: false,
      partialInput: { events: 0, sent: { text: 1 } },
    });
  } finally {
    reply.resolve();
  }
});

test('browser_screenshot(marks) caps HiDPI output, clips iframe marks, and renders compact legend text', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const childReady = tab.session.waitFor('Page.frameNavigated');
  f.chrome.emit(
    'Page.frameNavigated',
    {
      frame: { ...frameTemplate, id: 'child-marks', parentId: tab.mainFrame.id },
      type: 'Navigation',
    },
    tab.session.id,
  );
  await childReady;

  // 2x HiDPI viewport: 1280x720 CSS pixels -> 2560x1440 device pixels.
  f.chrome.handle('Page.getLayoutMetrics', () => ({
    cssVisualViewport: {
      pageX: 0,
      pageY: 0,
      clientWidth: 1280,
      clientHeight: 720,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 },
    cssContentSize: { x: 0, y: 0, width: 1280, height: 1440 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 2560, clientHeight: 1440 },
    visualViewport: {} as never,
    contentSize: {} as never,
  }));
  // Iframe content box sits at x=100..300, y=100..200 (200x100).
  // Child node 21 is partially inside (x=150..250 -> clipped to 250..300 width=50);
  // Child node 22 is scrolled outside the iframe bottom (y=150..180 in child -> 250..280 in tab, outside iframe y=100..200) -> MUST BE OMITTED!
  f.chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        strings: [tab.mainFrame.id, 'child-marks'],
        documents: [
          {
            frameId: 0,
            nodes: { backendNodeId: [10] },
            layout: { nodeIndex: [0], bounds: [[20, 20, 80, 30]] },
          },
          {
            frameId: 1,
            nodes: { backendNodeId: [21, 22] },
            layout: {
              nodeIndex: [0, 1],
              bounds: [
                [150, 10, 100, 30],
                [10, 150, 80, 30],
              ],
            },
          },
        ],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  f.chrome.handle('DOM.getFrameOwner', () => ({ backendNodeId: 99 }));
  f.chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [100, 100, 300, 100, 300, 200, 100, 200],
      padding: [],
      border: [],
      margin: [],
      width: 200,
      height: 100,
    },
  }));
  f.chrome.handle('Accessibility.getFullAXTree', (params) => ({
    nodes:
      params?.frameId === 'child-marks'
        ? [
            {
              nodeId: 'c1',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Partial In Frame' },
              backendDOMNodeId: 21,
            },
            {
              nodeId: 'c2',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Clipped Out Of Frame' },
              backendDOMNodeId: 22,
            },
          ]
        : [
            {
              nodeId: 'm1',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Main Button' },
              backendDOMNodeId: 10,
            },
          ],
  }));
  const seenScales: number[] = [];
  const png1280 = encodePng({ width: 1280, height: 720, data: new Uint8Array(1280 * 720 * 4) });
  f.chrome.handle('Page.captureScreenshot', (params) => {
    seenScales.push(params?.clip?.scale ?? 1);
    return { data: png1280.toString('base64') };
  });

  // Default maxWidth=1280 caps 2560px HiDPI screenshot to scale=0.5, and includeFrames clips child boxes!
  const res = await f.tool('browser_screenshot', {
    tabId,
    marks: 'interactive',
    includeFrames: true,
  });
  expect(res.isError).toBeFalsy();
  expect(seenScales[0]).toBeCloseTo(0.5, 4);
  const data = reported(res);
  expect(data.tabId).toBe('t1');
  expect(data.legend).toEqual([
    {
      ref: 'e1',
      frameId: 'f1',
      role: 'button',
      name: 'Main Button',
      box: { x: 20, y: 20, width: 80, height: 30 },
    },
    {
      ref: 'e2',
      frameId: 'f2',
      role: 'button',
      name: 'Partial In Frame',
      // Unclipped x=250..350 is clipped to iframe right edge x=300 -> width=50!
      box: { x: 250, y: 110, width: 50, height: 30 },
    },
  ]);
  const text = replyText(res);
  expect(text).toContain('Tab t1 marks (2 visible):');
  expect(text).toContain('[e1] (f1) button "Main Button" @20,20 80x30');
  expect(text).toContain('[e2] (f2) button "Partial In Frame" @250,110 50x30');
  expect(text).not.toContain('Clipped Out Of Frame');

  // Explicit maxWidth=640 scales 2560px down to scale=0.25.
  await f.tool('browser_screenshot', { tabId, marks: 'interactive', maxWidth: 640 });
  expect(seenScales[1]).toBeCloseTo(0.25, 4);
});

test('browser_network captures failures, filters by onlyErrors/resourceTypes, and gates opt-in body safely', async (t) => {
  const f = await scriptedMcp(t, { allowNetworkBody: { maxBytes: 8 } });
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  await f.tool('browser_network', { tabId, action: 'start' });

  // 1. Successful JSON Fetch response
  f.chrome.emit(
    'Network.requestWillBeSent',
    {
      requestId: 'req-json',
      loaderId: 'l1',
      documentURL: 'https://app.test/',
      request: {
        url: 'https://api.test/data',
        method: 'POST',
        headers: {},
        initialPriority: 'High',
        referrerPolicy: 'no-referrer',
      },
      timestamp: 1,
      wallTime: 1,
      initiator: { type: 'script' },
      redirectHasExtraInfo: false,
    },
    tab.session.id,
  );
  f.chrome.emit(
    'Network.responseReceived',
    {
      requestId: 'req-json',
      loaderId: 'l1',
      timestamp: 2,
      type: 'Fetch',
      response: {
        url: 'https://api.test/data',
        status: 200,
        statusText: 'OK',
        headers: {},
        mimeType: 'application/json',
        charset: 'utf-8',
        connectionReused: false,
        connectionId: 1,
        encodedDataLength: 100,
        securityState: 'secure',
      },
      hasExtraInfo: false,
    },
    tab.session.id,
  );

  // 2. Binary PNG response
  f.chrome.emit(
    'Network.responseReceived',
    {
      requestId: 'req-img',
      loaderId: 'l1',
      timestamp: 3,
      type: 'Image',
      response: {
        url: 'https://cdn.test/logo.png',
        status: 200,
        statusText: 'OK',
        headers: {},
        mimeType: 'image/png',
        charset: '',
        connectionReused: false,
        connectionId: 2,
        encodedDataLength: 500,
        securityState: 'secure',
      },
      hasExtraInfo: false,
    },
    tab.session.id,
  );

  // 3. Failed XHR request (loadingFailed)
  f.chrome.emit(
    'Network.requestWillBeSent',
    {
      requestId: 'req-fail',
      loaderId: 'l1',
      documentURL: 'https://app.test/',
      request: {
        url: 'https://api.test/broken',
        method: 'GET',
        headers: {},
        initialPriority: 'High',
        referrerPolicy: 'no-referrer',
      },
      timestamp: 4,
      wallTime: 4,
      initiator: { type: 'script' },
      redirectHasExtraInfo: false,
    },
    tab.session.id,
  );
  f.chrome.emit(
    'Network.responseReceived',
    {
      requestId: 'req-fail',
      loaderId: 'l1',
      timestamp: 4.5,
      type: 'XHR',
      hasExtraInfo: false,
      response: {
        url: 'https://api.test/broken',
        status: 200,
        mimeType: 'application/json',
      } as Protocol.Network.Response,
    },
    tab.session.id,
  );
  f.chrome.emit(
    'Network.loadingFailed',
    {
      requestId: 'req-fail',
      timestamp: 5,
      type: 'XHR',
      errorText: 'net::ERR_FAILED',
      canceled: false,
    },
    tab.session.id,
  );
  // 4. 500 JSON error (evicted later)
  f.chrome.emit(
    'Network.responseReceived',
    {
      requestId: 'req-500',
      loaderId: 'l1',
      timestamp: 6,
      type: 'Fetch',
      response: {
        url: 'https://api.test/err',
        status: 500,
        statusText: 'Internal Server Error',
        headers: {},
        mimeType: 'application/json',
        charset: 'utf-8',
        connectionReused: false,
        connectionId: 3,
        encodedDataLength: 20,
        securityState: 'secure',
      },
      hasExtraInfo: false,
    },
    tab.session.id,
  );
  await sleep(15);

  // onlyErrors + resourceTypes filtering
  const errOnly = reported(
    await f.tool('browser_network', { tabId, action: 'read', onlyErrors: true }),
  );
  expect(
    errOnly.entries.map((e: any) => [e.requestId, e.method, e.status, e.failed, e.errorText]),
  ).toEqual([
    ['req-fail', 'GET', 0, true, 'net::ERR_FAILED'],
    ['req-500', undefined, 500, undefined, undefined],
  ]);

  expect(errOnly.entries[0].url).toBe('https://api.test/broken');
  const fetchOnly = reported(
    await f.tool('browser_network', { tabId, action: 'read', resourceTypes: ['fetch'] }),
  );
  expect(fetchOnly.entries.map((e: any) => e.requestId)).toEqual(['req-json', 'req-500']);

  // Body reading: UTF-8 truncation without U+FFFD, binary refusal, failed refusal, eviction handling.
  f.chrome.handle('Network.getResponseBody', (params) => {
    if (params.requestId === 'req-500') throw new Error('No resource with given identifier found');
    return {
      body: JSON.stringify({ msg: '中'.repeat(120) }),
      base64Encoded: false,
    };
  });
  const jsonBody = reported(
    await f.tool('browser_network', { tabId, action: 'body', requestId: 'req-json' }),
  );
  expect(jsonBody).toMatchObject({
    requestId: 'req-json',
    available: true,
    mimeType: 'application/json',
    truncated: true,
  });
  expect(jsonBody.body).not.toContain('\uFFFD');
  expect(Buffer.byteLength(jsonBody.body, 'utf8')).toBeLessThanOrEqual(8);

  expect(
    reported(await f.tool('browser_network', { tabId, action: 'body', requestId: 'req-img' })),
  ).toEqual({
    requestId: 'req-img',
    available: false,
    reason: 'binary-content',
    mimeType: 'image/png',
  });
  expect(
    reported(await f.tool('browser_network', { tabId, action: 'body', requestId: 'req-fail' })),
  ).toEqual({
    requestId: 'req-fail',
    available: false,
    reason: 'request-failed',
    errorText: 'net::ERR_FAILED',
  });
  expect(
    reported(await f.tool('browser_network', { tabId, action: 'body', requestId: 'req-500' })),
  ).toEqual({
    requestId: 'req-500',
    available: false,
    reason: 'evicted',
    mimeType: 'application/json',
  });

  // readOnly refuses action:'body' even when allowNetworkBody:true!
  const ro = await scriptedMcp(t, { readOnly: true, allowNetworkBody: true });
  const { tabId: roTab } = reported(await ro.tool('browser_open'));
  await ro.tool('browser_network', { tabId: roTab, action: 'start' });
  const roBody = await ro.tool('browser_network', {
    tabId: roTab,
    action: 'body',
    requestId: 'any',
  });
  expect(roBody.isError).toBe(true);
  expect(reported(roBody).message).toContain('read-only');
});

test('browser_console defaults to Log.enable (zero Runtime.enable) and gates includeRuntime behind allowConsoleRuntime', async (t) => {
  // 1. Default host config: Log.enable works with ZERO Runtime.enable; includeRuntime is rejected.
  const f = await scriptedMcp(t);
  f.chrome.handle('Log.enable', () => {});
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);

  const started = reported(await f.tool('browser_console', { tabId, action: 'start' }));
  expect(started).toEqual({ capturing: true, runtimeEnabled: false });
  expect(f.chrome.commands.some((c) => c.method === 'Log.enable')).toBe(true);
  expect(f.chrome.commands.some((c) => c.method === 'Runtime.enable')).toBe(false);

  const denied = await f.tool('browser_console', {
    tabId,
    action: 'start',
    includeRuntime: true,
  });
  expect(denied.isError).toBe(true);
  expect(reported(denied).message).toContain('allowConsoleRuntime');
  expect(f.chrome.commands.some((c) => c.method === 'Runtime.enable')).toBe(false);

  f.chrome.emit(
    'Log.entryAdded',
    {
      entry: {
        source: 'security',
        level: 'error',
        text: 'Blocked mixed content',
        timestamp: 1000,
        url: 'https://app.test/main.js',
        lineNumber: 12,
      },
    },
    tab.session.id,
  );
  f.chrome.emit(
    'Log.entryAdded',
    {
      entry: {
        source: 'deprecation',
        level: 'warning',
        text: 'Deprecated API',
        timestamp: 1001,
      },
    },
    tab.session.id,
  );
  await sleep(10);

  const onlyErr = reported(
    await f.tool('browser_console', { tabId, action: 'read', onlyErrors: true }),
  );
  expect(onlyErr.runtimeEnabled).toBe(false);
  expect(onlyErr.entries).toEqual([
    {
      time: 1000,
      source: 'log',
      level: 'error',
      text: 'Blocked mixed content',
      url: 'https://app.test/main.js',
      lineNumber: 12,
      origin: 'security',
    },
  ]);

  // 2. Host with allowConsoleRuntime:true permits includeRuntime:true and captures console.* & exceptions.
  const rt = await scriptedMcp(t, { allowConsoleRuntime: true });
  rt.chrome.handle('Log.enable', () => {});
  rt.chrome.handle('Runtime.enable', () => {});
  const { tabId: rtTab } = reported(await rt.tool('browser_open'));
  const rtTabObj = rt.session.tab(rtTab);
  expect(
    reported(
      await rt.tool('browser_console', { tabId: rtTab, action: 'start', includeRuntime: true }),
    ),
  ).toEqual({ capturing: true, runtimeEnabled: true });
  expect(rt.chrome.commands.some((c) => c.method === 'Runtime.enable')).toBe(true);

  rt.chrome.emit(
    'Runtime.consoleAPICalled',
    {
      type: 'warning',
      args: [
        { type: 'string', value: 'Rate limit' },
        { type: 'number', value: 429 },
      ],
      executionContextId: 1,
      timestamp: 2000,
    },
    rtTabObj.session.id,
  );
  rt.chrome.emit(
    'Runtime.exceptionThrown',
    {
      timestamp: 2001,
      exceptionDetails: {
        exceptionId: 1,
        text: 'Uncaught',
        lineNumber: 7,
        columnNumber: 3,
        url: 'https://app.test/app.js',
        exception: { type: 'object', description: 'TypeError: boom' },
      },
    },
    rtTabObj.session.id,
  );
  await sleep(10);

  const allRt = reported(
    await rt.tool('browser_console', { tabId: rtTab, action: 'read', filter: 'boom' }),
  );
  expect(allRt.runtimeEnabled).toBe(true);
  expect(allRt.entries).toEqual([
    {
      time: 2001,
      source: 'exception',
      level: 'error',
      text: 'TypeError: boom',
      url: 'https://app.test/app.js',
      lineNumber: 7,
      origin: 'exception',
    },
  ]);

  // Stop & read-only guard on includeRuntime
  expect(reported(await rt.tool('browser_console', { tabId: rtTab, action: 'stop' }))).toEqual({
    capturing: false,
    runtimeEnabled: false,
  });
  const roConsole = await scriptedMcp(t, { readOnly: true, allowConsoleRuntime: true });
  roConsole.chrome.handle('Log.enable', () => {});
  const { tabId: roTabId } = reported(await roConsole.tool('browser_open'));
  const roDenied = await roConsole.tool('browser_console', {
    tabId: roTabId,
    action: 'start',
    includeRuntime: true,
  });
  expect(roDenied.isError).toBe(true);
  expect(reported(roDenied).message).toContain('read-only');
});
