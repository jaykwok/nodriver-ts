import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  access,
  open,
  mkdir,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir, homedir, hostname } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { WebSocketTransport } from '../transport/websocket.ts';
import { PipeTransport } from '../transport/pipe.ts';
import type { Transport } from '../transport/transport.ts';
import type { ConnectionOptions } from '../protocol/connection.ts';
import type { AttachPolicy } from './browser.ts';
import type { InputPolicy } from '../input/behavior.ts';
import { StartupTracker, type StartupProcessDiagnostics } from './startup.ts';
import { Guardian, ReleaseUncertainError } from './guardian.ts';
import { checkXvfbOptions, XvfbSession, type XvfbOptions } from '../optional/xvfb.ts';
import {
  nativeEnvironment,
  nativeVariables,
  checkNativeHost,
  resolveProxyEnvironment,
  type NativeEnvironment,
  type ProxyEnvironmentOptions,
} from '../optional/native-environment.ts';
import { updateProfileSettings, type ProfileSettings } from './profile.ts';
import {
  DisconnectedError,
  NodriverError,
  ProfileInUseError,
  UnsupportedError,
} from '../errors.ts';
import {
  bounded,
  budget,
  CONNECT_TIMEOUT,
  delay,
  poll,
  removeTree,
  type WaitOptions,
} from '../utils.ts';
/** What `prepareProfile` is called with besides the profile directory. */
export interface ProfilePreparation extends WaitOptions {
  /** A temporary profile the library created for this launch and deletes on close. */
  temporary: boolean;
  /**
   * The profile holds nothing from before this launch: always true for a temporary profile; for a
   * userDataDir, true when the directory was missing or held only the library's lock files,
   * `.nodriver.lock` and `.nodriver.lock.reclaim`.
   */
  empty: boolean;
}
export type BrowserChannel = 'chrome' | 'edge' | 'chromium';
export interface FindExecutableOptions {
  executablePath?: string;
  /**
   * Ordered browser channel preference when `executablePath` is omitted.
   * When set explicitly, channel preference takes precedence over `CHROME_PATH` unless
   * `respectEnv: true` is passed.
   */
  prefer?: readonly BrowserChannel[];
  /**
   * When `true`, `CHROME_PATH` takes precedence over `prefer` (resolution order:
   * `executablePath > CHROME_PATH > prefer > auto-detect`). Defaults to `false` so channel
   * pinning is preserved unless explicitly relaxed.
   */
  respectEnv?: boolean;
}
export interface LaunchOptions extends WaitOptions, ConnectionOptions {
  executablePath?: string;
  /**
   * Browser channel or preference order passed to `findExecutable()` when `executablePath` is
   * omitted. Useful with persistent `userDataDir` profiles to avoid switching browser engines.
   */
  channel?: BrowserChannel | readonly BrowserChannel[];
  /**
   * Forwarded to `findExecutable({ respectEnv })`. When `true`, `CHROME_PATH` takes precedence
   * over `channel` when `executablePath` is omitted. Defaults to `false`.
   */
  respectEnv?: boolean;
  /** False by default. Set true when running without a graphical desktop. */
  headless?: boolean;
  /** False by default. True preserves Chromium's native automation flag. */
  automationControlled?: boolean;
  userDataDir?: string;
  /**
   * Called with the profile directory before Chrome starts, to write or check files such as
   * `Local State` (see updateProfileSettings()): for a temporary profile after the library has
   * prepared it, for a userDataDir while this process holds its lock. `options` says which kind
   * of profile it is and whether it holds data from before this launch. Bounded by the launch
   * timeout; its signal also aborts at that deadline, so stop writing when it does. Preferences
   * of `webRtcIPHandlingPolicy` and `nativeEnvironment` are merged after it returns.
   */
  prepareProfile?: (directory: string, options: ProfilePreparation) => void | Promise<void>;
  args?: string[];
  /** Defaults to 'pipe' unless detached is true (which defaults to 'websocket'). */
  transport?: 'websocket' | 'pipe';
  /** Defaults to all. none discovers targets without constructing Tab/Frame models. */
  attach?: AttachPolicy;
  /** Input policy of every tab, including the startup tab and popups; see setDefaultInputPolicy(). */
  inputPolicy?: InputPolicy;
  /**
   * Allow release() to leave Chrome running independently, including on Windows.
   * Requires WebSocket; stderr is discarded so no parent-owned pipe survives handoff.
   * A host crash before release can leave Chrome running. Defaults to false.
   */
  detached?: boolean;
  /**
   * Supervise Chrome until explicit release, including host hard exit, and capture bounded
   * stderr in an independent helper. Requires detached: true and WebSocket. Windows 10+
   * uses a Job Object; macOS/Linux use a process group (helper must remain alive).
   */
  supervised?: boolean;
  env?: NodeJS.ProcessEnv;
  /**
   * Linux process timezone and locale for a temporary or empty profile, checked in documents and
   * Workers before launch returns. Nothing is emulated per target or patched in JavaScript.
   */
  nativeEnvironment?: NativeEnvironment;
  /** Like nativeEnvironment, with the timezone looked up through proxyServer before launch. */
  autoAlignEnv?: ProxyEnvironmentOptions;
  /**
   * Runs headful Chrome on its own Xvfb server, ended with the browser, for Linux machines without
   * a display. Cannot be combined with headless: true.
   */
  virtualDisplay?: boolean | XvfbOptions;
  handleSignals?: boolean;
  proxyServer?: string;
  proxyBypassList?: string;
  /** Explicit Chromium routing policy. Unset leaves native WebRTC behavior. */
  webRtcIPHandlingPolicy?:
    | 'default'
    | 'default_public_interface_only'
    | 'default_public_and_private_interfaces'
    | 'disable_non_proxied_udp';
  /** Startup UA string (`--user-agent`); does not synthesize matching UA Client Hints. */
  userAgent?: string;
  /** Chromium language switch (`--lang`); verify Intl, navigator and HTTP values on the host. */
  lang?: string;
  /** Initial window size (`--window-size`). */
  windowSize?: { width: number; height: number };
  /**
   * In headless mode, replaces "HeadlessChrome" in the UA string and UA-CH brands of every page
   * session. Opt-in, false by default: shared/service Workers are separate targets and
   * keep their native UA, creating observable cross-context differences. Dedicated Workers inherit it.
   */
  maskHeadless?: boolean;
  /**
   * "agent" adds flags that remove first-run UI, background throttling and, on Linux, keyring
   * prompts; see AGENT_ARGS.
   */
  preset?: 'default' | 'agent';
}
/**
 * Flags added by preset "agent": no first-run dialogs or bubbles, no background throttling, and
 * `--password-store=basic`, with which Chrome on Linux encrypts saved passwords and cookies with
 * its built-in key instead of the system keyring.
 */
