#!/usr/bin/env node
import type { RemoteHandoffOptions } from './handoff.ts';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createBrowserMcpServer, type BrowserMcpOptions } from './server.ts';
import { startBrowserMcpHttpServer } from './http.ts';
import { startBrowserMcpSocketServer } from './socket.ts';
import type { BrowserSessionManagerOptions } from './manager.ts';
import type { LaunchOptions } from '../browser/launcher.ts';
import { MCP_PROTOCOL_VERSION } from './protocol.ts';
import { PACKAGE } from '../version.ts';
import { serveCompatibleBrowserMcpStdio } from './compat.ts';
import { defaultMcpLaunchOptions, ENV_NAME_RE } from './auth.ts';
import { isProxyProtocol } from '../optional/proxy.ts';

interface Parsed {
  compatibility: boolean;
  browser: BrowserSessionManagerOptions;
  transport: 'stdio' | 'http' | 'socket';
  socketPath?: string;
  port: number;
  tokenEnv: string;
}
const LAUNCH_ONLY = [
  '--virtual-display',
  '--transport',
  '--browser-transport',
  '--headful',
  '--headless',
  '--executable',
  '--user-data-dir',
  '--user-agent',
  '--lang',
  '--window-size',
  '--preset',
  '--proxy',
];
const LIMITS: Record<string, keyof BrowserSessionManagerOptions> = {
  '--max-browsers': 'maxBrowsers',
  '--contexts-per-browser': 'contextsPerBrowser',
  '--max-leases': 'maxLeases',
  '--lease-idle-ms': 'leaseIdleMs',
  '--queue-limit': 'queueLimit',
  '--operation-timeout': 'operationTimeout',
};
const FLAGS = [
  '--remote-handoff',
  '--remote-handoff-link-in-result',
  '--virtual-display',
  '--headful',
  '--headless',
  '--read-only',
  '--expose-existing-tabs',
  '--allow-handoff',
  '--allow-network-body',
  '--allow-console-runtime',
  '--mcp-compat',
];

