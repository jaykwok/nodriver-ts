import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { checkAudit, type AuditEvidence } from '../../benchmarks/audit-checks.ts';
import {
  ActionabilityError,
  Browser,
  Element,
  HandoffActiveError,
  InputActionError,
  Keyboard,
  Mouse,
  TimeoutError,
} from '../../src/index.ts';
import { BUILD_CLOSED_SHADOW_LOOKUP_BODY } from '../../src/dom/closed-shadow.ts';
import { isInComposedTree } from '../../src/dom/predicates.ts';
import { Frame } from '../../src/page/frames.ts';
import { InputBehavior } from '../../src/input/behavior.ts';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from '../../src/mcp/manager.ts';
import { RemoteHandoff } from '../../src/mcp/handoff.ts';
import { encodePng } from '../../src/mcp/png.ts';
import { serveFetch } from '../../src/mcp/serve.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { readState } from '../../src/mcp/state.ts';
import { ScriptedChrome, type RecordedCommand } from '../../src/testing/index.ts';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../../src/mcp/cli.ts', import.meta.url));
const reported = (reply: CallToolResult) => reply.structuredContent as Record<string, any>;
const replyText = (reply: CallToolResult) =>
  (reply.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text ?? '';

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
  chrome.handle('Browser.setDownloadBehavior', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Network.enable', () => {});
  chrome.handle('Log.enable', () => {});
  chrome.handle('Log.disable', () => {});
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
    { name: 'v120-test', version: '1' },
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

test('W3C flat-tree composedParent excludes unslotted light-DOM children and populated slot fallbacks', () => {
  // Open shadow host with one slotted child and one unslotted child, plus a <slot> with fallback text.
  const host: any = { nodeType: 1, tagName: 'X-CARD', parentNode: null };
  const shadowRoot: any = { nodeType: 11, mode: 'open', host, parentNode: null };
  host.shadowRoot = shadowRoot;
  let assignedList: any[] = [];
  const slot: any = {
    nodeType: 1,
    tagName: 'SLOT',
    parentNode: shadowRoot,
    assignedNodes: () => assignedList,
  };
  const fallback: any = { nodeType: 1, tagName: 'SPAN', parentNode: slot };
  const slottedChild: any = { nodeType: 1, tagName: 'P', parentNode: host, assignedSlot: slot };
  const unslottedChild: any = { nodeType: 1, tagName: 'P', parentNode: host, assignedSlot: null };
  assignedList = [slottedChild];

  assert.equal(isInComposedTree(slottedChild, host), true);
  assert.equal(isInComposedTree(unslottedChild, host), false);
  assert.equal(isInComposedTree(fallback, host), false);

  // When no nodes are assigned to <slot>, fallback content participates in the flat tree.
  assignedList = [];
  assert.equal(isInComposedTree(fallback, host), true);

  // Same W3C flat-tree semantics in BUILD_CLOSED_SHADOW_LOOKUP_BODY (closed shadow root).
  const closedHost: any = { nodeType: 1, tagName: 'X-CLOSED', parentNode: null };
  let closedAssigned: any[] = [];
  const closedSlot: any = {
    nodeType: 1,
    tagName: 'SLOT',
    parentNode: null,
    assignedNodes: () => closedAssigned,
  };
  const closedRoot: any = {
    nodeType: 11,
    mode: 'closed',
    host: closedHost,
    parentNode: null,
    querySelectorAll: (sel: string) => (sel === 'slot' ? [closedSlot] : []),
  };
  closedSlot.parentNode = closedRoot;
  const closedSlotted: any = {
    nodeType: 1,
    tagName: 'B',
    parentNode: closedHost,
    assignedSlot: null,
  };
  const closedUnslotted: any = {
    nodeType: 1,
    tagName: 'I',
    parentNode: closedHost,
    assignedSlot: null,
  };
  const closedFallback: any = { nodeType: 1, tagName: 'EM', parentNode: closedSlot };
  closedAssigned = [closedSlotted];

  const makeLookup = Function(
    '...__nd_a',
    `const __nd_start = 0; ${BUILD_CLOSED_SHADOW_LOOKUP_BODY}; return __nd_lookup;`,
  );
  const lookup = makeLookup(closedRoot) as {
    isInComposedTree: (node: unknown, ancestor: unknown) => boolean;
  };
  assert.equal(lookup.isInComposedTree(closedSlotted, closedHost), true);
  assert.equal(lookup.isInComposedTree(closedUnslotted, closedHost), false);
  assert.equal(lookup.isInComposedTree(closedFallback, closedHost), false);

  closedAssigned = [];
  const lookupEmpty = makeLookup(closedRoot) as {
    isInComposedTree: (node: unknown, ancestor: unknown) => boolean;
  };
  assert.equal(lookupEmpty.isInComposedTree(closedFallback, closedHost), true);
});

test('Element.fill rejects non-text inputs and clears non-empty values via Backspace', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Browser.setDownloadBehavior', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.insertText', () => {});

  class FakeInput {
    type: string;
    value: string;
    readOnly = false;
    isConnected = true;
    selected = false;
    constructor(type: string, value = '') {
      this.type = type;
      this.value = value;
    }
    matches() {
      return false;
    }
    getAttribute() {
      return null;
    }
    focus() {
      active = this;
    }
    select() {
      this.selected = true;
    }
    getRootNode() {
      return { activeElement: active };
    }
  }
  let active: unknown;
  const nodes = new Map<number, FakeInput>([
    [10, new FakeInput('checkbox')],
    [11, new FakeInput('file')],
    [12, new FakeInput('text', 'existing')],
    [13, new FakeInput('text', '')],
  ]);
  chrome.handle('DOM.resolveNode', (p) => ({
    object: { type: 'object', objectId: `node-${p!.backendNodeId}` },
  }));
  chrome.handle('Runtime.callFunctionOn', (p) => {
    const id = Number(String(p.objectId).replace('node-', ''));
    const target = nodes.get(id)!;
    const fn = Function(
      'HTMLInputElement',
      'HTMLTextAreaElement',
      `return (${p.functionDeclaration})`,
    )(FakeInput, class {});
    const args = (p.arguments ?? []).map((a) => a.value);
    const val = fn.apply(target, args);
    return { result: { type: typeof val, value: val } };
  });

  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  const makeEl = (id: number) =>
    new Element(tab.mainFrame, id, tab.mainFrame.generation, tab.session);

  // Non-text inputs rejected with actionable ActionabilityError cause.
  const cbErr = await makeEl(10)
    .fill('yes')
    .catch((e: unknown) => e);
  assert.ok(cbErr instanceof InputActionError);
  assert.ok(cbErr.cause instanceof ActionabilityError);
  assert.match(cbErr.cause.message, /setChecked/);

  const fileErr = await makeEl(11)
    .fill('a.txt')
    .catch((e: unknown) => e);
  assert.ok(fileErr instanceof InputActionError);
  assert.ok(fileErr.cause instanceof ActionabilityError);
  assert.match(fileErr.cause.message, /upload/);

  // fill('') on non-empty text input dispatches Backspace instead of no-op insertText('').
  const beforeClear = chrome.commands.length;
  await makeEl(12).fill('');
  const clearCmds = chrome.commands.slice(beforeClear);
  assert.ok(
    clearCmds.some(
      (c) =>
        c.method === 'Input.dispatchKeyEvent' &&
        (c.params as Protocol.Input.DispatchKeyEventRequest).key === 'Backspace',
    ),
  );
  assert.equal(clearCmds.filter((c) => c.method === 'Input.insertText').length, 0);

  // fill('') on already-empty text input sends neither Backspace nor insertText.
  const beforeEmpty = chrome.commands.length;
  await makeEl(13).fill('');
  const emptyCmds = chrome.commands.slice(beforeEmpty);
  assert.equal(emptyCmds.filter((c) => c.method === 'Input.dispatchKeyEvent').length, 0);
  assert.equal(emptyCmds.filter((c) => c.method === 'Input.insertText').length, 0);
});

