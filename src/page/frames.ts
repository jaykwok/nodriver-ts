import type { Protocol } from 'devtools-protocol';
import { randomUUID } from 'node:crypto';
import {
  ON_LATE_REPLY,
  type Session,
  type CdpEvent,
  type LedgerOptions,
} from '../protocol/connection.ts';
import { StaleElementError } from '../errors.ts';
import { isContextGone, isFrameGone } from '../protocol/errors.ts';
import {
  bounded,
  budget,
  EventHub,
  httpOrigin,
  MAX_TIMEOUT,
  poll,
  type WaitOptions,
} from '../utils.ts';
import { query, type Selector, type QueryOptions } from '../dom/query.ts';
import type { Element } from '../dom/element.ts';
import { Locator } from '../dom/locator.ts';
import type { Tab } from './tab.ts';
import { frameFetch, type FetchOptions, type FetchResponse } from './fetch.ts';
import { resolveMainContext } from './execution-context.ts';
import {
  decodeRemoteValue,
  encodeCallArgument,
  releaseRemoteObjects,
  throwEvaluationException,
} from './runtime.ts';
import {
  inspectEnvironment,
  type InspectEnvironmentOptions,
  type EnvironmentReport,
} from './environment.ts';
export type World = 'main' | 'isolated';
export type LoadState = 'interactive' | 'complete' | 'domcontentloaded' | 'load';
export type EvaluationInput<A> = A extends JSHandle<infer Value> ? Value : A;
export interface EvaluateOptions extends WaitOptions {
  world?: World;
  /** CDP execution limit in milliseconds, for string expressions only. Does not cancel timers/tasks. */
  executionTimeout?: number;
}
export function argument(value: unknown): Protocol.Runtime.CallArgument {
  if (value instanceof JSHandle) {
    value.assertValid();
    return value.object.objectId
      ? { objectId: value.object.objectId }
      : argument(valueOf(value.object));
  }
  return encodeCallArgument(value);
}
export function valueOf(object: Protocol.Runtime.RemoteObject): unknown {
  return decodeRemoteValue(object);
}
/**
 * Throws the page exception of an evaluation as an EvaluationError. With `session`, the exception
 * object (and any returned handle) is released; otherwise it must belong to an object group that
 * the caller releases.
 */
