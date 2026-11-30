import type { Protocol } from 'devtools-protocol';
import {
  Connection,
  type ConnectionOptions,
  type DrainOptions,
  type Session,
  type TargetSession,
} from '../protocol/connection.ts';
import { isTargetGone } from '../protocol/errors.ts';
import { BrowserProcess, type LaunchOptions } from './launcher.ts';
import { ReleaseUncertainError } from './guardian.ts';
import { StartupTracker } from './startup.ts';
import { BrowserContext, type ContextOptions } from './context.ts';
import type { TabScope } from './tab-scope.ts';
import { Tab, type Environment, type TabNavigationEvent } from '../page/tab.ts';
import { Download } from './download.ts';
import { ProxyForwarder } from '../optional/proxy.ts';
import { verifyNativeEnvironment } from '../optional/native-verification.ts';
import { WebSocketTransport } from '../transport/websocket.ts';
import {
  abortReason,
  budget,
  bounded,
  CONNECT_TIMEOUT,
  EventHub,
  MAX_TIMEOUT,
  poll,
  timeoutValue,
  within,
  type WaitOptions,
} from '../utils.ts';
import { DisconnectedError, NodriverError, TimeoutError } from '../errors.ts';
import {
  checkedInputPolicy,
  cloneInputPolicy,
  inputCoordinator,
  type InputCoordinator,
  type InputPolicy,
} from '../input/behavior.ts';
import { InputScope, type InputScopeOptions } from '../input/scope.ts';
import { PresentationLease, type PresentationLeaseOptions } from '../page/presentation.ts';
import type { NavigationOptions } from '../page/navigation.ts';
/**
 * Which page targets a Browser attaches to. "all" adopts every page; "created" adopts only tabs
 * opened through this client and popups they open. "none" discovers targets only and forbids Tabs.
 */