test('Element.setChecked supports ARIA checkables and Element.select supports labels, errors and human arrow keys', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Browser.setDownloadBehavior', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
  chrome.handle('DOM.getContentQuads', () => ({ quads: [[10, 10, 110, 10, 110, 40, 10, 40]] }));
  chrome.handle(
    'Page.getLayoutMetrics',
    () =>
      ({
        cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
        cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, scale: 1 },
      }) as Protocol.Page.GetLayoutMetricsResponse,
  );
  chrome.handle('DOM.getNodeForLocation', () => ({ backendNodeId: 20, frameId: tab.mainFrame.id }));

  class FakeOption {
    value: string;
    label: string;
    textContent: string;
    disabled = false;
    groupDisabled = false;
    matches(selector: string) {
      return selector === ':disabled' && (this.groupDisabled || this.disabled);
    }
    selected = false;
    constructor(value: string, label: string) {
      this.value = value;
      this.label = label;
      this.textContent = label;
    }
  }
  let activeEl: unknown;
  class FakeSelect {
    isConnected = true;
    multiple = false;
    options: FakeOption[];
    events: Array<{ type: string; composed: boolean }> = [];
    constructor(options: FakeOption[]) {
      this.options = options;
      if (options[0]) options[0].selected = true;
    }
    get selectedIndex() {
      return this.options.findIndex((o) => o.selected);
    }
    get value() {
      return this.options.find((o) => o.selected)?.value ?? '';
    }
    get selectedOptions() {
      return this.options.filter((o) => o.selected);
    }
    matches() {
      return false;
    }
    getAttribute() {
      return null;
    }
    focus() {
      activeEl = this;
    }
    getRootNode() {
      return { activeElement: activeEl };
    }
    dispatchEvent(e: Event) {
      this.events.push({ type: e.type, composed: e.composed });
      return true;
    }
  }

  let ariaSwitchChecked = false;
  let labelProbed = false;
  const ariaSwitch = {
    isConnected: true,
    matches: () => false,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({
      left: 10,
      top: 10,
      right: 110,
      bottom: 40,
      width: 100,
      height: 30,
    }),
    getAttribute: (k: string) =>
      k === 'role' ? 'switch' : k === 'aria-checked' ? String(ariaSwitchChecked) : null,
    getRootNode: () => ({ elementFromPoint: () => ariaSwitch }),
  };
  const ariaRadio = {
    isConnected: true,
    matches: () => false,
    checkVisibility: () => true,
    getAttribute: (k: string) => (k === 'role' ? 'radio' : k === 'aria-checked' ? 'true' : null),
  };
  const ariaCombobox = {
    isConnected: true,
    matches: () => false,
    getAttribute: (k: string) => (k === 'role' ? 'combobox' : null),
  };
  const selectEl = new FakeSelect([
    new FakeOption('us', 'United States'),
    new FakeOption('ca', 'Canada'),
    new FakeOption('jp', 'Japan'),
  ]);

  const nodes = new Map<number, any>([
    [20, ariaSwitch],
    [21, ariaRadio],
    [22, ariaCombobox],
    [23, selectEl],
  ]);
  chrome.handle('DOM.resolveNode', (p) => ({
    object: { type: 'object', objectId: `obj-${p!.backendNodeId}` },
  }));
  chrome.handle('Input.dispatchMouseEvent', (p) => {
    if (p.type === 'mouseReleased') ariaSwitchChecked = !ariaSwitchChecked;
  });
  chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (p.type === 'rawKeyDown' && p.key === 'ArrowDown' && activeEl === selectEl) {
      const idx = selectEl.selectedIndex;
      if (idx + 1 < selectEl.options.length) {
        selectEl.options[idx]!.selected = false;
        selectEl.options[idx + 1]!.selected = true;
      }
    }
  });
  chrome.handle('Runtime.callFunctionOn', (p) => {
    if (p.functionDeclaration.includes('.labels')) labelProbed = true;
    const id = Number(String(p.objectId).replace('obj-', ''));
    const target = nodes.get(id);
    const fn = Function(
      'HTMLInputElement',
      'HTMLSelectElement',
      'getComputedStyle',
      'innerWidth',
      'innerHeight',
      `return (${p.functionDeclaration})`,
    )(class {}, FakeSelect, () => ({ display: 'block', visibility: 'visible' }), 800, 600);
    const args = (p.arguments ?? []).map((a) => a.value);
    const val = fn.apply(target, args);
    return { result: { type: typeof val, value: val } };
  });

  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  const makeEl = (id: number) =>
    new Element(tab.mainFrame, id, tab.mainFrame.generation, tab.session);

  // ARIA switch setChecked(true) succeeds without probing .labels.
  const res = await makeEl(20).setChecked(true);
  assert.deepEqual(res, { changed: true, clicked: 'control' });
  assert.equal(ariaSwitchChecked, true);
  assert.equal(labelProbed, false);

  // ARIA radio refuses setChecked(false).
  const radioErr = await makeEl(21)
    .setChecked(false)
    .catch((e: unknown) => e);
  assert.ok(radioErr instanceof InputActionError);
  assert.ok(radioErr.cause instanceof ActionabilityError);

  // ARIA combobox gives targeted hint on select().
  await assert.rejects(
    makeEl(22).select('Japan'),
    (e: unknown) => e instanceof ActionabilityError && /combobox/.test(e.message),
  );

  // Native <select> matches by label and throws listing available options when unmatched.
  assert.deepEqual(await makeEl(23).select('Canada'), ['ca']);
  assert.equal(
    selectEl.events.some((e) => e.type === 'input' && e.composed === true),
    true,
  );
  await assert.rejects(
    makeEl(23).select('Mars'),
    (e: unknown) =>
      e instanceof ActionabilityError &&
      /option not found/i.test(e.message) &&
      e.message.includes('us'),
  );

  const beforeQueue = chrome.commands.length;
  let unlock!: () => void;
  const barrier = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const held = tab.withInput(() => barrier);
  try {
    await assert.rejects(makeEl(23).select('Japan', { timeout: 20 }), TimeoutError);
    const controller = new AbortController();
    const cancelled = makeEl(23).select('Japan', { signal: controller.signal });
    controller.abort(new Error('cancel selection'));
    await assert.rejects(cancelled, /cancel selection/);
  } finally {
    unlock();
    await held;
  }
  await tab.withInput(async () => {});
  assert.equal(chrome.commands.length, beforeQueue);
  selectEl.options[1]!.groupDisabled = true;
  await assert.rejects(makeEl(23).select(selectEl.options[1]!.value), /is disabled/);
  selectEl.options[1]!.groupDisabled = false;
  // Human mode single-select navigates via real ArrowDown key presses.
  selectEl.options.forEach((o, i) => (o.selected = i === 0));
  tab.setInputPolicy({ mode: 'human', pause: [0, 0], pressDelay: [0, 0] });
  const beforeKeys = chrome.commands.length;
  assert.deepEqual(await makeEl(23).select('Japan'), ['jp']);
  const downPresses = chrome.commands
    .slice(beforeKeys)
    .filter(
      (c) =>
        c.method === 'Input.dispatchKeyEvent' &&
        (c.params as Protocol.Input.DispatchKeyEventRequest).type === 'rawKeyDown' &&
        (c.params as Protocol.Input.DispatchKeyEventRequest).key === 'ArrowDown',
    );
  assert.equal(downPresses.length, 2);
});

