import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Protocol } from 'devtools-protocol';
import { Browser, type ConnectOptions } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import type { LaunchOptions } from '../browser/launcher.ts';
import type { Tab } from '../page/tab.ts';
import type { Frame } from '../page/frames.ts';
import type { NavigationOptions } from '../page/navigation.ts';
import { batchEvaluateIsolated, Element } from '../dom/element.ts';
import { isElementEnabled, isElementVisible } from '../dom/predicates.ts';
import { hitTestPoint, inspectScrollContext } from '../dom/hit-test.ts';
import { createProbeWorld } from '../page/isolated-world.ts';
import { releaseRemoteObjects } from '../page/runtime.ts';
import {
  DisconnectedError,
  HandoffActiveError,
  ProtocolError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import type { Session } from '../protocol/connection.ts';
import { abortReason, budget, delay, EventHub, normalizeText, type WaitOptions } from '../utils.ts';
import { defaultMcpLaunchOptions } from './auth.ts';
import { OperationQueue } from './queue.ts';
import type { BrowserAllocation } from './pool.ts';
import { cloneInputPolicy, type InputPolicy } from '../input/behavior.ts';
import type { DiagnoseEnvironmentOptions, GeoIPResolver } from '../page/diagnostics.ts';
import {
  axProperty,
  diffSnapshots,
  frameGeometry,
  frameViewportClip,
  intersectBox,
  LANDMARK_ROLES,
  scrollClipOrigins,
  inViewport,
  renderSnapshot,
  renderSnapshotDiff,
  selectNodes,
  type Box,
  type FrameGeometry,
  type Snapshot,
  type SnapshotDiff,
  type SnapshotLandmark,
  type SnapshotNode,
  type SnapshotOptions,
} from './snapshot.ts';
export type {
  Box,
  Snapshot,
  SnapshotDiff,
  SnapshotLandmark,
  SnapshotNode,
  SnapshotOptions,
  SnapshotScroll,
} from './snapshot.ts';
import type { RemoteHandoff, RemoteHandoffOptions } from './handoff.ts';

export interface BrowserMcpOptions {
  /** Lazy launch; mutually exclusive with connect. */
  launch?: LaunchOptions;
  /** Disconnecting from this browser never terminates its process. */
  connect?: ConnectOptions;
  /**
   * Connect mode only: also expose tabs that existed before (or were opened outside) this
   * server. Off by default, so a user's everyday tabs stay invisible to the agent.
   */
  exposeExistingTabs?: boolean;
  /**
   * Upstream proxy URL (http, https or socks). Applied per lease context; credentials in the
   * URL are handled by a local forwarder. Not available with connect.
   */
  proxy?: string;
  /** Explicitly allow asking the user to operate an accessible browser window. */
  humanInteraction?: boolean;
  /**
   * Allows browser_handoff with mode "remote": a user operates a tab from a viewer page served by
   * the HTTP service. Works without a visible window, including in headless mode.
   */
  remoteHandoff?: boolean | RemoteHandoffOptions;
  inputPolicy?: InputPolicy;
  /** Host-configured probes only; tools cannot supply arbitrary egress URLs. */
  environmentDiagnostics?: DiagnoseEnvironmentOptions;
  geoIPResolver?: GeoIPResolver;
  /** Files browser_upload may send; tools pass names relative to this directory. */
  uploadDir?: string;
  /** Enables browser_downloads; downloads are saved here under their GUID. */
  downloadDir?: string;
  /**
   * Enables browser_storage_state. Named JSON files live in a subdirectory per principal and
   * never reach the model.
   */
  stateDir?: string;
  /**
   * Encrypts the files of stateDir with this 32-byte key or passphrase; plain files are then
   * refused. Never comes from a tool argument.
   */
  stateKey?: Uint8Array | string;
  /** Tool names that are not registered. */
  disabledTools?: string[];
  /**
   * Registers only observation, navigation and tab or browser lifecycle tools (no input, scripts,
   * uploads or state).
   */
  readOnly?: boolean;
  /**
   * Host opt-in allowing `browser_network({ action: 'body' })` to read text/JSON response bodies
   * (capped to `maxBytes`, default 32 KiB, hard cap 128 KiB). Off by default and always refused
   * in `readOnly` mode.
   */
  allowNetworkBody?: boolean | { maxBytes?: number };
  /**
   * Host opt-in allowing `browser_console({ action: 'start', includeRuntime: true })` to enable
   * the CDP `Runtime` domain for JS `console.*` and uncaught exceptions. Off by default because
   * `Runtime.enable` is irreversible for the tab's lifetime and changes detectability.
   */
  allowConsoleRuntime?: boolean;
  /**
   * Tool registration tier: `'full'` (default) registers all enabled tools; `'core'` omits bulky
   * diagnostic/tuning schemas (`browser_environment`, `browser_input_policy`) to save agent context.
   */
  toolset?: 'core' | 'full';
}
interface SessionOptions extends BrowserMcpOptions {
  acquire?: (signal: AbortSignal) => Promise<BrowserAllocation>;
  queueLimit?: number;
  operationTimeout?: number;
}
export type WaitFor = 'none' | 'auto' | 'settle' | 'load';
export interface DownloadEntry {
  guid: string;
  /** Increases with each download this session observes; see waitForDownload(). */
  sequence: number;
  tabId: string;
  url: string;
  suggestedFilename: string;
  state: 'inProgress' | 'completed' | 'canceled';
  /** File name inside the configured download directory. */
  file: string;
}
export interface NetworkEntry {
  requestId: string;
  time: number;
  method?: string;
  url: string;
  status: number;
  type: string;
  mimeType: string;
  fromCache: boolean;
  failed?: boolean;
  errorText?: string;
  canceled?: boolean;
}
export interface NetworkReadOptions {
  filter?: string;
  onlyErrors?: boolean;
  resourceTypes?: readonly string[];
  limit: number;
}
export type NetworkBodyResult =
  | {
      requestId: string;
      available: true;
      mimeType: string;
      body: string;
      truncated: boolean;
      totalBytes: number;
    }
  | {
      requestId: string;
      available: false;
      reason: 'request-failed' | 'binary-content' | 'evicted';
      mimeType?: string;
      errorText?: string;
    };
export type ConsoleLevel = 'verbose' | 'info' | 'warning' | 'error';
export interface ConsoleEntry {
  time: number;
  source: 'log' | 'console' | 'exception';
  level: ConsoleLevel;
  text: string;
  url?: string;
  lineNumber?: number;
  origin?: string;
}
interface ConsoleSubscription {
  ready: Promise<unknown>;
  off: () => void;
}
interface ConsoleCapture {
  entries: ConsoleEntry[];
  runtimeEnabled: boolean;
  offFrames?: () => void;
  logs: Map<Session, ConsoleSubscription>;
  runtimes: Map<Session, ConsoleSubscription>;
}
async function stopConsoleCapture(state: ConsoleCapture, wait: WaitOptions = {}) {
  state.offFrames?.();
  const logs = [...state.logs.keys()];
  for (const map of [state.logs, state.runtimes]) {
    for (const sub of map.values()) sub.off();
    map.clear();
  }
  // Queue disable after every issued enable, including enables awaiting acknowledgement.
  await Promise.allSettled(
    logs
      .filter((s) => !s.closed)
      .map((s) => s.sendWith('Log.disable', { timeout: Math.min(1000, wait.timeout ?? 1000) })),
  );
}
export interface ConsoleReadOptions {
  levels?: readonly ConsoleLevel[];
  onlyErrors?: boolean;
  filter?: string;
  limit: number;
}
const DEFAULT_NETWORK_BODY_MAX_BYTES = 32 * 1024;
const HARD_NETWORK_BODY_MAX_BYTES = 128 * 1024;

function isTextMimeType(mimeType: string): boolean {
  const base = mimeType.split(';')[0]!.trim().toLowerCase();
  if (!base) return true;
  if (base.startsWith('text/')) return true;
  if (base.endsWith('+json') || base.endsWith('+xml')) return true;
  return (
    base === 'application/json' ||
    base === 'application/javascript' ||
    base === 'application/x-javascript' ||
    base === 'application/ecmascript' ||
    base === 'application/xml' ||
    base === 'application/xhtml+xml' ||
    base === 'application/x-www-form-urlencoded' ||
    base === 'application/graphql'
  );
}
function isBodyEvictedError(error: unknown): boolean {
  return (
    error instanceof ProtocolError &&
    /No resource with given identifier|No data found for resource|Evicted|not found/i.test(
      error.protocolMessage,
    )
  );
}
function sliceUtf8(buffer: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (buffer.length <= maxBytes) return { text: buffer.toString('utf8'), truncated: false };
  // Avoid cutting in the middle of a multi-byte UTF-8 sequence.
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  if (end > 0) {
    const lead = buffer[end - 1]!;
    const seqLen =
      (lead & 0x80) === 0
        ? 1
        : (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : (lead & 0xf8) === 0xf0
              ? 4
              : 1;
    if (end - 1 + seqLen > maxBytes) end--;
  }
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true };
}
function mapLogLevel(level: string | undefined): ConsoleLevel {
  if (level === 'error' || level === 'assert') return 'error';
  if (level === 'warning' || level === 'warn') return 'warning';
  if (level === 'verbose' || level === 'debug' || level === 'trace') return 'verbose';
  return 'info';
}
function formatRemoteArg(arg: Protocol.Runtime.RemoteObject): string {
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.type === 'string') return String(arg.value ?? '');
  if (arg.type === 'undefined') return 'undefined';
  if (arg.value !== undefined) {
    try {
      return typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  return arg.description ?? arg.className ?? arg.type;
}
export interface ElementDescription {
  ref: string;
  frameId: string;
  role: string;
  name: string;
  tag: string;
  text: string;
  visible: boolean;
  enabled: boolean;
  inViewport: boolean;
}
export type ObstructionDiagnostic =
  | { clippedOutOfViewport: true }
  | { opaqueHost: true; tag: string }
  | {
      ref: string;
      frameId: string;
      tag: string;
      role: string;
      name: string;
      text: string;
    };
export interface RoleQuery {
  role: string;
  name?: string;
  exact?: boolean;
}
type TabInfoDetail = 'full' | 'compact';
const ROLE_SYNONYMS: Record<string, readonly string[]> = {
  option: ['option', 'listboxoption', 'menulistoption'],
  combobox: ['combobox', 'popupbutton'],
};
const STATES = [
  'disabled',
  'focused',
  'checked',
  'selected',
  'expanded',
  'pressed',
  'required',
  'readonly',
  'multiselectable',
  'level',
];
const VALUED = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
const MAX_REFS = 2000;
const MAX_FRAME_ALIASES = 2000;
const DESCRIBE_ELEMENT_FN = `(el) => {
  const isVisible = ${isElementVisible.toString()};
  const isEnabled = ${isElementEnabled.toString()};
  const normalize = ${normalizeText.toString()};
  const r = el.getBoundingClientRect();
  const password = el instanceof HTMLInputElement && el.type === 'password';
  return {
    tag: el.tagName.toLowerCase(),
    text: password ? '' : normalize(el.innerText ?? el.textContent ?? '').slice(0, 160),
    visible: isVisible(el),
    enabled: isEnabled(el),
    inViewport:
      r.width > 0 &&
      r.height > 0 &&
      r.bottom > 0 &&
      r.right > 0 &&
      r.top < innerHeight &&
      r.left < innerWidth,
  };
}` as unknown as (el: HTMLElement) => {
  tag: string;
  text: string;
  visible: boolean;
  enabled: boolean;
  inViewport: boolean;
};

/** One browser and short-ref registry per MCP connection or lease. */
export class BrowserMcpSession {
  private browser?: Browser;
  private opening?: Promise<Browser>;
  private queue: OperationQueue;
  private tasks = new Set<Promise<unknown>>();
  private allocation?: BrowserAllocation;
  private lifetime = new AbortController();
  private closing?: Promise<void>;
  private refs = new Map<string, { element: Element; key: string }>();
  private refKeys = new Map<string, string>();
  private refCounter = 0;
  private tabAliases = new Map<string, string>();
  private tabByAlias = new Map<string, string>();
  private tabCounter = 0;
  private frameAliases = new Map<string, string>();
  private frameByAlias = new Map<string, string>();
  private frameCounter = 0;
  private titles = new Map<string, string>();
  private openers = new Map<string, string>();
  private lastSnapshots = new Map<string, Snapshot>();
  private runtimeEnabledTabs = new Set<string>();
  private dialogs = new Map<string, { type: string; message: string; defaultPrompt: string }>();
  private unwatch?: () => void;
  readonly changes = new EventHub<void>();
  private sequence = 0;
  private events: Array<{
    sequence: number;
    type: string;
    tabId?: string;
    time: number;
    error?: string;
  }> = [];
  /** While set, tools that could interfere with the user are refused. */
  remote?: RemoteHandoff;
  private handoffs = new Map<string, { tabId: string; expires: number; completed: boolean }>();
  private downloads: DownloadEntry[] = [];
  private downloadSequence = 0;
  private downloadCursors = new Map<string, number>();
  private downloadContexts = new WeakSet<BrowserContext>();
  private captures = new Map<
    string,
    {
      entries: NetworkEntry[];
      byRequestId: Map<string, { entry: NetworkEntry; session?: Session }>;
      offs: Array<() => void>;
    }
  >();
  private consoles = new Map<string, ConsoleCapture>();
  readonly options: SessionOptions;
  constructor(options: SessionOptions) {
    const cap =
      typeof options.allowNetworkBody === 'object' ? options.allowNetworkBody.maxBytes : undefined;
    if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 0))
      throw new RangeError('allowNetworkBody.maxBytes must be a non-negative safe integer');
    this.options = options;
    if (options.launch && options.connect)
      throw new TypeError('Choose launch or connect, not both');
    if (options.connect && !options.acquire)
      throw new TypeError('Connecting to a browser requires a browser pool');
    this.queue = new OperationQueue(options.queueLimit ?? 32);
  }
  /** Monotonic short alias (`t1`, `t2`, ...) for a raw CDP tab/target ID within this session. */
  tabAlias(rawId: string): string {
    let alias = this.tabAliases.get(rawId);
    if (!alias) {
      alias = `t${++this.tabCounter}`;
      this.tabAliases.set(rawId, alias);
      this.tabByAlias.set(alias, rawId);
    }
    return alias;
  }
  /** Resolves either a short tab alias (`t1`) or a raw CDP target ID to the raw tab ID. */
  resolveTabId(id: string): string {
    return this.tabByAlias.get(id) ?? id;
  }
  /** Monotonic short alias (`f1`, `f2`, ...) for a raw CDP frame ID within this session. */
  frameAlias(rawId: string): string {
    let alias = this.frameAliases.get(rawId);
    if (!alias) {
      if (this.frameAliases.size >= MAX_FRAME_ALIASES) this.pruneFrameAliases();
      alias = `f${++this.frameCounter}`;
      this.frameAliases.set(rawId, alias);
      this.frameByAlias.set(alias, rawId);
    }
    return alias;
  }
  /** Resolves either a short frame alias (`f1`) or a raw CDP frame ID to the raw frame ID. */
  resolveFrameId(id: string): string {
    return this.frameByAlias.get(id) ?? id;
  }
  private pruneFrameAliases(): void {
    const live = new Set<string>();
    for (const tab of this.tabs()) for (const frame of tab.frames) live.add(frame.id);
    for (const [rawId, alias] of this.frameAliases) {
      if (!live.has(rawId)) {
        this.frameAliases.delete(rawId);
        this.frameByAlias.delete(alias);
      }
    }
  }
  private tabTitle(tab: Tab): string | undefined {
    const raw = this.titles.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.title;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed ? trimmed.slice(0, 500) : undefined;
  }
  private track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
    return task;
  }
  changed(type: string, tabId?: string, error?: string): void {
    const displayTabId = tabId === undefined ? undefined : this.tabAlias(this.resolveTabId(tabId));
    this.events.push({
      sequence: ++this.sequence,
      type,
      tabId: displayTabId,
      time: Date.now(),
      ...(error === undefined ? {} : { error }),
    });
    if (this.events.length > 64) this.events.shift();
    this.changes.emit();
  }
  eventLog() {
    return { events: [...this.events], latestSequence: this.sequence, capacity: 64 };
  }
  run<T>(signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>, open = false): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new TimeoutError('Browser operation deadline exceeded')),
      this.options.operationTimeout ?? 30000,
    );
    const combined = AbortSignal.any([signal, this.lifetime.signal, controller.signal]);
    // Never release serialization early when a cancelled operation may still
    // be finishing an input sequence. Commands already sent cannot be undone.
    // The deadline also bounds an action that act() left running behind its result.
    const result = this.queue.run(
      combined,
      async () => {
        combined.throwIfAborted();
        if (open) await this.getBrowser(combined);
        // All leases sharing a process coordinate browser focus/input together.
        const invoke = () => task(combined);
        return this.allocation ? this.allocation.queue.run(combined, invoke) : invoke();
      },
      () => {
        clearTimeout(timer);
        this.changes.emit();
      },
    );
    this.changes.emit();
    return this.track(result);
  }
  interrupt<T>(signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const combined = AbortSignal.any([signal, this.lifetime.signal]);
    combined.throwIfAborted();
    return this.track(Promise.resolve().then(() => task(combined)));
  }
  async getBrowser(signal: AbortSignal): Promise<Browser> {
    signal.throwIfAborted();
    if (this.opening) return this.opening;
    if (this.browser) {
      if (this.browser.closed)
        throw new DisconnectedError('Browser disconnected; call browser_close before reopening');
      return this.browser;
    }
    const options = this.options.connect ?? this.options.launch;
    const signals = [signal, this.lifetime.signal];
    if (options?.signal) signals.push(options.signal);
    const combined = AbortSignal.any(signals);
    const opening = this.options.acquire
      ? this.options.acquire(combined).then((allocation) => {
          this.allocation = allocation;
          return allocation.browser;
        })
      : Browser.launch({ ...defaultMcpLaunchOptions(this.options.launch), signal: combined });
    this.opening = opening;
    try {
      const browser = await opening;
      this.browser = browser;
      if (combined.aborted) {
        if (this.allocation) await this.allocation.release();
        else await browser.close();
        this.allocation = undefined;
        this.browser = undefined;
        throw abortReason(combined);
      }
      const watch = (tab: Tab) => {
        if (this.allocation?.context && tab.context !== this.allocation.context) return;
        this.tabAlias(tab.id);
        const info = browser.targetInfo?.get(tab.id);
        const knownTitle = info?.title?.trim();
        if (knownTitle) this.titles.set(tab.id, knownTitle.slice(0, 500));
        if (info?.openerId && this.tabAliases.has(info.openerId)) {
          this.openers.set(tab.id, info.openerId);
        }
        tab.framesManager.retired?.on((frame) => {
          this.lastSnapshots.delete(tab.id + '|' + frame.id);
        });
        tab.framesManager.changes.on((event) => {
          if (event && !event.sameDocument && event.frame === tab.mainFrame)
            this.titles.delete(tab.id);
          if (event && !event.sameDocument)
            this.lastSnapshots.delete(`${tab.id}|${event.frame.id}`);
          this.changed('navigation', tab.id);
        });
        tab.session.on('Page.javascriptDialogOpening', (event) => {
          this.dialogs.set(tab.id, {
            type: event.type,
            message: event.message.slice(0, 2000),
            defaultPrompt: event.defaultPrompt ?? '',
          });
          this.changed('dialog', tab.id);
        });
        tab.session.on('Page.javascriptDialogClosed', () => {
          this.dialogs.delete(tab.id);
          this.changed('dialog-closed', tab.id);
        });
        tab.session.disconnected.on(() => {
          this.dialogs.delete(tab.id);
          this.titles.delete(tab.id);
          this.openers.delete(tab.id);
          this.runtimeEnabledTabs.delete(tab.id);
          for (const key of this.lastSnapshots.keys())
            if (key.startsWith(`${tab.id}|`)) this.lastSnapshots.delete(key);
          for (const off of this.captures.get(tab.id)?.offs ?? []) off();
          this.captures.delete(tab.id);
          const capture = this.consoles.get(tab.id);
          if (capture) void stopConsoleCapture(capture);
          this.consoles.delete(tab.id);
          this.changed('tab-closed', tab.id);
        });
        tab.downloads.on((download) => {
          const entry: DownloadEntry = {
            guid: download.guid,
            sequence: ++this.downloadSequence,
            tabId: tab.id,
            url: download.url.slice(0, 2000),
            suggestedFilename: download.suggestedFilename.slice(0, 500),
            state: 'inProgress',
            file: download.guid,
          };
          this.downloads.push(entry);
          if (this.downloads.length > 100) this.downloads.shift();
          const off = download.updates.on(() => {
            if (download.status === 'inProgress') return;
            off();
            entry.state = download.status;
            this.changed('download', tab.id);
          });
          this.changed('download', tab.id);
        });
        if (this.options.inputPolicy) tab.setInputPolicy(this.options.inputPolicy);
        this.changed('tab-opened', tab.id);
      };
      for (const tab of browser.tabs) watch(tab);
      const offCreated = browser.tabCreated.on(watch);
      const offTargetInfo = browser.cdp?.on?.('Target.targetInfoChanged', ({ targetInfo }) => {
        if (targetInfo.type !== 'page') return;
        const title = targetInfo.title.trim();
        if (title) this.titles.set(targetInfo.targetId, title.slice(0, 500));
        else this.titles.delete(targetInfo.targetId);
        if (targetInfo.openerId && this.tabAliases.has(targetInfo.openerId))
          this.openers.set(targetInfo.targetId, targetInfo.openerId);
      });
      this.unwatch = () => {
        offCreated();
        offTargetInfo?.();
      };
      return browser;
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
  }
  status() {
    return {
      connected: !!this.browser && !this.browser.closed,
      owned: this.browser?.owned ?? false,
      contextId: this.allocation?.context?.id ?? null,
      queuedOperations: this.queue.size,
      retainedRefs: this.refs.size,
      tabs: this.tabs().map((t) => this.tabInfo(t, 'full')),
    };
  }
  private tabs(): Tab[] {
    return (this.browser?.tabs ?? []).filter(
      (t) => !this.allocation?.context || t.context === this.allocation.context,
    );
  }
  private async prepareContext(context: BrowserContext): Promise<void> {
    if (!this.options.downloadDir || this.downloadContexts.has(context)) return;
    await context.setDownloadDirectory(this.options.downloadDir);
    this.downloadContexts.add(context);
  }
  async newTab(
    signal: AbortSignal,
    url = 'about:blank',
    options: NavigationOptions = {},
  ): Promise<Tab> {
    const browser = await this.getBrowser(signal);
    signal.throwIfAborted();
    const context = this.allocation?.context ?? browser.defaultContext;
    await this.prepareContext(context);
    const tab =
      url === 'about:blank'
        ? await context.newTab('about:blank', { signal, ...options })
        : await context.newTab(url, { signal, ...options });
    if (this.options.inputPolicy) tab.setInputPolicy(this.options.inputPolicy);
    return tab;
  }
  beginHandoff(tabId: string): string {
    const tab = this.tab(tabId);
    if (!this.options.humanInteraction && this.options.launch?.headless !== false)
      throw new Error('Human interaction requires an explicitly accessible browser UI');
    for (const [id, handoff] of this.handoffs)
      if (handoff.expires < Date.now()) this.handoffs.delete(id);
    if (this.handoffs.size >= 64) throw new Error('Handoff capacity reached');
    const id = randomUUID();
    this.handoffs.set(id, { tabId: tab.id, expires: Date.now() + 300000, completed: false });
    return id;
  }
  handoff(token: string, tabId: string, complete = false) {
    const rawTabId = this.resolveTabId(tabId);
    const state = this.handoffs.get(token);
    if (!state || state.tabId !== rawTabId || state.expires < Date.now())
      throw new Error('Invalid or expired handoff state');
    if (complete) state.completed = true;
    return state;
  }
  /** During a handoff the user may switch tabs or windows; no tab counts as known to be in front. */
  forgetFrontTab(): void {
    if (this.browser) this.browser.frontTab = undefined;
  }
  dialog(tabId: string) {
    return this.dialogs.get(this.resolveTabId(tabId)) ?? null;
  }
  /** Clears a dialog after `handleDialog()` succeeds, unless a newer dialog already replaced it. */
  clearHandledDialog(
    tabId: string,
    handled: { type: string; message: string; defaultPrompt: string } | null,
  ): void {
    const rawId = this.resolveTabId(tabId);
    if (handled && this.dialogs.get(rawId) === handled) this.dialogs.delete(rawId);
  }

  openerTab(tab: Tab): Tab | undefined {
    const openerRaw = this.openers.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.openerId;
    if (!openerRaw) return undefined;
    return this.tabs().find((t) => t.id === openerRaw && !t.closed);
  }
  tabInfo(tab: Tab, detail: TabInfoDetail = 'full') {
    const input = tab.inputBehavior.lastReport;
    const title = this.tabTitle(tab);
    const openerRaw = this.openers.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.openerId;
    const openerTabId =
      openerRaw && this.tabAliases.has(openerRaw) ? this.tabAlias(openerRaw) : undefined;
    return {
      tabId: this.tabAlias(tab.id),
      url: tab.url,
      ...(title ? { title } : {}),
      ...(openerTabId ? { openerTabId } : {}),
      ...(detail === 'full'
        ? {
            inputPolicy: cloneInputPolicy(tab.inputBehavior.policy),
            lastInput: input && {
              action: input.action,
              status: input.status,
              events: input.events,
              completedSegments: input.completedSegments,
              cleanup: input.cleanup,
            },
          }
        : {}),
      dialog: this.dialogs.get(tab.id) ?? null,
      frames: tab.frames.map((f) => ({
        frameId: this.frameAlias(f.id),
        parentId: f.parentId ? this.frameAlias(f.parentId) : null,
        url: f.url,
        generation: f.generation,
      })),
    };
  }
  tab(id: string): Tab {
    const raw = this.resolveTabId(id);
    const tab = this.tabs().find((t) => t.id === raw);
    if (!tab) throw new DisconnectedError('Unknown or closed tab; call browser_tabs');
    return tab;
  }
  frame(tabId: string, frameId?: string): Frame {
    const tab = this.tab(tabId);
    const rawFrame = frameId ? this.resolveFrameId(frameId) : undefined;
    const frame = rawFrame ? tab.frames.find((f) => f.id === rawFrame) : tab.mainFrame;
    if (!frame)
      throw new StaleElementError('Unknown frame; refresh browser_tabs or browser_snapshot', {
        reason: 'frame-detached',
      });
    return frame;
  }
  assertNoRemoteHandoff(): void {
    if (this.remote)
      throw new HandoffActiveError(
        `A person is operating this browser (handoff ${this.remote.id}); call browser_handoff_wait`,
        { handoffId: this.remote.id },
      );
  }
  /** Short ref ("e12") for a node; the same live node keeps the same ref. */
  addRef(element: Element): string {
    const key = `${element.frame.tab.id}|${element.frame.id}|${element.session.id ?? ''}|${element.generation}|${element.backendNodeId}`;
    const existing = this.refKeys.get(key);
    if (existing && this.touch(existing)) return existing;
    if (this.refs.size >= MAX_REFS) this.prune();
    // Bound retained backend references, evicting the least recently used; no remote JS objects
    // are kept here.
    while (this.refs.size >= MAX_REFS) {
      const [oldest, record] = this.refs.entries().next().value!;
      this.refs.delete(oldest);
      this.refKeys.delete(record.key);
    }
    const ref = `e${++this.refCounter}`;
    this.refs.set(ref, { element, key });
    this.refKeys.set(key, ref);
    return ref;
  }
  /** Resolves a ref belonging to `tabId` without asserting liveness (for detached/hidden waits). */
  lookupRef(tabId: string, ref: string): { tab: Tab; element: Element } {
    const tab = this.tab(tabId);
    const element = this.refs.get(ref)?.element;
    if (!element || element.frame.tab.id !== tab.id)
      throw new StaleElementError('Unknown or expired ref; take a fresh snapshot or find');
    this.touch(ref);
    return { tab, element };
  }
  element(tabId: string, ref: string): Element {
    const { element } = this.lookupRef(tabId, ref);
    element.assertValid();
    return element;
  }
  /** Marks a ref as most recently used; false when it no longer exists. */
  private touch(ref: string): boolean {
    const record = this.refs.get(ref);
    if (!record) return false;
    this.refs.delete(ref);
    this.refs.set(ref, record);
    return true;
  }
  private prune() {
    for (const [ref, { element, key }] of this.refs) {
      try {
        element.assertValid();
      } catch {
        this.refs.delete(ref);
        this.refKeys.delete(key);
      }
    }
  }
  /** Role, accessible name, visibility, enabled state and a short excerpt for one element. */
  async describe(
    element: Element,
    wait: WaitOptions = {},
    preKnownAx?: { role: string; name: string },
  ): Promise<ElementDescription> {
    const [dom, ax] = await Promise.all([
      element.evaluate(DESCRIBE_ELEMENT_FN, undefined, wait),
      preKnownAx
        ? Promise.resolve(undefined)
        : element.session
            .sendWith('Accessibility.getPartialAXTree', wait, {
              backendNodeId: element.backendNodeId,
              fetchRelatives: false,
            })
            .catch(() => undefined),
    ]);
    const node =
      ax?.nodes.find((n) => n.backendDOMNodeId === element.backendNodeId) ?? ax?.nodes[0];
    return {
      ref: this.addRef(element),
      frameId: this.frameAlias(element.frame.id),
      role: (preKnownAx?.role ?? String(node?.role?.value ?? '')).slice(0, 100),
      name: (preKnownAx?.name ?? String(node?.name?.value ?? '')).slice(0, 300),
      ...dom,
    };
  }
  /**
   * Batched element description across one or more frames: groups elements by frame, evaluates
   * DOM properties in one isolated-world call per frame, skips elements that vanished mid-query,
   * and avoids `Accessibility.getPartialAXTree` when `preKnownAx` already supplies role/name.
   */
  async describeMany(
    elements: readonly Element[],
    wait: WaitOptions = {},
    preKnownAx?: ReadonlyMap<Element, { role: string; name: string }>,
  ): Promise<ElementDescription[]> {
    if (!elements.length) return [];
    const step = budget(wait, 'Describing elements');
    const byFrame = new Map<Frame, Array<{ index: number; element: Element }>>();
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index]!;
      let list = byFrame.get(element.frame);
      if (!list) {
        list = [];
        byFrame.set(element.frame, list);
      }
      list.push({ index, element });
    }
    const output = new Array<ElementDescription | undefined>(elements.length);
    for (const [frame, group] of byFrame) {
      if (frame.detached) continue;
      let probes;
      try {
        probes = await batchEvaluateIsolated(
          group.map((g) => g.element),
          DESCRIBE_ELEMENT_FN,
          undefined,
          step(),
        );
      } catch (error) {
        if (error instanceof StaleElementError) continue;
        throw error;
      }
      const live: Array<{
        index: number;
        element: Element;
        dom: {
          tag: string;
          text: string;
          visible: boolean;
          enabled: boolean;
          inViewport: boolean;
        };
      }> = [];
      for (let i = 0; i < group.length; i++) {
        const probe = probes[i];
        if (probe?.ok) live.push({ ...group[i]!, dom: probe.value });
      }
      await Promise.all(
        live.map(async ({ index, element, dom }) => {
          const known = preKnownAx?.get(element);
          let role = known?.role;
          let name = known?.name;
          if (role === undefined || name === undefined) {
            const ax = await element.session
              .sendWith('Accessibility.getPartialAXTree', step(), {
                backendNodeId: element.backendNodeId,
                fetchRelatives: false,
              })
              .catch(() => undefined);
            const node =
              ax?.nodes.find((n) => n.backendDOMNodeId === element.backendNodeId) ?? ax?.nodes[0];
            role ??= String(node?.role?.value ?? '');
            name ??= String(node?.name?.value ?? '');
          }
          output[index] = {
            ref: this.addRef(element),
            frameId: this.frameAlias(element.frame.id),
            role: role.slice(0, 100),
            name: name.slice(0, 300),
            ...dom,
          };
        }),
      );
    }
    return output.filter((item): item is ElementDescription => item !== undefined);
  }
  /** Finds elements in a frame by ARIA role (and optional accessible name) via the AX tree. */
  async findByRole(
    frame: Frame,
    query: RoleQuery,
    wait: WaitOptions = {},
  ): Promise<Array<{ element: Element; role: string; name: string }>> {
    const session = frame.session;
    const generation = frame.generation;
    const { nodes } = await session.sendWith('Accessibility.getFullAXTree', wait, {
      frameId: frame.id,
    });
    if (frame.detached || frame.session !== session || frame.generation !== generation)
      throw new StaleElementError('Frame changed while querying role', {
        reason: frame.detached ? 'frame-detached' : 'context-gone',
      });
    const wantedRole = query.role.trim().toLowerCase();
    const acceptedRoles = new Set(ROLE_SYNONYMS[wantedRole] ?? [wantedRole]);
    const wantedName = query.name !== undefined ? normalizeText(query.name) : undefined;
    const wantedNameLower = wantedName?.toLowerCase();
    const seen = new Set<number>();
    const matches: Array<{ element: Element; role: string; name: string }> = [];
    for (const node of nodes) {
      if (node.ignored || !node.backendDOMNodeId || seen.has(node.backendDOMNodeId)) continue;
      const role = String(node.role?.value ?? '');
      if (!acceptedRoles.has(role.toLowerCase())) continue;
      const rawName = String(node.name?.value ?? '');
      if (wantedName !== undefined) {
        const normalized = normalizeText(rawName);
        if (
          query.exact
            ? normalized !== wantedName
            : !normalized.toLowerCase().includes(wantedNameLower!)
        )
          continue;
      }
      seen.add(node.backendDOMNodeId);
      matches.push({
        element: new Element(frame, node.backendDOMNodeId, generation, session),
        role: role.slice(0, 100),
        name: rawName.slice(0, 300),
      });
    }
    return matches;
  }
  /**
   * Best-effort diagnostic explaining what obscured a failed click on `element`, running under an
   * independent 500 ms budget so a spent click timeout does not starve it. Never throws.
   */
  async diagnoseObstruction(
    element: Element,
    signal: AbortSignal,
  ): Promise<ObstructionDiagnostic | undefined> {
    if (signal.aborted) return undefined;
    try {
      element.assertValid();
      const step = budget({ timeout: 500, signal }, 'Obstruction diagnostic');
      const ctx = await inspectScrollContext(
        element.session,
        { backendNodeId: element.backendNodeId, frameId: element.frame.id },
        { includeClosedShadow: true, ...step() },
      );
      if (!ctx.inViewport) return { clippedOutOfViewport: true };
      const { sessionOffset } = await scrollClipOrigins(element.frame, ctx, step);
      const cx = sessionOffset.x + ctx.viewportClip.x + ctx.viewportClip.width / 2;
      const cy = sessionOffset.y + ctx.viewportClip.y + ctx.viewportClip.height / 2;
      const hit = await hitTestPoint(element.session, cx, cy, {
        includeClosedShadow: true,
        ...step(),
      });
      if (!hit) return undefined;
      if (hit.opaqueHost) return { opaqueHost: true, tag: hit.tag ?? 'iframe' };
      if (!hit.backendNodeId) return undefined;
      const hitFrame = element.frame.tab.frames.find((f) => f.id === hit.frameId) ?? element.frame;
      if (hitFrame === element.frame && hit.backendNodeId === element.backendNodeId)
        return undefined;
      const sameFrame = hitFrame === element.frame;
      const world = createProbeWorld(hitFrame.session, hitFrame.id);
      let info;
      try {
        info = await world.withClosedShadowRoots(
          (shadow, arg: { sameFrame: boolean }, nodes) => {
            const rawHit = nodes[0];
            const target = arg.sameFrame ? nodes[1] : null;
            if (!rawHit) return null;
            const el = rawHit.nodeType === 1 ? rawHit : shadow.composedParent(rawHit);
            if (!(el instanceof HTMLElement || el instanceof SVGElement)) return null;
            if (target) {
              for (let n: Node | null = rawHit; n; n = shadow.composedParent(n)) {
                if (n === target) return null;
              }
            }
            const interactiveTags = new Set([
              'BUTTON',
              'A',
              'INPUT',
              'SELECT',
              'TEXTAREA',
              'SUMMARY',
              'DIALOG',
            ]);
            const interactiveRoles = new Set([
              'button',
              'link',
              'dialog',
              'alertdialog',
              'menu',
              'menuitem',
              'tab',
              'option',
              'checkbox',
              'radio',
              'switch',
            ]);
            let subject: globalThis.Element = el;
            for (
              let n: Node | null = el;
              n instanceof globalThis.Element &&
              n !== document.body &&
              n !== document.documentElement;
              n = shadow.composedParent(n)
            ) {
              const role = (n.getAttribute('role') || '').toLowerCase();
              const tabindex = n.getAttribute('tabindex');
              if (
                interactiveTags.has(n.tagName) ||
                interactiveRoles.has(role) ||
                (tabindex !== null && tabindex !== '' && tabindex !== '-1')
              ) {
                subject = n;
                break;
              }
            }
            const isPassword = subject instanceof HTMLInputElement && subject.type === 'password';
            const role = (subject.getAttribute('role') || '').slice(0, 100);
            const name = (
              subject.getAttribute('aria-label') ||
              subject.getAttribute('title') ||
              subject.getAttribute('alt') ||
              ''
            )
              .trim()
              .slice(0, 200);
            const text = isPassword
              ? ''
              : (subject instanceof HTMLElement ? subject.innerText : (subject.textContent ?? ''))
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 160);
            return { tag: subject.tagName.toLowerCase(), role, name, text };
          },
          { sameFrame },
          {
            nodeBackendIds: sameFrame
              ? [hit.backendNodeId, element.backendNodeId]
              : [hit.backendNodeId],
            ...step(),
          },
        );
      } finally {
        world.dispose();
      }
      if (!info) return undefined;
      const blocker = new Element(
        hitFrame,
        hit.backendNodeId,
        hitFrame.generation,
        hitFrame.session,
      );
      return {
        ref: this.addRef(blocker),
        frameId: this.frameAlias(hitFrame.id),
        ...info,
      };
    } catch {
      return undefined;
    }
  }
  async snapshot(tabId: string, options: SnapshotOptions, wait: WaitOptions): Promise<Snapshot> {
    const rootElement = options.root ? this.element(tabId, options.root) : undefined;
    const rawFrameId = options.frameId ? this.resolveFrameId(options.frameId) : undefined;
    if (rootElement && rawFrameId && rootElement.frame.id !== rawFrameId)
      throw new StaleElementError('root ref belongs to a different frame');
    const frame = rootElement?.frame ?? this.frame(tabId, options.frameId);
    const session = frame.session,
      generation = frame.generation;
    // Keep complete reads even for root: queryAXTree can stall on complex frame pages,
    // and partial/depth-limited reads omit descendants. See benchmarks/ax-subtree.ts.
    const [{ nodes }, geometry] = await Promise.all([
      session.sendWith('Accessibility.getFullAXTree', wait, { frameId: frame.id }),
      frameGeometry(frame, wait).catch((error: unknown): FrameGeometry => {
        // Boxes are an addition to the tree; only a stopped wait or a viewport filter needs them.
        if (wait.signal?.aborted || error instanceof TimeoutError || options.viewportOnly)
          throw error;
        return {
          boxes: new Map<number, Box>(),
          viewport: null,
          scroll: null,
          title: null,
          snapshotInputTypes: undefined,
        };
      }),
    ]);
    if (frame.detached || frame.session !== session || frame.generation !== generation)
      throw new StaleElementError('Frame changed while taking snapshot', {
        reason: frame.detached ? 'frame-detached' : 'context-gone',
      });
    if (geometry.title && frame === frame.tab.mainFrame)
      this.titles.set(frame.tab.id, geometry.title);
    const { selected, capped, rootFound } = selectNodes(nodes, {
      root: rootElement?.backendNodeId,
      interactiveOnly: options.interactiveOnly,
    });
    if (rootElement && !rootFound)
      throw new StaleElementError('root ref is not in the accessibility tree');
    const box = (node: Protocol.Accessibility.AXNode) =>
      (node.backendDOMNodeId !== undefined && geometry.boxes.get(node.backendDOMNodeId)) || null;
    let subframeClip: Box | null | undefined;
    if (geometry.viewport && frame !== frame.tab.mainFrame) {
      subframeClip = await frameViewportClip(frame, geometry.viewport, () => wait).catch(() => ({
        x: 0,
        y: 0,
        width: geometry.viewport!.width,
        height: geometry.viewport!.height,
      }));
    }
    const isBoxInViewport = (b: Box, viewport: { width: number; height: number }): boolean => {
      if (subframeClip !== undefined) {
        return subframeClip !== null && intersectBox(b, subframeClip) !== null;
      }
      return inViewport(b, viewport);
    };
    let out = selected;
    if (options.viewportOnly) {
      const viewport = geometry.viewport;
      if (!viewport) throw new Error('Chrome did not report the viewport; omit viewportOnly');
      out = out.filter(({ node }) => {
        const b = box(node);
        return !!b && isBoxInViewport(b, viewport);
      });
    }
    const offset = options.offset ?? 0;
    const page = out.slice(offset, offset + options.limit);
    const includeBoxes = options.includeBoxes !== false;
    const items: SnapshotNode[] = await Promise.all(
      page.map(async ({ node, depth }) => {
        const role = String(node.role?.value ?? '').slice(0, 100);
        const rawBox = box(node);
        const item: SnapshotNode = {
          ref: node.backendDOMNodeId
            ? this.addRef(new Element(frame, node.backendDOMNodeId, generation, session))
            : null,
          role,
          name: String(node.name?.value ?? '').slice(0, 300),
          depth,
          states: Object.fromEntries(
            (node.properties ?? [])
              .filter((p) => STATES.includes(p.name))
              .map((p) => [p.name, p.value.value]),
          ),
          box: includeBoxes ? rawBox : null,
          ...(!includeBoxes &&
          rawBox &&
          geometry.viewport &&
          !isBoxInViewport(rawBox, geometry.viewport)
            ? { offscreen: true }
            : {}),
        };
        const url = axProperty(node, 'url');
        if (typeof url === 'string' && url) item.url = url.slice(0, 2000);
        const value = node.value?.value;
        if (VALUED.has(role) && value !== undefined && value !== '' && node.backendDOMNodeId) {
          // Never echo password field contents into model context. Fail closed whenever
          // DOMSnapshot did not cover this node with attributes.
          let secret: boolean;
          if (geometry.snapshotInputTypes?.has(node.backendDOMNodeId)) {
            secret = geometry.snapshotInputTypes.get(node.backendDOMNodeId) === 'password';
          } else {
            const { node: dom } = await session
              .send('DOM.describeNode', { backendNodeId: node.backendDOMNodeId })
              .catch(() => ({ node: undefined }));
            // A flat [name, value, ...] list: a value may equal an attribute name.
            const attributes = dom?.attributes ?? [];
            let type: string | undefined;
            for (let i = 0; i < attributes.length && type === undefined; i += 2)
              if (attributes[i] === 'type') type = attributes[i + 1]?.toLowerCase();
            secret = !dom || type === 'password';
          }
          item.value = secret ? '••••' : String(value).slice(0, 500);
        }
        return item;
      }),
    );
    if (frame.detached || frame.session !== session || frame.generation !== generation)
      throw new StaleElementError('Frame changed while taking snapshot', {
        reason: frame.detached ? 'frame-detached' : 'context-gone',
      });
    const next = offset + page.length;
    const truncated = next < out.length || capped;
    let landmarks: SnapshotLandmark[] | undefined;
    if (truncated && !options.root) {
      const foundLandmarks: SnapshotLandmark[] = [];
      for (const { node } of selected) {
        if (foundLandmarks.length >= 16) break;
        const role = String(node.role?.value ?? '');
        if (!LANDMARK_ROLES.has(role)) continue;
        const rawBox = box(node);
        foundLandmarks.push({
          ref: node.backendDOMNodeId
            ? this.addRef(new Element(frame, node.backendDOMNodeId, generation, session))
            : null,
          role,
          name: String(node.name?.value ?? '').slice(0, 200),
          ...(rawBox && geometry.viewport && !isBoxInViewport(rawBox, geometry.viewport)
            ? { offscreen: true }
            : {}),
        });
      }
      if (foundLandmarks.length) landmarks = foundLandmarks;
    }
    const info = this.tabInfo(frame.tab, 'compact');
    const title = geometry.title ?? info.title;
    const built: Snapshot = {
      ...info,
      ...(title ? { title } : {}),
      frameId: this.frameAlias(frame.id),
      generation,
      viewport: geometry.viewport,
      ...(geometry.deviceScaleFactor !== undefined
        ? { deviceScaleFactor: geometry.deviceScaleFactor }
        : {}),
      ...(geometry.scroll ? { scroll: geometry.scroll } : {}),
      ...(includeBoxes ? {} : { includeBoxes: false }),
      ...(landmarks ? { landmarks } : {}),
      nodes: items,
      offset,
      truncated,
      nextOffset: next < out.length ? next : null,
      totalNodes: out.length,
      /** Traversal stopped at the node limit; totalNodes and paging end there. */
      capped,
    };
    if (offset === 0 && !options.root) {
      this.lastSnapshots.set(`${frame.tab.id}|${frame.id}`, built);
    }
    return built;
  }
  /**
   * Captures a snapshot and returns an incremental structural diff against the last cached
   * snapshot of the same `(tab, frame, generation)` when available, or falls back to a full
   * snapshot on the first read or after cross-document navigation.
   */
  async snapshotDiff(
    tabId: string,
    options: SnapshotOptions,
    wait: WaitOptions,
  ): Promise<
    { isDiff: true; diff: SnapshotDiff; snapshot: Snapshot } | { isDiff: false; snapshot: Snapshot }
  > {
    const resolvedFrame = options.root
      ? this.element(tabId, options.root).frame
      : this.frame(tabId, options.frameId);
    const cacheKey = `${resolvedFrame.tab.id}|${resolvedFrame.id}`;
    const prev =
      !options.root && (options.offset ?? 0) === 0 ? this.lastSnapshots.get(cacheKey) : undefined;
    const current = await this.snapshot(tabId, options, wait);
    if (prev && prev.generation === current.generation) {
      return { isDiff: true, diff: diffSnapshots(prev, current), snapshot: current };
    }
    return { isDiff: false, snapshot: current };
  }
  /** Indented, model-friendly rendering of snapshot() output. */
  static snapshotText(snapshot: Snapshot): string {
    return renderSnapshot(snapshot);
  }
  /** Compact rendering of an incremental snapshot diff. */
  static snapshotDiffText(diff: SnapshotDiff): string {
    return renderSnapshotDiff(diff);
  }
  /**
   * Runs an action, then optionally waits for a navigation it started: "auto" allows 250 ms
   * for the main frame to start loading, "load" expects one within the timeout. A JS dialog
   * ends the wait. Returns what changed so the agent need not re-observe blindly.
   *
   * Chrome holds the replies to an action's input while a dialog is open, so an action still
   * running when one is open returns at once: no result, `pending: true`, and the action keeps
   * the queues until it settles (see settleInBackground). browser_dialog bypasses them.
   */
  async act<T>(
    tab: Tab,
    options: { waitFor: WaitFor; timeout: number; signal: AbortSignal },
    action: () => Promise<T>,
  ): Promise<{
    result?: T;
    summary: ReturnType<BrowserMcpSession['summary']> & { pending?: boolean };
  }> {
    const before = {
      url: tab.url,
      generation: tab.mainFrame.generation,
      frame: tab.mainFrame,
      tabs: new Set(this.tabs().map((t) => t.id)),
      downloadSeq: this.downloadSequence,
    };
    let started = false,
      stopped = false,
      crashed = tab.crashed === true,
      dialogOpened!: () => void;
    const dialog = new Promise<undefined>((resolve) => {
      dialogOpened = () => resolve(undefined);
    });
    if (this.dialogs.has(tab.id)) dialogOpened();
    const end = performance.now() + options.timeout;
    const offs = [
      tab.session.on('Page.javascriptDialogOpening', () => dialogOpened()),
      tab.session.crashed
        ? tab.session.crashed.on(() => {
            crashed = true;
          })
        : tab.session.on('Inspector.targetCrashed', () => {
            crashed = true;
          }),
      tab.session.on('Page.frameStartedLoading', (e) => {
        if (e.frameId === tab.mainFrame.id) {
          started = true;
          stopped = false;
        }
      }),
      tab.session.on('Page.frameStoppedLoading', (e) => {
        if (e.frameId === tab.mainFrame.id) stopped = true;
      }),
      tab.framesManager.changes.on(({ frame, sameDocument, restored }) => {
        if (frame === tab.mainFrame && (sameDocument || restored)) {
          started = true;
          stopped = true;
        }
      }),
    ];
    try {
      const running = action();
      const finished = await Promise.race([running.then((result) => ({ result })), dialog]);
      if (!finished) {
        this.settleInBackground(tab.id, running);
        return { summary: { ...this.summary(tab, before, started && !stopped), pending: true } };
      }
      if (options.waitFor !== 'none') {
        const begin = performance.now();
        const grace =
          options.waitFor === 'auto' || options.waitFor === 'settle'
            ? Math.min(begin + 250, end)
            : end;
        const waitNav = async () => {
          while (!tab.closed && !crashed && !tab.crashed && !this.dialogs.has(tab.id)) {
            if (options.signal.aborted) {
              const cause = abortReason(options.signal);
              throw new TimeoutError(
                `Action completed, but the wait for its navigation stopped: ${String(cause)}; the action was not replayed`,
                { cause },
              );
            }
            const now = performance.now();
            if (started && stopped) break;
            if (now >= end && (started || options.waitFor === 'load'))
              throw new TimeoutError(
                `Action completed, but navigation ${started ? 'did not finish' : 'did not start'} within ${options.timeout}ms; the action was not replayed`,
              );
            if (!started && now >= grace) break;
            // An abort ends the delay; the next iteration reports it.
            await delay(
              Math.max(0, Math.min(25, (started ? end : grace) - now)),
              options.signal,
            ).catch(() => {});
          }
        };
        await waitNav();
        if (
          options.waitFor === 'settle' &&
          !tab.closed &&
          !crashed &&
          !tab.crashed &&
          !this.dialogs.has(tab.id) &&
          !options.signal.aborted
        ) {
          const remaining = Math.max(0, Math.floor(end - performance.now()));
          if (remaining >= 40) {
            await this.settleSpaQuietWindow(tab, Math.min(remaining, 1500), options.signal);
            if (started && !stopped) await waitNav();
          }
        }
      }
      return { ...finished, summary: this.summary(tab, before, started && !stopped) };
    } finally {
      for (const off of offs) off();
    }
  }
  /**
   * Zero-`Runtime.enable` / zero-`Network.enable` isolated-world SPA settle probe: waits until
   * DOM mutations and resource fetches stay quiet for ~120 ms (capped by `maxMs`), or exits early
   * on navigation / dialog / abort.
   */
  private async settleSpaQuietWindow(tab: Tab, maxMs: number, signal: AbortSignal): Promise<void> {
    const interrupt = new AbortController();
    const offs = [
      tab.session.on('Page.javascriptDialogOpening', () => interrupt.abort()),
      tab.session.on('Page.frameStartedLoading', (e) => {
        if (e.frameId === tab.mainFrame.id) interrupt.abort();
      }),
    ];
    try {
      const combined = AbortSignal.any([signal, interrupt.signal]);
      await tab.mainFrame
        .evaluate(
          `((capMs) => new Promise((resolve) => {
            const quietMs = Math.min(120, Math.max(20, Math.floor(capMs / 2)));
            let quietTimer = 0;
            let hardTimer = 0;
            let done = false;
            let mo = null;
            let po = null;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(quietTimer);
              clearTimeout(hardTimer);
              try { mo?.disconnect(); } catch {}
              try { po?.disconnect(); } catch {}
              if (typeof requestAnimationFrame === 'function' && document.visibilityState === 'visible') {
                const t = setTimeout(resolve, 16);
                requestAnimationFrame(() => { clearTimeout(t); resolve(true); });
              } else {
                resolve(true);
              }
            };
            const bump = () => {
              if (done) return;
              clearTimeout(quietTimer);
              quietTimer = setTimeout(finish, quietMs);
            };
            try {
              if (typeof MutationObserver === 'function' && (document.documentElement || document.body)) {
                mo = new MutationObserver(bump);
                mo.observe(document.documentElement || document.body, {
                  childList: true,
                  subtree: true,
                  attributes: true,
                  characterData: true,
                });
              }
            } catch {}
            try {
              if (typeof PerformanceObserver === 'function') {
                po = new PerformanceObserver(bump);
                po.observe({ type: 'resource', buffered: false });
              }
            } catch {}
            bump();
            hardTimer = setTimeout(finish, capMs);
          }))(${Math.max(40, Math.floor(maxMs))})`,
          undefined,
          { world: 'isolated', timeout: maxMs + 250, signal: combined },
        )
        .catch(() => {});
    } finally {
      interrupt.abort();
      for (const off of offs) off();
    }
  }
  /**
   * The caller already has its result: this operation's queue slots stay taken until the action
   * settles, which its own deadline and signal bound. Its outcome reaches the event log.
   */
  private settleInBackground(tabId: string, running: Promise<unknown>): void {
    const settled = this.track(
      running.then(
        () => {
          if (!this.closing) this.changed('action-completed', tabId);
        },
        (error: unknown) => {
          if (!this.closing)
            this.changed(
              'action-failed',
              tabId,
              (error instanceof Error ? error.message : String(error)).slice(0, 2000),
            );
        },
      ),
    );
    this.queue.hold(settled);
    this.allocation?.queue.hold(settled);
  }
  private summary(
    tab: Tab,
    before: {
      url: string;
      generation: number;
      frame: Frame;
      tabs: Set<string>;
      downloadSeq: number;
    },
    loading: boolean,
  ) {
    const closed = tab.closed;
    const openerRaw = this.openers.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.openerId;
    const openerTabId =
      openerRaw && this.tabAliases.has(openerRaw) ? this.tabAlias(openerRaw) : undefined;
    const newDownloads = this.downloads
      .filter((d) => d.sequence > before.downloadSeq && d.tabId === tab.id)
      .map((d) => ({ ...d, tabId: this.tabAlias(d.tabId) }));
    return {
      tabId: this.tabAlias(tab.id),
      ...(openerTabId ? { openerTabId } : {}),
      url: closed ? null : tab.url,
      navigated:
        !closed &&
        (tab.url !== before.url ||
          tab.mainFrame !== before.frame ||
          tab.mainFrame.generation !== before.generation),
      loading,
      tabClosed: closed,
      newTabs: this.tabs()
        .filter((t) => !before.tabs.has(t.id))
        .map((t) => ({ tabId: this.tabAlias(t.id), url: t.url })),
      ...(newDownloads.length ? { downloads: newDownloads } : {}),
      dialog: this.dialogs.get(tab.id) ?? null,
    };
  }
  /** Resolves names inside the host upload directory, rejecting traversal and symlink escape. */
  async uploadPaths(files: string[]): Promise<string[]> {
    const base = this.options.uploadDir;
    if (!base) throw new Error('Uploads are disabled; the host must configure an upload directory');
    const root = await realpath(resolve(base)).catch((cause: unknown) => {
      throw new Error('The upload directory is not available', { cause });
    });
    const outside = (path: string) => {
      const inside = relative(root, path);
      return !inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
    };
    return Promise.all(
      files.map(async (file) => {
        if (isAbsolute(file))
          throw new TypeError('Use a file name relative to the upload directory');
        // Refused before the file system is asked, so a probe cannot tell what exists out there.
        const path = join(root, file);
        if (outside(path)) throw new TypeError(`File is outside the upload directory: ${file}`);
        // File system messages name absolute host paths.
        const real = await realpath(path).catch((cause: unknown) => {
          throw new Error(`Cannot read upload file: ${file}`, { cause });
        });
        if (outside(real)) throw new TypeError(`File is outside the upload directory: ${file}`);
        const info = await lstat(real).catch((cause: unknown) => {
          throw new Error(`Cannot read upload file: ${file}`, { cause });
        });
        if (!info.isFile() || info.nlink !== 1)
          throw new TypeError(`Upload file must be a regular file without hard links: ${file}`);
        return real;
      }),
    );
  }
  context(tab?: Tab): BrowserContext {
    if (tab) return tab.context;
    if (this.allocation?.context) return this.allocation.context;
    if (!this.browser || this.browser.closed)
      throw new DisconnectedError('No browser yet; call browser_open first');
    return this.browser.defaultContext;
  }
  downloadList(): DownloadEntry[] {
    if (!this.options.downloadDir)
      throw new Error('Downloads are disabled; the host must configure a download directory');
    const tabs = new Set(this.tabs().map((t) => t.id));
    return this.downloads
      .filter((d) => tabs.has(d.tabId) || d.state !== 'inProgress')
      .map((d) => ({ ...d, tabId: this.tabAlias(d.tabId) }));
  }
  get latestDownload(): number {
    return this.downloadSequence;
  }
  /**
   * Waits until the first download of the tab with a sequence above `after` has completed or been
   * canceled. `after` defaults to the last download a wait returned for this tab, so a download
   * that began before the wait is still found. Takes no operation-queue slot: the action that
   * triggers the download may run concurrently.
   */
  async waitForDownload(
    tabId: string,
    after: number | undefined,
    wait: WaitOptions,
  ): Promise<DownloadEntry> {
    const tab = this.tab(tabId);
    const { browser, id: rawTabId } = tab;
    this.downloadList();
    const cursor = after ?? this.downloadCursors.get(rawTabId) ?? 0;
    const next = () => this.downloads.find((d) => d.tabId === rawTabId && d.sequence > cursor);
    const settled = () => {
      const entry = next();
      return entry && entry.state !== 'inProgress' ? entry : undefined;
    };
    let entry = settled();
    if (!entry)
      try {
        await browser.waitEvent(this.changes, () => !!(entry = settled()), wait, 'download');
      } catch (error) {
        const pending = next();
        if (error instanceof TimeoutError && pending)
          throw new TimeoutError(
            `Download ${pending.sequence} (${pending.guid}) is still in progress; call browser_downloads({ tabId: "${this.tabAlias(rawTabId)}", action: "wait" }) again to continue`,
          );
        throw error;
      }
    this.downloadCursors.set(
      rawTabId,
      Math.max(entry!.sequence, this.downloadCursors.get(rawTabId) ?? 0),
    );
    return { ...entry!, tabId: this.tabAlias(entry!.tabId) };
  }
  /**
   * Opt-in per-tab ring buffer of recent responses and failed requests. Starting it enables the
   * Network domain, which stays enabled for the tab's lifetime; stop ends only the recording.
   * Returns whether it records.
   */
  async capture(tabId: string, action: 'start' | 'stop' | 'clear'): Promise<boolean> {
    const tab = this.tab(tabId);
    const rawTabId = tab.id;
    const existing = this.captures.get(rawTabId);
    if (action === 'clear') {
      if (existing) {
        existing.entries.length = 0;
        existing.byRequestId.clear();
      }
      return !!existing;
    }
    if (action === 'stop') {
      for (const off of existing?.offs ?? []) off();
      this.captures.delete(rawTabId);
      return false;
    }
    if (existing) return true;
    const entries: NetworkEntry[] = [];
    const byRequestId = new Map<string, { entry: NetworkEntry; session?: Session }>();
    const pushEntry = (entry: NetworkEntry, session?: Session) => {
      entries.push(entry);
      if (entry.requestId) byRequestId.set(entry.requestId, { entry, session });
      if (entries.length > 500) {
        const dropped = entries.shift();
        if (dropped?.requestId && byRequestId.get(dropped.requestId)?.entry === dropped)
          byRequestId.delete(dropped.requestId);
      }
    };
    const offs: Array<() => void> = [];
    offs.push(
      tab.network.responses.on(({ event, method, session }) => {
        pushEntry(
          {
            requestId: event.requestId ?? '',
            time: Date.now(),
            ...(method ? { method } : {}),
            url: event.response.url.slice(0, 2000),
            status: event.response.status,
            type: event.type,
            mimeType: event.response.mimeType.slice(0, 200),
            fromCache: !!(event.response.fromDiskCache || event.response.fromServiceWorker),
          },
          session ?? tab.session,
        );
      }),
    );
    if (tab.network.failures?.on) {
      offs.push(
        tab.network.failures.on(({ event, url, method, session }) => {
          pushEntry(
            {
              requestId: event.requestId ?? '',
              time: Date.now(),
              ...(method ? { method } : {}),
              url: (url ?? '').slice(0, 2000),
              status: 0,
              type: event.type,
              mimeType: '',
              fromCache: false,
              failed: true,
              errorText: (event.errorText ?? 'Failed').slice(0, 500),
              ...(event.canceled ? { canceled: true } : {}),
            },
            session,
          );
        }),
      );
    }
    this.captures.set(rawTabId, { entries, byRequestId, offs });
    try {
      await tab.network.enable();
    } catch (error) {
      for (const off of offs) off();
      this.captures.delete(rawTabId);
      throw error;
    }
    return true;
  }
  captured(tabId: string, filterOrOptions: string | NetworkReadOptions | undefined, limit = 50) {
    const tab = this.tab(tabId);
    const capture = this.captures.get(tab.id);
    if (!capture) throw new Error('Network capture is off; call browser_network with action start');
    const options: NetworkReadOptions =
      typeof filterOrOptions === 'object' && filterOrOptions !== null
        ? filterOrOptions
        : { filter: filterOrOptions, limit };
    const types = options.resourceTypes?.length
      ? new Set(options.resourceTypes.map((t) => t.toLowerCase()))
      : undefined;
    let entries = capture.entries;
    if (options.filter) entries = entries.filter((e) => e.url.includes(options.filter!));
    if (options.onlyErrors) entries = entries.filter((e) => e.failed === true || e.status >= 400);
    if (types) entries = entries.filter((e) => types.has(e.type.toLowerCase()));
    return { capturing: true, total: entries.length, entries: entries.slice(-options.limit) };
  }
  /**
   * Reads a recorded text/JSON response body when host-configured `allowNetworkBody` is enabled
   * (always refused in `readOnly` mode). Handles binary responses and evicted CDP buffers cleanly.
   */
  async networkBody(
    tabId: string,
    requestId: string,
    maxBytes?: number,
    wait: WaitOptions = {},
  ): Promise<NetworkBodyResult> {
    if (this.options.readOnly)
      throw new Error('Reading network response bodies is disabled in read-only mode');
    const cfg = this.options.allowNetworkBody;
    if (!cfg)
      throw new Error(
        'Reading network response bodies is disabled; the host must enable allowNetworkBody',
      );
    const tab = this.tab(tabId);
    const capture = this.captures.get(tab.id);
    if (!capture) throw new Error('Network capture is off; call browser_network with action start');
    const record = capture.byRequestId.get(requestId);
    if (!record)
      return {
        requestId,
        available: false,
        reason: 'evicted',
      };
    if (record.entry.failed)
      return {
        requestId,
        available: false,
        reason: 'request-failed',
        errorText: record.entry.errorText,
      };
    if (!isTextMimeType(record.entry.mimeType))
      return {
        requestId,
        available: false,
        reason: 'binary-content',
        mimeType: record.entry.mimeType,
      };
    const hostCap =
      typeof cfg === 'object' && cfg.maxBytes !== undefined
        ? Math.min(HARD_NETWORK_BODY_MAX_BYTES, cfg.maxBytes)
        : DEFAULT_NETWORK_BODY_MAX_BYTES;
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0))
      throw new RangeError('maxBytes must be a non-negative safe integer');
    const limitBytes = maxBytes !== undefined ? Math.min(hostCap, maxBytes) : hostCap;
    const targetSession = record.session ?? tab.session;
    let raw: Protocol.Network.GetResponseBodyResponse;
    try {
      raw = await targetSession.sendWith('Network.getResponseBody', wait, { requestId });
    } catch (error) {
      if (isBodyEvictedError(error))
        return {
          requestId,
          available: false,
          reason: 'evicted',
          mimeType: record.entry.mimeType,
        };
      throw error;
    }
    let totalBytes: number;
    let sliceBuf: Buffer;
    if (raw.base64Encoded) {
      const trimmed = raw.body.trim();
      const pad = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
      totalBytes = Math.max(0, Math.floor((trimmed.length * 3) / 4) - pad);
      const maxBase64Chars = Math.min(
        trimmed.length,
        Math.ceil(Math.max(limitBytes + 16, 65_536) / 3) * 4,
      );
      sliceBuf = Buffer.from(trimmed.slice(0, maxBase64Chars), 'base64');
      if (sliceBuf.includes(0))
        return {
          requestId,
          available: false,
          reason: 'binary-content',
          mimeType: record.entry.mimeType,
        };
    } else {
      if (raw.body.slice(0, 65_536).includes('\0'))
        return {
          requestId,
          available: false,
          reason: 'binary-content',
          mimeType: record.entry.mimeType,
        };
      totalBytes = Buffer.byteLength(raw.body, 'utf8');
      // At most 1 UTF-16 code unit per UTF-8 byte is needed to cover `limitBytes` bytes.
      const prefix =
        raw.body.length > limitBytes + 4 ? raw.body.slice(0, limitBytes + 4) : raw.body;
      sliceBuf = Buffer.from(prefix, 'utf8');
    }
    const { text } = sliceUtf8(sliceBuf, limitBytes);
    const truncated = totalBytes > Buffer.byteLength(text, 'utf8');
    return {
      requestId,
      available: true,
      mimeType: record.entry.mimeType,
      body: text,
      truncated,
      totalBytes,
    };
  }
  /**
   * Opt-in per-tab ring buffer of browser/network/security logs via `Log.enable` (zero
   * `Runtime.enable`). Optional `includeRuntime: true` also enables `Runtime.enable` for JS
   * `console.*` and uncaught exceptions only when host-configured `allowConsoleRuntime` is enabled
   * and not in `readOnly` mode.
   */
  async consoleCapture(
    tabId: string,
    action: 'start' | 'stop' | 'clear',
    options: { includeRuntime?: boolean } = {},
    wait: WaitOptions = {},
  ): Promise<{ capturing: boolean; runtimeEnabled: boolean }> {
    const tab = this.tab(tabId);
    const rawTabId = tab.id;
    const existing = this.consoles.get(rawTabId);
    if (action === 'clear') {
      if (existing) existing.entries.length = 0;
      return { capturing: !!existing, runtimeEnabled: existing?.runtimeEnabled ?? false };
    }
    if (action === 'stop') {
      this.consoles.delete(rawTabId);
      if (existing) await stopConsoleCapture(existing, wait);
      return { capturing: false, runtimeEnabled: false };
    }
    const wantRuntime = options.includeRuntime === true;
    if (wantRuntime) {
      if (this.options.readOnly)
        throw new Error('JS console capture via Runtime.enable is disabled in read-only mode');
      if (!this.options.allowConsoleRuntime)
        throw new Error(
          'JS console.* capture requires Runtime.enable (irreversible for the tab lifetime); the host must enable allowConsoleRuntime',
        );
    }
    const stickyRuntime =
      this.runtimeEnabledTabs.has(rawTabId) &&
      !this.options.readOnly &&
      Boolean(this.options.allowConsoleRuntime);
    const enableRuntime = wantRuntime || stickyRuntime;
    const state: ConsoleCapture = existing ?? {
      entries: [],
      runtimeEnabled: stickyRuntime,
      logs: new Map(),
      runtimes: new Map(),
    };
    this.consoles.set(rawTabId, state);
    const push = (entry: ConsoleEntry) => {
      state.entries.push(entry);
      if (state.entries.length > 500) state.entries.shift();
    };
    const subscribe = (
      s: Session,
      domain: 'Log.enable' | 'Runtime.enable',
      sessionWait: WaitOptions,
      listen: () => () => void,
    ) => {
      const map = domain === 'Log.enable' ? state.logs : state.runtimes;
      const current = map.get(s);
      if (current) return current.ready;
      const removeListeners = listen();
      const offDisconnect = s.disconnected.on(() => {
        sub.off();
        map.delete(s);
      });
      const sub: ConsoleSubscription = {
        off: () => {
          removeListeners();
          offDisconnect();
        },
        ready: s.sendWith(domain, sessionWait).catch((error) => {
          if (map.get(s) === sub) {
            sub.off();
            map.delete(s);
            if (domain === 'Log.enable' && !s.closed && !(error instanceof ProtocolError))
              void s.sendWith('Log.disable', { timeout: 1000 }).catch(() => {});
          }
          throw error;
        }),
      };
      map.set(s, sub);
      return sub.ready;
    };
    const attachSession = async (s: Session, sessionWait: WaitOptions) => {
      if (s.closed || this.consoles.get(rawTabId) !== state) return;
      await subscribe(s, 'Log.enable', sessionWait, () => {
        const offLog = s.on('Log.entryAdded', ({ entry }) => {
          releaseRemoteObjects(s, entry.args?.map((arg) => arg.objectId) ?? []);
          push({
            time: Math.round(entry.timestamp || Date.now()),
            source: 'log',
            level: mapLogLevel(entry.level),
            text: (entry.text ?? '').slice(0, 2000),
            ...(entry.url ? { url: entry.url.slice(0, 2000) } : {}),
            ...(entry.lineNumber !== undefined ? { lineNumber: entry.lineNumber } : {}),
            ...(entry.source ? { origin: entry.source } : {}),
          });
        });
        return offLog;
      });
      if (
        s.closed ||
        this.consoles.get(rawTabId) !== state ||
        !(enableRuntime || state.runtimeEnabled)
      )
        return;
      await subscribe(s, 'Runtime.enable', sessionWait, () => {
        const offConsole = s.on('Runtime.consoleAPICalled', (event) => {
          const text = event.args.map(formatRemoteArg).join(' ').slice(0, 2000);
          releaseRemoteObjects(
            s,
            event.args.map((a) => a.objectId),
          );
          const topFrame = event.stackTrace?.callFrames?.[0];
          push({
            time: Math.round(event.timestamp || Date.now()),
            source: 'console',
            level: mapLogLevel(event.type),
            text,
            ...(topFrame?.url ? { url: topFrame.url.slice(0, 2000) } : {}),
            ...(topFrame?.lineNumber !== undefined ? { lineNumber: topFrame.lineNumber } : {}),
            origin: event.type,
          });
        });
        const offException = s.on('Runtime.exceptionThrown', ({ timestamp, exceptionDetails }) => {
          const ex = exceptionDetails.exception;
          releaseRemoteObjects(s, [ex?.objectId]);
          const text = (
            ex?.description ??
            (ex?.value !== undefined
              ? `${exceptionDetails.text ? `${exceptionDetails.text}: ` : ''}${String(ex.value)}`
              : exceptionDetails.text) ??
            'Uncaught exception'
          ).slice(0, 2000);
          push({
            time: Math.round(timestamp || Date.now()),
            source: 'exception',
            level: 'error',
            text,
            ...(exceptionDetails.url ? { url: exceptionDetails.url.slice(0, 2000) } : {}),
            ...(exceptionDetails.lineNumber !== undefined
              ? { lineNumber: exceptionDetails.lineNumber }
              : {}),
            origin: 'exception',
          });
        });
        return () => {
          offConsole();
          offException();
        };
      });
      if (this.consoles.get(rawTabId) === state) {
        state.runtimeEnabled = true;
        this.runtimeEnabledTabs.add(rawTabId);
      }
    };
    if (!existing && tab.framesManager?.changes) {
      state.offFrames = tab.framesManager.changes.on(({ frame }) => {
        if (!frame.detached) void attachSession(frame.session, { timeout: 2000 }).catch(() => {});
      });
    }
    try {
      const sessions = tab.framesManager?.sessions?.size
        ? tab.framesManager.sessions
        : [tab.session];
      for (const s of sessions) await attachSession(s, wait);
      return {
        capturing: this.consoles.get(rawTabId) === state,
        runtimeEnabled: state.runtimeEnabled,
      };
    } catch (error) {
      if (!existing && this.consoles.get(rawTabId) === state) {
        this.consoles.delete(rawTabId);
        await stopConsoleCapture(state);
      }
      throw error;
    }
  }
  consoleRead(tabId: string, options: ConsoleReadOptions) {
    const tab = this.tab(tabId);
    const state = this.consoles.get(tab.id);
    if (!state) throw new Error('Console capture is off; call browser_console with action start');
    const levelSet = options.levels?.length ? new Set(options.levels) : undefined;
    const needle = options.filter?.toLowerCase();
    let entries = state.entries;
    if (options.onlyErrors) entries = entries.filter((e) => e.level === 'error');
    if (levelSet) entries = entries.filter((e) => levelSet.has(e.level));
    if (needle)
      entries = entries.filter(
        (e) =>
          e.text.toLowerCase().includes(needle) ||
          (e.url ? e.url.toLowerCase().includes(needle) : false),
      );
    return {
      capturing: true,
      runtimeEnabled: state.runtimeEnabled,
      total: entries.length,
      entries: entries.slice(-options.limit),
    };
  }
  async release(): Promise<void> {
    await this.remote?.end('released');
    this.refs.clear();
    this.refKeys.clear();
    this.tabAliases.clear();
    this.tabByAlias.clear();
    this.frameAliases.clear();
    this.frameByAlias.clear();
    this.titles.clear();
    this.openers.clear();
    this.lastSnapshots.clear();
    this.runtimeEnabledTabs.clear();
    this.dialogs.clear();
    this.unwatch?.();
    this.unwatch = undefined;
    this.handoffs.clear();
    for (const capture of this.captures.values()) for (const off of capture.offs) off();
    this.captures.clear();
    const captures = [...this.consoles.values()];
    this.consoles.clear();
    await Promise.all(captures.map((state) => stopConsoleCapture(state)));
    const browser = this.browser;
    this.browser = undefined;
    const allocation = this.allocation;
    this.allocation = undefined;
    if (allocation) await allocation.release();
    else await browser?.close();
    this.changed('released');
  }
  dispose(): Promise<void> {
    return (this.closing ??= (async () => {
      this.lifetime.abort(new DisconnectedError('MCP session closed'));
      // Also await a lazy launch that was in progress when stdin disconnected.
      await this.opening?.catch(() => {});
      await Promise.all([...this.tasks].map((t) => t.catch(() => {})));
      await this.release();
      this.changes.clear();
    })());
  }
}
