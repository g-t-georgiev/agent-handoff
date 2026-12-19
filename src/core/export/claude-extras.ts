// Extra Claude Code material a bundle can carry, so another machine or account
// can continue exactly where this one stopped:
//
//   raw/claude-code/<encoded dir>/<session>.jsonl      transcripts, every string redacted,
//                                                       so `claude --resume` can load them again
//   raw/claude-code/<encoded dir>/<session>/subagents/  their subagent transcripts
//   raw/claude-code/<encoded dir>/memory/               auto memory, with its original file names
//   config/project/...  CLAUDE.md, .mcp.json and .claude/ (settings.json, rules, skills, agents,
//                       commands) from the project folder
//   config/user/...     ~/.claude/CLAUDE.md and its rules, skills, agents and commands (opt-in)
//
// Layout of ~/.claude from https://code.claude.com/docs/en/claude-directory, Dec 2026.
// Never copied: CLAUDE.local.md, settings.local.json, .env files, anything that looks
// like a credential, files over 1 MB, binary files and symbolic links.

import fs from 'node:fs/promises';
import path from 'node:path';
import { redact } from '../redact.ts';

/** Largest file copied from a config folder. */
const MAX_FILE_BYTES = 1024 * 1024;

const NEVER_COPY = [
  /^CLAUDE\.local\.md$/i,
  /^settings\.local\.json$/i,
  /^\.env(\..*)?$/i,
  /credential/i,
  /secret/i,
  /\.(pem|key|p12|pfx)$/i,
  /^\.credentials\.json$/i,
];

/** Folders under `.claude/` (project) or `~/.claude/` (user) that hold shareable configuration. */
const CONFIG_DIRS = ['rules', 'skills', 'agents', 'commands'];

/** Keys whose values in a JSON config are replaced, whatever they look like. */
const SECRET_KEY = /(api[-_]?key|token|secret|password|passwd|authorization|auth|cookie|credential)/i;

/** Applies a redactor to every string in a JSON value, and blanks values of secret-looking keys. */
export function redactJsonValue(value: unknown, scrub: (s: string) => string, key?: string): unknown {
  if (typeof value === 'string') return key && SECRET_KEY.test(key) ? '[REDACTED:config]' : scrub(value);
  if (Array.isArray(value)) return value.map((v) => redactJsonValue(v, scrub));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJsonValue(v, scrub, k)]));
  }
  return value;
}

/**
 * Redacts a JSONL transcript line by line, keeping its structure so Claude Code
 * can still load it. Lines that are not JSON are dropped.
 */
export function redactJsonl(raw: string, scrub: (s: string) => string): string {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      // Transcript keys are Claude Code's own, so only string values are scrubbed, not key names.
      out.push(JSON.stringify(redactStrings(JSON.parse(line), scrub)));
    } catch {
      // A line being written while we read, or corrupt: leave it out.
    }
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

function redactStrings(value: unknown, scrub: (s: string) => string): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map((v) => redactStrings(v, scrub));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactStrings(v, scrub)]));
  }
  return value;
}

/** One file to carry: where it is now and its path inside the bundle section. */
export interface CarriedFile {
  source: string;
  rel: string;
}

const isSafeName = (name: string) => !NEVER_COPY.some((re) => re.test(name));

async function listTree(root: string, rel = ''): Promise<CarriedFile[]> {
  const files: CarriedFile[] = [];
  const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!isSafeName(entry.name) || entry.isSymbolicLink()) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listTree(root, child)));
    else if (entry.isFile()) files.push({ source: path.join(root, ...child.split('/')), rel: child });
  }
  return files;
}

async function isFile(file: string): Promise<boolean> {
  const stat = await fs.lstat(file).catch(() => undefined);
  return Boolean(stat?.isFile());
}

/** Shareable Claude Code configuration in a project folder. */
export async function projectConfigFiles(folder: string): Promise<CarriedFile[]> {
  const files: CarriedFile[] = [];
  for (const name of ['CLAUDE.md', '.mcp.json', '.claude/CLAUDE.md', '.claude/settings.json']) {
    const source = path.join(folder, ...name.split('/'));
    if (await isFile(source)) files.push({ source, rel: name });
  }
  for (const dir of CONFIG_DIRS) {
    for (const file of await listTree(path.join(folder, '.claude', dir))) {
      files.push({ source: file.source, rel: `.claude/${dir}/${file.rel}` });
    }
  }
  return files;
}

/** Shareable user-level Claude Code configuration (`~/.claude`). */
export async function userConfigFiles(claudeDir: string): Promise<CarriedFile[]> {
  const files: CarriedFile[] = [];
  const memory = path.join(claudeDir, 'CLAUDE.md');
  if (await isFile(memory)) files.push({ source: memory, rel: 'CLAUDE.md' });
  for (const dir of CONFIG_DIRS) {
    for (const file of await listTree(path.join(claudeDir, dir))) {
      files.push({ source: file.source, rel: `${dir}/${file.rel}` });
    }
  }
  return files;
}

/**
 * Reads a config file for a bundle: text only, at most 1 MB, redacted. JSON
 * files also lose the values of secret-looking keys. Undefined when skipped.
 */
export async function readConfigFile(file: string, scrub: (s: string) => string): Promise<string | undefined> {
  const stat = await fs.stat(file).catch(() => undefined);
  if (!stat || stat.size > MAX_FILE_BYTES) return undefined;
  const data = await fs.readFile(file);
  if (data.includes(0)) return undefined;
  const text = data.toString('utf8');
  if (file.toLowerCase().endsWith('.json')) {
    try {
      return `${JSON.stringify(redactJsonValue(JSON.parse(text), scrub), null, 2)}\n`;
    } catch {
      // Not valid JSON: treat it as text below.
    }
  }
  return scrub(text);
}

/** Claude Code's folder name for a project: every character other than a letter or digit becomes `-`. */
export const encodeClaudeProjectDir = (folder: string) => folder.replace(/[^A-Za-z0-9]/g, '-');

/** The same scrubber `exportBundle` uses, for callers outside it. */
export const defaultScrub = (text: string) => redact(text).text;