test('Element.screenshot uses unclipped border box and Element.wheelIntoView targets inner scrollArea', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Browser.setDownloadBehavior', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
  chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'el-1' } }));
  // Tall element overflowing above viewport (-120..480) with border box 300x600.
  chrome.handle('DOM.getBoxModel', () => ({
    model: {
      border: [40, -120, 340, -120, 340, 480, 40, 480],
      content: [40, -120, 340, -120, 340, 480, 40, 480],
      padding: [40, -120, 340, -120, 340, 480, 40, 480],
      margin: [40, -120, 340, -120, 340, 480, 40, 480],
      width: 300,
      height: 600,
    },
  }));
  chrome.handle(
    'Page.getLayoutMetrics',
    () =>
      ({
        cssLayoutViewport: { pageX: 0, pageY: 200, clientWidth: 800, clientHeight: 900 },
        cssVisualViewport: { pageX: 10, pageY: 200, clientWidth: 800, clientHeight: 900, scale: 1 },
      }) as Protocol.Page.GetLayoutMetricsResponse,
  );
  let capturedClip: Protocol.Page.Viewport | undefined;
  chrome.handle('Page.captureScreenshot', (p) => {
    capturedClip = p?.clip;
    return { data: Buffer.from('ok').toString('base64') };
  });
  let wheelReadCalls = 0;
  chrome.handle('Runtime.callFunctionOn', (p) => {
    const code = p.functionDeclaration;
    if (code.includes('w: innerWidth')) {
      wheelReadCalls++;
      return {
        result: {
          type: 'object',
          // Inner vertical-only scroll panel occupies bottom half (y: 400..600).
          // Target sits at y=380 (above panel top edge 400, yet inside outer viewport 0..900!).
          value:
            wheelReadCalls === 1
              ? {
                  x: 150,
                  y: 380,
                  w: 800,
                  h: 900,
                  hasBox: true,
                  canScrollX: false,
                  canScrollY: true,
                  scrollerClippedOut: false,
                  scrollArea: { x: 20, y: 400, w: 300, h: 200 },
                }
              : {
                  x: 150,
                  y: 500,
                  w: 800,
                  h: 900,
                  hasBox: true,
                  canScrollX: false,
                  canScrollY: true,
                  scrollerClippedOut: false,
                  scrollArea: { x: 20, y: 400, w: 300, h: 200 },
                },
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  const wheels: Array<{ deltaX: number; deltaY: number }> = [];
  chrome.handle('Input.dispatchMouseEvent', (p) => {
    if (p.type === 'mouseWheel') wheels.push({ deltaX: p.deltaX ?? 0, deltaY: p.deltaY ?? 0 });
  });

  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  const el = new Element(tab.mainFrame, 1, tab.mainFrame.generation, tab.session);

  await el.screenshot();
  assert.deepEqual(capturedClip, { x: 50, y: 80, width: 300, height: 600, scale: 1 });

  tab.setInputPolicy({ mode: 'human', seed: 3, pause: [0, 0], scrollSteps: [1, 1] });
  await el.scrollIntoView();
  assert.ok(wheels.length >= 1, 'expected wheel packet to scroll inner scrollArea');
  assert.equal(wheels[0]!.deltaX, 0, 'non-scrollable X axis must emit zero deltaX');
  assert.ok(
    wheels[0]!.deltaY < 0,
    `expected negative deltaY to scroll up, got ${wheels[0]!.deltaY}`,
  );
});

test('Input stealth: pointerGrid auto DPR quantization, edge entry, human multi-click, curved drag and unmodifiedText', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  // 2x HiDPI viewport: layoutViewport = 1600, cssLayoutViewport = 800 -> scale = 2 (0.5 px grid).
  chrome.handle(
    'Page.getLayoutMetrics',
    () =>
      ({
        cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0, scale: 1 },
        cssLayoutViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 },
        layoutViewport: { clientWidth: 1600, clientHeight: 1200, pageX: 0, pageY: 0 },
      }) as Protocol.Page.GetLayoutMetricsResponse,
  );
  await using browser = await chrome.connect({ attach: 'none' });
  const session = await browser.attachSession(browser.pageTargets[0]!.targetId);
  const behavior = new InputBehavior(
    (task) => task(),
    () => {},
  );
  behavior.configure({
    mode: 'human',
    seed: 11,
    moveDuration: [0, 0],
    moveSteps: [12, 12],
    pause: [0, 0],
    pressDelay: [0, 0],
  });
  assert.equal(behavior.policy.pointerGrid, 'auto');

  const mouse = new Mouse(session, behavior);
  // First move triggers place() -> natural viewport edge entry + DPR=2 auto grid snapping.
  await mouse.move(400.13, 300.37);
  const moves = (
    chrome.commands.filter(
      (c) =>
        c.method === 'Input.dispatchMouseEvent' &&
        (c.params as Protocol.Input.DispatchMouseEventRequest).type === 'mouseMoved',
    ) as RecordedCommand<'Input.dispatchMouseEvent'>[]
  ).map((c) => c.params);
  assert.ok(moves.length >= 2);
  // First sample starts near a viewport edge (not at center 400,300 or origin 0,0).
  const first = moves[0]!;
  const edgeDist = Math.min(first.x, 800 - first.x, first.y, 600 - first.y);
  assert.ok(
    edgeDist < 60,
    `expected natural viewport edge entry, first point=(${first.x},${first.y})`,
  );
  assert.ok(first.x > 0 || first.y > 0);
  // Every snapped coordinate lies on the 0.5 CSS px grid!
  for (const m of moves) {
    assert.equal(Math.round(m.x * 2) / 2, m.x);
    assert.equal(Math.round(m.y * 2) / 2, m.y);
  }
  // Endpoint snapped from (400.13, 300.37) to (400, 300.5).
  assert.deepEqual({ x: moves.at(-1)!.x, y: moves.at(-1)!.y }, { x: 400, y: 300.5 });

  // Explicit pointerGrid: false disables quantization even in human mode.
  behavior.configure({
    mode: 'human',
    seed: 11,
    moveDuration: [0, 0],
    moveSteps: [2, 2],
    pause: [0, 0],
    pressDelay: [0, 0],
    pointerGrid: false,
  });
  await mouse.move(201.13, 301.37);
  assert.equal(mouse.position.x, 201.13);
  assert.equal(mouse.position.y, 301.37);

  // Human mode clickCount: 2 sends click 1 (press+release) then click 2 (press+release).
  const beforeDbl = chrome.commands.length;
  await mouse.click(201.13, 301.37, { clickCount: 2 });
  const dblPresses = (
    chrome.commands
      .slice(beforeDbl)
      .filter(
        (c) =>
          c.method === 'Input.dispatchMouseEvent' &&
          ((c.params as Protocol.Input.DispatchMouseEventRequest).type === 'mousePressed' ||
            (c.params as Protocol.Input.DispatchMouseEventRequest).type === 'mouseReleased'),
      ) as RecordedCommand<'Input.dispatchMouseEvent'>[]
  ).map((c) => `${c.params.type}:${c.params.clickCount}`);
  assert.deepEqual(dblPresses, [
    'mousePressed:1',
    'mouseReleased:1',
    'mousePressed:2',
    'mouseReleased:2',
  ]);

  // Human mode drag produces non-collinear curved path ending at `to`.
  const beforeDrag = chrome.commands.length;
  await mouse.drag({ x: 50, y: 50 }, { x: 450, y: 50 }, 8);
  const dragCmds = (
    chrome.commands
      .slice(beforeDrag)
      .filter(
        (c) => c.method === 'Input.dispatchMouseEvent',
      ) as RecordedCommand<'Input.dispatchMouseEvent'>[]
  ).map((c) => c.params);
  const pressIdx = dragCmds.findIndex((e) => e.type === 'mousePressed');
  const relIdx = dragCmds.findIndex((e) => e.type === 'mouseReleased');
  const heldMoves = dragCmds.slice(pressIdx + 1, relIdx).filter((e) => e.type === 'mouseMoved');
  assert.equal(heldMoves.length, 8);
  assert.ok(
    heldMoves.some((pt) => Math.abs(pt.y - 50) > 0.1),
    'human drag should curve off the straight line y=50',
  );
  assert.deepEqual({ x: heldMoves.at(-1)!.x, y: heldMoves.at(-1)!.y }, { x: 450, y: 50 });

  // Keyboard Shift+a sends text: 'A' with unmodifiedText: 'a'.
  const keyboard = new Keyboard(session, behavior);
  await keyboard.press('Shift+a');
  const charEvent = (
    chrome.commands.filter(
      (c) =>
        c.method === 'Input.dispatchKeyEvent' &&
        (c.params as Protocol.Input.DispatchKeyEventRequest).type === 'char',
    ) as RecordedCommand<'Input.dispatchKeyEvent'>[]
  ).at(-1)!.params;
  assert.equal(charEvent.text, 'A');
  assert.equal(charEvent.unmodifiedText, 'a');
});