export const AGENT_ARGS = [
  '--disable-search-engine-choice-screen',
  '--password-store=basic',
  '--hide-crash-restore-bubble',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
] as const;
async function executableOnPath(names: string[]): Promise<string | undefined> {
  const extensions = process.platform === 'win32' ? ['.exe'] : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean))
    for (const name of names)
      for (const ext of extensions) {
        const candidate = resolve(dir, name + ext);
        try {
          await access(candidate);
          return candidate;
        } catch {}
      }
  return undefined;
}
function flagName(arg: string): string {
  const eq = arg.indexOf('=');
  return eq < 0 ? arg : arg.slice(0, eq);
}
function parseActivePort(contents: string): { port: string; path: string } | undefined {
  const [port, path] = contents.trim().split(/\r?\n/);
  if (!port || !/^\d+$/.test(port) || !path?.startsWith('/devtools/browser/')) return undefined;
  const numeric = Number(port);
  if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > 65535) return undefined;
  return { port, path };
}
/**
 * The group has no live member. macOS reports EPERM rather than ESRCH when only zombies remain
 * (such as a leader not yet reaped); every member is our own process, so EPERM cannot mean a
 * live process we may not signal.
 */
function groupGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ESRCH' || (code === 'EPERM' && process.platform === 'darwin');
}
const SIGNALS = ['SIGINT', 'SIGTERM'] as const;
/** For each signal, the launched processes that close Chrome on it, with their error handlers. */
const signalOwners = new Map<NodeJS.Signals, Map<BrowserProcess, (error: unknown) => void>>();
const signalListeners = new Map<NodeJS.Signals, () => void>();
/**
 * Closes Chrome when the host receives SIGINT or SIGTERM. One listener per signal serves every
 * launched process: the host is terminated only once all of them have closed, and only if no
 * other handler of the host takes the signal.
 */
function watchSignals(owner: BrowserProcess, onError: (error: unknown) => void): void {
  for (const signal of SIGNALS) {
    let owners = signalOwners.get(signal);
    if (!owners) {
      signalOwners.set(signal, (owners = new Map()));
      const listener = () => {
        // Decided before the host's handlers run: one registered with once() is gone afterwards.
        const hosted = process.listenerCount(signal) > 1;
        const closing = [...(signalOwners.get(signal) ?? [])].map(([owner, onError]) =>
          owner.close().catch((error: unknown) => onError(error)),
        );
        void Promise.allSettled(closing).then(() => {
          // Restore default termination once Chrome is gone, unless the host handles the signal.
          if (!hosted && process.listenerCount(signal) === 0) process.kill(process.pid, signal);
        });
      };
      signalListeners.set(signal, listener);
      process.prependListener(signal, listener);
    }
    owners.set(owner, onError);
  }
}
function unwatchSignals(owner: BrowserProcess): void {
  for (const [signal, owners] of signalOwners) {
    owners.delete(owner);
    if (owners.size) continue;
    process.off(signal, signalListeners.get(signal)!);
    signalOwners.delete(signal);
    signalListeners.delete(signal);
  }
}
const DEFAULT_BROWSER_CHANNELS: readonly BrowserChannel[] = ['chrome', 'chromium', 'edge'];
const BROWSER_CHANNELS = new Set<BrowserChannel>(DEFAULT_BROWSER_CHANNELS);

