import type { Protocol } from 'devtools-protocol';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { Session } from '../protocol/connection.ts';
import type { Browser } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import {
  FrameManager,
  type Frame,
  type EvaluateOptions,
  type JSHandle,
  type EvaluationInput,
  type LoadState,
} from './frames.ts';
import { NavigationWatcher, type NavigationOptions } from './navigation.ts';
import { Network } from './network.ts';
import { Keyboard, Mouse } from '../input/input.ts';
import { InputBehavior, type InputPolicy } from '../input/behavior.ts';
import type { FetchOptions, FetchResponse } from './fetch.ts';
import { Locator } from '../dom/locator.ts';
import { NodriverError, StaleElementError, TimeoutError } from '../errors.ts';
import type { Selector, QueryOptions } from '../dom/query.ts';
import type { Element } from '../dom/element.ts';
import {
  bounded,
  budget,
  delay,
  EventHub,
  httpOrigin,
  timeoutValue,
  type WaitOptions,
} from '../utils.ts';
import type { Download } from '../browser/download.ts';
import type { EnvironmentReport, InspectEnvironmentOptions } from './environment.ts';
import {
  diagnoseEnvironment,
  alignEnvironment,
  type DiagnoseEnvironmentOptions,
  type AlignEnvironmentOptions,
  type GeoIPResolver,
} from './diagnostics.ts';
export interface TabNavigationEvent {
  readonly tab: Tab;
  readonly frame: Frame;
  readonly url: string;
  readonly sameDocument: boolean;
  readonly restored: boolean;
  readonly isMainFrame: boolean;
}
export interface WindowBoundsOptions extends WaitOptions {
  /**
   * When `bounds.windowState` is set, poll `Browser.getWindowBounds` until the OS window manager
   * reports that `windowState` (avoids transient Windows DWM / macOS WM races). Defaults to
   * `false` (single read-back, no polling).
   */
  waitForState?: boolean;
  /** Poll interval in milliseconds when `waitForState` is true. Defaults to 50 ms. */
  pollIntervalMs?: number;
}
/**
 * Updates browser window bounds/state for `targetId` through the root browser CDP session.
 * With `waitForState: true` and an explicit `bounds.windowState`, polls `Browser.getWindowBounds`
 * within the budget (default 5 s) until `windowState` settles.
 */
