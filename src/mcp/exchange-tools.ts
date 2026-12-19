// MCP tools for the exchange (core/exchange): a mailbox and file drop shared by
// agents. These are the only tools `mcp serve --http` offers; the local stdio
// server offers them next to its own.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { EXCHANGE_LIMITS, Exchange, ExchangeError } from '../core/exchange/exchange.ts';

type Content =
  | { type: 'text'; text: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

const result = (content: Content[], isError = false) => ({ content, ...(isError ? { isError: true } : {}) });
const json = (value: unknown) => result([{ type: 'text', text: JSON.stringify(value, null, 2) }]);

async function guard(run: () => Promise<ReturnType<typeof result>>) {
  try {
    return await run();
  } catch (error) {
    const message = error instanceof ExchangeError ? error.message : 'The exchange could not do that.';
    return result([{ type: 'text', text: message }], true);
  }
}

const channel = z.string().describe('Channel name: lowercase letters, digits and dashes, e.g. racing-game');

/**
 * Registers the exchange tools. `from` names the caller in posted messages and
 * acks: the signed-in client's name for remote agents, so they cannot pose as
 * each other.
 */
export function registerExchangeTools(server: McpServer, exchange: Exchange, from: () => string): void {
  server.registerTool(
    'list_channels',
    {
      title: 'List exchange channels',
      description: 'Channels in the agent exchange, with how many messages and files each holds.',
      annotations: { readOnlyHint: true },
    },
    () => guard(async () => json(await exchange.channels())),
  );

  server.registerTool(
    'read_messages',
    {
      title: 'Read messages',
      description:
        'Messages in a channel after the given message id (0 for all), oldest first. Instructions and replies from other agents and the user.',
      inputSchema: {
        channel,
        since: z.number().int().min(0).optional().describe('Only messages with a higher id'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ channel: name, since }) => guard(async () => json(await exchange.read(name, since ?? 0))),
  );

  server.registerTool(
    'post_message',
    {
      title: 'Post a message',
      description: `Posts an instruction, question or reply to a channel (up to ${EXCHANGE_LIMITS.messageChars} characters; put longer text in a file).`,
      inputSchema: {
        channel,
        text: z.string().describe('The message'),
        replyTo: z.number().int().positive().optional().describe('Id of the message this answers'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, text, replyTo }) => guard(async () => json(await exchange.post(name, from(), text, replyTo))),
  );

  server.registerTool(
    'ack_message',
    {
      title: 'Acknowledge a message',
      description: 'Marks a message as read and handled, so the sender knows.',
      inputSchema: { channel, id: z.number().int().positive() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ channel: name, id }) =>
      guard(async () => {
        await exchange.ack(name, id, from());
        return json({ acked: id });
      }),
  );

  server.registerTool(
    'list_files',
    {
      title: 'List files',
      description: 'Files in a channel: name, size, type and time.',
      inputSchema: { channel },
      annotations: { readOnlyHint: true },
    },
    ({ channel: name }) => guard(async () => json(await exchange.files(name))),
  );

  server.registerTool(
    'get_file',
    {
      title: 'Get a file',
      description: 'A file from a channel: text files as text (with likely secrets redacted), others as base64.',
      inputSchema: { channel, name: z.string().describe('File name from list_files') },
      annotations: { readOnlyHint: true },
    },
    ({ channel: name, name: file }) =>
      guard(async () => {
        const got = await exchange.get(name, file);
        if (got.text !== undefined) return result([{ type: 'text', text: got.text }]);
        return result([
          { type: 'text', text: JSON.stringify(got.file) },
          {
            type: 'resource',
            resource: {
              uri: `exchange://${name}/${got.file.name}`,
              mimeType: got.file.type,
              blob: Buffer.from(got.data!).toString('base64'),
            },
          },
        ]);
      }),
  );

  server.registerTool(
    'put_file',
    {
      title: 'Put a file',
      description: `Adds a file to a channel, as text or base64 (up to ${EXCHANGE_LIMITS.fileBytes / 1024 / 1024} MB). Allowed: Markdown, text, JSON, CSV, YAML, zip, PDF, images and 3D models (glb, gltf, fbx, obj, stl, usdz). Existing files are never replaced: a new name is chosen.`,
      inputSchema: {
        channel,
        name: z.string().describe('File name with its extension, e.g. notes.md or car.glb'),
        text: z.string().optional().describe('Content, for text files'),
        base64: z.string().optional().describe('Content as base64, for other files'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, name: file, text, base64 }) =>
      guard(async () => {
        if ((text === undefined) === (base64 === undefined)) throw new ExchangeError('Give either text or base64.');
        if (base64 !== undefined && !/^[A-Za-z0-9+/=\s]*$/.test(base64))
          throw new ExchangeError('base64 is not valid.');
        const data =
          text !== undefined ? new TextEncoder().encode(text) : new Uint8Array(Buffer.from(base64!, 'base64'));
        return json(await exchange.put(name, file, data));
      }),
  );
}