function normalizeChannels(
  prefer: readonly BrowserChannel[],
  optionName = 'prefer',
): BrowserChannel[] {
  if (!Array.isArray(prefer) || prefer.length === 0)
    throw new TypeError(`${optionName} must be a non-empty array of browser channels`);
  const seen = new Set<BrowserChannel>();
  const result: BrowserChannel[] = [];
  for (const channel of prefer) {
    if (typeof channel !== 'string' || !BROWSER_CHANNELS.has(channel as BrowserChannel))
      throw new TypeError(`Invalid browser channel: ${String(channel)}`);
    const valid = channel as BrowserChannel;
    if (!seen.has(valid)) {
      seen.add(valid);
      result.push(valid);
    }
  }
  return result;
}

function channelCandidates(channel: BrowserChannel): {
  stablePaths: string[];
  previewPaths: string[];
  pathNames: string[];
} {
  if (process.platform === 'win32') {
    const programFiles = process.env.PROGRAMFILES ?? 'C:\\Program Files';
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local');
    if (channel === 'chrome')
      return {
        stablePaths: [
          join(programFiles, 'Google/Chrome/Application/chrome.exe'),
          join(programFilesX86, 'Google/Chrome/Application/chrome.exe'),
          join(localAppData, 'Google/Chrome/Application/chrome.exe'),
        ],
        previewPaths: [join(localAppData, 'Google/Chrome SxS/Application/chrome.exe')],
        pathNames: ['chrome'],
      };
    if (channel === 'chromium')
      return {
        stablePaths: [
          join(programFiles, 'Chromium/Application/chrome.exe'),
          join(localAppData, 'Chromium/Application/chrome.exe'),
        ],
        previewPaths: [],
        pathNames: ['chromium'],
      };
    return {
      stablePaths: [
        join(programFiles, 'Microsoft/Edge/Application/msedge.exe'),
        join(programFilesX86, 'Microsoft/Edge/Application/msedge.exe'),
        join(localAppData, 'Microsoft/Edge/Application/msedge.exe'),
      ],
      previewPaths: [],
      pathNames: ['msedge'],
    };
  }
  if (process.platform === 'darwin') {
    if (channel === 'chrome')
      return {
        stablePaths: [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        ],
        previewPaths: [
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        ],
        pathNames: ['google-chrome', 'google-chrome-stable'],
      };
    if (channel === 'chromium')
      return {
        stablePaths: [
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          join(homedir(), 'Applications/Chromium.app/Contents/MacOS/Chromium'),
        ],
        previewPaths: [],
        pathNames: ['chromium', 'chromium-browser'],
      };
    return {
      stablePaths: [
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        join(homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
      ],
      previewPaths: [],
      pathNames: ['microsoft-edge'],
    };
  }
  if (channel === 'chrome')
    return {
      stablePaths: [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/opt/google/chrome/chrome',
      ],
      previewPaths: [],
      pathNames: ['google-chrome', 'google-chrome-stable'],
    };
  if (channel === 'chromium')
    return {
      stablePaths: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
      previewPaths: [],
      pathNames: ['chromium', 'chromium-browser'],
    };
  return {
    stablePaths: [
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/opt/microsoft/msedge/msedge',
    ],
    previewPaths: [],
    pathNames: ['microsoft-edge', 'microsoft-edge-stable'],
  };
}

async function firstExisting(paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    try {
      await access(path);
      return path;
    } catch {}
  }
  return undefined;
}