function parse(args: string[]): Parsed {
  const launch: LaunchOptions = defaultMcpLaunchOptions();
  const options: BrowserMcpOptions = { launch };
  const disabled: string[] = [];
  let compatibility = false;
  let endpoint: string | undefined;
  let transport: Parsed['transport'] = 'stdio',
    port = 3100,
    tokenEnv = 'NODRIVER_MCP_TOKEN';
  let socketPath: string | undefined;
  const limits: Partial<BrowserSessionManagerOptions> = {};
  for (let i = 0; i < args.length; i++) {
    const option = args[i]!;
    if (FLAGS.includes(option)) {
      if (option === '--mcp-compat') compatibility = true;
      else if (option === '--virtual-display') launch.virtualDisplay = true;
      else if (option === '--remote-handoff' || option === '--remote-handoff-link-in-result') {
        options.remoteHandoff = {
          ...(options.remoteHandoff as RemoteHandoffOptions | undefined),
          audit: (entry) => console.error(`[nodriver-mcp] handoff ${JSON.stringify(entry)}`),
          ...(option === '--remote-handoff' ? {} : { linkInResult: true }),
        };
      } else if (option === '--headful' || option === '--headless') {
        const headless = option === '--headless';
        if (launch.headless !== undefined && launch.headless !== headless)
          throw new TypeError('Choose --headful or --headless, not both');
        launch.headless = headless;
      } else if (option === '--read-only') options.readOnly = true;
      else if (option === '--expose-existing-tabs') options.exposeExistingTabs = true;
      else if (option === '--allow-network-body') options.allowNetworkBody = true;
      else if (option === '--allow-console-runtime') options.allowConsoleRuntime = true;
      else options.humanInteraction = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new TypeError(`Missing value for ${option}`);
    if (
      (option === '--transport' || option === '--browser-transport') &&
      ['pipe', 'websocket'].includes(value)
    )
      launch.transport = value as 'pipe' | 'websocket';
    else if (option === '--executable') launch.executablePath = value;
    else if (option === '--user-data-dir') launch.userDataDir = value;
    else if (option === '--user-agent') launch.userAgent = value;
    else if (option === '--lang') launch.lang = value;
    else if (option === '--window-size' && /^\d{1,5}[x,]\d{1,5}$/.test(value)) {
      const [width, height] = value.split(/[x,]/).map(Number) as [number, number];
      if (width < 1 || width > 16384 || height < 1 || height > 16384)
        throw new RangeError('Invalid windowSize');
      launch.windowSize = { width, height };
    } else if (option === '--preset' && ['agent', 'default'].includes(value))
      launch.preset = value as 'agent' | 'default';
    else if (
      option === '--proxy' &&
      URL.canParse(value) &&
      isProxyProtocol(new URL(value).protocol)
    )
      options.proxy = value;
    else if (option === '--input-policy' && ['instant', 'human'].includes(value))
      options.inputPolicy = { mode: value as 'instant' | 'human' };
    else if (option === '--toolset' && ['core', 'full'].includes(value))
      options.toolset = value as 'core' | 'full';
    else if (option === '--disable-tool')
      disabled.push(
        ...value
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean),
      );
    else if (option === '--upload-dir') options.uploadDir = value;
    else if (option === '--download-dir') options.downloadDir = value;
    else if (option === '--state-dir') options.stateDir = value;
    else if (option === '--state-key-env' && ENV_NAME_RE.test(value)) {
      const key = process.env[value];
      if (!key) throw new TypeError(`Set ${value} to the passphrase of the state directory`);
      options.stateKey = key;
    } else if (option === '--endpoint') endpoint = value;
    else if (option === '--mcp-transport' && ['stdio', 'http', 'socket'].includes(value))
      transport = value as Parsed['transport'];
    else if (option === '--socket-path') socketPath = value;
    else if (option === '--port' && /^\d+$/.test(value) && Number(value) <= 65535)
      port = Number(value);
    else if (option === '--token-env' && ENV_NAME_RE.test(value)) tokenEnv = value;
    else if (Object.hasOwn(LIMITS, option) && /^\d+$/.test(value))
      Object.assign(limits, { [LIMITS[option]!]: Number(value) });
    else throw new TypeError(`Unknown option or invalid value: ${option}`);
  }
  if (launch.virtualDisplay && launch.headless === true)
    throw new TypeError('--virtual-display requires headful mode; do not combine with --headless');
  if (disabled.length) options.disabledTools = disabled;
  if (endpoint) {
    if (args.some((v) => LAUNCH_ONLY.includes(v)))
      throw new TypeError('--endpoint cannot be combined with launch options');
    delete options.launch;
    options.connect = { endpoint };
  }
  if (args.includes('--port') && transport !== 'http')
    throw new TypeError('--port requires --mcp-transport http');
  if (args.includes('--socket-path') && transport !== 'socket')
    throw new TypeError('--socket-path requires --mcp-transport socket');
  if (options.remoteHandoff && transport !== 'http')
    throw new TypeError('--remote-handoff requires --mcp-transport http');
  if (compatibility && transport === 'socket')
    throw new TypeError('--mcp-compat supports standard stdio and HTTP transports');
  return {
    browser: { ...options, ...limits },
    compatibility,
    transport,
    socketPath,
    port,
    tokenEnv,
  };
}

