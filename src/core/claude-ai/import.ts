// Imports a claude.ai data export (Settings → Privacy → Export data, emailed
// as one or more zip files) into agent-handoff's own data folder:
//
//   ~/.agent-handoff/claude-ai/<export date>/part-<n>/<path in zip>
//
// Only JSON files are kept. Each zip is a part, so files with the same name in
// a split export do not overwrite each other. The newest snapshot is the one the
// `claude-ai` adapter reads; an export is a full copy of the account, so older
// snapshots are only kept for reference.
//
// The zip is untrusted input. Every entry name is checked for path traversal,
// and entry count and sizes are capped before anything is inflated.
//
// fflate is used to read zips: no dependencies of its own, runs under Node and
// Bun alike (src/core must), and its `filter` callback sees each entry's
// declared size before it is inflated. Node's zlib inflates but cannot read the
// zip container.

import {
  groupConversations,
  isGeminiActivityHtml,
  isGeminiActivityJson,
  parseActivityHtml,
  parseActivityJson,
  type GeminiEntry,
} from '../gemini-web/takeout.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, type UnzipFileInfo } from 'fflate';
import type { Environment } from '../env.ts';

/** Limits for one import. Exports are mostly JSON text, so these leave plenty of room. */
export const IMPORT_LIMITS = {
  maxEntries: 20_000,
  maxEntryBytes: 1024 * 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
  /** Zips inside the zip (some exports split data into `conversations-000.zip` and so on). */
  maxNesting: 1,
};

/** Thrown when an upload is not a usable claude.ai export. */
export class InvalidExportError extends Error {}

/** One zip to import: its bytes and a name for messages. */
export interface ExportPart {
  name: string;
  data: Uint8Array;
}

/** Result of {@link importClaudeExport}. */
export interface ImportResult {
  /** The app the export came from. */
  source: ExportSource;
  /** Folder the snapshot was written to. */
  dir: string;
  /** Date of the newest item in the export, which names the snapshot. */
  exportDate: string;
  conversations: number;
  projects: number;
  files: string[];
  /** Entries left out: not JSON, or nested too deep. */
  skipped: string[];
}

/** Root of imported claude.ai exports. */
export const claudeAiDir = (env: Environment) => path.join(env.dataDir, 'claude-ai');
/** Where imported ChatGPT exports are kept: `~/.agent-handoff/chatgpt/<date>/`. */
export const chatGptDir = (env: Environment) => path.join(env.dataDir, 'chatgpt');
/** Where imported Google Takeout exports of the Gemini app are kept: `~/.agent-handoff/gemini-web/<date>/`. */
export const geminiWebDir = (env: Environment) => path.join(env.dataDir, 'gemini-web');

/** Files of a Takeout's Gemini folders ("My Activity/Gemini Apps", "Gemini"): localized names still say Gemini. */
export const inGeminiFolder = (relPath: string) =>
  relPath
    .split('/')
    .slice(0, -1)
    .some((d) => /gemini/i.test(d));

/** Which app an export zip came from. ChatGPT conversations hold a `mapping` tree; claude.ai ones `chat_messages`. */
export type ExportSource = 'claude-ai' | 'chatgpt' | 'gemini-web';

/**
 * Checks an entry name and returns it as a safe relative path, or undefined if
 * it could escape the target folder (absolute paths, drive letters, `..`).
 */
export function safeEntryPath(name: string): string | undefined {
  const unified = name.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified) || unified.includes('\0')) return undefined;
  const segments = unified.split('/').filter((s) => s && s !== '.');
  if (segments.length === 0 || segments.some((s) => s === '..')) return undefined;
  return segments.join('/');
}

interface Budget {
  entries: number;
  bytes: number;
}

function unzipChecked(part: ExportPart, budget: Budget): Record<string, Uint8Array> {
  const check = (file: UnzipFileInfo): boolean => {
    budget.entries++;
    if (budget.entries > IMPORT_LIMITS.maxEntries) {
      throw new InvalidExportError(`${part.name} has more than ${IMPORT_LIMITS.maxEntries} entries.`);
    }
    if (file.originalSize > IMPORT_LIMITS.maxEntryBytes) {
      throw new InvalidExportError(`${part.name}: ${file.name} is too large to import.`);
    }
    // JSON and zips; from a Takeout's Gemini folders also the HTML activity file and attached files.
    const wanted = /\.(json|zip)$/i.test(file.name) || inGeminiFolder(file.name.replace(/\\/g, '/'));
    if (wanted) {
      budget.bytes += file.originalSize;
      if (budget.bytes > IMPORT_LIMITS.maxTotalBytes) {
        throw new InvalidExportError('The export is larger than agent-handoff will unpack.');
      }
    }
    return wanted;
  };
  try {
    return unzipSync(part.data, { filter: check });
  } catch (error) {
    if (error instanceof InvalidExportError) throw error;
    throw new InvalidExportError(`${part.name} is not a readable zip file: ${(error as Error).message}`);
  }
}

function newestDate(values: unknown[]): string | undefined {
  let newest: string | undefined;
  for (const item of values) {
    if (!item || typeof item !== 'object') continue;
    for (const key of ['updated_at', 'created_at', 'update_time', 'create_time']) {
      let value = (item as Record<string, unknown>)[key];
      // ChatGPT exports use Unix seconds.
      if (typeof value === 'number' && Number.isFinite(value)) value = new Date(value * 1000).toISOString();
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) && (!newest || value > newest)) newest = value;
    }
  }
  return newest?.slice(0, 10);
}