export async function findExecutable(options?: string | FindExecutableOptions): Promise<string> {
  const explicit = typeof options === 'string' ? options : options?.executablePath;
  const prefer =
    typeof options === 'object' && options?.prefer !== undefined
      ? normalizeChannels(options.prefer, 'prefer')
      : undefined;
  const respectEnv = typeof options === 'object' ? options?.respectEnv === true : false;
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || !explicit.trim())
      throw new TypeError('executablePath must be a non-empty string');
    await access(explicit);
    return resolve(explicit);
  }
  const envPath = process.env.CHROME_PATH;
  if ((!prefer || respectEnv) && envPath) {
    await access(envPath);
    return resolve(envPath);
  }
  if (prefer) {
    for (const channel of prefer) {
      const { stablePaths, previewPaths, pathNames } = channelCandidates(channel);
      const installed = await firstExisting([...stablePaths, ...previewPaths]);
      if (installed) return installed;
      const onPath = await executableOnPath(pathNames);
      if (onPath) return onPath;
    }
    throw new NodriverError(
      respectEnv
        ? `Browser executable not found for channel(s): ${prefer.join(', ')}; set executablePath or CHROME_PATH`
        : `Browser executable not found for channel(s): ${prefer.join(', ')}; set executablePath, pass respectEnv: true to allow CHROME_PATH, or omit channel/prefer`,
    );
  }
  // Preserve legacy default priority: all stable installs across Chrome, Chromium and Edge
  // before preview builds (Canary/SxS) and PATH lookup.
  const allCandidates = DEFAULT_BROWSER_CHANNELS.map((channel) => channelCandidates(channel));
  const stable = await firstExisting(allCandidates.flatMap(({ stablePaths }) => stablePaths));
  if (stable) return stable;
  const preview = await firstExisting(allCandidates.flatMap(({ previewPaths }) => previewPaths));
  if (preview) return preview;
  const found = await executableOnPath([
    ...new Set(allCandidates.flatMap(({ pathNames }) => pathNames)),
  ]);
  if (found) return found;
  throw new NodriverError('Chrome not found; set executablePath or CHROME_PATH');
}
export class BrowserProcess {
  /**
   * Owned Chrome launched without `detached` on macOS and Linux, where Chrome runs in a process
   * group of its own that would outlive the host. On Windows, Node ends such a child with the host.
   */
  private static bound = new Set<BrowserProcess>();
  private static readonly endBound = (): void => {
    for (const owner of BrowserProcess.bound)
      try {
        process.kill(-owner.child.pid!, 'SIGTERM');
      } catch {}
  };
  private closing?: Promise<void>;
  private closeStarted = false;
  private releasing?: Promise<void>;
  private handedOff = false;
  private exited = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private stderr = '';
  readonly child: ChildProcess;
  readonly profile: string;
  readonly temporary: boolean;
  readonly detached: boolean;
  /** Chrome runs on an Xvfb server of its own, here or under the guardian. */
  readonly virtualDisplay: boolean;
  private lock?: FileHandle;
  private readonly guardian?: Guardian;
  private readonly display?: XvfbSession;
  private constructor(
    child: ChildProcess,
    profile: string,
    temporary: boolean,
    detached: boolean,
    virtualDisplay: boolean,
    lock?: FileHandle,
    guardian?: Guardian,
    display?: XvfbSession,
  ) {
    this.display = display;
    this.child = child;
    this.profile = profile;
    this.temporary = temporary;
    this.detached = detached;
    this.virtualDisplay = virtualDisplay;
    this.lock = lock;
    this.guardian = guardian;
    if (guardian) return;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (text: string) => {
      this.stderr = (this.stderr + text).slice(-16_384);
    });
    child.on('exit', (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      this.bind(false);
      // Chrome's helpers can outlive their leader, and once the group is empty its ID can be
      // reused: the group is signalled now, never after.
      if (process.platform !== 'win32' && !this.handedOff)
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {}
    });
    child.on('error', (e) => {
      this.stderr = (this.stderr + e.message).slice(-16_384);
      this.exited = true;
      this.bind(false);
    });
    if (process.platform !== 'win32' && !detached) this.bind(true);
  }
  private bind(bound: boolean): void {
    const owners = BrowserProcess.bound;
    if (bound) {
      if (!owners.size) process.on('exit', BrowserProcess.endBound);
      owners.add(this);
    } else if (owners.delete(this) && !owners.size) process.off('exit', BrowserProcess.endBound);
  }
  get pid(): number | undefined {
    return this.guardian ? this.guardian.diagnostics.pid : this.child.pid;
  }
  /** Exit status and recent stderr, for launch failure messages. */
  get diagnostics(): StartupProcessDiagnostics {
    if (this.guardian) return this.guardian.diagnostics;
    return {
      pid: this.pid,
      exited: this.exited,
      exitCode: this.exitCode,
      signal: this.exitSignal,
      stderr: this.stderr,
      stderrStatus: this.detached ? 'discarded' : this.child.stderr ? 'captured' : 'unavailable',
    };
  }
  /** @internal Refresh helper-owned or exiting child stderr before taking a startup failure snapshot. */
  async captureDiagnostics(): Promise<void> {
    if (this.guardian) {
      await this.guardian.snapshot();
      return;
    }
    if (!this.exited) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.child.off('exit', done);
          this.child.off('close', done);
          resolve();
        };
        const timer = setTimeout(done, 150);
        timer.unref();
        this.child.once('exit', done);
        this.child.once('close', done);
      });
    }
    if (this.exited && this.child.stderr && !this.child.stderr.readableEnded) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.child.stderr?.off('end', done);
          this.child.stderr?.off('close', done);
          resolve();
        };
        const timer = setTimeout(done, 50);
        timer.unref();
        this.child.stderr!.once('end', done);
        this.child.stderr!.once('close', done);
      });
    }
  }
  static async start(
    options: LaunchOptions = {},
    startup = new StartupTracker(options.signal),
  ): Promise<{
    process: BrowserProcess;
    transport: Transport;
    endpoint?: string;
    nativeEnvironment?: NativeEnvironment;
  }> {
    const step = budget(
      { timeout: options.timeout ?? CONNECT_TIMEOUT, signal: options.signal },
      'Chrome launch',
    );
    if (options.nativeEnvironment && options.autoAlignEnv)
      throw new TypeError('Choose nativeEnvironment or autoAlignEnv');
    const native = !!(options.nativeEnvironment || options.autoAlignEnv);
    if (native) {
      if (options.attach === 'none')
        throw new TypeError('Native environment requires page attachment for startup verification');
      nativeEnvironment(
        options.nativeEnvironment ?? { timezone: 'UTC', locale: options.autoAlignEnv!.locale },
      );
      if (
        options.maskHeadless ||
        options.lang ||
        options.args?.some((a) => ['--lang', '--accept-lang'].includes(flagName(a))) ||
        ['TZ', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_MESSAGES'].some(
          (k) => options.env?.[k] !== undefined,
        )
      )
        throw new TypeError(
          'Native environment conflicts with language, timezone or maskHeadless overrides',
        );
      if (
        options.autoAlignEnv &&
        (!options.proxyServer ||
          options.proxyBypassList ||
          options.args?.some((a) => a.startsWith('--proxy-')))
      )
        throw new TypeError(
          'autoAlignEnv requires one proxyServer and no bypass/extra proxy flags',
        );
      if (
        options.autoAlignEnv &&
        (new URL(options.proxyServer!).username || new URL(options.proxyServer!).password)
      )
        throw new TypeError('Use ProxyForwarder for authenticated browser proxies');
    }
    if (options.supervised && (!options.detached || options.transport === 'pipe'))
      throw new TypeError('supervised requires detached: true and WebSocket transport');
    if (options.supervised && !['win32', 'darwin', 'linux'].includes(process.platform))
      throw new UnsupportedError('supervised supports Windows, macOS and Linux');
    if (options.detached && options.transport === 'pipe')
      throw new TypeError(
        'detached requires WebSocket transport; Chrome exits when CDP pipes close',
      );
    const virtualDisplay =
      options.virtualDisplay === true ? {} : options.virtualDisplay || undefined;
    if (virtualDisplay) {
      if (options.headless === true)
        throw new TypeError('virtualDisplay runs headful Chrome; do not set headless: true');
      checkXvfbOptions(virtualDisplay);
    }
    const prefer =
      options.channel === undefined
        ? undefined
        : normalizeChannels(
            Array.isArray(options.channel) ? options.channel : [options.channel],
            'channel',
          );
    const executable = await findExecutable({
      executablePath: options.executablePath,
      ...(prefer !== undefined ? { prefer } : {}),
      ...(options.respectEnv !== undefined ? { respectEnv: options.respectEnv } : {}),
    });
    if (
      options.webRtcIPHandlingPolicy &&
      ![
        'default',
        'default_public_interface_only',
        'default_public_and_private_interfaces',
        'disable_non_proxied_udp',
      ].includes(options.webRtcIPHandlingPolicy)
    )
      throw new TypeError('Invalid WebRTC IP handling policy');
    if (
      options.webRtcIPHandlingPolicy &&
      options.args?.some((a) => flagName(a) === '--force-webrtc-ip-handling-policy')
    )
      throw new TypeError('Use one WebRTC policy source');
    if (
      options.args?.some(
        (a) => a.startsWith('--remote-debugging-') || flagName(a) === '--user-data-dir',
      )
    ) {
      throw new TypeError(
        'Use transport/userDataDir options instead of overriding lifecycle flags',
      );
    }
    const temporary = !options.userDataDir;
    if (options.lang) new Intl.Locale(options.lang);
    if (options.windowSize) {
      const { width, height } = options.windowSize;
      if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 16384))
        throw new RangeError('Invalid windowSize');
    }
    const extraArgs = [...(options.args ?? [])];
    if (options.automationControlled !== true) {
      const disabled = new Set(['AutomationControlled']);
      for (let i = extraArgs.length - 1; i >= 0; i--) {
        const arg = extraArgs[i]!;
        if (arg.startsWith('--disable-blink-features=')) {
          for (const feature of arg.slice('--disable-blink-features='.length).split(','))
            if (feature) disabled.add(feature);
          extraArgs.splice(i, 1);
        } else if (
          arg.startsWith('--enable-blink-features=') &&
          arg.slice('--enable-blink-features='.length).split(',').includes('AutomationControlled')
        ) {
          throw new TypeError('Use automationControlled: true to enable AutomationControlled');
        }
      }
      extraArgs.push(`--disable-blink-features=${[...disabled].join(',')}`);
    }
    if (native) {
      // The proxy and the host are consulted only once every option is known to be valid.
      startup.enter('environment-configuration');
      const environment = options.nativeEnvironment
        ? nativeEnvironment(options.nativeEnvironment)
        : await resolveProxyEnvironment(options.proxyServer!, options.autoAlignEnv!, step());
      await checkNativeHost(environment, step());
      options = {
        ...options,
        nativeEnvironment: environment,
        lang: environment.locale,
        env: { ...options.env, ...nativeVariables(environment) },
      };
    }
    startup.enter('profile-preparation');
    const profile = temporary
      ? await mkdtemp(join(tmpdir(), 'nodriver-'))
      : resolve(options.userDataDir!);
    let lock: FileHandle | undefined;
    let processHandle: BrowserProcess | undefined;
    let display: XvfbSession | undefined;
    let empty = temporary;
    try {
      if (!temporary) {
        await mkdir(profile, { recursive: true });
        lock = await acquireProfileLock(profile);
        // Read under the lock, before anything in the profile changes.
        empty = (await readdir(profile)).every((name) => name === LOCK || name === RECLAIM);
        // Never accidentally connect to a different Chrome already using this profile.
        await removeStaleActivePort(profile);
        await checkNativeProfileLock(profile);
      }
      if (!empty && options.webRtcIPHandlingPolicy)
        throw new TypeError(
          'WebRTC policy preparation requires a new or empty profile; existing persistent profiles must be configured by their owner',
        );
      if (options.nativeEnvironment && !empty)
        throw new TypeError('Native environment requires a new or empty profile');
      if (options.webRtcIPHandlingPolicy) {
        await updateProfileSettings(profile, {
          preferences: {
            webrtc: { ip_handling_policy: options.webRtcIPHandlingPolicy },
          },
        });
      }
      if (options.prepareProfile) {
        const wait = step();
        const timeout = wait.timeout!;
        const signal = AbortSignal.any(
          [AbortSignal.timeout(timeout), wait.signal].filter((s): s is AbortSignal => !!s),
        );
        await bounded(
          Promise.resolve().then(() =>
            options.prepareProfile!(profile, { timeout, signal, temporary, empty }),
          ),
          wait,
          'Profile preparation',
        );
      }
      // Library-owned preferences follow the hook. The WebRTC policy, which the hook can inspect,
      // is merged again so that the hook cannot drop it.
      const preferences: ProfileSettings = {};
      if (options.webRtcIPHandlingPolicy && options.prepareProfile)
        preferences.webrtc = { ip_handling_policy: options.webRtcIPHandlingPolicy };
      if (options.nativeEnvironment)
        preferences.intl = {
          accept_languages: options.nativeEnvironment.locale,
          selected_languages: options.nativeEnvironment.locale,
        };
      if (Object.keys(preferences).length) await updateProfileSettings(profile, { preferences });
      const args = ['--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`];
      if (options.headless === true) args.push('--headless=new');
      if (options.preset === 'agent')
        for (const flag of AGENT_ARGS)
          if (!extraArgs.some((a) => flagName(a) === flagName(flag))) args.push(flag);
      if (options.userAgent) args.push(`--user-agent=${options.userAgent}`);
      if (options.lang) args.push(`--lang=${options.lang}`);
      if (options.windowSize)
        args.push(`--window-size=${options.windowSize.width},${options.windowSize.height}`);
      if (options.proxyServer) args.push(`--proxy-server=${options.proxyServer}`);
      if (options.proxyBypassList) args.push(`--proxy-bypass-list=${options.proxyBypassList}`);
      const pipe = (options.transport ?? (options.detached ? 'websocket' : 'pipe')) === 'pipe';
      args.push(
        ...(pipe
          ? ['--remote-debugging-pipe']
          : ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0']),
      );
      args.push(...extraArgs, 'about:blank');
      startup.enter('process-launch');
      // Under a guardian the display belongs to it, so that it ends even if this process dies.
      display =
        virtualDisplay && !options.supervised
          ? await XvfbSession.start({
              ...virtualDisplay,
              signal: options.signal,
              bound: options.detached !== true,
            })
          : undefined;
      const guardian = options.supervised
        ? await Guardian.create(
            executable,
            args,
            options.env ? { ...process.env, ...options.env } : process.env,
            step(),
            virtualDisplay,
          )
        : undefined;
      const child =
        guardian?.child ??
        spawn(executable, args, {
          stdio: pipe
            ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
            : ['ignore', 'ignore', options.detached ? 'ignore' : 'pipe'],
          env: { ...process.env, ...options.env, ...display?.env },
          windowsHide: true,
          detached: options.detached === true || process.platform !== 'win32',
        });
      processHandle = new BrowserProcess(
        child,
        profile,
        temporary,
        options.detached === true,
        virtualDisplay !== undefined,
        lock,
        guardian,
        display,
      );
      startup.process = () => processHandle!.diagnostics;
      if (guardian) await guardian.waitReady(step());
      else
        await new Promise<void>((resolve, reject) => {
          const spawned = () => {
            child.off('error', failed);
            resolve();
          };
          const failed = (error: Error) => {
            child.off('spawn', spawned);
            reject(error);
          };
          child.once('spawn', spawned);
          child.once('error', failed);
        });
      if (options.handleSignals) watchSignals(processHandle, options.onError ?? (() => {}));
      if (pipe) {
        const transport = new PipeTransport(child.stdio[4] as Readable, child.stdio[3] as Writable);
        return { process: processHandle, transport, nativeEnvironment: options.nativeEnvironment };
      }
      const owner = processHandle;
      startup.enter('port-file');
      const endpoint = await poll(
        async () => {
          if (owner.diagnostics.exited)
            throw new NodriverError(
              `Chrome exited (${owner.diagnostics.exitCode}) before CDP was ready`,
            );
          try {
            const parsed = parseActivePort(
              await readFile(join(profile, 'DevToolsActivePort'), 'utf8'),
            );
            if (parsed) return `ws://127.0.0.1:${parsed.port}${parsed.path}`;
          } catch (e) {
            if (
              !['ENOENT', 'EBUSY', 'EACCES', 'EPERM'].includes(
                (e as NodeJS.ErrnoException).code ?? '',
              )
            )
              throw e;
          }
          return undefined;
        },
        step(),
        'Chrome CDP endpoint',
      );
      startup.enter('websocket-connect');
      const transport = await WebSocketTransport.connect(endpoint, step());
      return { process: owner, transport, endpoint, nativeEnvironment: options.nativeEnvironment };
    } catch (e) {
      await processHandle?.captureDiagnostics();
      startup.fail(e);
      // Cleanup failures must not replace the startup error and its diagnostics.
      if (processHandle) await processHandle.close().catch(() => {});
      else {
        await display?.stop().catch(() => {});
        if (lock) {
          await lock.close().catch(() => {});
          await rm(join(profile, LOCK), { force: true }).catch(() => {});
        }
        if (temporary) await removeTree(profile).catch(() => {});
      }
      throw e;
    }
  }
  async waitForExit(ms: number): Promise<boolean> {
    const end = performance.now() + ms;
    while (!this.diagnostics.exited && performance.now() < end) await delay(25);
    return this.diagnostics.exited;
  }
  close(): Promise<void> {
    if (this.releasing)
      return this.releasing
        .catch(() => {})
        .then(() => {
          if (!this.handedOff) return this.closeOnce();
        });
    return this.closeOnce();
  }
  /** A failed close is not cached, so a later close() can retry the shutdown. */
  private closeOnce(): Promise<void> {
    this.closeStarted = true;
    return (this.closing ??= this.closeOwned().catch((e: unknown) => {
      this.closing = undefined;
      throw e;
    }));
  }
  get released(): boolean {
    return this.handedOff;
  }
  /** Relinquish process/profile ownership without terminating Chrome or deleting its profile. */
  release(): Promise<void> {
    if (this.releasing) return this.releasing;
    if (this.closeStarted) return Promise.reject(new NodriverError('Chrome is already closing'));
    if (!this.detached)
      return Promise.reject(new NodriverError('release() requires launch({ detached: true })'));
    // Nothing would end the server once a handed-off Chrome exits.
    if (this.virtualDisplay)
      return Promise.reject(
        new NodriverError(
          'release() cannot hand off a virtual display; launch with the env of your own XvfbSession',
        ),
      );
    if (this.diagnostics.exited)
      return Promise.reject(new NodriverError('Chrome has exited; there is nothing to release'));
    if (this.guardian) return (this.releasing = this.releaseGuardian(this.guardian));
    // Commit before any await: signal cleanup and close() must never kill a handed-off child.
    this.handedOff = true;
    unwatchSignals(this);
    this.child.unref();
    return (this.releasing = this.unlock());
  }
  private async releaseGuardian(guardian: Guardian): Promise<void> {
    // From here a lost reply is ambiguous. The helper decides whether EOF kills or leaves
    // Chrome; the former owner must never issue a kill after a possibly committed release.
    this.handedOff = true;
    try {
      await guardian.release();
    } catch (error) {
      if (!(error instanceof ReleaseUncertainError)) {
        // The helper did not release Chrome, which stays owned.
        this.handedOff = false;
        this.releasing = undefined;
        throw error;
      }
      unwatchSignals(this);
      await this.unlock();
      throw error;
    }
    unwatchSignals(this);
    await this.unlock();
  }
  private async unlock(): Promise<void> {
    if (!this.lock) return;
    await this.lock.close();
    this.lock = undefined;
    await rm(join(this.profile, LOCK), { force: true });
  }
  private signalGroup(signal: NodeJS.Signals): void {
    try {
      process.kill(-this.pid!, signal);
    } catch (e) {
      if (!groupGone(e)) throw e;
    }
  }
  private async groupRunning(): Promise<boolean> {
    try {
      process.kill(-this.pid!, 0);
    } catch (e) {
      if (groupGone(e)) return false;
      throw e;
    }
    if (process.platform !== 'linux') return true;
    // A dead leader does not imply its renderers have exited. Linux may also
    // retain adopted zombies in the group; those cannot write to the profile
    // and cannot be reaped by this controller.
    const processes = await readdir('/proc');
    const active = await Promise.all(
      processes
        .filter((pid) => /^\d+$/.test(pid))
        .map(async (pid) => {
          try {
            const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
            const fields = stat
              .slice(stat.lastIndexOf(')') + 2)
              .trim()
              .split(/\s+/);
            return Number(fields[2]) === this.pid && fields[0] !== 'Z' && fields[0] !== 'X';
          } catch (e) {
            if (['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code ?? '')) return false;
            throw e;
          }
        }),
    );
    return active.some(Boolean);
  }
  private async waitForGroupExit(ms: number): Promise<boolean> {
    const end = performance.now() + ms;
    do {
      if (!(await this.groupRunning())) return true;
      await delay(25);
    } while (performance.now() < end);
    return !(await this.groupRunning());
  }
  private async closeOwned(): Promise<void> {
    unwatchSignals(this);
    if (this.guardian) await this.guardian.close();
    else if (this.pid) {
      if (process.platform === 'win32' && !this.exited) {
        // Terminated directly: starting a process such as taskkill can take seconds on a busy
        // host. Chrome's other processes exit on their own once the browser process is gone.
        this.child.kill();
      } else if (process.platform !== 'win32') {
        // Once the leader has exited, its exit handler has signalled the group.
        if (!this.exited) this.signalGroup('SIGTERM');
        if (!(await this.waitForGroupExit(1500)) && !this.exited) this.signalGroup('SIGKILL');
        if (!(await this.waitForGroupExit(5000)))
          throw new DisconnectedError(`Owned Chrome process group ${this.pid} did not exit`);
      }
      // Windows can take seconds to tear down a terminated process.
      if (!(await this.waitForExit(15_000)))
        throw new DisconnectedError(`Owned Chrome PID ${this.pid} did not exit`);
    }
    await this.display?.stop();
    await this.unlock();
    if (this.temporary) await removeTree(this.profile);
    else await rm(join(this.profile, 'DevToolsActivePort'), { force: true });
  }
}

/**
 * Rejects while a Chrome still serves the endpoint recorded in the profile's DevToolsActivePort.
 * Removes the file when nothing answers there: a Chrome killed before a clean shutdown (for
 * example together with an MCP server its host terminated) leaves it behind.
 */
async function removeStaleActivePort(profile: string): Promise<void> {
  const path = join(profile, 'DevToolsActivePort');
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  const parsed = parseActivePort(contents);
  if (!parsed) {
    await rm(path, { force: true });
    return;
  }
  const { port, path: browserPath } = parsed;
  const live = await fetch(`http://127.0.0.1:${Number(port)}/json/version`, {
    signal: AbortSignal.timeout(1000),
  })
    .then(
      async (response) =>
        (
          (await response.json()) as { webSocketDebuggerUrl?: string }
        ).webSocketDebuggerUrl?.endsWith(browserPath) === true,
    )
    // Nothing answering there, or something other than Chrome's DevTools endpoint.
    .catch(() => false);
  if (live)
    throw new ProfileInUseError(
      profile,
      `Chrome is serving this profile on port ${port}; use connect(), or close that Chrome first`,
    );
  await rm(path, { force: true });
}

/**
 * Windows Chrome holds lockfile with exclusive sharing. Node reports EBUSY for the sharing
 * violation. Mere existence (including an unlocked file left after a crash) is not ownership.
 * Do not classify EACCES/EPERM as an owner: they can be filesystem permissions.
 * Unix SingletonLock/SingletonSocket need separate platform-specific validation.
 */
async function checkNativeProfileLock(profile: string): Promise<void> {
  if (process.platform !== 'win32') return;
  let handle: FileHandle;
  try {
    handle = await open(join(profile, 'lockfile'), 'r+');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if ((error as NodeJS.ErrnoException).code === 'EBUSY')
      throw new ProfileInUseError(
        profile,
        'Chrome holds this profile lock; connect to its debugging endpoint, or close that Chrome first',
      );
    throw error;
  }
  await handle.close();
}

const LOCK = '.nodriver.lock';
/** Exists while a process checks whether the lock's owner has exited. */
const RECLAIM = `${LOCK}.reclaim`;
/** Tells this process from an earlier one with the same PID. */
const INSTANCE = String(performance.timeOrigin);
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
/**
 * Exclusive profile lock containing "pid\nhostname\nstart time". A lock left by a dead local
 * process (crash, kill -9) is replaced; locks held by live processes or other hosts are respected.
 */
export async function acquireProfileLock(profile: string): Promise<FileHandle> {
  const path = join(profile, LOCK);
  const create = async () => {
    const handle = await open(path, 'wx');
    try {
      await handle.writeFile(`${process.pid}\n${hostname()}\n${INSTANCE}\n`);
      return handle;
    } catch (e) {
      await handle.close();
      await rm(path, { force: true });
      throw e;
    }
  };
  try {
    return await create();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  // A contender that needed no recovery can still create the lock first.
  const claim = async () => {
    try {
      return await create();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      throw new ProfileInUseError(profile, 'Another process acquired the profile lock first');
    }
  };
  // Serialize stale-lock deletion. Checking a PID and then unlinking without this guard lets
  // two contenders both read the stale owner and one delete the other's newly acquired lock.
  const recoveryPath = join(profile, RECLAIM);
  let recovery: FileHandle;
  try {
    recovery = await open(recoveryPath, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw new NodriverError(
      `Profile lock recovery is in progress; if interrupted, remove ${recoveryPath} only after confirming the recorded owner has exited`,
    );
  }
  try {
    await recovery.writeFile(`${process.pid}\n${hostname()}\n`);
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return await claim();
    }
    const [pid, host, instance] = contents.split('\n');
    const owner = Number(pid);
    // This PID with another start time was an exited process whose PID this one reuses, as
    // happens to PID 1 when a container restarts.
    const live =
      !(owner === process.pid && host === hostname() && instance && instance !== INSTANCE) &&
      alive(owner);
    if (!Number.isSafeInteger(owner) || owner <= 0 || host !== hostname() || live) {
      const message = `Profile is locked by ${owner > 0 ? `PID ${owner} on ${host || 'an unknown host'}` : 'another process'}; remove ${path} only after confirming it has exited`;
      if (host === hostname() && Number.isSafeInteger(owner) && owner > 0 && live)
        throw new ProfileInUseError(profile, message);
      throw new NodriverError(message);
    }
    await rm(path, { force: true });
    return await claim();
  } finally {
    await recovery.close();
    await rm(recoveryPath, { force: true });
  }
}