test('benchmarks/audit-checks verifies HTTP Sec-CH-UA* consistency and rejects HeadlessChrome leak under maskHeadless', () => {
  const observed = (value: unknown) => ({ status: 'observed', value });
  const makeEvidence = (secChUa: string, secChMobile: string): AuditEvidence => {
    const env = {
      userAgent: observed('Chrome/131'),
      platform: observed('Win32'),
      language: observed('en-US'),
      languages: observed(['en-US']),
      hardwareConcurrency: observed(8),
      timezone: observed('UTC'),
      secureContext: observed(true),
      deviceMemory: { status: 'unsupported' },
      clientHints: {
        status: 'observed',
        lowEntropy: { brands: [{ brand: 'Google Chrome', version: '131' }], mobile: false },
      },
    };
    const data: AuditEvidence = { runs: [], reports: [], requests: [] };
    for (const stage of [
      'A-native',
      'A-matched',
      'B-endpoint',
      'C-raw',
      'D-attached',
      'D-initialized/E-operations',
    ]) {
      const variant =
        stage === 'D-initialized/E-operations'
          ? { name: 'default-masked', maskHeadless: true }
          : undefined;
      const run = variant ? 'D-E-pipe-masked-0' : `${stage}-0`;
      data.runs.push({ run, stage, variant, repeat: 0 });
      const phases = variant
        ? ['ready', 'dom', 'ax', 'fonts', 'input', 'scroll', 'background-start', 'background-tab']
        : ['ready', 'after-connect-control'];
      if (stage === 'D-attached') phases.push('after-disconnect');
      for (const [phase, lifecycle] of [
        ...phases.map((p) => [p, 'new']),
        ['ready', 'controlled'],
        ...(variant ? [['after-navigation', 'controlled']] : []),
      ]) {
        const currentEnv = structuredClone(env);
        if (!variant) currentEnv.userAgent.value = 'HeadlessChrome/131';
        const workers = Object.fromEntries(
          ['dedicated', 'shared', 'service'].map((kind) => [
            kind,
            {
              status: 'observed',
              environment: structuredClone(currentEnv),
              ...(kind === 'service'
                ? {
                    lifecycle: {
                      active: true,
                      previousRegistration: lifecycle === 'controlled',
                      controlled: true,
                      controllerState: 'activated',
                    },
                  }
                : {}),
            },
          ]),
        );
        data.reports.push({
          run,
          phase,
          lifecycle,
          environment: currentEnv,
          workers,
          properties: {
            globals: ['window'],
            navigator: {},
            navigatorOwn: {},
            window: {},
            chrome: null,
          },
          sideEffects: { addedGlobals: [], removedGlobals: [], mutations: [] },
        });
        for (const context of ['document', 'dedicated', 'shared', 'service']) {
          data.requests.push({
            run,
            phase,
            lifecycle,
            context,
            headers: {
              'user-agent': currentEnv.userAgent.value,
              ...(variant ? { 'sec-ch-ua': secChUa, 'sec-ch-ua-mobile': secChMobile } : {}),
            },
          });
        }
      }
      data.reports.push({
        run,
        phase: 'cleanup',
        unregistered: [true],
        remainingRegistrations: 0,
        dedicatedTerminated: true,
        sharedClosed: true,
        animationFrameCancelled: true,
      });
    }
    return data;
  };

  assert.equal(checkAudit(makeEvidence('"Google Chrome";v="131"', '?0')).passed, true);
  assert.equal(
    checkAudit(makeEvidence('"HeadlessChrome";v="131", "Google Chrome";v="131"', '?0')).passed,
    false,
  );
  assert.equal(checkAudit(makeEvidence('"Google Chrome";v="131"', '?1')).passed, false);
});

test('MCP security: stealth globalThis el binding, sanitized readState SyntaxError, serveFetch 400 and CLI validation', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const elRef = f.session.addRef(
    new Element(tab.mainFrame, 42, tab.mainFrame.generation, tab.session),
  );
  const seenCode: string[] = [];
  const node = { tagName: 'BUTTON', isConnected: true };
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'el-42' } }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    seenCode.push(p.functionDeclaration);
    const fn = Function(`return (${p.functionDeclaration})`)();
    const val = fn.call(node, ...(p.arguments ?? []).map((a) => a.value));
    return { result: { type: typeof val, value: val } };
  });
  f.chrome.handle('Runtime.evaluate', async (p) => {
    seenCode.push(p.expression);
    const val = await Function(`return (${p.expression})`)();
    return { result: { type: 'object', value: val } };
  });
  const evalRes = await f.tool('browser_evaluate', {
    tabId,
    ref: elRef,
    world: 'isolated',
    script: 'return el.tagName;',
  });
  assert.equal(evalRes.isError, undefined);
  assert.deepEqual(reported(evalRes), { type: 'json', value: 'BUTTON' });
  const combinedSource = seenCode.join('\n');
  assert.doesNotMatch(
    combinedSource,
    /addEventListener|CustomEvent|AbortSignal\.timeout|nodriver/i,
  );
  assert.equal(
    Object.getOwnPropertyNames(globalThis).some((k) => k.startsWith('__$')),
    false,
    'temporary globalThis getter key must self-delete',
  );

  // readState sanitizes SyntaxError without leaking cookie/token bytes.
  const dir = await mkdtemp(join(tmpdir(), 'nodriver-state-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'alice'), { recursive: true });
  await writeFile(
    join(dir, 'alice', 'broken.json'),
    '{"cookies":[{"name":"sid","value":"ULTRA-SECRET-COOKIE-999"',
  );
  await assert.rejects(readState(dir, 'alice', 'broken'), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /corrupted state file/i);
    assert.ok(!err.message.includes('ULTRA-SECRET-COOKIE-999'));
    return true;
  });

  // serveFetch returns 400 on invalid Host header instead of 500.
  const srv = await serveFetch({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('ok'),
  });
  t.after(() => srv.close());
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: srv.port, path: '/', headers: { host: 'bad host:999999' } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 400);

  // CLI rejects --virtual-display + --headless and documents --toolset.
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, '--virtual-display', '--headless']),
    (err: any) => /virtual-display.*headless/i.test(String(err.stderr)),
  );
  const help = await execFileAsync(process.execPath, [cliPath, '--help']);
  assert.match(help.stderr, /--toolset core\|full/);
});