/** The array a conversations or projects file holds, whatever wrapper it uses. */
export function itemsOf(value: unknown, key: string): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const inner = (value as Record<string, unknown>)[key];
    if (Array.isArray(inner)) return inner;
    if ('uuid' in value) return [value];
  }
  return [];
}

/** Which kind of export file a path is, by name. Checked against public parsers of the export, Dec 2026. */
export function exportFileKind(relPath: string): 'conversations' | 'projects' | 'memories' | 'other' {
  const name = relPath.split('/').at(-1)!.toLowerCase();
  const dir = relPath.split('/').at(-2)?.toLowerCase();
  if (/^conversations.*\.json$/.test(name)) return 'conversations';
  if (/^projects.*\.json$/.test(name) || dir === 'projects') return 'projects';
  if (/^memories.*\.json$/.test(name) || dir === 'memories') return 'memories';
  return 'other';
}

/**
 * Validates one or more export zips and copies their JSON files into a new
 * snapshot under `~/.agent-handoff/claude-ai/`. Writes nothing unless the
 * whole export is valid.
 */
export async function importClaudeExport(
  env: Environment,
  parts: ExportPart[],
  now = new Date(),
): Promise<ImportResult> {
  if (parts.length === 0) throw new InvalidExportError('Choose at least one export zip.');
  const budget: Budget = { entries: 0, bytes: 0 };
  const files = new Map<string, Uint8Array>();
  const skipped: string[] = [];
  let conversations = 0;
  let projects = 0;
  // Set inside take(); typed wide so the check below is not narrowed away.
  let exportSource = 'claude-ai' as ExportSource;
  const dated: unknown[] = [];
  const geminiEntries: GeminiEntry[] = [];
  const geminiFiles = new Set<string>();

  const take = (prefix: string, entries: Record<string, Uint8Array>, depth: number, source: string) => {
    for (const [name, data] of Object.entries(entries)) {
      const rel = safeEntryPath(name);
      if (!rel) throw new InvalidExportError(`${source} contains an unsafe path: ${name}`);
      if (/\.zip$/i.test(rel)) {
        if (depth >= IMPORT_LIMITS.maxNesting) {
          skipped.push(`${prefix}${rel}`);
          continue;
        }
        const inner = unzipChecked({ name: `${source}/${rel}`, data }, budget);
        take(`${prefix}${rel.replace(/\.zip$/i, '')}/`, inner, depth + 1, `${source}/${rel}`);
        continue;
      }
      const kind = exportFileKind(rel);
      if (/\.html?$/i.test(rel) && isGeminiActivityHtml(new TextDecoder().decode(data))) {
        geminiEntries.push(...parseActivityHtml(new TextDecoder().decode(data)));
        geminiFiles.add(`${prefix}${rel}`);
      } else if (kind === 'other' && /\.json$/i.test(rel)) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(data)) as unknown;
          if (isGeminiActivityJson(parsed)) {
            geminiEntries.push(...parseActivityJson(parsed));
            geminiFiles.add(`${prefix}${rel}`);
          }
        } catch {
          // Not JSON: kept as it is, like any other file.
        }
      }
      if (kind === 'conversations' || kind === 'projects') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder().decode(data));
        } catch {
          throw new InvalidExportError(`${source}: ${rel} is not valid JSON.`);
        }
        const items = itemsOf(parsed, kind);
        if (kind === 'conversations') {
          conversations += items.length;
          if (items.some((item) => item && typeof item === 'object' && 'mapping' in item)) exportSource = 'chatgpt';
        } else {
          projects += items.length;
        }
        dated.push(...items);
      }
      files.set(`${prefix}${rel}`, data);
    }
  };

  parts.forEach((part, index) => take(`part-${index + 1}/`, unzipChecked(part, budget), 0, part.name));
  if (geminiEntries.length && conversations === 0 && projects === 0) {
    // A Google Takeout: keep the Gemini folders and the activity files, nothing of other products.
    exportSource = 'gemini-web';
    for (const rel of files.keys()) {
      if (!geminiFiles.has(rel) && !inGeminiFolder(rel)) files.delete(rel);
    }
    conversations = groupConversations(geminiEntries).length;
    dated.push(...geminiEntries.map((e) => ({ created_at: e.time })));
  }
  if (conversations === 0 && projects === 0 && ![...files.keys()].some((f) => exportFileKind(f) !== 'other')) {
    throw new InvalidExportError(
      'No conversations.json, projects or Gemini activity were found. Use the zip from claude.ai (Settings → Privacy → Export data), ChatGPT (Settings → Data controls → Export data) or Google Takeout (My Activity with Gemini Apps).',
    );
  }

  const exportDate = newestDate(dated) ?? now.toISOString().slice(0, 10);
  const root =
    exportSource === 'chatgpt' ? chatGptDir(env) : exportSource === 'gemini-web' ? geminiWebDir(env) : claudeAiDir(env);
  const dir = path.join(root, exportDate);
  // Write next to the target first, so a failed import never leaves half a snapshot.
  const staging = path.join(root, `.import-${now.getTime()}`);
  try {
    for (const [rel, data] of files) {
      const target = path.join(staging, ...rel.split('/'));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, data);
    }
    // Importing the same export again replaces the snapshot; it is a copy of the zip, which the user still has.
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rename(staging, dir);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }

  return { source: exportSource, dir, exportDate, conversations, projects, files: [...files.keys()].sort(), skipped };
}