export async function setWindowState(
  cdp: Session,
  targetId: string,
  bounds: Protocol.Browser.Bounds,
  options: WindowBoundsOptions = {},
): Promise<Protocol.Browser.Bounds> {
  const interval =
    options.pollIntervalMs === undefined
      ? 50
      : timeoutValue(options.pollIntervalMs, 'pollIntervalMs');
  const wait = options.waitForState === true && bounds.windowState !== undefined;
  const step = budget(
    wait ? { ...options, timeout: options.timeout ?? 5000 } : options,
    'windowBounds',
  );
  const { windowId } = await cdp.sendWith('Browser.getWindowForTarget', step(), { targetId });
  await cdp.sendWith('Browser.setWindowBounds', step(), { windowId, bounds });
  if (!wait) return (await cdp.sendWith('Browser.getWindowBounds', step(), { windowId })).bounds;
  const targetState = bounds.windowState!;
  const stateTimeout = (cause?: unknown) =>
    new TimeoutError(
      `Timed out waiting for windowState "${targetState}"`,
      cause ? { cause } : undefined,
    );
  for (;;) {
    let current: Protocol.Browser.Bounds;
    try {
      const remaining = step();
      current = (await cdp.sendWith('Browser.getWindowBounds', remaining, { windowId })).bounds;
    } catch (error) {
      if (error instanceof TimeoutError) throw stateTimeout(error);
      throw error;
    }
    if (current.windowState === targetState) return current;
    let after: WaitOptions;
    try {
      after = step();
    } catch (error) {
      if (error instanceof TimeoutError) throw stateTimeout(error);
      throw error;
    }
    const left = after.timeout ?? 0;
    if (left <= 0) throw stateTimeout();
    await delay(Math.min(interval, left), after.signal);
  }
}
export interface Environment {
  viewport?: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    screenWidth?: number;
    screenHeight?: number;
  };
  timezone?: string;
  locale?: string;
  acceptLanguage?: string;
  userAgent?: string;
  userAgentMetadata?: Protocol.Emulation.UserAgentMetadata;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
}
/** An init script and its registration on each session. */
interface InitScript {
  source: string;
  worldName?: string;
  /** Each session's registration, settling with the identifier Chrome returned. */
  sessions: Map<Session, Promise<string>>;
  removed: boolean;
}
/** Whether a budget has run out or its signal has aborted. */
function spent(step: () => WaitOptions): boolean {
  try {
    step();
    return false;
  } catch {
    return true;
  }
}
export class Tab {
  readonly framesManager: FrameManager;
  readonly network: Network;
  readonly mouse: Mouse;
  readonly keyboard: Keyboard;
  readonly downloads: EventHub<Download>;
  readonly navigated: EventHub<TabNavigationEvent>;
  readonly onClose: EventHub<Tab>;
  crashed = false;
  readonly inputBehavior: InputBehavior;
  private environment: Environment = {};
  private appliedLocale?: string;
  private environmentBaseline?: EnvironmentReport;
  private environmentApplications: Array<{
    sessionId: string;
    status: 'applied' | 'failed';
    error?: string;
  }> = [];
  /** Settles once the setEnvironment() calls made so far have ended. */
  private environmentTurn: Promise<void> = Promise.resolve();
  private scripts: InitScript[] = [];
  /** Per-tab world for isolated init scripts, distinct from the internal helper world. */
  private readonly scriptWorld = randomUUID();
  private closing?: Promise<void>;
  private disposed = false;
  private ready = false;
  private originSuppressionDepth = 0;
  private readonly offSessionDisconnected: () => void;
  /** HTTP(S) origins any frame of this tab has committed, whose sessionStorage the tab can hold. */
  private readonly committedOrigins = new Set<string>();
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly id: string;
  readonly session: Session;
  constructor(browser: Browser, context: BrowserContext, id: string, session: Session) {
    this.browser = browser;
    this.context = context;
    this.id = id;
    this.session = session;
    this.downloads = new EventHub<Download>((error) => this.reportError(error));
    this.navigated = new EventHub<TabNavigationEvent>((error) => this.reportError(error));
    this.onClose = new EventHub<Tab>((error) => this.reportError(error));
    browser.input.registerSession(session, id);
    this.environment = structuredClone(browser.baseEnvironment);
    this.framesManager = new FrameManager(this, session);
    this.framesManager.changes.on(({ frame, sameDocument, restored }) => {
      if (!sameDocument) {
        this.noteOrigin(frame.url);
        // A new document in the main frame replaces a crashed renderer.
        if (frame === this.mainFrame) this.crashed = false;
      }
      const event: TabNavigationEvent = {
        tab: this,
        frame,
        url: frame.url,
        sameDocument,
        restored: restored === true,
        isMainFrame: frame === this.mainFrame,
      };
      this.navigated.emit(event);
      if (this.ready) this.browser.tabNavigated.emit(event);
    });
    this.offSessionDisconnected = session.disconnected.on(() => this.dispose());
    this.network = new Network(this);
    this.inputBehavior = new InputBehavior(
      (task) => this.browser.input.run(task),
      () => {
        if (this.closed || this.crashed)
          throw new StaleElementError('Input tab closed/crashed', { reason: 'context-gone' });
      },
      () => {
        const frame = this.mainFrame,
          generation = frame.generation;
        return () => {
          if (frame.detached)
            throw new StaleElementError('Frame detached during input', {
              reason: 'frame-detached',
            });
          if (frame.generation !== generation)
            throw new StaleElementError('Document changed during input', {
              reason: 'context-gone',
            });
        };
      },
      async (action) => {
        action.watch(this.session, this.mainFrame.id);
        if (this.browser.frontTab !== this) {
          await action.send(this.session, 'Page.bringToFront');
          this.browser.frontTab = this;
        }
      },
    );
    this.inputBehavior.coordinator = this.browser.input;
    const policy = context.defaultInputPolicy ?? browser.defaultInputPolicy;
    if (policy) this.inputBehavior.configure(policy);
    this.mouse = new Mouse(session, this.inputBehavior);
    this.keyboard = new Keyboard(session, this.inputBehavior, browser.mac);
  }
  get cdp(): Session {
    return this.session;
  }
  get mainFrame(): Frame {
    return this.framesManager.mainFrame;
  }
  get frames(): Frame[] {
    return [...this.framesManager.frames.values()].filter((f) => !f.detached);
  }
  get url(): string {
    return this.mainFrame.url;
  }
  get closed(): boolean {
    return this.disposed || this.session.closed;
  }
  reportError(error: unknown): void {
    this.browser.reportError(error);
  }
  async initialize(): Promise<void> {
    await this.framesManager.initialize();
  }
  /** Attempts every step, so that a refused one costs the session no other part of its setup. */
  async configureSession(session: Session): Promise<void> {
    await this.network.configure(session);
    const failures: unknown[] = [];
    // A change in progress decides the configuration: its own, or the one from before it if it
    // ran out of time or was aborted.
    await this.environmentTurn;
    await this.applyEnvironment(session, this.environment).catch((e: unknown) => failures.push(e));
    for (const script of this.scripts)
      await this.registerScript(script, session).catch((e: unknown) => failures.push(e));
    if (failures.length) throw failures[0];
  }
  /** Registers an init script on a session once. A script removed meanwhile is unregistered. */
  private async registerScript(script: InitScript, session: Session): Promise<void> {
    for (const s of script.sessions.keys()) if (s.closed) script.sessions.delete(s);
    let registration = script.sessions.get(session);
    if (!registration) {
      registration = session
        .send('Page.addScriptToEvaluateOnNewDocument', {
          source: script.source,
          worldName: script.worldName,
        })
        .then(({ identifier }) => identifier);
      script.sessions.set(session, registration);
    }
    try {
      await registration;
    } catch (error) {
      if (script.sessions.get(session) === registration) script.sessions.delete(session);
      throw error;
    }
    if (script.removed) await this.unregisterScript(script, session);
  }
  private async unregisterScript(script: InitScript, session: Session): Promise<void> {
    const registration = script.sessions.get(session);
    if (!registration) return;
    script.sessions.delete(session);
    const identifier = await registration.catch(() => undefined);
    if (identifier === undefined || session.closed) return;
    try {
      await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    } catch (error) {
      if (session.closed) return;
      // Keep the registration so that removing the script again can retry.
      script.sessions.set(session, registration);
      throw error;
    }
  }
  async withInput<T>(fn: () => Promise<T>): Promise<T> {
    return this.browser.input.run(fn);
  }
  /** @internal Records an origin a frame of this tab committed, here and in its context. */
  noteOrigin(url: string): void {
    if (this.originSuppressionDepth > 0) return;
    const origin = httpOrigin(url);
    if (!origin) return;
    this.committedOrigins.add(origin);
    this.context.noteOrigin(origin);
  }
  /** @internal Drops an origin from this tab's tracked committed origins (e.g. after clearing). */
  forgetOrigin(origin: string): void {
    const normalized = httpOrigin(origin) ?? origin;
    this.committedOrigins.delete(normalized);
  }
  /** @internal Runs `fn` without recording transient internal origin visits (such as `clearSiteData`). */
  async withoutRecordingOrigins<T>(fn: () => Promise<T>): Promise<T> {
    this.originSuppressionDepth++;
    try {
      return await fn();
    } finally {
      this.originSuppressionDepth--;
    }
  }
  /** Read-only snapshot of HTTP(S) origins any frame of this tab has committed since it was attached. */
  get origins(): readonly string[] {
    return [...this.committedOrigins];
  }
  setInputPolicy(policy: InputPolicy): void {
    this.inputBehavior.configure(policy);
  }
  waitEvent<T>(
    hub: EventHub<T>,
    predicate: (event: T) => boolean,
    options: WaitOptions,
    label: string,
  ): Promise<T> {
    return this.browser.waitEvent(hub, predicate, options, label, this.session);
  }
  async goto(url: string, options: NavigationOptions = {}): Promise<string> {
    const watcher = new NavigationWatcher(this, options, false);
    try {
      const result = await this.session.sendWith('Page.navigate', options, { url });
      // A navigation that becomes a download can also report net::ERR_ABORTED.
      if (result.isDownload)
        throw new NodriverError('Navigation became a download; use waitForDownload()');
      if (result.errorText) throw new NodriverError(`Navigation failed: ${result.errorText}`);
      watcher.expect(result.loaderId);
      return await watcher.promise;
    } catch (e) {
      watcher.cancel(e as Error);
      throw e;
    }
  }
  waitForNavigation(options: NavigationOptions = {}): Promise<string> {
    return new NavigationWatcher(this, options).promise;
  }
  async reload(options: NavigationOptions = {}): Promise<string> {
    // Only the new document completes a reload.
    const watcher = new NavigationWatcher(this, options, true, () => false);
    try {
      await this.session.sendWith('Page.reload', options, {});
      return await watcher.promise;
    } catch (e) {
      watcher.cancel(e as Error);
      throw e;
    }
  }
  async go(delta: number, options: NavigationOptions = {}): Promise<string | undefined> {
    const step = budget(options, 'Navigation');
    const history = await this.session.sendWith('Page.getNavigationHistory', step());
    const entry = history.entries[history.currentIndex + delta];
    if (!entry) return undefined;
    const wait = step();
    // A same-document change elsewhere, such as the old document's replaceState(), does not count.
    const watcher = new NavigationWatcher(
      this,
      { ...options, ...wait },
      true,
      (url) => url === entry.url,
    );
    try {
      await this.session.sendWith(
        'Page.navigateToHistoryEntry',
        { ...options, ...wait },
        { entryId: entry.id },
      );
      return await watcher.promise;
    } catch (e) {
      watcher.cancel(e as Error);
      throw e;
    }
  }
  /**
   * Waits until the main frame reaches the requested `document.readyState`; see
   * `Frame.waitForLoadState()`.
   */
  waitForLoadState(state: LoadState = 'load', options: WaitOptions = {}): Promise<void> {
    return this.mainFrame.waitForLoadState(state, options);
  }
  async bringToFront(): Promise<void> {
    await this.session.send('Page.bringToFront');
    this.browser.frontTab = this;
  }
  /**
   * Brings the tab to front only when another tab may be in front, avoiding a focus/visibility
   * round trip (and window activation) before every input action.
   */
  async activate(): Promise<void> {
    if (this.browser.frontTab !== this) await this.bringToFront();
  }
  evaluate<T = unknown, A = unknown>(
    fn: string | ((arg: EvaluationInput<A>) => T | Promise<T>),
    arg?: A,
    options: EvaluateOptions = {},
  ): Promise<T> {
    return this.mainFrame.evaluate(fn, arg, options);
  }
  evaluateHandle<T = unknown, A = unknown>(
    fn: string | ((arg: EvaluationInput<A>) => T | Promise<T>),
    arg?: A,
    options: EvaluateOptions = {},
  ): Promise<JSHandle<T>> {
    return this.mainFrame.evaluateHandle(fn, arg, options);
  }
  query(selector: Selector, options?: QueryOptions): Promise<Element | undefined> {
    return this.mainFrame.query(selector, options);
  }
  queryAll(selector: Selector, options?: QueryOptions): Promise<Element[]> {
    return this.mainFrame.queryAll(selector, options);
  }
  waitForSelector(selector: Selector, options?: QueryOptions & WaitOptions): Promise<Element> {
    return this.mainFrame.waitForSelector(selector, options);
  }
  /** A query in the current main document that runs again before each action; see Locator. */
  locator(selector: Selector, options: Locator['options'] = {}): Locator {
    return new Locator(() => this.mainFrame, selector, options);
  }
  /** fetch() in the main frame's isolated world; see Frame.fetch(). */
  fetch<T = unknown>(url: string, options: FetchOptions = {}): Promise<FetchResponse<T>> {
    return this.mainFrame.fetch<T>(url, options);
  }
  waitForFunction<T, A = unknown>(
    fn: string | ((arg: EvaluationInput<A>) => T | Promise<T>),
    arg?: A,
    options?: EvaluateOptions,
  ): Promise<T> {
    return this.mainFrame.waitForFunction(fn, arg, options);
  }
  async content(): Promise<string> {
    return this.mainFrame.content();
  }
  /** Sample this document without applying overrides; optional Worker/WebGL probes do work. */
  inspectEnvironment(options: InspectEnvironmentOptions = {}): Promise<EnvironmentReport> {
    return this.mainFrame.inspectEnvironment(options);
  }
  /** Collect tab-wide diagnostic evidence; see docs/environment.md for probe scope and cost. */
  diagnoseEnvironment(options: DiagnoseEnvironmentOptions = {}) {
    return diagnoseEnvironment(this, options);
  }
  /** Apply explicit CDP overrides and verify measured fields; partial failure has no rollback. */
  alignEnvironment(options: AlignEnvironmentOptions, resolver?: GeoIPResolver) {
    return alignEnvironment(this, options, resolver);
  }
  environmentState() {
    return structuredClone({
      requested: this.environment,
      nativeBaseline: this.environmentBaseline,
      applications: this.environmentApplications,
    });
  }
  async resources(): Promise<Protocol.Page.FrameResourceTree> {
    return (await this.session.send('Page.getResourceTree')).frameTree;
  }
  async resourceContent(url: string, frame = this.mainFrame): Promise<Buffer> {
    const result = await frame.session.send('Page.getResourceContent', { frameId: frame.id, url });
    return Buffer.from(result.content, result.base64Encoded ? 'base64' : 'utf8');
  }
  async handleDialog(
    accept: boolean,
    promptText?: string,
    options: WaitOptions = {},
  ): Promise<void> {
    await this.session.sendWith('Page.handleJavaScriptDialog', options, { accept, promptText });
  }
  async stopLoading(): Promise<void> {
    await this.session.send('Page.stopLoading');
  }
  async setContent(html: string): Promise<void> {
    await this.session.send('Page.setDocumentContent', { frameId: this.mainFrame.id, html });
    this.framesManager.retireChildren(this.mainFrame);
    this.mainFrame.invalidate();
  }
  async screenshot(
    options: WaitOptions & {
      path?: string;
      format?: 'png' | 'jpeg' | 'webp';
      quality?: number;
      fullPage?: boolean;
      clip?: Protocol.Page.Viewport;
      /** Output scale; applies to the clip, full page or current viewport. */
      scale?: number;
    } = {},
  ): Promise<Buffer> {
    const step = budget(options, 'Screenshot');
    let clip = options.clip;
    if (options.fullPage) {
      const metrics = await this.session.sendWith('Page.getLayoutMetrics', step());
      this.mouse.noteLayoutMetrics(metrics);
      const { cssContentSize } = metrics;
      clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 };
    } else if (!clip && options.scale !== undefined) {
      const metrics = await this.session.sendWith('Page.getLayoutMetrics', step());
      this.mouse.noteLayoutMetrics(metrics);
      const { cssVisualViewport: v } = metrics;
      clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: 1 };
    }
    if (clip && options.scale !== undefined) clip = { ...clip, scale: options.scale };
    const { data } = await this.session.sendWith('Page.captureScreenshot', step(), {
      format: options.format ?? 'png',
      quality: options.quality,
      clip,
      captureBeyondViewport: options.fullPage ?? false,
    });
    const bytes = Buffer.from(data, 'base64');
    if (options.path) await writeFile(options.path, bytes);
    return bytes;
  }
  async pdf(options: Protocol.Page.PrintToPDFRequest & { path?: string } = {}): Promise<Buffer> {
    const { path, ...params } = options;
    const { data } = await this.session.send('Page.printToPDF', {
      ...params,
      transferMode: 'ReturnAsBase64',
    });
    const bytes = Buffer.from(data, 'base64');
    if (path) await writeFile(path, bytes);
    return bytes;
  }
  /**
   * Calls apply one at a time. `timeout` and `signal` cover waiting for earlier calls, reading the
   * baseline and every override; once they end, no further override is sent. When they end the
   * call, overrides already sent stay applied, and sessions attaching during or after it get the
   * configuration from before it.
   */
  async setEnvironment(environment: Environment, options: WaitOptions = {}): Promise<void> {
    const step = budget(options, 'Environment application');
    if (environment.timezone) new Intl.DateTimeFormat('en', { timeZone: environment.timezone });
    if (environment.locale) new Intl.Locale(environment.locale);
    if (
      environment.viewport &&
      (!Number.isSafeInteger(environment.viewport.width) ||
        !Number.isSafeInteger(environment.viewport.height) ||
        environment.viewport.width < 1 ||
        environment.viewport.height < 1)
    )
      throw new RangeError('Invalid viewport');
    let finish!: () => void;
    const mine = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const earlier = this.environmentTurn;
    this.environmentTurn = earlier.then(() => mine);
    try {
      await bounded(earlier, step(), 'Environment application');
      if (environment.userAgentMetadata && !environment.userAgent && !this.environment.userAgent)
        throw new TypeError('UA metadata requires an explicit UA');
      this.environmentBaseline ??= await this.inspectEnvironment(step());
      step();
      // A field set to undefined keeps its earlier value, as an omitted one does.
      const given = Object.fromEntries(
        Object.entries(environment).filter(([, value]) => value !== undefined),
      ) as Environment;
      const previous = this.environment;
      const merged: Environment = { ...previous, ...given };
      if (given.userAgent === '' && given.userAgentMetadata === undefined)
        delete merged.userAgentMetadata;
      this.environment = merged;
      this.environmentApplications = [];
      try {
        for (const s of this.framesManager.sessions)
          if (!s.closed) {
            try {
              await this.applyEnvironment(s, this.environment, step);
              this.environmentApplications.push({ sessionId: s.id ?? 'root', status: 'applied' });
            } catch (error) {
              this.environmentApplications.push({
                sessionId: s.id ?? 'root',
                status: 'failed',
                error: String(error),
              });
              throw error;
            }
          }
      } catch (error) {
        // Sessions attached from now on get the configuration from before a call that ran out of
        // time or was aborted; overrides it already sent stay.
        if (spent(step)) this.environment = previous;
        throw error;
      }
    } finally {
      finish();
    }
  }
  private async applyEnvironment(
    session: Session,
    e: Environment,
    step: () => WaitOptions = () => ({}),
  ): Promise<void> {
    if (e.viewport && session === this.session)
      await session.sendWith('Emulation.setDeviceMetricsOverride', step(), {
        ...e.viewport,
        mobile: e.viewport.mobile ?? false,
        deviceScaleFactor: e.viewport.deviceScaleFactor ?? 1,
      });
    if (e.timezone)
      await session.sendWith('Emulation.setTimezoneOverride', step(), { timezoneId: e.timezone });
    // Locale overrides share renderer state. Applying the same override through
    // nested OOPIF sessions can fail with "Another locale override". Apply at
    // the page root and verify each document/Worker rather than promise scope.
    if (e.locale && session === this.session && e.locale !== this.appliedLocale) {
      if (this.appliedLocale) {
        await session.sendWith('Emulation.setLocaleOverride', step(), { locale: '' });
        this.appliedLocale = undefined;
      }
      await session.sendWith('Emulation.setLocaleOverride', step(), { locale: e.locale });
      this.appliedLocale = e.locale;
    }
    // An empty userAgent overrides Accept-Language alone; Chrome keeps its own UA and UA-CH.
    if (e.userAgent || e.acceptLanguage)
      await session.sendWith('Emulation.setUserAgentOverride', step(), {
        userAgent: e.userAgent ?? '',
        ...(e.userAgent ? { userAgentMetadata: e.userAgentMetadata } : {}),
        ...(e.acceptLanguage ? { acceptLanguage: e.acceptLanguage } : {}),
      });
    if (e.geolocation)
      await session.sendWith('Emulation.setGeolocationOverride', step(), {
        ...e.geolocation,
        accuracy: e.geolocation.accuracy ?? 1,
      });
  }
  /** @internal Applies Worker-compatible overrides to a paused Dedicated Worker before resume. */
  async applyWorkerEnvironment(session: Session): Promise<void> {
    const e = this.environment;
    if (e.timezone) {
      await session
        .sendWith('Emulation.setTimezoneOverride', { timeout: 2000 }, { timezoneId: e.timezone })
        .catch(() => {});
    }
    if (e.userAgent || e.acceptLanguage) {
      await session
        .sendWith(
          'Emulation.setUserAgentOverride',
          { timeout: 2000 },
          {
            userAgent: e.userAgent ?? '',
            ...(e.userAgent ? { userAgentMetadata: e.userAgentMetadata } : {}),
            ...(e.acceptLanguage ? { acceptLanguage: e.acceptLanguage } : {}),
          },
        )
        .catch(() => {});
    }
  }
  async addInitScript(
    source: string,
    options: { world?: 'main' | 'isolated' } = {},
  ): Promise<() => Promise<void>> {
    const script: InitScript = {
      source,
      worldName: options.world === 'isolated' ? this.scriptWorld : undefined,
      sessions: new Map(),
      removed: false,
    };
    this.scripts.push(script);
    const remove = async () => {
      script.removed = true;
      this.scripts = this.scripts.filter((item) => item !== script);
      const failures: unknown[] = [];
      for (const s of [...script.sessions.keys()])
        await this.unregisterScript(script, s).catch((error: unknown) => failures.push(error));
      if (failures.length) throw failures[0];
    };
    for (const s of [...this.framesManager.sessions])
      if (!s.closed) {
        try {
          await this.registerScript(script, s);
        } catch (e) {
          // A session that closed mid-registration needs no script; any other failure
          // must not leave a script that future sessions keep receiving.
          if (s.closed) continue;
          await remove().catch(() => {});
          throw e;
        }
      }
    return remove;
  }
  async windowBounds(
    bounds?: Protocol.Browser.Bounds,
    options: WindowBoundsOptions = {},
  ): Promise<Protocol.Browser.Bounds> {
    if (options.pollIntervalMs !== undefined)
      timeoutValue(options.pollIntervalMs, 'pollIntervalMs');
    if (bounds) return setWindowState(this.browser.cdp, this.id, bounds, options);
    const result = await this.browser.cdp.sendWith('Browser.getWindowForTarget', options, {
      targetId: this.id,
    });
    return result.bounds;
  }
  waitForDownload(options: WaitOptions = {}): Promise<Download> {
    return this.waitEvent(this.downloads, () => true, options, 'download');
  }
  async waitForPopup(options: WaitOptions = {}): Promise<Tab> {
    return this.waitEvent(
      this.browser.tabCreated,
      (tab) => {
        const info = this.browser.targetInfo.get(tab.id);
        if (!info) return false;
        if (info.openerId === this.id) return true;
        return !!info.openerFrameId && this.frames.some((f) => f.id === info.openerFrameId);
      },
      options,
      'popup',
    );
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      try {
        if (!this.closed) await this.browser.cdp.send('Target.closeTarget', { targetId: this.id });
      } catch (error) {
        // Closing can be retried.
        this.closing = undefined;
        throw error;
      }
      this.dispose();
    })());
  }
  /** @internal Marks the tab as live so disposal notifies `onClose` and `browser.tabClosed`. */
  markReady(): void {
    this.ready = true;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offSessionDisconnected();
    if (this.browser.frontTab === this) this.browser.frontTab = undefined;
    this.framesManager.dispose();
    this.network.dispose();
    this.downloads.clear();
    this.navigated.clear();
    const shouldNotify = this.ready;
    this.browser.removeTab(this);
    if (this.session.id && !this.session.closed) this.session.connection.detach(this.session.id);
    if (shouldNotify) {
      this.onClose.emit(this);
      this.browser.tabClosed.emit(this);
    }
    this.onClose.clear();
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
