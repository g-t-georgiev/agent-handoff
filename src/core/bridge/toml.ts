// Just enough TOML to find, read and cut `[mcp_servers.<name>]` tables out of
// Codex's `~/.codex/config.toml` without a TOML library, so every byte outside
// the touched table stays as the user wrote it. Covers the table form Codex
// documents (checked Dec 2026). Servers written as dotted keys or inline tables
// under a bare `[mcp_servers]` are not recognised and so are never changed.

const HEADER = /^\s*(\[\[?)\s*(.*?)\s*\]\]?\s*(?:#.*)?$/;
const SERVER_KEY = /^mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(\.|$)/;

/** What a line is: not a table header (`null`), a header of another table (`''`), or a server table. */
interface HeaderInfo {
  server: string;
  /** True for `[mcp_servers.<name>]` itself, false for its sub-tables such as `.env`. */
  main: boolean;
}

function headerOf(line: string): HeaderInfo | '' | null {
  const match = HEADER.exec(line);
  if (!match) return null;
  if (match[1] === '[[') return '';
  const key = SERVER_KEY.exec(match[2]!);
  if (!key) return '';
  return { server: key[1] ?? key[2] ?? key[3]!, main: key[4] === '' };
}

const splitLines = (text: string): string[] => text.split(/(?<=\n)/);

/** Server names in a Codex TOML file: every `[mcp_servers.<name>]` table, once each. */
export function tomlServerNames(text: string): string[] {
  const names = new Set<string>();
  for (const line of splitLines(text)) {
    const header = headerOf(line);
    if (header) names.add(header.server);
  }
  return [...names];
}

/** The tables of one server (main table and sub-tables), as the exact lines of the file. */
export function tomlServerBlock(text: string, name: string): string | undefined {
  const lines: string[] = [];
  let inServer = false;
  for (const line of splitLines(text)) {
    const header = headerOf(line);
    if (header !== null) inServer = header !== '' && header.server === name;
    if (inServer) lines.push(line);
  }
  return lines.length ? lines.join('') : undefined;
}

function parseTomlString(raw: string): string | undefined {
  if (raw.startsWith("'")) return raw.endsWith("'") ? raw.slice(1, -1) : undefined;
  try {
    // TOML basic strings use the same escapes as JSON for everything we write.
    const value: unknown = JSON.parse(raw);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** `command`, `args` and `url` of a server's main table, for comparing it with what we would write. */
export function tomlServerLaunch(
  text: string,
  name: string,
): { command?: string; args: string[]; url?: string } | undefined {
  const lines: string[] = [];
  let state: 'out' | 'main' | 'sub' = 'out';
  let found = false;
  for (const line of splitLines(text)) {
    const header = headerOf(line);
    if (header !== null) {
      state = header !== '' && header.server === name ? (header.main ? 'main' : 'sub') : 'out';
      if (state === 'main') found = true;
      continue;
    }
    if (state === 'main') lines.push(line);
  }
  if (!found) return undefined;
  const body = lines.join('');
  const value = (key: string) => {
    const match = new RegExp(`^\\s*${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')`, 'm').exec(body);
    return match ? parseTomlString(match[1]!) : undefined;
  };
  const argsText = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(body)?.[1] ?? '';
  const args = [...argsText.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'/g)].map((m) => parseTomlString(m[0]) ?? m[0]);
  const command = value('command');
  const url = value('url');
  return { ...(command !== undefined ? { command } : {}), args, ...(url !== undefined ? { url } : {}) };
}

/**
 * Removes one server's tables from a TOML file and, when `replacement` is given,
 * puts it where the old tables were. Returns undefined if the server is not there.
 * Comment lines right above the next table stay with that table.
 */
export function spliceTomlServer(text: string, name: string, replacement?: string): string | undefined {
  const out: string[] = [];
  let removed: string[] = [];
  let insertAt = -1;
  let inServer = false;
  for (const line of splitLines(text)) {
    const header = headerOf(line);
    if (header !== null) {
      const isServer = header !== '' && header.server === name;
      if (inServer && !isServer) {
        // Comments directly above this header describe it, not the removed table.
        let keep = removed.length;
        while (keep > 0 && removed[keep - 1]!.trimStart().startsWith('#')) keep--;
        out.push(...removed.slice(keep));
        removed = [];
      }
      inServer = isServer;
    }
    if (inServer) {
      if (insertAt < 0) insertAt = out.length;
      removed.push(line);
    } else {
      out.push(line);
    }
  }
  if (insertAt < 0) return undefined;

  const after = out.slice(insertAt).join('');
  let before = out.slice(0, insertAt).join('');
  if (replacement) {
    const block = replacement.endsWith('\n') ? replacement : `${replacement}\n`;
    return `${before}${block}${after.trim() ? `\n${after.replace(/^\s*\n/, '')}` : ''}`;
  }
  if (after.trim()) return `${before}${after}`;
  // The removed tables were last: drop the blank lines that separated them.
  const eol = /\r\n/.test(before) ? '\r\n' : '\n';
  return before.trim() ? `${before.replace(/\s*$/, '')}${eol}` : '';
}