export function checkException(
  result: {
    result?: Protocol.Runtime.RemoteObject;
    exceptionDetails?: Protocol.Runtime.ExceptionDetails;
  },
  session?: Session,
): void {
  throwEvaluationException(result, session);
}
export class JSHandle<T = unknown> {
  private disposed = false;
  readonly generation: number;
  readonly session: Session;
  readonly frame: Frame;
  readonly object: Protocol.Runtime.RemoteObject;
  constructor(frame: Frame, object: Protocol.Runtime.RemoteObject) {
    this.frame = frame;
    this.object = object;
    this.generation = frame.generation;
    this.session = frame.session;
  }
  assertValid(): void {
    if (this.disposed)
      throw new StaleElementError('JavaScript handle was disposed', { reason: 'disposed' });
    if (this.frame.detached)
      throw new StaleElementError('JavaScript handle belongs to a detached frame', {
        reason: 'frame-detached',
      });
    if (
      this.session.closed ||
      this.generation !== this.frame.generation ||
      this.session !== this.frame.session
    )
      throw new StaleElementError('JavaScript handle belongs to an expired document', {
        reason: 'context-gone',
      });
  }
  async jsonValue(): Promise<T> {
    this.assertValid();
    if (!this.object.objectId) return valueOf(this.object) as T;
    const result = await this.session.send('Runtime.callFunctionOn', {
      objectId: this.object.objectId,
      functionDeclaration: 'function(){return this}',
      returnByValue: true,
      awaitPromise: true,
    });
    checkException(result, this.session);
    this.assertValid();
    return valueOf(result.result) as T;
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.object.objectId && !this.session.closed)
      await this.session
        .sendWith('Runtime.releaseObject', { timeout: 1000 }, { objectId: this.object.objectId })
        .catch(() => {});
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
const LOAD_STATES = new Set<LoadState>(['interactive', 'complete', 'domcontentloaded', 'load']);
export class Frame {
  generation = 0;
  detached = false;
  url = '';
  name = '';
  loaderId = '';
  /** @internal Loader reported idle by the owning CDP session. */
  networkIdleLoader?: string;
  parentId?: string;
  private main?: { generation: number; promise: Promise<number> };
  private isolated?: { generation: number; promise: Promise<number> };
  readonly manager: FrameManager;
  readonly id: string;
  public session: Session;
  constructor(manager: FrameManager, id: string, session: Session) {
    this.manager = manager;
    this.id = id;
    this.session = session;
  }
  get tab(): Tab {
    return this.manager.tab;
  }
  inspectEnvironment(options: InspectEnvironmentOptions = {}): Promise<EnvironmentReport> {
    return inspectEnvironment(this, options);
  }
  get parent(): Frame | undefined {
    return this.parentId ? this.manager.frames.get(this.parentId) : undefined;
  }
  get children(): Frame[] {
    return [...this.manager.frames.values()].filter((f) => f.parentId === this.id && !f.detached);
  }
  invalidate(): void {
    this.generation++;
    this.networkIdleLoader = undefined;
    this.main = undefined;
    this.isolated = undefined;
  }
  /**
   * Execution context id for the current document. The lookup is shared by concurrent callers,
   * so it runs on the connection deadline; each caller stops waiting at its own timeout/signal.
   */
  async context(world: World, options: WaitOptions = {}): Promise<number> {
    if (world !== 'main' && world !== 'isolated') throw new TypeError('Invalid execution world');
    if (this.session.closed) throw this.session.closedError();
    if (this.detached)
      throw new StaleElementError('Frame is detached', { reason: 'frame-detached' });
    return bounded(this.sharedContext(world), options, `${world} world lookup`);
  }
  private sharedContext(world: World): Promise<number> {
    if (world === 'main') {
      if (!this.main || this.main.generation !== this.generation) {
        const generation = this.generation;
        const session = this.session;
        const promise = this.sharedContext('isolated')
          .then((id) => {
            this.assertDocument(generation, session);
            return resolveMainContext(session, id);
          })
          .then((id) => {
            this.assertDocument(generation, session);
            return id;
          });
        this.main = { generation, promise };
        void promise.catch((error: unknown) => {
          if (this.main?.promise === promise) {
            this.main = undefined;
            if (isContextGone(error)) this.invalidate();
          }
        });
      }
      return this.main.promise;
    }
    if (!this.isolated || this.isolated.generation !== this.generation) {
      const generation = this.generation;
      const session = this.session;
      const promise = session
        .send('Page.createIsolatedWorld', {
          frameId: this.id,
          worldName: this.manager.worldName,
        })
        .then(
          (r) => {
            this.assertDocument(generation, session);
            return r.executionContextId;
          },
          (error: unknown) => {
            if (isFrameGone(error))
              throw new StaleElementError('Frame is detached', {
                cause: error,
                reason: 'frame-detached',
              });
            throw error;
          },
        );
      this.isolated = { generation, promise };
      void promise.catch(() => {
        if (this.isolated?.promise === promise) this.isolated = undefined;
      });
    }
    return this.isolated.promise;
  }
  private assertDocument(generation: number, session: Session): void {
    if (session.closed) throw session.closedError();
    if (this.detached)
      throw new StaleElementError('Frame detached while resolving execution context', {
        reason: 'frame-detached',
      });
    if (generation !== this.generation || session !== this.session)
      throw new StaleElementError('Frame changed while resolving execution context', {
        reason: 'context-gone',
      });
  }
  private async execute<T, A>(
    fn: string | ((arg: EvaluationInput<A>) => T | Promise<T>),
    arg: A | undefined,
    options: EvaluateOptions,
    handle: boolean,
  ): Promise<Protocol.Runtime.RemoteObject> {
    if (options.world !== undefined && options.world !== 'main' && options.world !== 'isolated')
      throw new TypeError('Invalid execution world');
    if (options.executionTimeout !== undefined) {
      if (typeof fn !== 'string')
        throw new TypeError('executionTimeout is supported only for string expressions');
      if (
        !Number.isFinite(options.executionTimeout) ||
        options.executionTimeout <= 0 ||
        options.executionTimeout > MAX_TIMEOUT
      )
        throw new RangeError(
          `executionTimeout must be a positive finite number up to ${MAX_TIMEOUT} ms`,
        );
    }
    const generation = this.generation;
    const session = this.session;
    const step = budget(options, 'evaluation');
    const contextId = await this.context(options.world ?? 'main', step());
    this.assertDocument(generation, session);
    if (arg instanceof JSHandle && (arg.session !== session || arg.frame !== this))
      throw new TypeError('Handle arguments must belong to this frame');
    const onLateReply = (reply: unknown) => {
      const value = reply as Protocol.Runtime.EvaluateResponse | undefined;
      releaseRemoteObjects(session, [
        value?.result?.objectId,
        value?.exceptionDetails?.exception?.objectId,
      ]);
    };
    const sendOptions = (): LedgerOptions => ({ ...step(), [ON_LATE_REPLY]: onLateReply });
    let result: Protocol.Runtime.EvaluateResponse;
    try {
      result =
        typeof fn === 'string'
          ? await session.sendWith('Runtime.evaluate', sendOptions(), {
              expression: fn,
              contextId,
              awaitPromise: true,
              returnByValue: !handle,
              timeout: options.executionTimeout,
            })
          : await session.sendWith('Runtime.callFunctionOn', sendOptions(), {
              functionDeclaration: `function(arg){return (${fn.toString()})(arg)}`,
              executionContextId: contextId,
              arguments: [argument(arg)],
              awaitPromise: true,
              returnByValue: !handle,
            });
    } catch (error) {
      // Invalidate for the NEXT call; user code may already have had side effects.
      if (generation === this.generation && session === this.session && isContextGone(error))
        this.invalidate();
      throw error;
    }
    checkException(result, session);
    if (session.closed) throw session.closedError();
    if (this.detached || generation !== this.generation || session !== this.session) {
      releaseRemoteObjects(session, [result.result.objectId]);
      if (this.detached)
        throw new StaleElementError('Frame detached during evaluation; script was not replayed', {
          reason: 'frame-detached',
        });
      throw new StaleElementError('Frame navigated during evaluation; script was not replayed', {
        reason: 'context-gone',
      });
    }
    return result.result;
  }
  async evaluate<T = unknown, A = unknown>(
    fn: string | ((arg: EvaluationInput<A>) => T | Promise<T>),
    arg?: A,
    options: EvaluateOptions = {},
  ): Promise<T> {
    return valueOf(await this.execute(fn, arg, options, false)) as T;
  }
  async evaluateHandle<T = unknown, A = unknown>(
    fn: string | ((arg: EvaluationInput<A>) => T | Promise<T>),
    arg?: A,
    options: EvaluateOptions = {},
  ): Promise<JSHandle<T>> {
    return new JSHandle(this, await this.execute(fn, arg, options, true));
  }
  /**
   * Runs fetch() in this frame's isolated world, so the request uses the page's cookies, origin,
   * proxy and network stack, and page scripts cannot see or replace it. Any status resolves; the
   * body is read up to maxBytes. On timeout (30 s by default) or abort the page request is
   * aborted too, and FetchCancelledError.aborted reports whether that was confirmed.
   */
  fetch<T = unknown>(url: string, options: FetchOptions = {}): Promise<FetchResponse<T>> {
    return frameFetch<T>(this, url, options);
  }
  /** A query that runs again before each action; see Locator. */
  locator(selector: Selector, options: Locator['options'] = {}): Locator {
    return new Locator(() => this, selector, options);
  }
  async queryAll(selector: Selector, options: QueryOptions = {}): Promise<Element[]> {
    return query(this, selector, options);
  }
  async query(selector: Selector, options: QueryOptions = {}): Promise<Element | undefined> {
    return (await this.queryAll(selector, { ...options, limit: 1 }))[0];
  }
  async waitForSelector(
    selector: Selector,
    options: QueryOptions & WaitOptions = {},
  ): Promise<Element> {
    return poll(
      async (step) => {
        try {
          return await this.query(selector, { ...options, ...step });
        } catch (e) {
          if (this.pending(e)) return undefined;
          throw e;
        }
      },
      options,
      `selector ${JSON.stringify(selector)}`,
    );
  }
  /** A document that is being replaced: a wait polls the next one while the frame lives. */
  private pending(error: unknown): boolean {
    return (error instanceof StaleElementError || isContextGone(error)) && !this.detached;
  }
  async waitForFunction<T, A = unknown>(
    fn: string | ((arg: EvaluationInput<A>) => T | Promise<T>),
    arg?: A,
    options: EvaluateOptions = {},
  ): Promise<T> {
    return poll(
      async (step) => {
        try {
          const result = await this.evaluate(fn, arg, { ...options, ...step });
          return result ? result : undefined;
        } catch (e) {
          // A handle into a replaced document never becomes valid again.
          if (arg instanceof JSHandle && e instanceof StaleElementError) arg.assertValid();
          if (this.pending(e)) return undefined;
          throw e;
        }
      },
      options,
      'page function',
    );
  }
  /**
   * Waits until the current document reaches the requested `document.readyState`:
   * `'interactive'` / `'domcontentloaded'` accepts `'interactive'` or `'complete'`, while
   * `'complete'` / `'load'` waits for `'complete'`. Unlike `Tab.waitForNavigation()`, resolves
   * immediately if the current document has already reached that state.
   */
  async waitForLoadState(state: LoadState = 'load', options: WaitOptions = {}): Promise<void> {
    if (!LOAD_STATES.has(state)) throw new TypeError(`Invalid load state: ${String(state)}`);
    const requireComplete = state === 'complete' || state === 'load';
    await poll(
      async (step) => {
        try {
          const ready = await this.evaluate(
            (needComplete) => {
              const s = document.readyState;
              return needComplete ? s === 'complete' : s === 'interactive' || s === 'complete';
            },
            requireComplete,
            { world: 'isolated', ...step },
          );
          return ready ? true : undefined;
        } catch (e) {
          if (this.pending(e)) return undefined;
          throw e;
        }
      },
      options,
      `load state "${state}"`,
    );
  }
  async content(): Promise<string> {
    return this.evaluate('document.documentElement.outerHTML', undefined, { world: 'isolated' });
  }
  /** With `origin`, throws instead of reading when the document belongs to another origin. */
  async storage(
    kind: 'local' | 'session' = 'local',
    origin?: string,
  ): Promise<Record<string, string>> {
    const expected = origin === undefined ? undefined : (httpOrigin(origin) ?? origin);
    return this.evaluate(
      ({ kind, origin }) => {
        if (origin !== undefined && location.origin !== origin)
          throw new Error(`Storage belongs to ${location.origin}, expected ${origin}`);
        const s = kind === 'local' ? localStorage : sessionStorage;
        return Object.fromEntries(
          Array.from({ length: s.length }, (_, i) => {
            const key = s.key(i)!;
            return [key, s.getItem(key)!];
          }),
        );
      },
      { kind, origin: expected },
      { world: 'isolated' },
    );
  }
  /**
   * With `origin`, the check runs in the same synchronous script as the writes, so a navigation
   * or redirect to another origin can never receive (or have cleared) this storage.
   */
  async setStorage(
    values: Record<string, string>,
    kind: 'local' | 'session' = 'local',
    clear = false,
    origin?: string,
  ): Promise<void> {
    const expected = origin === undefined ? undefined : (httpOrigin(origin) ?? origin);
    await this.evaluate(
      ({ values, kind, clear, origin }) => {
        if (origin !== undefined && location.origin !== origin)
          throw new Error(`Storage belongs to ${location.origin}, expected ${origin}`);
        const s = kind === 'local' ? localStorage : sessionStorage;
        if (clear) s.clear();
        for (const [key, value] of Object.entries(values)) s.setItem(key, value);
      },
      { values, kind, clear, origin: expected },
      { world: 'isolated' },
    );
  }
}
export class FrameManager {
  readonly frames = new Map<string, Frame>();
  readonly sessions = new Set<Session>();
  private sessionFrames = new Map<Session, string>();
  readonly changes: EventHub<{ frame: Frame; sameDocument: boolean; restored?: boolean }>;
  /** @internal Emitted for every frame retired from the tree. */
  readonly retired: EventHub<Frame>;
  readonly setup = new Map<string, Promise<void>>();
  readonly worldName = randomUUID();
  private disposed = false;
  private subscriptions = new Map<Session, () => void>();
  mainFrame!: Frame;
  readonly tab: Tab;
  readonly session: Session;
  constructor(tab: Tab, session: Session) {
    this.tab = tab;
    this.session = session;
    this.changes = new EventHub((error) => this.tab.reportError(error));
    this.retired = new EventHub((error) => this.tab.reportError(error));
    this.track(session);
  }
  /** Adds a page or OOPIF session and routes only its events to this manager. */
  track(session: Session): void {
    this.sessions.add(session);
    if (this.subscriptions.has(session) || session.closed) return;
    const offEvents = session.onAny((e) => this.event(session, e));
    const offCrash = session.crashed.on(() => {
      if (this.disposed || !this.sessions.has(session)) return;
      // An out-of-process frame can crash on its own; the page stays usable.
      if (session === this.session) this.tab.crashed = true;
      for (const f of this.frames.values()) if (f.session === session) f.invalidate();
    });
    this.subscriptions.set(session, () => {
      offEvents();
      offCrash();
    });
  }
  private untrack(session: Session): void {
    this.sessions.delete(session);
    this.sessionFrames.delete(session);
    this.subscriptions.get(session)?.();
    this.subscriptions.delete(session);
  }
  private upsert(id: string, session: Session, parentId?: string): Frame {
    let frame = this.frames.get(id);
    if (!frame) {
      frame = new Frame(this, id, session);
      this.frames.set(id, frame);
    }
    if (frame.session !== session) {
      frame.invalidate();
      frame.session = session;
    }
    if (parentId) frame.parentId = parentId;
    frame.detached = false;
    return frame;
  }
  private mergeTree(tree: Protocol.Page.FrameTree, session: Session, parent?: string): void {
    if (this.disposed) return;
    const existing = this.frames.get(tree.frame.id);
    const attachedOwner = [...this.sessionFrames].find(
      ([s, id]) => id === tree.frame.id && !s.closed,
    )?.[0];
    const owner =
      attachedOwner ??
      (existing && !existing.session.closed && existing.session !== session && parent
        ? existing.session
        : session);
    const frame = this.upsert(tree.frame.id, owner, tree.frame.parentId ?? parent);
    frame.url = tree.frame.url + (tree.frame.urlFragment ?? '');
    frame.name = tree.frame.name ?? '';
    frame.loaderId = tree.frame.loaderId;
    // Documents already loaded when the tab was attached, such as those of a connected browser.
    this.tab.noteOrigin(frame.url);
    if (session === this.session && !parent) this.mainFrame = frame;
    for (const child of tree.childFrames ?? []) this.mergeTree(child, session, tree.frame.id);
  }
  /** @internal Retires all descendant frames of `frame` (e.g. after `Tab.setContent()`). */
  retireChildren(frame: Frame): void {
    for (const child of frame.children) this.retire(child);
  }
  private retire(frame: Frame): void {
    for (const child of frame.children) this.retire(child);
    frame.invalidate();
    frame.detached = true;
    if (this.frames.get(frame.id) === frame) {
      this.frames.delete(frame.id);
      this.retired.emit(frame);
    }
  }
  private async restoreTree(frame: Frame, session: Session): Promise<void> {
    const generation = frame.generation;
    const visited = new Set<Session>();
    const queue = [session];
    while (queue.length) {
      const current = queue.shift()!;
      if (visited.has(current) || current.closed) continue;
      visited.add(current);
      const { frameTree } = await current.send('Page.getFrameTree');
      if (frame.detached || frame.generation !== generation || frame.session !== session) return;
      if (current.closed) continue;
      const parent =
        current === session
          ? frame.parentId
          : this.frames.get(this.sessionFrames.get(current)!)?.parentId;
      this.mergeTree(frameTree, current, parent);
      // A parent session's tree can stop at an OOPIF boundary. Query each live
      // subtree as well; ownership survives retirement of old Frame objects.
      for (const [candidate, id] of this.sessionFrames) {
        const owned = this.frames.get(id);
        if (!visited.has(candidate) && owned && !owned.detached && owned.session === candidate)
          queue.push(candidate);
      }
    }
  }
  async initialize(session = this.session, frameId?: string): Promise<void> {
    await session.send('Page.enable');
    const { frameTree } = await session.send('Page.getFrameTree');
    this.mergeTree(frameTree, session, frameId ? this.frames.get(frameId)?.parentId : undefined);
    await session.send('Page.setLifecycleEventsEnabled', { enabled: true });
    await session.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      // Chromium can pause new Workers even when a target filter excludes them.
      // Accept related non-page targets so every paused target can be resumed.
      filter: [
        { type: 'browser', exclude: true },
        { type: 'tab', exclude: true },
        { type: 'page', exclude: true },
        {},
      ],
    });
    await this.tab.configureSession(session);
  }
  private event(session: Session, event: CdpEvent): void {
    if (this.disposed || !this.sessions.has(session)) return;
    const p = event.params;
    if (event.method === 'Target.attachedToTarget') {
      const e = p as Protocol.Target.AttachedToTargetEvent;
      const child = session.connection.session(e.sessionId);
      if (e.targetInfo.type !== 'iframe') {
        void (async () => {
          try {
            await this.tab.applyWorkerEnvironment(child);
            await child.sendWith('Runtime.runIfWaitingForDebugger', { timeout: 2000 });
          } catch (error) {
            if (!child.closed) this.tab.reportError(error);
          } finally {
            await session
              .sendWith('Target.detachFromTarget', { timeout: 2000 }, { sessionId: e.sessionId })
              .catch(() => {});
            session.connection.detach(e.sessionId);
          }
        })();
        return;
      }
      this.track(child);
      this.sessionFrames.set(child, e.targetInfo.targetId);
      child.disconnected.on(() => {
        this.untrack(child);
        for (const frame of this.frames.values()) if (frame.session === child) this.retire(frame);
      });
      this.upsert(e.targetInfo.targetId, child);
      let resumed = false;
      const resume = async () => {
        if (resumed) return;
        resumed = true;
        await child.sendWith('Runtime.runIfWaitingForDebugger', { timeout: 2000 }).catch(() => {});
      };
      const watchdog = setTimeout(() => {
        void resume();
      }, 5000);
      const task = this.initialize(child, e.targetInfo.targetId).finally(async () => {
        clearTimeout(watchdog);
        await resume();
      });
      this.setup.set(e.sessionId, task);
      void task
        .catch((error) => {
          if (!child.closed) this.tab.reportError(error);
        })
        .finally(() => {
          this.setup.delete(e.sessionId);
        });
    } else if (event.method === 'Page.lifecycleEvent') {
      const e = p as Protocol.Page.LifecycleEventEvent;
      const frame = this.frames.get(e.frameId);
      if (frame?.session === session && e.name === 'networkIdle' && e.loaderId === frame.loaderId)
        frame.networkIdleLoader = e.loaderId;
    } else if (event.method === 'Page.frameAttached') {
      const e = p as Protocol.Page.FrameAttachedEvent;
      const f = this.frames.get(e.frameId);
      if (f) f.parentId = e.parentFrameId;
      else this.upsert(e.frameId, session, e.parentFrameId);
    } else if (event.method === 'Page.frameNavigated') {
      const e = p as Protocol.Page.FrameNavigatedEvent;
      const f = this.upsert(e.frame.id, session, e.frame.parentId);
      f.invalidate();
      f.url = e.frame.url + (e.frame.urlFragment ?? '');
      f.loaderId = e.frame.loaderId;
      f.name = e.frame.name ?? '';
      if (session === this.session && !e.frame.parentId) this.mainFrame = f;
      // Descendants of an old document cannot survive its navigation.
      for (const child of f.children) this.retire(child);
      if (e.type === 'BackForwardCacheRestore') {
        const key = `restore:${f.id}`;
        const task = this.restoreTree(f, session);
        this.setup.set(key, task);
        void task
          .catch((error) => {
            if (!session.closed) this.tab.reportError(error);
          })
          .finally(() => {
            if (this.setup.get(key) === task) this.setup.delete(key);
          });
      }
      this.changes.emit({
        frame: f,
        sameDocument: false,
        restored: e.type === 'BackForwardCacheRestore',
      });
    } else if (event.method === 'Page.navigatedWithinDocument') {
      const e = p as Protocol.Page.NavigatedWithinDocumentEvent;
      const f = this.frames.get(e.frameId);
      if (f) {
        f.url = e.url;
        this.changes.emit({ frame: f, sameDocument: true });
      }
    } else if (event.method === 'Page.frameDetached') {
      const e = p as Protocol.Page.FrameDetachedEvent;
      const f = this.frames.get(e.frameId);
      if (f && f.session === session) {
        f.invalidate();
        if (e.reason !== 'swap') {
          this.retire(f);
        }
      }
    }
  }
  dispose(): void {
    this.disposed = true;
    for (const off of this.subscriptions.values()) off();
    this.subscriptions.clear();
    this.changes.clear();
    this.retired.clear();
    for (const f of this.frames.values()) {
      f.detached = true;
      f.invalidate();
    }
    this.frames.clear();
    this.sessions.clear();
    this.sessionFrames.clear();
    this.setup.clear();
  }
}
