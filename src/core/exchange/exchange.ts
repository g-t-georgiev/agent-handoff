// The exchange: a mailbox and file drop that agents share, kept in its own
// folder (`~/.agent-handoff/exchange/<channel>/`). It is what remote agents
// (claude.ai, ChatGPT and the Gemini app over `mcp serve --http`) can reach:
// they post instructions and replies and put or get files here, and never see
// anything else on this computer. Local files enter the exchange only when the
// user publishes them with `agent-handoff share`.
//
//   <channel>/messages.jsonl   one JSON object per line: messages and acks
//   <channel>/tasks.jsonl      the task board (core/exchange/tasks.ts)
//   <channel>/files/<name>     files put into the channel: version 1 of a name
//   <channel>/files/<stem>@v<n><ext>   later versions of the same name
//   <channel>/files.jsonl      who put each version there
//
// Every write stays inside the exchange folder: channel and file names are
// checked against strict patterns, paths are resolved and compared, files are
// created exclusively (never overwritten, never through a link), and sizes,
// counts and types are capped. Text going out is redacted. Writes to a channel
// hold a lock file, so the CLI, the local MCP server and `mcp serve --http`
// (separate processes) never interleave.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { redact } from '../redact.ts';

export const EXCHANGE_LIMITS = {
  messageChars: 64 * 1024,
  fileBytes: 25 * 1024 * 1024,
  channelBytes: 500 * 1024 * 1024,
  filesPerChannel: 1000,
  messagesPerRead: 200,
  channels: 100,
};

/** File types the exchange takes. Text types are redacted when read. */
export const TEXT_TYPES: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.jsonl': 'application/jsonl',
  '.csv': 'text/csv',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
};
export const BINARY_TYPES: Record<string, string> = {
  '.zip': 'application/zip',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.fbx': 'application/octet-stream',
  '.obj': 'model/obj',
  '.stl': 'model/stl',
  '.usdz': 'model/vnd.usdz+zip',
};

/** Thrown for anything the exchange refuses; the message says why. */
export class ExchangeError extends Error {}

export interface ExchangeMessage {
  id: number;
  time: string;
  from: string;
  text: string;
  replyTo?: number;
  /** The agent it is addressed to; the local runner wakes that agent. */
  to?: string;
  /**
   * Posted over the live link by a remote agent. The runner gives such work write access only
   * when it is verified and the sender's identity is trusted (peer or owner).
   */
  remote?: true;
  /** The sender proved an identity (its key, or a connector bound to it). */
  verified?: true;
  /** The task a message by the board itself is about. Agents cannot set it. */
  task?: number;
  /** Who acknowledged it. */
  ackedBy?: string[];
}

export interface ExchangeFile {
  /** The file's name; every version shares it. */
  name: string;
  bytes: number;
  type: string;
  time: string;
  /** Version of this content: 1 for the first put of a name, then 2, 3, ... */
  version: number;
  /** How many versions the name has (in listings). */
  versions?: number;
  /** Who put this version there; unknown for files from before this was kept. */
  by?: string;
  /** Put over the live link by a remote agent. */
  remote?: true;
  /** That agent proved an identity. */
  verified?: true;
}

/** Who puts a file into a channel. */
export interface FileAuthor {
  name: string;
  remote?: boolean;
  verified?: boolean;
}

/** Options of {@link Exchange.post}. */
export interface PostOptions {
  /** Id of the message this answers. */
  replyTo?: number;
  /** Agent the message is addressed to. */
  to?: string;
  /** Set by `mcp serve --http`: the sender is a remote agent. */
  remote?: boolean;
  /** Set by `mcp serve --http`: the sender proved an identity. */
  verified?: boolean;
  /** For the board's own messages: the task it is about. */
  task?: number;
}

interface MessageLine {
  kind: 'message';
  id: number;
  time: string;
  from: string;
  text: string;
  replyTo?: number;
  to?: string;
  remote?: true;
  verified?: true;
  task?: number;
}
interface AckLine {
  /** unack: an agent that took the message as work gave it back. */
  kind: 'ack' | 'unack';
  id: number;
  by: string;
  time: string;
}

/** Who has acknowledged each message, lowercase name to name. */
function ackers(lines: Array<MessageLine | AckLine>): Map<number, Map<string, string>> {
  const out = new Map<number, Map<string, string>>();
  for (const l of lines) {
    if (l.kind === 'message') continue;
    const by = out.get(l.id) ?? new Map<string, string>();
    if (l.kind === 'ack') by.set(l.by.toLowerCase(), l.by);
    else by.delete(l.by.toLowerCase());
    out.set(l.id, by);
  }
  return out;
}