test('MCP Agent-Native: diff snapshots, landmarks, compact text renderers, toolset tiering, templates, batch, settle, openerTabId, downloads and console lifecycle', async (t) => {
  // 1. toolset: 'core' omits browser_environment & browser_input_policy (26 tools vs 28 full).
  const core = await scriptedMcp(t, { toolset: 'core' });
  const coreTools = (await core.client.listTools()).tools.map((x) => x.name);
  assert.equal(coreTools.length, 26);
  assert.ok(!coreTools.includes('browser_environment'));
  assert.ok(!coreTools.includes('browser_input_policy'));
  assert.ok(coreTools.includes('browser_batch'));

  // Full server with allowConsoleRuntime + downloadDir.
  const dlDir = await mkdtemp(join(tmpdir(), 'nodriver-dl-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const f = await scriptedMcp(t, { allowConsoleRuntime: true, downloadDir: dlDir });
  const fullTools = (await f.client.listTools()).tools.map((x) => x.name);
  // 28 default + browser_downloads = 29
  assert.equal(fullTools.length, 29);

  // Parameterized ResourceTemplates do NOT alter static resources/list (strictly 2).
  assert.deepEqual(
    (await f.client.listResources()).resources.map((r) => r.uri),
    ['browser://state', 'browser://events'],
  );
  const templates = (await f.client.listResourceTemplates()).resourceTemplates.map(
    (r) => r.uriTemplate,
  );
  assert.deepEqual(templates, [
    'browser://tabs/{tabId}/snapshot',
    'browser://tabs/{tabId}/network',
    'browser://tabs/{tabId}/console',
  ]);

  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);

  // 2. Snapshot diff + truncated landmarks + ResourceTemplate read + unmarked screenshot maxWidth.
  let buttonLabel = 'Save';
  let extraVisible = false;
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
  f.chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        strings: [tab.mainFrame.id, 'Dashboard'],
        documents: [
          {
            frameId: 0,
            title: 1,
            nodes: { backendNodeId: [10, 11, 12, 13] },
            layout: {
              nodeIndex: [0, 1, 2, 3],
              bounds: [
                [0, 0, 1280, 60],
                [10, 80, 100, 30],
                [10, 900, 120, 30],
                [10, 120, 100, 30],
              ],
            },
          },
        ],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'nav',
        ignored: false,
        role: { type: 'role', value: 'navigation' },
        name: { type: 'computedString', value: 'Top Nav' },
        backendDOMNodeId: 10,
      },
      {
        nodeId: 'btn',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: buttonLabel },
        backendDOMNodeId: 11,
      },
      {
        nodeId: 'footer',
        ignored: false,
        role: { type: 'role', value: 'contentinfo' },
        name: { type: 'computedString', value: 'Site Footer' },
        backendDOMNodeId: 12,
      },
      ...(extraVisible
        ? ([
            {
              nodeId: 'opt',
              ignored: false,
              role: { type: 'role', value: 'MenuListOption' },
              name: { type: 'computedString', value: 'Pro Plan' },
              backendDOMNodeId: 13,
            },
          ] satisfies Protocol.Accessibility.AXNode[])
        : []),
    ],
  }));

  // First diff: true call with no baseline falls back to full snapshot and caches baseline.
  const firstDiff = await f.tool('browser_snapshot', { tabId, diff: true });
  assert.equal(reported(firstDiff).diff, undefined);
  assert.equal(reported(firstDiff).nodes.length, 3);

  // Mutate page on same document generation -> diff: true reports compact structural delta.
  buttonLabel = 'Saved!';
  extraVisible = true;
  const diffSnap = await f.tool('browser_snapshot', { tabId, diff: true });
  const diffData = reported(diffSnap).diff;
  assert.ok(diffData, 'expected diff object on matching generation');
  assert.equal(diffData.added.length, 1);
  assert.equal(diffData.changed.length, 1);
  assert.equal(diffData.unchangedCount, 2);
  assert.match(replyText(diffSnap), /\+1 added, ~1 changed, -0 removed, =2 unchanged/);

  // Cross-document navigation increments generation -> diff: true automatically falls back to full snapshot.
  const navDone = tab.session.waitFor('Page.frameNavigated');
  f.chrome.emit(
    'Page.frameNavigated',
    {
      frame: { ...frameTemplate, id: tab.mainFrame.id, url: 'https://app.test/next' },
      type: 'Navigation',
    },
    tab.session.id,
  );
  await navDone;
  const postNavDiff = await f.tool('browser_snapshot', { tabId, diff: true });
  assert.equal(reported(postNavDiff).diff, undefined);

  // Truncated snapshot includes landmarks from full tree!
  const truncatedSnap = await f.tool('browser_snapshot', { tabId, limit: 1 });
  assert.equal(reported(truncatedSnap).truncated, true);
  assert.equal(reported(truncatedSnap).landmarks.length, 2);
  assert.match(
    replyText(truncatedSnap),
    /Landmarks:.*navigation "Top Nav".*contentinfo "Site Footer"/,
  );

  // Reading ResourceTemplate browser://tabs/t1/snapshot succeeds.
  const tplSnap = await f.client.readResource({ uri: `browser://tabs/${tabId}/snapshot` });
  assert.match((tplSnap.contents[0] as { text: string }).text, /Tab t1 frame f1/);

  // Role normalization: { role: 'option' } matches MenuListOption, and browser_find renders compact text.
  f.chrome.handle('DOM.resolveNode', (p) => ({
    object: { type: 'object', objectId: `el-${p!.backendNodeId}` },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    if (p.functionDeclaration.includes('isVisible')) {
      return {
        result: {
          type: 'object',
          value: [
            {
              ok: true,
              value: {
                tag: 'option',
                text: 'Pro Plan',
                visible: true,
                enabled: true,
                inViewport: true,
              },
            },
          ],
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  const foundOpt = await f.tool('browser_find', { tabId, selector: { role: 'option' } });
  assert.equal(reported(foundOpt).elements.length, 1);
  assert.equal(reported(foundOpt).elements[0].role, 'MenuListOption');
  assert.match(
    replyText(foundOpt),
    /Found 1 element in tab t1:\n- \[e\d+\] \(f1\) MenuListOption "Pro Plan"/,
  );

  // Unmarked viewport screenshot respects maxWidth (2560px -> 640px => scale 0.25).
  let capturedScale = 1;
  const png = encodePng({ width: 640, height: 360, data: new Uint8Array(640 * 360 * 4) });
  f.chrome.handle('Page.captureScreenshot', (p) => {
    capturedScale = p?.clip?.scale ?? 1;
    return { data: png.toString('base64') };
  });
  const unmarked = await f.tool('browser_screenshot', { tabId, maxWidth: 640 });
  assert.equal(unmarked.isError, undefined);
  assert.ok(Math.abs(capturedScale - 0.25) < 1e-4);

  // 3. browser_batch executes steps sequentially, stops on dialog, and reports exact completedSteps on error.
  let btnRef = f.session.addRef(
    new Element(tab.mainFrame, 11, tab.mainFrame.generation, tab.session),
  );
  const actionsRun: string[] = [];
  t.mock.method(Element.prototype, 'fill', async function (_text: string) {
    actionsRun.push('fill');
  });
  t.mock.method(Element.prototype, 'click', async function () {
    actionsRun.push('click');
  });
  const batchOk = await f.tool('browser_batch', {
    tabId,
    waitFor: 'none',
    steps: [
      { action: 'fill', ref: btnRef, text: 'hello' },
      { action: 'click', ref: btnRef },
    ],
  });
  assert.equal(batchOk.isError, undefined);
  assert.equal(reported(batchOk).completedSteps, 2);
  assert.deepEqual(actionsRun, ['fill', 'click']);

  // Batch halts early on JS dialog without executing remaining steps.
  const dialogSteps: string[] = [];
  t.mock.method(Element.prototype, 'fill', async function () {
    dialogSteps.push('step0');
    const opened = tab.session.waitFor('Page.javascriptDialogOpening');
    f.chrome.emit(
      'Page.javascriptDialogOpening',
      {
        url: 'https://app.test/',
        frameId: tab.mainFrame.id,
        message: 'Confirm?',
        type: 'confirm',
        hasBrowserHandler: true,
      },
      tab.session.id,
    );
    await opened;
  });
  t.mock.method(Element.prototype, 'hover', async function () {
    dialogSteps.push('step1');
  });
  const batchDialog = await f.tool('browser_batch', {
    tabId,
    waitFor: 'none',
    steps: [
      { action: 'fill', ref: btnRef, text: 'trigger-dialog' },
      { action: 'hover', ref: btnRef },
    ],
  });
  assert.equal(batchDialog.isError, undefined);
  assert.equal(reported(batchDialog).stoppedEarly, true);
  assert.equal(reported(batchDialog).stopReason, 'dialog');
  assert.ok(reported(batchDialog).dialog, 'expected open dialog details');
  assert.equal(typeof reported(batchDialog).completedSteps, 'number');
  // Close the synthetic dialog and verify step 1 never executes even in background!
  const dialogClosed = tab.session.waitFor('Page.javascriptDialogClosed');
  f.chrome.emit(
    'Page.javascriptDialogClosed',
    { frameId: tab.mainFrame.id, result: true, userInput: '' },
    tab.session.id,
  );
  await dialogClosed;
  await sleep(10);
  assert.deepEqual(dialogSteps, ['step0']);

  // Batch also halts early on navigation with exact completedSteps = 1.
  const navSteps: string[] = [];
  t.mock.method(Element.prototype, 'fill', async function () {
    navSteps.push('step0');
    const navigated = tab.session.waitFor('Page.frameNavigated');
    f.chrome.emit(
      'Page.frameNavigated',
      {
        frame: { ...frameTemplate, id: tab.mainFrame.id, url: 'https://app.test/submitted' },
        type: 'Navigation',
      },
      tab.session.id,
    );
    await navigated;
  });
  t.mock.method(Element.prototype, 'hover', async function () {
    navSteps.push('step1');
  });
  const batchNav = await f.tool('browser_batch', {
    tabId,
    waitFor: 'none',
    steps: [
      { action: 'fill', ref: btnRef, text: 'trigger-nav' },
      { action: 'hover', ref: btnRef },
    ],
  });
  assert.equal(batchNav.isError, undefined);
  assert.equal(reported(batchNav).completedSteps, 1);
  assert.equal(reported(batchNav).stoppedEarly, true);
  assert.equal(reported(batchNav).stopReason, 'navigated');
  assert.deepEqual(navSteps, ['step0']);
  // Refresh btnRef after cross-document navigation incremented frame.generation.
  btnRef = f.session.addRef(new Element(tab.mainFrame, 11, tab.mainFrame.generation, tab.session));

  // Batch halts on step 1 error without claiming retryable (step 0 already ran).
  t.mock.method(Element.prototype, 'fill', async () => {});
  t.mock.method(Element.prototype, 'click', async () => {
    throw new ActionabilityError(
      'fill() cannot target <input type="checkbox">; use setChecked() or click()',
    );
  });
  const batchFail = await f.tool('browser_batch', {
    tabId,
    waitFor: 'none',
    steps: [
      { action: 'fill', ref: btnRef, text: 'step0' },
      { action: 'click', ref: btnRef },
      { action: 'hover', ref: btnRef },
    ],
  });
  assert.equal(batchFail.isError, true);
  assert.equal(reported(batchFail).completedSteps, 1);
  assert.equal(reported(batchFail).failedStep, 1);
  assert.equal(reported(batchFail).retryable, false);

  // Deterministic ActionabilityError on single tool call is classified retryable: false with tool hint.
  const badFill = await f.tool('browser_click', { tabId, ref: btnRef, waitFor: 'none' });
  assert.equal(badFill.isError, true);
  assert.equal(reported(badFill).retryable, false);
  assert.match(reported(badFill).hint, /browser_check/);

  // 4. waitFor: 'settle' runs isolated quiet probe with zero Runtime.enable and zero Network.enable.
  t.mock.method(Element.prototype, 'click', async () => {});
  let settleRan = false;
  f.chrome.handle('Runtime.evaluate', (p) => {
    if (p.expression.includes('MutationObserver')) settleRan = true;
    return { result: { type: 'boolean', value: true } };
  });
  const settledRes = await f.tool('browser_click', { tabId, ref: btnRef, waitFor: 'settle' });
  assert.equal(settledRes.isError, undefined);
  assert.equal(settleRan, true);
  assert.equal(
    f.chrome.commands.some((c) => c.method === 'Runtime.enable'),
    false,
  );
  assert.equal(
    f.chrome.commands.some((c) => c.method === 'Network.enable'),
    false,
  );

  // 5. Action downloads receipt + openerTabId tracking + HandoffActiveError.handoffId.
  f.chrome.handle('Browser.setDownloadBehavior', () => {});
  t.mock.method(Element.prototype, 'click', async () => {
    tab.downloads.emit({
      guid: 'dl-1',
      url: 'https://app.test/report.csv',
      suggestedFilename: 'report.csv',
      status: 'inProgress',
      updates: { on: () => () => {} },
    } as any);
  });
  const dlClick = await f.tool('browser_click', { tabId, ref: btnRef, waitFor: 'none' });
  assert.equal(reported(dlClick).downloads.length, 1);
  assert.equal(reported(dlClick).downloads[0].suggestedFilename, 'report.csv');

  // HandoffActiveError carries structured handoffId.
  const errWithId = new HandoffActiveError('locked', { handoffId: 'h-123' });
  assert.equal(errWithId.handoffId, 'h-123');

  // Compact text renderer for browser_network({ action: 'read' }).
  await f.tool('browser_network', { tabId, action: 'start' });
  const respReceived = tab.session.waitFor('Network.responseReceived');
  f.chrome.emit(
    'Network.requestWillBeSent',
    {
      requestId: 'req-compact-1',
      loaderId: 'loader-1',
      documentURL: 'https://app.test/',
      request: { url: 'https://api.test/v1/orders', method: 'POST', headers: {} },
      timestamp: 10,
      wallTime: 1000,
      initiator: { type: 'fetch' },
      redirectHasExtraInfo: false,
      type: 'Fetch',
    } as unknown as Protocol.Network.RequestWillBeSentEvent,
    tab.session.id,
  );
  f.chrome.emit(
    'Network.responseReceived',
    {
      requestId: 'req-compact-1',
      loaderId: 'loader-1',
      timestamp: 11,
      type: 'Fetch',
      hasExtraInfo: false,
      response: {
        url: 'https://api.test/v1/orders',
        status: 201,
        statusText: 'Created',
        headers: {},
        mimeType: 'application/json',
      },
    } as unknown as Protocol.Network.ResponseReceivedEvent,
    tab.session.id,
  );
  await respReceived;
  const readNet = await f.tool('browser_network', { tabId, action: 'read' });
  assert.equal(reported(readNet).entries.length, 1);
  assert.match(
    replyText(readNet),
    /Network \(1 of 1 matching entries\):\n- \[req-compact-1\] POST 201 Fetch application\/json https:\/\/api\.test\/v1\/orders/,
  );
  await f.tool('browser_network', { tabId, action: 'stop' });

  // Popup openerTabId tracking + self-closing popup fallback snapshot to opener tab.
  const { tabId: popupTabId } = reported(await f.tool('browser_open'));
  const popupTab = f.session.tab(popupTabId);
  f.chrome.emit('Target.targetInfoChanged', {
    targetInfo: {
      targetId: popupTab.id,
      type: 'page',
      title: 'OAuth Popup',
      url: 'https://oauth.test/authorize',
      attached: true,
      canAccessOpener: true,
      openerId: tab.id,
    },
  });
  await sleep(10);
  const tabsReply = reported(await f.tool('browser_tabs'));
  const popupEntry = tabsReply.tabs.find((x: any) => x.tabId === popupTabId);
  assert.equal(popupEntry?.openerTabId, tabId);
  const popRef = f.session.addRef(
    new Element(popupTab.mainFrame, 77, popupTab.mainFrame.generation, popupTab.session),
  );
  t.mock.method(Element.prototype, 'click', async () => {
    const gone = new Promise<void>((resolve) => {
      const off = popupTab.session.disconnected.on(() => {
        off();
        resolve();
      });
    });
    f.chrome.emit('Target.detachedFromTarget', {
      sessionId: popupTab.session.id!,
      targetId: popupTab.id,
    });
    await gone;
  });
  const popClick = await f.tool('browser_click', {
    tabId: popupTabId,
    ref: popRef,
    waitFor: 'none',
    snapshot: true,
  });
  assert.equal(popClick.isError, undefined);
  assert.equal(reported(popClick).tabClosed, true);
  assert.equal(reported(popClick).snapshot?.tabId, tabId);
  assert.match(replyText(popClick), new RegExp(`Tab ${tabId} frame`));

  // 6. browser_console: releases RemoteObject handles, sends Log.disable on stop, preserves sticky runtimeEnabled, attaches dynamic OOPIFs.
  f.chrome.handle('Runtime.enable', () => {});
  await f.tool('browser_console', { tabId, action: 'start', includeRuntime: true });
  const releasedIds: string[] = [];
  f.chrome.handle('Runtime.releaseObject', (p) => {
    releasedIds.push(p.objectId);
  });
  f.chrome.emit(
    'Runtime.consoleAPICalled',
    {
      type: 'log',
      args: [{ type: 'object', objectId: 'arg-obj-1', description: 'HTMLDivElement' }],
      executionContextId: 1,
      timestamp: 100,
    },
    tab.session.id,
  );
  f.chrome.emit(
    'Runtime.exceptionThrown',
    {
      timestamp: 101,
      exceptionDetails: {
        exceptionId: 1,
        text: 'Uncaught',
        lineNumber: 1,
        columnNumber: 1,
        exception: { type: 'string', value: 'raw-string-throw', objectId: 'ex-obj-2' },
      },
    },
    tab.session.id,
  );
  await sleep(15);
  assert.ok(releasedIds.includes('arg-obj-1'));
  assert.ok(releasedIds.includes('ex-obj-2'));
  const readCon = await f.tool('browser_console', { tabId, action: 'read' });
  assert.match(replyText(readCon), /Console \(2 of 2 matching entries, runtime=on\):/);
  assert.ok(
    reported(readCon).entries.some((e: any) => String(e.text).includes('raw-string-throw')),
  );

  // Dynamically attached OOPIF automatically receives Log.enable!
  const oopifSession = tab.session.connection.session('oopif-con-1');
  const oopifFrame = new Frame(tab.framesManager, 'oopif-f-con', oopifSession);
  oopifFrame.parentId = tab.mainFrame.id;
  tab.framesManager.frames.set(oopifFrame.id, oopifFrame);
  tab.framesManager.track(oopifSession);
  tab.framesManager.changes.emit({ frame: oopifFrame, sameDocument: false });
  await sleep(15);
  assert.ok(
    f.chrome.commands.some((c) => c.method === 'Log.enable' && c.sessionId === 'oopif-con-1'),
  );

  // Stop sends Log.disable; restarting without includeRuntime still reports sticky runtimeEnabled: true!
  await f.tool('browser_console', { tabId, action: 'stop' });
  assert.ok(f.chrome.commands.some((c) => c.method === 'Log.disable'));
  const restarted = reported(await f.tool('browser_console', { tabId, action: 'start' }));
  assert.deepEqual(restarted, { capturing: true, runtimeEnabled: true });

  // Subframe viewportOnly clipping excludes nodes outside parent iframe clip.
  const childReady = tab.session.waitFor('Page.frameNavigated');
  f.chrome.emit(
    'Page.frameNavigated',
    { frame: { ...frameTemplate, id: 'sub-clip', parentId: tab.mainFrame.id }, type: 'Navigation' },
    tab.session.id,
  );
  await childReady;
  f.chrome.handle('DOM.getFrameOwner', () => ({ backendNodeId: 99 }));
  f.chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [100, 100, 200, 100, 200, 200, 100, 200],
      padding: [],
      border: [],
      margin: [],
      width: 100,
      height: 100,
    },
  }));
  f.chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        strings: [tab.mainFrame.id, 'sub-clip'],
        documents: [
          { frameId: 0, nodes: { backendNodeId: [] }, layout: { nodeIndex: [], bounds: [] } },
          {
            frameId: 1,
            nodes: { backendNodeId: [501, 502] },
            layout: {
              nodeIndex: [0, 1],
              bounds: [
                [10, 10, 40, 20], // Inside iframe 100..200 -> tab (110, 110)
                [10, 150, 40, 20], // Clipped below iframe bottom 200 -> tab (110, 250)
              ],
            },
          },
        ],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'in',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Visible In Frame' },
        backendDOMNodeId: 501,
      },
      {
        nodeId: 'out',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Clipped Below Frame' },
        backendDOMNodeId: 502,
      },
    ],
  }));
  const subSnap = reported(
    await f.tool('browser_snapshot', { tabId, frameId: 'sub-clip', viewportOnly: true }),
  );
  assert.deepEqual(
    subSnap.nodes.map((n: any) => n.name),
    ['Visible In Frame'],
  );
});

