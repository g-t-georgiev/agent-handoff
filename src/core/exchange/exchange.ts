// The exchange: a mailbox and file drop that agents share, kept in its own
// folder (`~/.agent-handoff/exchange/<channel>/`). It is what remote agents
// (claude.ai, ChatGPT and the Gemini app over `mcp serve --http`) can reach:
// they post instructions and replies and put or get files here, and never see
// anything else on this computer. Local files enter the exchange only when the
// user publishes them with `agent-handoff share`.
//
//   <channel>/messages.jsonl   one JSON object per line: messages and acks
//   <channel>/files/<name>     files put into the channel
//
// Every write stays inside the exchange folder: channel and file names are
// checked against strict patterns, paths are resolved and compared, files are
// created exclusively (never overwritten, never through a link), and sizes,
// counts and types are capped. Text going out is redacted.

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
  /** Who acknowledged it. */
  ackedBy?: string[];
}

export interface ExchangeFile {
  name: string;
  bytes: number;
  type: string;
  time: string;
}

interface MessageLine {
  kind: 'message';
  id: number;
  time: string;
  from: string;
  text: string;
  replyTo?: number;
}
interface AckLine {
  kind: 'ack';
  id: number;
  by: string;
  time: string;
}

export const exchangeDir = (env: Environment) => path.join(env.dataDir, 'exchange');

const CHANNEL = /^[a-z0-9][a-z0-9-]{0,39}$/;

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

/** Serialises writes per channel within this process. */
const locks = new Map<string, Promise<unknown>>();
function locked<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(run, run);
  locks.set(
    key,
    next.catch(() => {}),
  );
  return next;
}

export class Exchange {
  readonly root: string;
  constructor(env: Environment, root = exchangeDir(env)) {
    this.root = path.resolve(root);
  }

  private channelDir(channel: string) {
    return inside(this.root, checkChannel(channel));
  }

  private async ensureChannel(channel: string): Promise<string> {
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
      const files = await fs.readdir(path.join(this.root, name, 'files')).catch(() => []);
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

  post(channel: string, from: string, text: string, replyTo?: number): Promise<ExchangeMessage> {
    return locked(this.channelDir(channel), () => this.postNow(channel, from, text, replyTo));
  }

  private async postNow(channel: string, from: string, text: string, replyTo?: number): Promise<ExchangeMessage> {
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
    };
    await this.append(channel, line);
    const { kind: _kind, ...message } = line;
    return { ...message, text: redact(message.text).text };
  }

  /** Messages after `since` (a message id), oldest first, redacted. */
  async read(channel: string, since = 0, limit = EXCHANGE_LIMITS.messagesPerRead): Promise<ExchangeMessage[]> {
    const lines = await this.lines(channel);
    const acks = new Map<number, string[]>();
    for (const l of lines) if (l.kind === 'ack') acks.set(l.id, [...(acks.get(l.id) ?? []), l.by]);
    return lines
      .filter((l): l is MessageLine => l.kind === 'message' && l.id > since)
      .slice(0, Math.min(limit, EXCHANGE_LIMITS.messagesPerRead))
      .map((l) => ({
        id: l.id,
        time: l.time,
        from: l.from,
        text: redact(l.text).text,
        ...(l.replyTo !== undefined ? { replyTo: l.replyTo } : {}),
        ...(acks.get(l.id) ? { ackedBy: [...new Set(acks.get(l.id))] } : {}),
      }));
  }

  ack(channel: string, id: number, by: string): Promise<void> {
    return locked(this.channelDir(channel), () => this.ackNow(channel, id, by));
  }

  private async ackNow(channel: string, id: number, by: string): Promise<void> {
    const lines = await this.lines(channel);
    if (!lines.some((l) => l.kind === 'message' && l.id === id))
      throw new ExchangeError(`No message ${id} in ${channel}.`);
    await this.append(channel, { kind: 'ack', id, by: by.slice(0, 100), time: new Date().toISOString() });
  }

  async files(channel: string): Promise<ExchangeFile[]> {
    const dir = path.join(this.channelDir(channel), 'files');
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const out: ExchangeFile[] = [];
    for (const name of names.sort()) {
      const info = await fs.lstat(path.join(dir, name)).catch(() => undefined);
      if (!info?.isFile()) continue;
      out.push({ name, bytes: info.size, type: typeOf(name), time: info.mtime.toISOString() });
    }
    return out;
  }

  /** Puts a file into a channel. An existing name gets a numbered suffix; nothing is overwritten. */
  put(channel: string, name: string, data: Uint8Array): Promise<ExchangeFile> {
    return locked(this.channelDir(channel), () => this.putNow(channel, name, data));
  }

  private async putNow(channel: string, name: string, data: Uint8Array): Promise<ExchangeFile> {
    const safe = safeFileName(name);
    if (data.byteLength > EXCHANGE_LIMITS.fileBytes) {
      throw new ExchangeError(`Files are limited to ${EXCHANGE_LIMITS.fileBytes / 1024 / 1024} MB.`);
    }
    const dir = path.join(await this.ensureChannel(channel), 'files');
    const existing = await this.files(channel);
    if (existing.length >= EXCHANGE_LIMITS.filesPerChannel)
      throw new ExchangeError('This channel holds too many files.');
    const used = existing.reduce((sum, f) => sum + f.bytes, 0);
    if (used + data.byteLength > EXCHANGE_LIMITS.channelBytes) throw new ExchangeError('This channel is full.');
    const ext = path.extname(safe);
    const stem = safe.slice(0, -ext.length);
    for (let n = 1; n < 1000; n++) {
      const candidate = n === 1 ? safe : `${stem}-${n}${ext}`;
      const target = inside(dir, candidate);
      try {
        // 'wx' creates the file or fails; it never follows or replaces an existing entry.
        await fs.writeFile(target, data, { flag: 'wx', mode: 0o600 });
        return { name: candidate, bytes: data.byteLength, type: typeOf(candidate), time: new Date().toISOString() };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    throw new ExchangeError('Too many files with that name.');
  }

  /** Reads a file. Text types come back redacted. */
  async get(channel: string, name: string): Promise<{ file: ExchangeFile; text?: string; data?: Uint8Array }> {
    const safe = safeFileName(name);
    if (safe !== name) throw new ExchangeError(`No file ${name} in ${channel}.`);
    const target = inside(path.join(this.channelDir(channel), 'files'), safe);
    await noLinks(this.root, target);
    const info = await fs.lstat(target).catch(() => undefined);
    if (!info?.isFile()) throw new ExchangeError(`No file ${name} in ${channel}.`);
    const file = { name: safe, bytes: info.size, type: typeOf(safe), time: info.mtime.toISOString() };
    const data = new Uint8Array(await fs.readFile(target));
    if (isTextFile(safe)) return { file, text: redact(new TextDecoder().decode(data)).text };
    return { file, data };
  }
}

/** A short random id, for channel names suggested to the user. */
export const randomChannel = () => `ch-${randomBytes(4).toString('hex')}`;