export const exchangeDir = (env: Environment) => path.join(env.dataDir, 'exchange');

const CHANNEL = /^[a-z0-9][a-z0-9-]{0,39}$/;

const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;

/** Checks an agent name used to address messages and tasks: letters, digits, spaces, dots, dashes, underscores. */
export function checkAgentName(name: string): string {
  const trimmed = name.trim();
  if (!AGENT_NAME.test(trimmed)) {
    throw new ExchangeError('An agent name is 1 to 60 letters, digits, spaces, dots, dashes or underscores.');
  }
  return trimmed;
}

/** Splits a stored file name into the name it was put as and its version. */
function parseStored(stored: string): { name: string; version: number } {
  const match = /^(.+)@v(\d+)(\.[A-Za-z0-9]+)$/.exec(stored);
  if (!match) return { name: stored, version: 1 };
  return { name: `${match[1]}${match[3]}`, version: Number(match[2]) };
}

/** The stored file name of a version. */
function storedName(name: string, version: number): string {
  if (version === 1) return name;
  const ext = path.extname(name);
  return `${name.slice(0, -ext.length)}@v${version}${ext}`;
}

/** Checks a channel name: lowercase letters, digits and dashes, up to 40 characters. */
export function checkChannel(channel: string): string {
  const name = channel.trim().toLowerCase();
  if (!CHANNEL.test(name)) {
    throw new ExchangeError(
      'A channel name is 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit.',
    );
  }
  return name;
}

/**
 * Turns a file name into a safe one: the last path segment only, letters,
 * digits, dots, dashes and underscores, no leading dot, an allowed extension.
 */
export function safeFileName(name: string): string {
  const base = name.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/-+/g, '-')
    .slice(-100);
  const ext = path.extname(cleaned).toLowerCase();
  if (!cleaned || cleaned === ext) throw new ExchangeError(`Not a usable file name: ${name}`);
  if (!(ext in TEXT_TYPES) && !(ext in BINARY_TYPES)) {
    throw new ExchangeError(
      `${ext || 'Files without an extension'} cannot go into the exchange. Allowed: ${[...Object.keys(TEXT_TYPES), ...Object.keys(BINARY_TYPES)].join(' ')}`,
    );
  }
  return cleaned;
}

export const isTextFile = (name: string) => path.extname(name).toLowerCase() in TEXT_TYPES;
const typeOf = (name: string) => {
  const ext = path.extname(name).toLowerCase();
  return TEXT_TYPES[ext] ?? BINARY_TYPES[ext] ?? 'application/octet-stream';
};

/** Resolves a path inside the exchange and proves it stays there. */
function inside(root: string, ...parts: string[]): string {
  const target = path.resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + path.sep)) throw new ExchangeError('Path leaves the exchange.');
  return target;
}

/** Refuses links anywhere between the exchange root and the target. */
async function noLinks(root: string, target: string): Promise<void> {
  let current = target;
  while (current.startsWith(root) && current !== path.dirname(root)) {
    const info = await fs.lstat(current).catch(() => undefined);
    if (info?.isSymbolicLink()) throw new ExchangeError('The exchange folder contains a link; refusing to follow it.');
    if (current === root) break;
    current = path.dirname(current);
  }
}

/** A lock file older than this belongs to a process that died; it is taken over. */
const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

/**
 * Holds `.<channel>.lock` in the exchange folder while `run` runs, so separate processes (the CLI, the
 * local MCP server, `mcp serve --http`, the runner) take turns. Created with
 * 'wx', so only one process can hold it.
 */
async function fileLocked<T>(dir: string, run: () => Promise<T>): Promise<T> {
  // Beside the channel, not in it: creating the channel folder here would skip the channel limit.
  await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
  const lock = path.join(path.dirname(dir), `.${path.basename(dir)}.lock`);
  const started = Date.now();
  for (;;) {
    try {
      const handle = await fs.open(lock, 'wx', 0o600);
      await handle.close();
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows answers EPERM for a moment while the last holder's lock is being removed.
      if (code === 'EPERM' && Date.now() - started < 1000) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        continue;
      }
      if (code !== 'EEXIST') throw error;
      const info = await fs.lstat(lock).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > STALE_LOCK_MS) {
        await fs.rm(lock, { force: true });
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) throw new ExchangeError('The channel is busy; try again.');
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 30));
    }
  }
  try {
    return await run();
  } finally {
    await fs.rm(lock, { force: true });
  }
}

