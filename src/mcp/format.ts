import type { ConsoleEntry, ElementDescription, NetworkEntry } from './session.ts';

const quote = (text: string) => JSON.stringify(text);

/** Compact model-friendly text rendering for `browser_find` results. */
export function renderFindElements(
  tabId: string,
  elements: readonly Partial<ElementDescription>[],
): string {
  if (!elements.length) return `Found 0 elements in tab ${tabId}.`;
  const lines = [
    `Found ${elements.length} element${elements.length === 1 ? '' : 's'} in tab ${tabId}:`,
  ];
  for (const el of elements) {
    if (!el.ref) {
      lines.push(`- ${JSON.stringify(el)}`);
      continue;
    }
    const frame = el.frameId ? ` (${el.frameId})` : '';
    const role = el.role || el.tag || 'element';
    const name = el.name ? ` ${quote(el.name)}` : '';
    const tag = el.tag && el.tag !== el.role ? ` <${el.tag}>` : '';
    const flags: string[] = [];
    if (el.visible === false) flags.push('hidden');
    if (el.enabled === false) flags.push('disabled');
    if (el.visible !== false && el.inViewport === false) flags.push('offscreen');
    const flagText = flags.length ? ` [${flags.join(', ')}]` : '';
    const excerpt = el.text && el.text !== el.name ? ` — ${quote(el.text.slice(0, 100))}` : '';
    lines.push(`- [${el.ref}]${frame} ${role}${name}${tag}${flagText}${excerpt}`);
  }
  return lines.join('\n');
}

/** Compact model-friendly text rendering for `browser_network({ action: 'read' })`. */
export function renderNetworkEntries(data: {
  capturing: boolean;
  total: number;
  entries: readonly NetworkEntry[];
}): string {
  const { entries, total } = data;
  if (!entries.length) return `Network (0/${total} matching entries).`;
  const lines = [`Network (${entries.length} of ${total} matching entries):`];
  for (const entry of entries) {
    const id = entry.requestId ? `[${entry.requestId}] ` : '';
    const method = entry.method ? `${entry.method} ` : '';
    const outcome = entry.failed
      ? `FAILED(${entry.errorText ?? 'error'}${entry.canceled ? ', canceled' : ''})`
      : String(entry.status);
    const cache = entry.fromCache ? ' (cached)' : '';
    const mime = entry.mimeType ? ` ${entry.mimeType}` : '';
    lines.push(`- ${id}${method}${outcome} ${entry.type}${mime}${cache} ${entry.url}`);
  }
  return lines.join('\n');
}

/** Compact model-friendly text rendering for `browser_console({ action: 'read' })`. */
export function renderConsoleEntries(data: {
  capturing: boolean;
  runtimeEnabled: boolean;
  total: number;
  entries: readonly ConsoleEntry[];
}): string {
  const { entries, total, runtimeEnabled } = data;
  const rt = runtimeEnabled ? 'runtime=on' : 'runtime=off';
  if (!entries.length) return `Console (0/${total} matching entries, ${rt}).`;
  const lines = [`Console (${entries.length} of ${total} matching entries, ${rt}):`];
  for (const entry of entries) {
    const src = entry.origin && entry.origin !== entry.level ? `/${entry.origin}` : '';
    const loc = entry.url
      ? ` (${entry.url}${entry.lineNumber !== undefined ? `:${entry.lineNumber}` : ''})`
      : '';
    lines.push(`- [${entry.level}${src}] ${entry.text}${loc}`);
  }
  return lines.join('\n');
}
