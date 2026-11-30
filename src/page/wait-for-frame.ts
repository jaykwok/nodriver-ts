import { TargetSession, type Session } from '../protocol/connection.ts';
import { budget, positiveInt, timeoutValue, type WaitOptions } from '../utils.ts';
import {
  createProbeWorld,
  type IsolatedRunOptions,
  type IsolatedWorld,
  type IsolatedWorldPool,
} from './isolated-world.ts';

export interface WaitForFrameOptions extends IsolatedRunOptions {
  /** Owning frame ID. Defaults to `world.frameId` or `session.targetId` on a `TargetSession`. */
  frameId?: string;
  /** Existing isolated world for the frame (reused without creating a new world). */
  world?: IsolatedWorld;
  /** Multi-frame isolated world pool (used to reuse the cached world for `frameId`). */
  worldPool?: IsolatedWorldPool;
  /**
   * Number of animation frames to wait when `document.visibilityState === 'visible'`.
   * Positive integer; defaults to `1`.
   */
  frames?: number;
  /**
   * Maximum milliseconds to wait for `requestAnimationFrame` when visible before falling back
   * cleanly to a timer (guards against minimized, occluded, or throttled windows where
   * `visibilityState` stays `'visible'` while rAF does not fire).
   * Defaults to `Math.max(50, frames * 40)`.
   */
  rafTimeoutMs?: number;
  /**
   * Timer fallback delay in milliseconds when `document.visibilityState !== 'visible'` (e.g. a
   * background tab) or when `requestAnimationFrame` is unavailable. Defaults to `16`.
   */
  hiddenDelayMs?: number;
}

/** Result returned by `waitForFrame()` describing how the frame-commit wait settled. */
export interface WaitForFrameResult {
  /**
   * How the wait settled:
   * - `'raf'`: `frames` animation-frame callbacks fired.
   * - `'hidden-timer'`: document was hidden (or `requestAnimationFrame` was unavailable), so the
   *   bounded `hiddenDelayMs` timer ran instead.
   * - `'raf-timeout'`: document reported `'visible'`, but `requestAnimationFrame` did not finish
   *   within `rafTimeoutMs` (for example in an occluded or minimized window).
   */
  readonly mode: 'raf' | 'hidden-timer' | 'raf-timeout';
  /** Number of animation-frame ticks observed before settling (`0` on hidden-timer fallback). */
  readonly frames: number;
  /** `document.visibilityState` observed when the wait began. */
  readonly visibilityState: string;
  /** Elapsed milliseconds measured inside the browser frame. */
  readonly elapsedMs: number;
}

/** @internal Browser-side bounded frame-commit helper (background-tab and occluded-window safe). */
export const WAIT_FOR_FRAME_FN = (arg: {
  frames: number;
  rafTimeoutMs: number;
  hiddenDelayMs: number;
}): Promise<WaitForFrameResult> =>
  new Promise((resolve) => {
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const vis =
      typeof document !== 'undefined' && typeof document.visibilityState === 'string'
        ? document.visibilityState
        : 'visible';
    if (vis !== 'visible' || typeof requestAnimationFrame !== 'function') {
      if (arg.hiddenDelayMs <= 0) {
        resolve({ mode: 'hidden-timer', frames: 0, visibilityState: vis, elapsedMs: 0 });
        return;
      }
      setTimeout(() => {
        resolve({
          mode: 'hidden-timer',
          frames: 0,
          visibilityState: vis,
          elapsedMs: Math.max(0, now() - started),
        });
      }, arg.hiddenDelayMs);
      return;
    }
    let done = false;
    let count = 0;
    let rafId = 0;
    const finish = (mode: 'raf' | 'raf-timeout') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (rafId && typeof cancelAnimationFrame === 'function') {
        try {
          cancelAnimationFrame(rafId);
        } catch {}
      }
      resolve({
        mode,
        frames: count,
        visibilityState: vis,
        elapsedMs: Math.max(0, now() - started),
      });
    };
    const timer = setTimeout(() => finish('raf-timeout'), arg.rafTimeoutMs);
    const tick = () => {
      if (done) return;
      rafId = 0;
      count++;
      if (count >= arg.frames) {
        finish('raf');
      } else {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
  });

/**
 * Waits for Blink to commit one (or `frames`) animation frame in an isolated world without
 * enabling `Runtime`, `Page` or `DOM` and without touching `globalThis`.
 *
 * Background-tab and occluded-window safe: uses bounded `requestAnimationFrame` (capped by
 * `rafTimeoutMs`) when `document.visibilityState === 'visible'`, and a bounded timer
 * (`hiddenDelayMs`) when the tab is hidden so callers such as `Mouse.wheel({ onNotch })` never
 * hang indefinitely.
 */
export async function waitForFrame(
  session: Session,
  options: WaitForFrameOptions = {},
): Promise<WaitForFrameResult> {
  if (options.world && options.worldPool)
    throw new TypeError('Specify either world or worldPool, not both');
  if (options.world && options.world.session !== session)
    throw new TypeError('options.world must belong to the same session');
  if (options.worldPool && options.worldPool.session !== session)
    throw new TypeError('options.worldPool must belong to the same session');
  if (options.frameId !== undefined && !options.frameId)
    throw new TypeError('frameId must be a non-empty string');

  const frames = positiveInt(options.frames ?? 1, 'frames');
  const rafTimeoutMs = timeoutValue(
    options.rafTimeoutMs ?? Math.max(50, frames * 40),
    'rafTimeoutMs',
  );
  const hiddenDelayMs = timeoutValue(options.hiddenDelayMs ?? 16, 'hiddenDelayMs');

  const frameId =
    options.frameId ??
    options.world?.frameId ??
    (session instanceof TargetSession ? session.targetId : undefined);
  if (!frameId)
    throw new TypeError('frameId is required when not using a TargetSession or options.world');
  if (options.world && options.world.frameId !== frameId)
    throw new TypeError(
      `options.world.frameId (${options.world.frameId}) does not match options.frameId (${frameId})`,
    );

  const step = budget(options as WaitOptions, 'waitForFrame');
  let ephemeralWorld: IsolatedWorld | undefined;
  const world =
    options.world ??
    options.worldPool?.world(frameId) ??
    (ephemeralWorld = createProbeWorld(session, frameId));

  try {
    return await world.evaluate<
      WaitForFrameResult,
      { frames: number; rafTimeoutMs: number; hiddenDelayMs: number }
    >(
      WAIT_FOR_FRAME_FN,
      { frames, rafTimeoutMs, hiddenDelayMs },
      {
        ...step(),
        silent: true,
        ...(options.retryOnContextGone !== undefined
          ? { retryOnContextGone: options.retryOnContextGone }
          : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      },
    );
  } finally {
    ephemeralWorld?.dispose();
  }
}