export type AttachPolicy = 'all' | 'created' | 'none';
export interface ConnectOptions extends ConnectionOptions, WaitOptions {
  endpoint: string;
  /** Defaults to "all". "created" adopts this client's tabs; "none" allows raw sessions only. */
  attach?: AttachPolicy;
  /** Input policy of every tab, including those attached while connecting; see setDefaultInputPolicy(). */
  inputPolicy?: InputPolicy;
}
export class Browser {
  readonly input: InputCoordinator;
  inputScope(session: Session, options: InputScopeOptions = {}): InputScope {
    if (session.connection !== this.connection)
      throw new TypeError('Input session belongs to another connection');
    return new InputScope(session, { mac: this.mac, ...options });
  }
  /**
   * @internal Whether Chrome runs on macOS, which selects its editing key bindings: the local
   * platform for a launched browser, as a user agent override can name another platform; for a
   * connected browser, its user agent.
   */
  get mac(): boolean {
    return this.process
      ? process.platform === 'darwin'
      : this.version.userAgent.includes('Macintosh');
  }
  /** Create a bounded background screencast lease for a raw target session. */
  presentationLease(session: Session, options: PresentationLeaseOptions = {}): PresentationLease {
    if (session.connection !== this.connection)
      throw new TypeError('Presentation session belongs to another connection');
    return new PresentationLease(session, options);
  }
  networkPolicy: {
    proxyConfigured: boolean | 'unknown';
    webRtcIPHandlingPolicy: LaunchOptions['webRtcIPHandlingPolicy'] | 'native' | 'unknown';
  } = { proxyConfigured: 'unknown', webRtcIPHandlingPolicy: 'unknown' };
  readonly cdp: Session;
  readonly contextMap = new Map<string, BrowserContext>();
  readonly targetInfo = new Map<string, Protocol.Target.TargetInfo>();
  readonly tabCreated: EventHub<Tab>;
  readonly tabClosed: EventHub<Tab>;
  /** Emits whenever any attached tab commits a cross-document or same-document main-frame navigation. */
  readonly tabNavigated: EventHub<TabNavigationEvent>;
  readonly errors = new EventHub<unknown>();
  readonly version: Protocol.Browser.GetVersionResponse;
  /** Tab last brought to front by this client; cleared when another page may have taken focus. */
  frontTab?: Tab;
  /** Environment applied to every page session before the tab's own overrides. */
  baseEnvironment: Environment = {};
  private inputDefault?: InputPolicy;
  private tabMap = new Map<string, Tab>();
  private attaching = new Map<
    string,
    {
      readonly promise: Promise<Tab>;
      readonly abort: AbortController;
      ownedByBrowser: boolean;
      waiters: number;
      done: boolean;
    }
  >();
  private downloads = new Map<string, Download>();
  private closing?: Promise<void>;
  private closeStarted = false;
  private releasing?: Promise<string>;
  private disconnected = false;
  readonly connection: Connection;
  readonly process?: BrowserProcess;
  readonly endpoint?: string;
  readonly attachPolicy: AttachPolicy;
  private constructor(
    connection: Connection,
    version: Protocol.Browser.GetVersionResponse,
    process?: BrowserProcess,
    endpoint?: string,
    attachPolicy: AttachPolicy = 'all',
  ) {
    this.connection = connection;
    this.input = inputCoordinator(connection);
    this.process = process;
    this.endpoint = endpoint;
    this.attachPolicy = attachPolicy;
    this.cdp = connection.root;
    this.version = version;
    const report = (error: unknown) => this.reportError(error);
    this.tabCreated = new EventHub<Tab>(report);
    this.tabClosed = new EventHub<Tab>(report);
    this.tabNavigated = new EventHub<TabNavigationEvent>(report);
    this.contextMap.set('', new BrowserContext(this));
    connection.disconnected.on(() => {
      this.disconnected = true;
      for (const tab of [...this.tabMap.values()]) tab.dispose();
      this.tabMap.clear();
      this.targetInfo.clear();
      this.downloads.clear();
      this.tabCreated.clear();
      this.tabClosed.clear();
      this.tabNavigated.clear();
      // Chrome disposes a forwarded context with the connection that created it.
      for (const context of this.contexts) void context.proxy?.close().catch(() => {});
    });
  }
  static async launch(options: LaunchOptions = {}): Promise<Browser> {
    return initializeWithin(options, async (step, startup) => {
      if (options.attach === 'none' && options.maskHeadless === true)
        throw new TypeError(
          "attach: 'none' does not support maskHeadless; configure raw sessions explicitly",
        );
      const inputPolicy = options.inputPolicy && checkedInputPolicy(options.inputPolicy);
      const launched = await BrowserProcess.start({ ...options, ...step() }, startup);
      startup.process = () => launched.process.diagnostics;
      const connection = new Connection(launched.transport, {
        timeout: options.timeout,
        onError: options.onError,
        trace: options.trace,
        observe: options.observe,
        beforeSend: options.beforeSend,
      });
      try {
        startup.enter('protocol-handshake');
        const version = await connection.root.sendWith('Browser.getVersion', step());
        const browser = new Browser(
          connection,
          version,
          launched.process,
          launched.endpoint,
          options.attach,
        );
        browser.inputDefault = inputPolicy;
        browser.networkPolicy = {
          proxyConfigured: !!(
            options.proxyServer || options.args?.some((a) => a.startsWith('--proxy-server'))
          ),
          webRtcIPHandlingPolicy: options.webRtcIPHandlingPolicy ?? 'native',
        };
        startup.enter('target-initialization');
        const initializing = step();
        await bounded(browser.initialize(step), initializing, 'Browser initialization');
        // With Pipe, CDP can answer before Chrome has created its startup window.
        // Let the command-line about:blank target finish attaching before callers
        // create another tab, otherwise late startup work can abort its navigation.
        if (browser.attachPolicy === 'all')
          await poll(
            async () => {
              const tab = browser.tabs.find((t) => t.mainFrame.url === 'about:blank');
              return tab && !tab.closed ? true : undefined;
            },
            step(),
            'Chrome startup tab',
          );
        if (
          browser.attachPolicy !== 'none' &&
          options.maskHeadless === true &&
          !options.userAgent
        ) {
          startup.enter('environment-configuration');
          const configuring = step();
          await bounded(browser.maskHeadless(), configuring, 'Headless configuration');
        }
        step();
        if (launched.nativeEnvironment) {
          startup.enter('environment-configuration');
          await verifyNativeEnvironment(browser, launched.nativeEnvironment, step);
          step();
        }
        return browser;
      } catch (e) {
        await launched.process.captureDiagnostics();
        startup.fail(e);
        // Cleanup failures must not replace the startup error and its diagnostics.
        await connection.close().catch(() => {});
        await launched.process.close().catch(() => {});
        throw e;
      }
    });
  }
  static async connect(options: ConnectOptions): Promise<Browser> {
    return initializeWithin(options, async (step, startup) => {
      const inputPolicy = options.inputPolicy && checkedInputPolicy(options.inputPolicy);
      let endpoint = options.endpoint;
      if (/^https?:/.test(endpoint)) {
        startup.enter('endpoint-discovery');
        const { signal } = step();
        const response = await fetch(`${endpoint.replace(/\/$/, '')}/json/version`, { signal });
        if (!response.ok)
          throw new DisconnectedError(`Endpoint discovery returned HTTP ${response.status}`);
        endpoint = ((await response.json()) as { webSocketDebuggerUrl: string })
          .webSocketDebuggerUrl;
      }
      startup.enter('websocket-connect');
      const transport = await WebSocketTransport.connect(endpoint, step());
      const connection = new Connection(transport, {
        timeout: options.timeout,
        onError: options.onError,
        trace: options.trace,
        observe: options.observe,
        beforeSend: options.beforeSend,
      });
      try {
        startup.enter('protocol-handshake');
        const version = await connection.root.sendWith('Browser.getVersion', step());
        const browser = new Browser(connection, version, undefined, endpoint, options.attach);
        browser.inputDefault = inputPolicy;
        startup.enter('target-initialization');
        const initializing = step();
        await bounded(browser.initialize(step), initializing, 'Browser initialization');
        step();
        return browser;
      } catch (e) {
        startup.fail(e);
        await connection.close().catch(() => {});
        throw e;
      }
    });
  }
  /**
   * Replaces "HeadlessChrome" with "Chrome" in the UA string and UA-CH brands through a base
   * per-session override. Dedicated workers inherit it; shared and service workers are separate
   * targets and may keep the native value, so prefer headful where that matters.
   */
  private async maskHeadless(): Promise<void> {
    if (!this.version.userAgent.includes('HeadlessChrome')) return;
    const userAgent = this.version.userAgent.replace('HeadlessChrome/', 'Chrome/');
    const rename = (list: unknown) =>
      Array.isArray(list)
        ? (list as Array<{ brand: string; version: string }>).map((b) => ({
            brand: b.brand === 'HeadlessChrome' ? 'Google Chrome' : b.brand,
            version: b.version,
          }))
        : undefined;
    // UA-CH is SecureContext-only and about:blank is not secure; read the native values from
    // a short-lived WebUI tab so the override keeps client hints consistent with the browser.
    const probe = await this.newTab('chrome://version');
    let ch: Record<string, unknown> | undefined;
    try {
      ch = (await probe.inspectEnvironment()).document.userAgentData;
    } finally {
      await probe.close();
    }
    if (!ch || !Array.isArray(ch.brands))
      throw new NodriverError('Cannot read native UA client hints to mask headless Chrome');
    const userAgentMetadata = {
      brands: rename(ch.brands),
      fullVersionList: rename(ch.fullVersionList),
      platform: ch.platform,
      platformVersion: ch.platformVersion ?? '',
      architecture: ch.architecture ?? '',
      model: ch.model ?? '',
      mobile: ch.mobile ?? false,
      bitness: ch.bitness,
      wow64: ch.wow64,
    } as Protocol.Emulation.UserAgentMetadata;
    this.baseEnvironment = { ...this.baseEnvironment, userAgent, userAgentMetadata };
    for (const t of this.tabs) await t.setEnvironment({ userAgent, userAgentMetadata });
    // Also align SharedWorkers and ServiceWorkers before their first script runs when supported.
    this.cdp.on('Target.attachedToTarget', (event) => {
      if (event.targetInfo.type !== 'shared_worker' && event.targetInfo.type !== 'service_worker')
        return;
      const workerSession = this.connection.session(event.sessionId);
      void (async () => {
        try {
          if (this.baseEnvironment.userAgent) {
            await workerSession
              .sendWith(
                'Emulation.setUserAgentOverride',
                { timeout: 2000 },
                {
                  userAgent: this.baseEnvironment.userAgent,
                  userAgentMetadata: this.baseEnvironment.userAgentMetadata,
                },
              )
              .catch(() => {});
          }
          if (this.baseEnvironment.timezone) {
            await workerSession
              .sendWith(
                'Emulation.setTimezoneOverride',
                { timeout: 2000 },
                { timezoneId: this.baseEnvironment.timezone },
              )
              .catch(() => {});
          }
        } finally {
          await workerSession
            .sendWith('Runtime.runIfWaitingForDebugger', { timeout: 2000 })
            .catch(() => {});
          await this.cdp
            .sendWith('Target.detachFromTarget', { timeout: 2000 }, { sessionId: event.sessionId })
            .catch(() => {});
          this.connection.detach(event.sessionId);
        }
      })();
    });
    await this.cdp
      .send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'shared_worker' }, { type: 'service_worker' }, { exclude: true }],
      })
      .catch(() => {});
  }
  /** Input policy of tabs opened later in contexts without their own default. */
  get defaultInputPolicy(): InputPolicy | undefined {
    return cloneInputPolicy(this.inputDefault);
  }
  /**
   * Sets the input policy of tabs that open later, popups included, in contexts without their own
   * default; undefined restores the built-in policy. Open tabs keep theirs, and a tab's own
   * setInputPolicy() overrides it. Omit seed to give each tab its own random stream.
   */
  setDefaultInputPolicy(policy: InputPolicy | undefined): void {
    this.inputDefault = policy && checkedInputPolicy(policy);
  }
  get tabs(): Tab[] {
    return [...this.tabMap.values()].filter((t) => !t.closed);
  }
  get contexts(): BrowserContext[] {
    return [...new Set(this.contextMap.values())];
  }
  get defaultContext(): BrowserContext {
    return this.contextMap.get('')!;
  }
  get closed(): boolean {
    return this.disconnected || this.connection.closed;
  }
  get owned(): boolean {
    return !!this.process && !this.process.released;
  }
  reportError(error: unknown): void {
    try {
      this.connection.options.onError?.(error);
    } catch {}
    this.errors.emit(error);
  }
  private async initialize(step: () => WaitOptions): Promise<void> {
    let initializing = true;
    this.cdp.on('Target.targetCreated', (e) => {
      this.targetInfo.set(e.targetInfo.targetId, e.targetInfo);
      if (e.targetInfo.type === 'page') this.frontTab = undefined;
      if (e.targetInfo.type === 'page' && this.shouldAttach(e.targetInfo))
        void this.attach(e.targetInfo, initializing ? step : undefined).catch((error) => {
          if (!this.closed && !isTargetGone(error)) this.reportError(error);
        });
    });
    this.cdp.on('Target.targetInfoChanged', (e) => {
      this.targetInfo.set(e.targetInfo.targetId, e.targetInfo);
    });
    this.cdp.on('Target.targetDestroyed', (e) => {
      const tab = this.tabMap.get(e.targetId);
      this.tabMap.delete(e.targetId);
      this.targetInfo.delete(e.targetId);
      tab?.dispose();
    });
    this.cdp.on('Browser.downloadWillBegin', (e) => {
      const tab = this.tabs.find((t) => t.frames.some((f) => f.id === e.frameId));
      if (!tab?.context.downloadDirectory) return;
      const download = new Download(
        tab.context,
        e.guid,
        e.url,
        e.suggestedFilename,
        tab.context.downloadDirectory,
      );
      this.downloads.set(e.guid, download);
      tab.downloads.emit(download);
    });
    this.cdp.on('Browser.downloadProgress', (e) => {
      const download = this.downloads.get(e.guid);
      download?.progress(e.state);
      if (e.state !== 'inProgress') this.downloads.delete(e.guid);
    });
    const { browserContextIds, defaultBrowserContextId } = await this.cdp.sendWith(
      'Target.getBrowserContexts',
      step(),
    );
    if (defaultBrowserContextId) this.contextMap.set(defaultBrowserContextId, this.defaultContext);
    for (const id of browserContextIds) this.contextMap.set(id, new BrowserContext(this, id));
    await this.cdp.sendWith('Target.setDiscoverTargets', step(), { discover: true });
    const { targetInfos } = await this.cdp.sendWith('Target.getTargets', step());
    for (const info of targetInfos) {
      this.targetInfo.set(info.targetId, info);
      this.input.registerTarget(info);
    }
    const attached = await Promise.allSettled(
      targetInfos
        .filter((t) => t.type === 'page' && this.shouldAttach(t))
        .map((t) => this.attach(t, step)),
    );
    for (const result of attached)
      if (result.status === 'rejected' && (this.closed || !isTargetGone(result.reason)))
        throw result.reason;
    initializing = false;
  }
  private shouldAttach(info: Protocol.Target.TargetInfo): boolean {
    if (this.attachPolicy === 'none') return false;
    if (this.attachPolicy === 'all') return true;
    if (info.openerId && this.tabMap.has(info.openerId)) return true;
    return (
      !!info.openerFrameId &&
      this.tabs.some((t) => t.frames.some((f) => f.id === info.openerFrameId))
    );
  }
  /** Page targets known to the browser, including ones not attached under the "created" policy. */
  get pageTargets(): Protocol.Target.TargetInfo[] {
    return [...this.targetInfo.values()].filter((t) => t.type === 'page');
  }
  /**
   * Explicitly adopts an existing page target, e.g. one listed by pageTargets. If its previous
   * session detached, returns a new initialized Tab; the old Tab remains closed.
   */
  async attachTarget(targetId: string, options: WaitOptions = {}): Promise<Tab> {
    this.requireHighLevel();
    const step = budget(options, 'Attaching a target');
    let info = this.targetInfo.get(targetId);
    if (!info) {
      ({ targetInfo: info } = await this.cdp.sendWith('Target.getTargetInfo', step(), {
        targetId,
      }));
      this.targetInfo.set(targetId, info);
    }
    if (info.type !== 'page') throw new TypeError(`Target ${targetId} is not a page`);
    return this.attachForWaiter(info, step, 'Attaching a target');
  }
  /** @internal Removes a disposed tab from the live map before close listeners run. */
  removeTab(tab: Tab): void {
    if (this.tabMap.get(tab.id) === tab) this.tabMap.delete(tab.id);
  }
  /** @internal The attach of a page target still in progress, until its tab is initialized. */
  attachInProgress(targetId: string): Promise<Tab> | undefined {
    return this.attaching.get(targetId)?.promise;
  }
  /** Attach one independent raw session, without enabling domains or configuring the page. */
  attachSession(targetId: string, options: WaitOptions = {}): Promise<TargetSession> {
    return this.connection.attachSession(targetId, options);
  }
  private requireHighLevel(): void {
    if (this.attachPolicy === 'none')
      throw new NodriverError(
        "attach: 'none' forbids Tab creation; use attachSession() and raw CDP",
      );
  }
  /**
   * Explicit caller wait on a shared page attach: each caller keeps its own deadline/signal, and
   * the shared attach is cancelled (triggering late-session detach cleanup) only when the last
   * waiter leaves without a browser-level owner.
   */
  private async attachForWaiter(
    info: Protocol.Target.TargetInfo,
    step: () => WaitOptions,
    label: string,
  ): Promise<Tab> {
    const wait = step();
    if (!this.attaching.has(info.targetId)) {
      const ready = this.tabMap.get(info.targetId);
      if (ready && !ready.closed) return ready;
    }
    const entry = this.startAttach(info, undefined, false);
    entry.waiters++;
    try {
      return await bounded(
        entry.promise,
        { ...wait, timeout: wait.timeout ?? this.connection.timeout },
        label,
      );
    } finally {
      entry.waiters--;
      if (!entry.done && !entry.ownedByBrowser && entry.waiters === 0) {
        entry.abort.abort(new TimeoutError(`${label} cancelled: no remaining waiters`));
      }
    }
  }
  private attach(info: Protocol.Target.TargetInfo, step?: () => WaitOptions): Promise<Tab> {
    if (!this.attaching.has(info.targetId)) {
      const ready = this.tabMap.get(info.targetId);
      if (ready && !ready.closed) return Promise.resolve(ready);
    }
    const entry = this.startAttach(info, step, true);
    return entry.promise;
  }
  private startAttach(
    info: Protocol.Target.TargetInfo,
    browserStep: (() => WaitOptions) | undefined,
    ownedByBrowser: boolean,
  ): {
    readonly promise: Promise<Tab>;
    readonly abort: AbortController;
    ownedByBrowser: boolean;
    waiters: number;
    done: boolean;
  } {
    const existing = this.attaching.get(info.targetId);
    if (existing) {
      if (ownedByBrowser) existing.ownedByBrowser = true;
      return existing;
    }
    const ready = this.tabMap.get(info.targetId);
    if (ready) {
      ready.dispose();
      this.tabMap.delete(info.targetId);
    }
    const abort = new AbortController();
    const entry = {
      promise: undefined as unknown as Promise<Tab>,
      abort,
      ownedByBrowser,
      waiters: 0,
      done: false,
    };
    const sharedWait = (): WaitOptions => {
      if (abort.signal.aborted) throw abortReason(abort.signal);
      if (browserStep) {
        const w = browserStep();
        return {
          ...w,
          signal: w.signal ? AbortSignal.any([w.signal, abort.signal]) : abort.signal,
        };
      }
      // Explicit waiter-owned attaches are bounded by each waiter's own deadline (which may be
      // shorter OR longer than connection.timeout) and aborted when the last waiter exits.
      return {
        timeout: entry.ownedByBrowser ? this.connection.timeout : MAX_TIMEOUT,
        signal: abort.signal,
      };
    };
    const task = (async () => {
      const session = await this.connection.attachPlainSession(info.targetId, sharedWait());
      const sessionId = session.id!;
      let tab: Tab | undefined;
      try {
        const contextKey = info.browserContextId ?? '';
        let context = this.contextMap.get(contextKey);
        if (!context) {
          // Chrome reports an internal ID even for the default context, although
          // getBrowserContexts intentionally lists only non-default contexts.
          const { browserContextIds, defaultBrowserContextId } = await this.cdp.sendWith(
            'Target.getBrowserContexts',
            sharedWait(),
          );
          if (defaultBrowserContextId)
            this.contextMap.set(defaultBrowserContextId, this.defaultContext);
          // Another attach can have added the context meanwhile.
          context =
            this.contextMap.get(contextKey) ??
            (info.browserContextId &&
            info.browserContextId !== defaultBrowserContextId &&
            browserContextIds.includes(info.browserContextId)
              ? new BrowserContext(this, info.browserContextId)
              : this.defaultContext);
          this.contextMap.set(contextKey, context);
        }
        tab = new Tab(this, context, info.targetId, session);
        await bounded(tab.initialize(), sharedWait(), 'Tab initialization');
        sharedWait();
        if (!entry.ownedByBrowser && entry.waiters === 0) {
          throw new TimeoutError('Attaching a target cancelled: no remaining waiters');
        }
        entry.done = true;
        if (!tab.closed) {
          this.tabMap.set(info.targetId, tab);
          tab.markReady();
          this.tabCreated.emit(tab);
        }
        return tab;
      } catch (e) {
        tab?.dispose();
        this.tabMap.delete(info.targetId);
        if (!this.closed) void this.connection.cleanupAttachment(sessionId);
        throw e;
      }
    })();
    (entry as { promise: Promise<Tab> }).promise = task;
    this.attaching.set(info.targetId, entry);
    void task
      .finally(() => {
        if (this.attaching.get(info.targetId) === entry) this.attaching.delete(info.targetId);
      })
      .catch(() => {});
    return entry;
  }
  /**
   * Opens a tab and navigates it to `url`. `timeout` and `signal` cover creating the tab, attaching
   * it and the navigation together. A tab that does not finish opening is closed again, including
   * one Chrome creates after the caller stopped waiting; once the deadline has passed or the signal
   * has aborted, the call does not wait for that.
   */
  async newTab(
    url = 'about:blank',
    context = this.defaultContext,
    options: NavigationOptions = {},
  ): Promise<Tab> {
    this.requireHighLevel();
    const step = budget(options, 'Opening a tab');
    const wait = { timeout: this.connection.timeout, ...step() };
    const created = this.createPage(context);
    let targetId: string;
    try {
      targetId = await bounded(created, wait, 'Opening a tab');
    } catch (error) {
      void created.then(
        (targetId) =>
          this.closeCreated(targetId).catch((failure: unknown) =>
            this.reportCloseFailure(targetId, failure),
          ),
        () => {},
      );
      throw error;
    }
    try {
      return await this.openPage(targetId, url, options, step);
    } catch (error) {
      const report = (failure: unknown) => this.reportCloseFailure(targetId, failure);
      await within(this.closeCreated(targetId), step, report).catch(report);
      throw error;
    }
  }
  /**
   * @internal Reports a failure to close a page that no caller hears of, as the caller has an error
   * of its own or stopped waiting. A page that is gone needed no closing.
   */
  reportCloseFailure(targetId: string, error: unknown): void {
    if (!this.closed && this.targetInfo.has(targetId) && !isTargetGone(error))
      this.reportError(error);
  }
  /**
   * @internal Closes a page from createPage(). One still being attached is closed through its Tab
   * once attached, so that the Tab ends with the page.
   */
  async closeCreated(targetId: string): Promise<void> {
    const tab =
      (await this.attachInProgress(targetId)?.catch(() => undefined)) ?? this.tabMap.get(targetId);
    if (tab && !tab.closed) await tab.close();
    else await this.cdp.send('Target.closeTarget', { targetId });
  }
  /**
   * @internal Creates a blank page in `context` and resolves with its target ID. The command has no
   * deadline of its own, so that a page Chrome creates after its caller stopped waiting is still
   * reported and can be closed.
   */
  async createPage(context: BrowserContext): Promise<string> {
    this.requireHighLevel();
    context.assertOpen();
    const { targetId } = await this.cdp.sendWith(
      'Target.createTarget',
      { timeout: MAX_TIMEOUT },
      { url: 'about:blank', browserContextId: context.id },
    );
    return targetId;
  }
  /** @internal Attaches a page from createPage() and loads `url`, within `step`'s budget. */
  async openPage(
    targetId: string,
    url: string,
    options: NavigationOptions,
    step: () => WaitOptions,
  ): Promise<Tab> {
    const { targetInfo } = await this.cdp.sendWith('Target.getTargetInfo', step(), { targetId });
    this.targetInfo.set(targetId, targetInfo);
    const tab = await this.attachForWaiter(targetInfo, step, 'Opening a tab');
    if (url !== 'about:blank') await tab.goto(url, { ...options, ...step() });
    return tab;
  }
  /** A scope for the pages of one task in the default context; see TabScope. */
  tabScope(): TabScope {
    return this.defaultContext.tabScope();
  }
  async newContext(options: ContextOptions = {}): Promise<BrowserContext> {
    const inputPolicy = options.inputPolicy && checkedInputPolicy(options.inputPolicy);
    const proxy = options.proxy ? await ProxyForwarder.create(options.proxy) : undefined;
    try {
      const { browserContextId } = await this.cdp.send('Target.createBrowserContext', {
        proxyServer: proxy?.url ?? options.proxyServer,
        proxyBypassList: options.proxyBypassList,
        originsWithUniversalNetworkAccess: options.originsWithUniversalNetworkAccess,
        // The forwarder runs in this process, so the context ends with this client's connection.
        disposeOnDetach: proxy ? true : undefined,
      });
      const context = new BrowserContext(
        this,
        browserContextId,
        proxy,
        !!(options.proxy || options.proxyServer),
      );
      context.setDefaultInputPolicy(inputPolicy);
      this.contextMap.set(browserContextId, context);
      return context;
    } catch (e) {
      await proxy?.close();
      throw e;
    }
  }
  waitForTab(
    predicate: (tab: Tab) => boolean = () => true,
    options: WaitOptions = {},
  ): Promise<Tab> {
    return this.waitEvent(this.tabCreated, predicate, options, 'new tab');
  }
  waitEvent<T>(
    hub: EventHub<T>,
    predicate: (event: T) => boolean,
    options: WaitOptions = {},
    label: string,
    session = this.cdp,
  ): Promise<T> {
    if (session.closed)
      return Promise.reject(session.closeReason ?? new DisconnectedError('Session closed'));
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
    const timeout = timeoutValue(options.timeout ?? this.connection.timeout);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        off();
        offClose();
        options.signal?.removeEventListener('abort', abort);
      };
      const fail = (error: Error) => {
        cleanup();
        reject(error);
      };
      const off = hub.on((e) => {
        try {
          if (predicate(e)) {
            cleanup();
            resolve(e);
          }
        } catch (error) {
          fail(error as Error);
        }
      });
      const offClose = session.disconnected.on(fail);
      const timer = setTimeout(
        () => fail(new TimeoutError(`Timed out waiting for ${label}`)),
        timeout,
      );
      const abort = () => fail(abortReason(options.signal!));
      options.signal?.addEventListener('abort', abort, { once: true });
    });
  }
  /** Wait for wire replies and library attachment cleanup; see Connection.drain(). */
  drain(options: DrainOptions = {}): Promise<void> {
    return this.connection.drain(options);
  }
  /** Disconnect CDP without relinquishing process ownership. Pipe Chrome exits on disconnect. */
  async disconnect(): Promise<void> {
    await this.connection.close();
  }
  /**
   * Leave Chrome running and return its WebSocket endpoint for Browser.connect().
   * Launched browsers require detached: true. Profiles are retained, including temporary ones.
   * Idempotent; subsequent close()/async disposal only disconnects.
   */
  release(): Promise<string> {
    if (this.releasing) return this.releasing;
    if (this.closeStarted) return Promise.reject(new NodriverError('Browser is already closing'));
    if (!this.endpoint)
      return Promise.reject(
        new NodriverError(
          'release() requires WebSocket transport; Chrome exits when CDP pipes close',
        ),
      );
    if (this.process && !this.process.detached)
      return Promise.reject(new NodriverError('release() requires launch({ detached: true })'));
    if (this.process?.virtualDisplay)
      return Promise.reject(
        new NodriverError(
          'release() cannot hand off a virtual display; launch with the env of your own XvfbSession',
        ),
      );
    if (this.process?.diagnostics.exited)
      return Promise.reject(new NodriverError('Chrome has exited; there is nothing to release'));
    if (this.contexts.some((context) => context.proxy))
      return Promise.reject(
        new NodriverError('release() cannot hand off an in-process proxy; close its context first'),
      );
    return (this.releasing = this.releaseInternal());
  }
  private async releaseInternal(): Promise<string> {
    try {
      await this.process?.release();
    } catch (error) {
      if (error instanceof ReleaseUncertainError) {
        await this.disconnect();
        this.downloads.clear();
      } else {
        this.releasing = undefined;
      }
      throw error;
    }
    await this.disconnect();
    this.downloads.clear();
    return this.endpoint!;
  }
  /** A failed close is not cached, so a later close() can retry the shutdown. */
  close(): Promise<void> {
    this.closeStarted = true;
    return (this.closing ??= this.closeInternal().catch((error: unknown) => {
      this.closing = undefined;
      throw error;
    }));
  }
  private async closeInternal(): Promise<void> {
    await this.releasing?.catch(() => {});
    try {
      if (this.owned && !this.closed) {
        await this.cdp.sendWith('Browser.close', { timeout: 3000 }).catch(() => {});
        // Chrome's own shutdown, which busy Windows hosts take seconds to finish.
        await this.process!.waitForExit(10_000);
      }
    } finally {
      await this.connection.close();
      try {
        if (this.owned) await this.process!.close();
      } finally {
        for (const context of this.contexts) await context.proxy?.close();
        this.downloads.clear();
      }
    }
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** A single deadline covers discovery and initialization, not each command separately. */
async function initializeWithin<T>(
  options: WaitOptions,
  run: (step: () => WaitOptions, startup: StartupTracker) => Promise<T>,
): Promise<T> {
  const startup = new StartupTracker(options.signal);
  const timeout = timeoutValue(options.timeout ?? CONNECT_TIMEOUT);
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const timer = setTimeout(
    () => controller.abort(new TimeoutError('Browser initialization timed out')),
    timeout,
  );
  try {
    return await run(budget({ timeout, signal }, 'Browser initialization'), startup);
  } catch (error) {
    startup.fail(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
