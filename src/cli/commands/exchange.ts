// `send`, `inbox` and `share`: the user's side of the exchange (core/exchange),
// which remote agents reach over `mcp serve --http` / `tunnel`.

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  Exchange,
  ExchangeError,
  isTextFile,
  safeFileName,
  type ExchangeFile,
  type ExchangeMessage,
} from '../../core/exchange/exchange.ts';
import { USER_NAME } from '../../core/exchange/identities.ts';
import { TaskBoard, type ExchangeTask } from '../../core/exchange/tasks.ts';
import { zipFolder } from '../../core/export/zip.ts';
import { redact, type Environment } from '../../core/index.ts';
import { UsageError } from './errors.ts';

const usage = <T>(run: () => Promise<T>) =>
  run().catch((error: unknown) => {
    throw error instanceof ExchangeError ? new UsageError(error.message) : error;
  });

/** `send <channel> <text>`: posts a message as the user, optionally addressed to one agent. */
export function sendCommand(
  env: Environment,
  input: { channel?: string; text?: string; replyTo?: number; to?: string },
) {
  if (!input.channel || !input.text) throw new UsageError('Use: agent-handoff send <channel> "<message>"');
  return usage(() =>
    new Exchange(env).post(input.channel!, 'user', input.text!, {
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
      ...(input.to !== undefined ? { to: input.to } : {}),
    }),
  );
}

export interface InboxResult {
  channels?: Array<{ channel: string; messages: number; files: number }>;
  channel?: string;
  messages?: ExchangeMessage[];
  files?: ExchangeFile[];
  /** Tasks still open on the channel's board. */
  tasks?: ExchangeTask[];
}

/** `inbox [channel]`: the channels, or one channel's messages and files. */
export function inboxCommand(env: Environment, input: { channel?: string; since?: number }): Promise<InboxResult> {
  const exchange = new Exchange(env);
  return usage(async () => {
    if (!input.channel) return { channels: await exchange.channels() };
    return {
      channel: input.channel,
      messages: await exchange.read(input.channel, input.since ?? 0),
      files: await exchange.files(input.channel),
      tasks: await new TaskBoard(exchange).list(input.channel, { open: true }),
    };
  });
}

/**
 * `share <file or bundle> --channel <name>`: publishes something local to the
 * exchange. Text files are redacted on the way in; a bundle folder (already
 * redacted by `export`) goes in as one zip. Other folders are refused, so a
 * whole project cannot be shared by accident.
 */
export async function shareCommand(
  env: Environment,
  input: { path?: string; channel?: string },
  cwd = process.cwd(),
): Promise<ExchangeFile & { channel: string; redacted?: number; note?: string }> {
  if (!input.path || !input.channel) {
    throw new UsageError('Use: agent-handoff share <file or bundle folder> --channel <name>');
  }
  const source = path.resolve(cwd, input.path);
  const info = await fs.stat(source).catch(() => undefined);
  if (!info) throw new UsageError(`${source} does not exist.`);
  const exchange = new Exchange(env);
  const me = { name: USER_NAME };
  if (info.isDirectory()) {
    const manifest = await fs.readFile(path.join(source, 'manifest.json'), 'utf8').catch(() => '');
    if (!manifest.includes('"agent-handoff"')) {
      throw new UsageError(
        'Only handover bundles can be shared as folders (export one with `agent-handoff export`). Share single files otherwise.',
      );
    }
    const zip = await zipFolder(source);
    try {
      const data = new Uint8Array(await fs.readFile(zip));
      return {
        channel: input.channel,
        ...(await usage(() => exchange.put(input.channel!, path.basename(zip), data, undefined, me))),
      };
    } finally {
      await fs.rm(zip, { force: true });
    }
  }
  const name = await usage(async () => safeFileName(path.basename(source)));
  const raw = new Uint8Array(await fs.readFile(source));
  if (isTextFile(name)) {
    const cleaned = redact(new TextDecoder().decode(raw));
    const put = await usage(() =>
      exchange.put(input.channel!, name, new TextEncoder().encode(cleaned.text), undefined, me),
    );
    return { channel: input.channel, ...put, redacted: Object.values(cleaned.counts).reduce((a, b) => a + b, 0) };
  }
  const put = await usage(() => exchange.put(input.channel!, name, raw, undefined, me));
  return {
    channel: input.channel,
    ...put,
    ...(name.endsWith('.zip') ? { note: 'Zips are shared as they are: check their contents for secrets first.' } : {}),
  };
}