test('batch reports partial input and stops repeated keys and submit on document changes', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const batch = (step: Record<string, unknown>) =>
    f.tool('browser_batch', { tabId, waitFor: 'none', steps: [step] });
  let keys = 0;
  const press = t.mock.method(tab.keyboard, 'press', async () => {
    if (++keys === 2) throw new TimeoutError('second press timed out');
  });
  const repeat = { action: 'press_key', key: 'Enter', repeat: 2 };
  const failure = await batch(repeat);
  assert.equal(failure.isError, true);
  assert.equal(reported(failure).completedRepeats, 1);
  assert.equal(reported(failure).completedSteps, 0);
  assert.equal(reported(failure).retryable, false);
  const navigate = async () => {
    const committed = tab.session.waitFor('Page.frameNavigated');
    f.chrome.commitNavigation(tab.session.id!, 'https://example.test/next');
    await committed;
  };
  press.mock.mockImplementation(async () => {
    keys++;
    await navigate();
  });
  const stopped = reported(await batch(repeat));
  assert.equal(stopped.stopReason, 'navigated');
  assert.equal(stopped.completedRepeats, 1);
  assert.equal(stopped.completedSteps, 0);
  assert.equal(keys, 3);
  for (const action of ['fill', 'type'] as const) {
    const ref = f.session.addRef(
      new Element(tab.mainFrame, 2, tab.mainFrame.generation, tab.session),
    );
    t.mock.method(Element.prototype, action, navigate);
    const reply = reported(await batch({ action, ref, text: 'hello', submit: true }));
    assert.equal(reply.stopReason, 'navigated');
    assert.equal(reply[action === 'fill' ? 'filled' : 'typed'], true);
    assert.equal(reply.completedSteps, 0);
    assert.equal(keys, 3);
  }
});
test('batch shares scroll target validation, wait states and iframe snapshot selection', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  const batch = (step: Record<string, unknown>, snapshot = false) =>
    f.tool('browser_batch', { tabId, waitFor: 'none', steps: [step], snapshot });
  for (const delta of [{ direction: 'down' }, { deltaY: 120 }]) {
    const rejected = await batch({ action: 'scroll', ref: 'e999', ...delta });
    assert.equal(rejected.isError, true);
    assert.equal(reported(rejected).completedSteps, 0);
  }
  assert.ok(!f.chrome.commands.some((c) => c.method === 'Input.dispatchMouseEvent'));
  t.mock.method(f.session, 'findByRole', async () => []);
  assert.equal(
    reported(await batch({ action: 'wait', selector: { role: 'button' }, state: 'hidden' }))
      .completedSteps,
    1,
  );
  f.chrome.handle('Accessibility.getFullAXTree', () => ({ nodes: [] }));
  for (const [frameId, parentId] of [
    ['child', tab.mainFrame.id],
    ['nested', 'child'],
  ] as const) {
    const committed = tab.session.waitFor('Page.frameNavigated');
    f.chrome.commitNavigation(tab.session.id!, 'https://example.test/frame', { frameId, parentId });
    await committed;
    const frame = tab.frames.find((frame) => frame.id === frameId)!;
    const ref = f.session.addRef(new Element(frame, 1, frame.generation, frame.session));
    t.mock.method(Element.prototype, 'hover', async () => {});
    const reply = reported(await batch({ action: 'hover', ref }, true));
    assert.equal(reply.snapshot?.frameId, f.session.frameAlias(frameId), reply.snapshotError);
  }
  const cache = f.session['lastSnapshots'];
  assert.equal(cache.size, 2);
  const detached = tab.session.waitFor('Page.frameDetached');
  f.chrome.emit('Page.frameDetached', { frameId: 'child', reason: 'remove' }, tab.session.id);
  await detached;
  assert.equal(cache.size, 0);
});
test('tab content resources enforce handoff at entry and after snapshot queueing', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_open'));
  const read = (name: string) =>
    f.client.readResource({ uri: 'browser://tabs/' + tabId + '/' + name });
  const active = new RemoteHandoff(
    {
      tab: f.session.tab(tabId),
      principal: 'alice',
      leaseId: 'lease',
      options: {},
      release: () => {},
      changed: () => {},
      onEnded: () => {},
    },
    'test-token',
  );
  const expected = new RegExp(active.id);
  try {
    f.session.remote = active;
    for (const name of ['snapshot', 'console', 'network'])
      await assert.rejects(read(name), expected);
    f.session.remote = undefined;
    const check = f.session.assertNoRemoteHandoff.bind(f.session);
    let entered!: () => void;
    const checked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    t.mock.method(f.session, 'assertNoRemoteHandoff', () => {
      check();
      entered();
    });
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const held = f.session.run(new AbortController().signal, () => gate);
    try {
      const pending = assert.rejects(read('snapshot'), expected);
      await checked;
      f.session.remote = active;
      unlock();
      await pending;
    } finally {
      unlock();
      await held;
    }
    assert.ok(!f.chrome.commands.some((c) => c.method === 'Accessibility.getFullAXTree'));
  } finally {
    f.session.remote = undefined;
    await active.end('cancelled');
  }
});
test('console stop owns delayed child enables and log-only capture releases argument handles', async (t) => {
  const f = await scriptedMcp(t, { allowConsoleRuntime: true });
  const { tabId } = reported(await f.tool('browser_open'));
  const tab = f.session.tab(tabId);
  await f.session.consoleCapture(tabId, 'start');
  let released!: () => void;
  const didRelease = new Promise<void>((resolve) => {
    released = resolve;
  });
  f.chrome.handle('Runtime.releaseObject', ({ objectId }) => {
    assert.equal(objectId, 'log-arg');
    released();
  });
  f.chrome.emit(
    'Log.entryAdded',
    {
      entry: {
        source: 'javascript',
        level: 'warning',
        timestamp: 1,
        text: 'message',
        args: [
          { type: 'object', objectId: 'log-arg' },
          { type: 'object', objectId: 'log-arg' },
        ],
      },
    },
    tab.session.id,
  );
  await didRelease;
  assert.equal(f.chrome.commands.filter((c) => c.method === 'Runtime.releaseObject').length, 1);
  f.chrome.handle('Runtime.enable', () => {});
  await f.session.consoleCapture(tabId, 'start', { includeRuntime: true });
  const child = tab.session.connection.session('child-log');
  const frame = new Frame(tab.framesManager, 'child', child);
  let issued!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => {
    issued = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.chrome.handle('Log.enable', async () => {
    issued();
    await gate;
  });
  try {
    tab.framesManager.changes.emit({ frame, sameDocument: false });
    tab.framesManager.changes.emit({ frame, sameDocument: false });
    await started;
    await f.session.consoleCapture(tabId, 'stop');
  } finally {
    finish();
  }
  await tab.session.connection.drain();
  assert.deepEqual(
    f.chrome.commands.filter((c) => c.sessionId === child.id).map((c) => c.method),
    ['Log.enable', 'Log.disable'],
  );
});
