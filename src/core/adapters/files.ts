// File helpers shared by the session adapters. They never throw on a missing
// or unreadable path: a store that is absent simply has no sessions.

import fs from 'node:fs/promises';

export async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function listDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

export async function listFiles(dir: string, ext: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && e.name.endsWith(ext)).map((e) => e.name);
  } catch {
    return [];
  }
}

export async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Parses JSONL, skipping lines that are not JSON objects (a session being written can end mid-line). */
export function parseJsonLines<T extends object>(raw: string): T[] {
  const records: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) records.push(value as T);
    } catch {
      // Ignore partial or corrupt lines.
    }
  }
  return records;
}

/** Normalises a folder path so the same project groups together whatever its slashes or drive-letter case. */
export function normalizeProjectPath(projectPath: string): string {
  const unified = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(unified) ? unified[0]!.toLowerCase() + unified.slice(1) : unified;
}

const TITLE_MAX = 80;

/**
 * The words of a prompt that arrived wrapped in markup, such as a Remote Control
 * `<wake ...><message ...>text</message></wake>` envelope: the innermost
 * `<message>` text, else the text with the tags taken out.
 */
export function unwrapPrompt(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('<')) return text;
  const messages = [...trimmed.matchAll(/<message\b[^>]*>([\s\S]*?)<\/message>/g)];
  const inner = messages.at(-1)?.[1] ?? trimmed;
  const plain = inner
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
  return plain.trim() ? plain : text;
}

/** One line of text, cut to a title's length. */
export function titleFrom(text: string): string {
  const oneLine = unwrapPrompt(text).replace(/\s+/g, ' ').trim();
  return oneLine.length > TITLE_MAX ? `${oneLine.slice(0, TITLE_MAX - 1)}…` : oneLine;
}

/** First and last of a set of ISO timestamps. */
export function timeRange(timestamps: Array<string | undefined>): { startedAt?: string; updatedAt?: string } {
  const sorted = timestamps.filter((t): t is string => Boolean(t)).sort();
  return { startedAt: sorted[0], updatedAt: sorted.at(-1) };
}