/**
 * Serialises writes per channel: in this process by a promise chain, across processes by a lock file.
 * Also used for other small state files that several processes change (pending sign-ins).
 */
const locks = new Map<string, Promise<unknown>>();
export function locked<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(dir) ?? Promise.resolve();
  const guarded = () => fileLocked(dir, run);
  const next = previous.then(guarded, guarded);
  locks.set(
    dir,
    next.catch(() => {}),
  );
  return next;
}

export class Exchange {
  readonly root: string;
  /** agent-handoff's data folder: the audit trail and hub policy live there. */
  readonly dataDir: string;
  constructor(env: Environment, root = exchangeDir(env)) {
    this.root = path.resolve(root);
    this.dataDir = env.dataDir;
  }

  /** The folder of a channel (checked; it may not exist yet). */
  channelDir(channel: string) {
    return inside(this.root, checkChannel(channel));
  }

  /** Runs `run` holding the channel's write lock. For the task board and other writers in core. */
  withLock<T>(channel: string, run: () => Promise<T>): Promise<T> {
    return locked(this.channelDir(channel), run);
  }

  /** Creates the channel if needed and returns its folder. */
  async ensureChannel(channel: string): Promise<string> {
    const dir = this.channelDir(channel);
    const existing = await fs.stat(dir).catch(() => undefined);
    if (!existing) {
      const count = (await this.channels()).length;
      if (count >= EXCHANGE_LIMITS.channels) throw new ExchangeError('Too many channels.');
    }
    await fs.mkdir(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
    await noLinks(this.root, path.join(dir, 'files'));
    return dir;
  }

  async channels(): Promise<Array<{ channel: string; messages: number; files: number }>> {
    const names = await fs.readdir(this.root).catch(() => [] as string[]);
    const out: Array<{ channel: string; messages: number; files: number }> = [];
    for (const name of names.sort()) {
      if (!CHANNEL.test(name)) continue;
      const lines = await this.lines(name);
      const files = await this.files(name);
      out.push({ channel: name, messages: lines.filter((l) => l.kind === 'message').length, files: files.length });
    }
    return out;
  }

  private async lines(channel: string): Promise<Array<MessageLine | AckLine>> {
    const file = path.join(this.channelDir(channel), 'messages.jsonl');
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    const out: Array<MessageLine | AckLine> = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as MessageLine | AckLine);
      } catch {
        // Skip a damaged line rather than lose the channel.
      }
    }
    return out;
  }

  private async append(channel: string, line: MessageLine | AckLine): Promise<void> {
    const dir = await this.ensureChannel(channel);
    const file = path.join(dir, 'messages.jsonl');
    await noLinks(this.root, file);
    await fs.appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  }

  /** Posts a message; `to` addresses it to one agent. */
  post(channel: string, from: string, text: string, options: PostOptions = {}): Promise<ExchangeMessage> {
    return locked(this.channelDir(channel), () => this.postNow(channel, from, text, options));
  }

  private async postNow(channel: string, from: string, text: string, options: PostOptions): Promise<ExchangeMessage> {
    const { replyTo } = options;
    const to = options.to === undefined ? undefined : checkAgentName(options.to);
    if (!text.trim()) throw new ExchangeError('The message is empty.');
    if (text.length > EXCHANGE_LIMITS.messageChars) {
      throw new ExchangeError(
        `Messages are limited to ${EXCHANGE_LIMITS.messageChars} characters; put longer text in a file.`,
      );
    }
    const lines = await this.lines(channel);
    const id = lines.reduce((max, l) => (l.kind === 'message' ? Math.max(max, l.id) : max), 0) + 1;
    if (replyTo !== undefined && !lines.some((l) => l.kind === 'message' && l.id === replyTo)) {
      throw new ExchangeError(`No message ${replyTo} in ${channel}.`);
    }
    const line: MessageLine = {
      kind: 'message',
      id,
      time: new Date().toISOString(),
      from: from.slice(0, 100),
      text,
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(options.remote ? { remote: true as const } : {}),
      ...(options.remote && options.verified ? { verified: true as const } : {}),
      ...(options.task !== undefined ? { task: options.task } : {}),
    };
    await this.append(channel, line);
    const { kind: _kind, ...message } = line;
    return { ...message, text: redact(message.text).text };
  }

  /** Messages after `since` (a message id), oldest first, redacted. */
  async read(channel: string, since = 0, limit = EXCHANGE_LIMITS.messagesPerRead): Promise<ExchangeMessage[]> {
    const lines = await this.lines(channel);
    const acks = ackers(lines);
    return lines
      .filter((l): l is MessageLine => l.kind === 'message' && l.id > since)
      .slice(0, Math.min(limit, EXCHANGE_LIMITS.messagesPerRead))
      .map((l) => ({
        id: l.id,
        time: l.time,
        from: l.from,
        text: redact(l.text).text,
        ...(l.replyTo !== undefined ? { replyTo: l.replyTo } : {}),
        ...(l.to !== undefined ? { to: l.to } : {}),
        ...(l.remote ? { remote: true as const } : {}),
        ...(l.verified ? { verified: true as const } : {}),
        ...(l.task !== undefined ? { task: l.task } : {}),
        ...(acks.get(l.id)?.size ? { ackedBy: [...acks.get(l.id)!.values()] } : {}),
      }));
  }

  ack(channel: string, id: number, by: string): Promise<void> {
    return locked(this.channelDir(channel), () => this.ackNow(channel, id, by));
  }

  /**
   * Takes a message addressed to `by` as its work: acknowledges it unless `by` did already.
   * True for the first taker only, so two runners for one identity never both answer it.
   */
  claim(channel: string, id: number, by: string): Promise<boolean> {
    return locked(this.channelDir(channel), async () => {
      const lines = await this.lines(channel);
      const message = lines.find((l): l is MessageLine => l.kind === 'message' && l.id === id);
      if (!message) throw new ExchangeError(`No message ${id} in ${channel}.`);
      if (ackers(lines).get(id)?.has(by.toLowerCase())) return false;
      await this.append(channel, { kind: 'ack', id, by: by.slice(0, 100), time: new Date().toISOString() });
      return true;
    });
  }

  /** Gives a message back that `by` took as work: it waits for `by` again. */
  unclaim(channel: string, id: number, by: string): Promise<void> {
    return locked(this.channelDir(channel), async () => {
      if (
        !ackers(await this.lines(channel))
          .get(id)
          ?.has(by.toLowerCase())
      )
        return;
      await this.append(channel, { kind: 'unack', id, by: by.slice(0, 100), time: new Date().toISOString() });
    });
  }

  private async ackNow(channel: string, id: number, by: string): Promise<void> {
    const lines = await this.lines(channel);
    if (!lines.some((l) => l.kind === 'message' && l.id === id))
      throw new ExchangeError(`No message ${id} in ${channel}.`);
    await this.append(channel, { kind: 'ack', id, by: by.slice(0, 100), time: new Date().toISOString() });
  }

  /** Every stored version, oldest first per name. */
  private async stored(channel: string): Promise<Array<ExchangeFile & { stored: string }>> {
    const dir = path.join(this.channelDir(channel), 'files');
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const authors = await this.authors(channel);
    const out: Array<ExchangeFile & { stored: string }> = [];
    for (const stored of names) {
      const info = await fs.lstat(path.join(dir, stored)).catch(() => undefined);
      if (!info?.isFile()) continue;
      const { name, version } = parseStored(stored);
      out.push({
        stored,
        name,
        version,
        bytes: info.size,
        type: typeOf(name),
        time: info.mtime.toISOString(),
        ...authors.get(stored),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || a.version - b.version);
  }

  /** Who put each stored version there, by its name on disk. */
  private async authors(channel: string): Promise<Map<string, Pick<ExchangeFile, 'by' | 'remote' | 'verified'>>> {
    const text = await fs.readFile(path.join(this.channelDir(channel), 'files.jsonl'), 'utf8').catch(() => '');
    const out = new Map<string, Pick<ExchangeFile, 'by' | 'remote' | 'verified'>>();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const { stored, by, remote, verified } = JSON.parse(line) as { stored: string } & Pick<
          ExchangeFile,
          'by' | 'remote' | 'verified'
        >;
        out.set(stored, {
          ...(by ? { by } : {}),
          ...(remote ? { remote: true as const } : {}),
          ...(verified ? { verified: true as const } : {}),
        });
      } catch {
        // A damaged line leaves its author unknown.
      }
    }
    return out;
  }

  /** The files in a channel: the latest version of each name, with how many versions it has. */
  async files(channel: string): Promise<ExchangeFile[]> {
    const latest = new Map<string, ExchangeFile>();
    for (const { stored: _stored, ...file } of await this.stored(channel)) {
      const before = latest.get(file.name);
      latest.set(file.name, { ...file, versions: (before?.versions ?? 0) + 1 });
    }
    return [...latest.values()];
  }

  /** Every version of one file, oldest first. */
  async versions(channel: string, name: string): Promise<ExchangeFile[]> {
    const safe = safeFileName(name);
    const found = (await this.stored(channel)).filter((f) => f.name === safe).map(({ stored: _s, ...f }) => f);
    if (!found.length) throw new ExchangeError(`No file ${name} in ${channel}.`);
    return found;
  }

  /**
   * Puts a file into a channel. Putting a name again adds a version; nothing is
   * overwritten. With `baseVersion` the put succeeds only if that is still the
   * latest version, so two agents editing the same file notice each other.
   */
  put(channel: string, name: string, data: Uint8Array, baseVersion?: number, by?: FileAuthor): Promise<ExchangeFile> {
    return locked(this.channelDir(channel), () => this.putNow(channel, name, data, baseVersion, by));
  }

  private async putNow(
    channel: string,
    name: string,
    data: Uint8Array,
    baseVersion?: number,
    by?: FileAuthor,
  ): Promise<ExchangeFile> {
    const safe = safeFileName(name);
    if (data.byteLength > EXCHANGE_LIMITS.fileBytes) {
      throw new ExchangeError(`Files are limited to ${EXCHANGE_LIMITS.fileBytes / 1024 / 1024} MB.`);
    }
    const dir = path.join(await this.ensureChannel(channel), 'files');
    const existing = await this.stored(channel);
    if (existing.length >= EXCHANGE_LIMITS.filesPerChannel)
      throw new ExchangeError('This channel holds too many files.');
    const used = existing.reduce((sum, f) => sum + f.bytes, 0);
    if (used + data.byteLength > EXCHANGE_LIMITS.channelBytes) throw new ExchangeError('This channel is full.');
    const latest = existing.filter((f) => f.name === safe).reduce((max, f) => Math.max(max, f.version), 0);
    if (baseVersion !== undefined && baseVersion !== latest) {
      throw new ExchangeError(
        latest
          ? `${safe} is at version ${latest}, not ${baseVersion}: read the latest version and try again.`
          : `${safe} does not exist yet; put it without a base version.`,
      );
    }
    const version = latest + 1;
    const target = inside(dir, storedName(safe, version));
    // 'wx' creates the file or fails; it never follows or replaces an existing entry.
    await fs.writeFile(target, data, { flag: 'wx', mode: 0o600 });
    const author = by && {
      by: by.name.slice(0, 100),
      ...(by.remote ? { remote: true as const } : {}),
      ...(by.remote && by.verified ? { verified: true as const } : {}),
    };
    if (author) {
      const log = path.join(this.channelDir(channel), 'files.jsonl');
      await noLinks(this.root, log);
      await fs.appendFile(log, `${JSON.stringify({ stored: storedName(safe, version), ...author })}\n`, {
        mode: 0o600,
      });
    }
    return {
      name: safe,
      bytes: data.byteLength,
      type: typeOf(safe),
      time: new Date().toISOString(),
      version,
      ...author,
    };
  }

  /** Reads a file: the latest version, or the one asked for. Text types come back redacted. */
  async get(
    channel: string,
    name: string,
    version?: number,
  ): Promise<{ file: ExchangeFile; text?: string; data?: Uint8Array }> {
    const safe = safeFileName(name);
    if (safe !== name) throw new ExchangeError(`No file ${name} in ${channel}.`);
    const all = (await this.stored(channel)).filter((f) => f.name === safe);
    const chosen = version === undefined ? all.at(-1) : all.find((f) => f.version === version);
    if (!chosen) throw new ExchangeError(`No file ${name}${version ? ` version ${version}` : ''} in ${channel}.`);
    const target = inside(path.join(this.channelDir(channel), 'files'), chosen.stored);
    await noLinks(this.root, target);
    const info = await fs.lstat(target).catch(() => undefined);
    if (!info?.isFile()) throw new ExchangeError(`No file ${name} in ${channel}.`);
    const { stored: _stored, ...file } = chosen;
    const data = new Uint8Array(await fs.readFile(target));
    if (isTextFile(safe)) return { file, text: redact(new TextDecoder().decode(data)).text };
    return { file, data };
  }
}

/** A short random id, for channel names suggested to the user. */
export const randomChannel = () => `ch-${randomBytes(4).toString('hex')}`;