const HELP = `nodriver-mcp ${PACKAGE.version} — MCP ${MCP_PROTOCOL_VERSION} browser server

MCP transport
  --mcp-compat                        enable 2025-era stdio or the HTTP /mcp/compat endpoint
  --mcp-transport stdio|http|socket   stdio (default) for client-launched use; http for a
                                      long-running loopback service; socket for local IPC
  --port N                            HTTP port (default 3100)
  --socket-path PATH                  socket path (default: per-user location)
  --token-env NAME                    env var holding a >=32 character token (http/socket)

Browser
  --headful | --headless              default headful
  --virtual-display                   run headful Chrome on its own Xvfb server (Linux)
  --browser-transport pipe|websocket  CDP transport (default pipe; --transport is an alias)
  --executable PATH                   Chrome/Chromium/Edge binary (default: auto-detect)
  --user-data-dir PATH                persistent profile (single browser, no per-lease contexts)
  --endpoint URL                      connect to a running browser instead of launching
  --expose-existing-tabs              with --endpoint, also expose tabs not opened by this server
  --proxy URL                         upstream proxy; credentials need per-lease contexts
  --user-agent UA | --lang LOCALE | --window-size WxH
  --preset agent|default              agent (default) suppresses first-run UI and throttling
                                      and sets --password-store=basic (see docs/mcp.md)

Tools
  --toolset core|full                 full (default) or core (omits environment/input_policy schemas)
  --input-policy instant|human        default per-tab input policy
  --read-only                         observation, navigation and tab lifecycle tools only
  --disable-tool NAME[,NAME]          repeatable
  --upload-dir DIR | --download-dir DIR | --state-dir DIR   enable file tools within DIR
  --state-key-env NAME                env var holding a passphrase that encrypts --state-dir files
  --remote-handoff                    let a user operate a tab from a loopback viewer page (http)
  --remote-handoff-link-in-result     also put its link in the tool result, visible to the model
  --allow-handoff                     allow browser_handoff without an explicit --headful
  --allow-network-body                allow browser_network action "body" (text/JSON, disabled in --read-only)
  --allow-console-runtime             allow browser_console includeRuntime:true (irreversible Runtime.enable, disabled in --read-only)

Limits
  --max-browsers N --contexts-per-browser N --max-leases N --lease-idle-ms N
  --queue-limit N --operation-timeout MS

HTTP clients may omit Browser-Lease-Id to use a per-token "default" lease, or send any lease
name (letters, digits, . _ -) to create one on first use. /mcp always requires MCP
${MCP_PROTOCOL_VERSION}. --mcp-compat adds MCP 2025-11-25/2025-06-18 on stdio or /mcp/compat. Logs go to stderr. Chrome starts lazily. No OS service
or autostart is installed.`;

async function main(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.error(HELP);
    return;
  }
  if (args.includes('--version') || args.includes('-v')) {
    console.log(PACKAGE.version);
    return;
  }
  const options = parse(args);
  const token = process.env[options.tokenEnv];
  if (options.transport !== 'stdio' && (!token || token.length < 32))
    throw new TypeError(
      `Set ${options.tokenEnv} to a local bearer secret of at least 32 characters`,
    );
  const onError = (error: Error) => console.error('[nodriver-mcp]', error.message);
  let handle: { close(): Promise<void> };
  if (options.transport === 'socket') {
    const server = await startBrowserMcpSocketServer({
      tokens: { [token!]: 'local-operator' },
      browser: options.browser,
      path: options.socketPath,
      onError,
    });
    console.error(
      `[nodriver-mcp] Local socket listening at ${server.path}; token is read from ${options.tokenEnv}`,
    );
    handle = server;
  } else if (options.transport === 'http') {
    const server = await startBrowserMcpHttpServer({
      tokens: { [token!]: 'local-operator' },
      browser: options.browser,
      port: options.port,
      compatibility: options.compatibility,
      onError,
    });
    console.error(
      `[nodriver-mcp] Local HTTP listening at ${server.url}/mcp; token is read from ${options.tokenEnv}`,
    );
    handle = server;
  } else if (options.compatibility)
    handle = serveCompatibleBrowserMcpStdio(options.browser, undefined, onError);
  else
    handle = serveStdio(() => createBrowserMcpServer(options.browser), {
      legacy: 'reject',
      maxSubscriptions: 4,
      onerror: onError,
    });
  const close = () => {
    void handle.close().catch((error: unknown) => {
      console.error('[nodriver-mcp]', error);
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

await main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
