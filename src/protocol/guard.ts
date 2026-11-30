import { CommandBlockedError } from '../errors.ts';
import type { ConnectionOptions } from './connection.ts';

/**
 * Default CDP commands blocked by `createCommandGuard()` to keep sessions free of main-world
 * instrumentation and runtime/debugger domain activation.
 */
export const READ_ONLY_BLOCKED_COMMANDS: readonly string[] = Object.freeze([
  'Runtime.enable',
  'Debugger.enable',
  'Page.addScriptToEvaluateOnNewDocument',
]);

export interface CommandGuardOptions {
  /**
   * Exact CDP method names or wildcard patterns (`'Runtime.*'`, `'*.enable'`, `'*'`) rejected
   * before wire send. Defaults to `READ_ONLY_BLOCKED_COMMANDS`.
   */
  blocked?: readonly string[];
  /** Additional methods or wildcard patterns appended on top of `blocked`. */
  extraBlocked?: readonly string[];
  /** Methods or wildcard patterns explicitly exempted from `blocked` / `extraBlocked`. */
  allow?: readonly string[];
  /**
   * Optional synchronous hook invoked before throwing `CommandBlockedError`. If it throws, that
   * error propagates instead of `CommandBlockedError`.
   */
  onBlocked?: (method: string, params: unknown, sessionId?: string) => void;
}

interface CompiledMatcher {
  readonly any: boolean;
  readonly exact: ReadonlySet<string>;
  readonly prefixes: readonly string[];
  readonly suffixes: readonly string[];
}

function compilePatterns(patterns: readonly string[], label: string): CompiledMatcher {
  if (!Array.isArray(patterns)) throw new TypeError(`${label} must be an array of strings`);
  let any = false;
  const exact = new Set<string>();
  const prefixes = new Set<string>();
  const suffixes = new Set<string>();
  for (const raw of patterns) {
    if (typeof raw !== 'string' || !raw.trim() || raw !== raw.trim())
      throw new TypeError(`${label} entries must be non-empty trimmed strings`);
    if (raw === '*') {
      any = true;
    } else if (!raw.includes('*')) {
      exact.add(raw);
    } else if (raw.endsWith('.*') && raw.indexOf('*') === raw.length - 1 && raw.length > 2) {
      prefixes.add(raw.slice(0, -1));
    } else if (raw.startsWith('*.') && raw.lastIndexOf('*') === 0 && raw.length > 2) {
      suffixes.add(raw.slice(1));
    } else {
      throw new TypeError(
        `Invalid ${label} pattern "${raw}": use an exact method, "Domain.*", "*.method" or "*"`,
      );
    }
  }
  return { any, exact, prefixes: [...prefixes], suffixes: [...suffixes] };
}

function matches(matcher: CompiledMatcher, method: string): boolean {
  if (matcher.any) return true;
  if (matcher.exact.has(method)) return true;
  for (const prefix of matcher.prefixes) if (method.startsWith(prefix)) return true;
  for (const suffix of matcher.suffixes) if (method.endsWith(suffix)) return true;
  return false;
}

/**
 * Creates a synchronous `ConnectionOptions.beforeSend` guard that rejects policy-blocked CDP
 * commands pre-wire with `CommandBlockedError` (zero wire debt, zero observer noise).
 *
 * With no arguments, blocks `READ_ONLY_BLOCKED_COMMANDS` (`Runtime.enable`, `Debugger.enable`,
 * `Page.addScriptToEvaluateOnNewDocument`).
 */
export function createCommandGuard(
  options: CommandGuardOptions = {},
): NonNullable<ConnectionOptions['beforeSend']> {
  if (options.onBlocked !== undefined && typeof options.onBlocked !== 'function')
    throw new TypeError('onBlocked must be a function');
  const blockedList = [
    ...(options.blocked ?? READ_ONLY_BLOCKED_COMMANDS),
    ...(options.extraBlocked ?? []),
  ];
  const blocked = compilePatterns(blockedList, 'blocked');
  const allowed = options.allow ? compilePatterns(options.allow, 'allow') : undefined;
  const onBlocked = options.onBlocked;
  return (method: string, params: unknown, sessionId?: string) => {
    if (!matches(blocked, method)) return;
    if (allowed && matches(allowed, method)) return;
    onBlocked?.(method, params, sessionId);
    throw new CommandBlockedError(method, sessionId);
  };
}

/**
 * Composes multiple `ConnectionOptions.beforeSend` callbacks left-to-right so policy guards such
 * as `createCommandGuard()` can be combined with application logging or custom guards.
 */
export function composeBeforeSend(
  ...guards: ReadonlyArray<ConnectionOptions['beforeSend'] | undefined>
): NonNullable<ConnectionOptions['beforeSend']> {
  const active: Array<NonNullable<ConnectionOptions['beforeSend']>> = [];
  for (const guard of guards) {
    if (guard === undefined) continue;
    if (typeof guard !== 'function') throw new TypeError('beforeSend guard must be a function');
    active.push(guard);
  }
  return (method: string, params: unknown, sessionId?: string) => {
    for (const guard of active) guard(method, params, sessionId);
  };
}
