// MCP tools for the exchange (core/exchange): a mailbox and file drop shared by
// agents. These are the only tools `mcp serve --http` offers; the local stdio
// server offers them next to its own.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { checkChannel, EXCHANGE_LIMITS, Exchange, ExchangeError } from '../core/exchange/exchange.ts';
import { TASK_STATES, TaskBoard } from '../core/exchange/tasks.ts';
import type { LoadedTeam } from '../core/team/brief.ts';
import { TeamError } from '../core/team/check.ts';
import { claimPaths, releasePaths } from '../core/team/areas.ts';
import { prepareTask, retryFor } from '../core/team/tasks.ts';

type Content =
  | { type: 'text'; text: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

const result = (content: Content[], isError = false) => ({ content, ...(isError ? { isError: true } : {}) });
const json = (value: unknown) => result([{ type: 'text', text: JSON.stringify(value, null, 2) }]);

async function guard(run: () => Promise<ReturnType<typeof result>>) {
  try {
    return await run();
  } catch (error) {
    const message =
      error instanceof ExchangeError || error instanceof TeamError ? error.message : 'The exchange could not do that.';
    return result([{ type: 'text', text: message }], true);
  }
}

const channel = z.string().describe('Channel name: lowercase letters, digits and dashes, e.g. racing-game');

/**
 * Registers the exchange tools. `from` names the caller in posted messages,
 * acks and tasks: the signed-in identity or client for remote agents, so they
 * cannot pose as each other. `may` says which channels the caller may use;
 * every tool checks it, and list_channels shows only those. `remote` marks
 * what the caller posts as coming over the live link, and `verified` that the
 * caller proved an identity (the runner trusts only such work, by its trust level).
 */
export function registerExchangeTools(
  server: McpServer,
  exchange: Exchange,
  from: () => string,
  may: (channel: string) => boolean = () => true,
  remote = false,
  verified = false,
  /** The teams as the hub runs them today, for posting and reviewing on a team's channel. */
  teams: () => Promise<LoadedTeam[]> = async () => [],
): void {
  const allowed = (name: string) => {
    if (!may(checkChannel(name))) throw new ExchangeError(`No access to channel ${name}.`);
    return name;
  };
  server.registerTool(
    'list_channels',
    {
      title: 'List exchange channels',
      description: 'Channels in the agent exchange, with how many messages and files each holds.',
      annotations: { readOnlyHint: true },
    },
    () => guard(async () => json((await exchange.channels()).filter((c) => may(c.channel)))),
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
    ({ channel: name, since }) => guard(async () => json(await exchange.read(allowed(name), since ?? 0))),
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
        to: z.string().optional().describe('Name of the agent the message is for, if it is for one agent'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, text, replyTo, to }) =>
      guard(async () =>
        json(
          await exchange.post(allowed(name), from(), text, {
            ...(replyTo !== undefined ? { replyTo } : {}),
            ...(to !== undefined ? { to } : {}),
            ...(remote ? { remote } : {}),
            ...(remote && verified ? { verified } : {}),
          }),
        ),
      ),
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
        await exchange.ack(allowed(name), id, from());
        return json({ acked: id });
      }),
  );

  server.registerTool(
    'list_files',
    {
      title: 'List files',
      description:
        'Files in a channel: name, size, type, time, and the latest version with how many versions there are.',
      inputSchema: { channel },
      annotations: { readOnlyHint: true },
    },
    ({ channel: name }) => guard(async () => json(await exchange.files(allowed(name)))),
  );

  server.registerTool(
    'get_file',
    {
      title: 'Get a file',
      description:
        'A file from a channel, the latest version unless you ask for another: text files as text (with likely secrets redacted), others as base64. The first line names the version.',
      inputSchema: {
        channel,
        name: z.string().describe('File name from list_files'),
        version: z.number().int().positive().optional().describe('A version from list_file_versions'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ channel: name, name: file, version }) =>
      guard(async () => {
        const got = await exchange.get(allowed(name), file, version);
        if (got.text !== undefined) {
          return result([
            { type: 'text', text: `${got.file.name}, version ${got.file.version}:` },
            { type: 'text', text: got.text },
          ]);
        }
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
      description: `Adds a file to a channel, as text or base64 (up to ${EXCHANGE_LIMITS.fileBytes / 1024 / 1024} MB). Allowed: Markdown, text, JSON, CSV, YAML, zip, PDF, images and 3D models (glb, gltf, fbx, obj, stl, usdz). Putting an existing name adds a new version; nothing is replaced. To change a file someone else may also be changing, pass the version you read as baseVersion: the put fails if another version came in meanwhile.`,
      inputSchema: {
        channel,
        name: z.string().describe('File name with its extension, e.g. notes.md or car.glb'),
        text: z.string().optional().describe('Content, for text files'),
        base64: z.string().optional().describe('Content as base64, for other files'),
        baseVersion: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('The version your change is based on; refused if the file has moved on'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, name: file, text, base64, baseVersion }) =>
      guard(async () => {
        if ((text === undefined) === (base64 === undefined)) throw new ExchangeError('Give either text or base64.');
        if (base64 !== undefined && !/^[A-Za-z0-9+/=\s]*$/.test(base64))
          throw new ExchangeError('base64 is not valid.');
        const data =
          text !== undefined ? new TextEncoder().encode(text) : new Uint8Array(Buffer.from(base64!, 'base64'));
        return json(await exchange.put(allowed(name), file, data, baseVersion, actor()));
      }),
  );

  server.registerTool(
    'list_file_versions',
    {
      title: 'List file versions',
      description: 'Every version of one file in a channel, oldest first: version, size and time.',
      inputSchema: { channel, name: z.string().describe('File name from list_files') },
      annotations: { readOnlyHint: true },
    },
    ({ channel: name, name: file }) => guard(async () => json(await exchange.versions(allowed(name), file))),
  );

  const board = new TaskBoard(exchange);
  const actor = () => ({ name: from(), ...(remote ? { remote } : {}), ...(remote && verified ? { verified } : {}) });
  const taskId = z.number().int().positive().describe('Task id from list_tasks');

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description:
        'The task board of a channel: tasks with their state (as in A2A: submitted, working, input-required, completed, failed, canceled, rejected), who posted them, who they are for, who works on them, history and result files.',
      inputSchema: {
        channel,
        state: z.enum(TASK_STATES).optional().describe('Only tasks in this state'),
        to: z.string().optional().describe('Only tasks meant for this agent'),
        open: z.boolean().optional().describe('Only tasks not yet completed, failed, canceled or rejected'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ channel: name, state, to, open }) =>
      guard(async () =>
        json(
          await board.list(allowed(name), {
            ...(state ? { state } : {}),
            ...(to ? { to } : {}),
            ...(open ? { open } : {}),
          }),
        ),
      ),
  );

  server.registerTool(
    'post_task',
    {
      title: 'Post a task',
      description: "Puts a task on a channel's board for another agent (or anyone) to claim.",
      inputSchema: {
        channel,
        title: z.string().describe('What to do, in one line'),
        text: z.string().optional().describe('Details; put long material in a file'),
        to: z.string().optional().describe('The agent it is meant for; anyone may claim it if left out'),
        tier: z
          .string()
          .optional()
          .describe(
            'On a team project: the tier (light, standard, heavy...) that fits the work. The model is chosen from it; pick the lowest tier that can do it.',
          ),
        skill: z
          .string()
          .optional()
          .describe('On a team project, for a task meant for nobody: offered to members with this skill'),
        criteria: z
          .array(z.string())
          .optional()
          .describe('Acceptance criteria: short checkable statements the reviewer checks'),
        parent: z.number().int().positive().optional().describe('The task this one is part of'),
        dependsOn: z
          .array(z.number().int().positive())
          .optional()
          .describe('Tasks that must be completed first; until then nobody can take this one'),
        reviewer: z
          .string()
          .optional()
          .describe("Who approves the result; on a team project it defaults to the team's reviewer for the tier"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, title, text, to, tier, skill, criteria, parent, dependsOn, reviewer }) =>
      guard(async () => {
        const where = allowed(name);
        const prepared = prepareTask(await teams(), where, {
          title,
          ...(text !== undefined ? { text } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(tier !== undefined ? { tier } : {}),
          ...(skill !== undefined ? { skill } : {}),
          ...(criteria ? { criteria } : {}),
          ...(parent !== undefined ? { parent } : {}),
          ...(dependsOn ? { dependsOn } : {}),
          ...(reviewer !== undefined ? { reviewer } : {}),
        });
        return json(await board.post(where, actor(), prepared));
      }),
  );

  server.registerTool(
    'review_task',
    {
      title: 'Review a task',
      description:
        'For the reviewer of a task in review (list_tasks shows inReview; you get a "Review #n" task): check the result files against the criteria, then approve, or reject with a note that says what to fix. Rejection sends it back to the agent that did it, or to a coordinator after too many attempts. Give the task or its review task id.',
      inputSchema: {
        channel,
        id: taskId,
        approve: z.boolean().describe('true to approve, false to reject'),
        note: z.string().optional().describe('Why; needed when rejecting'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, id, approve, note }) =>
      guard(async () => {
        const where = allowed(name);
        const given = await board.get(where, id);
        const task = given.reviewOf !== undefined ? await board.get(where, given.reviewOf) : given;
        return json(
          await board.review(where, actor(), id, {
            approve,
            ...(note !== undefined ? { note } : {}),
            ...(approve ? {} : { retry: retryFor((await teams()) ?? {}, where, task) }),
          }),
        );
      }),
  );

  server.registerTool(
    'comment_task',
    {
      title: 'Comment on a task',
      description:
        "Adds a comment to a task's thread without changing its state: to answer a person's question on a card, or leave a note for whoever works on it next. list_tasks returns each task's comments; read them before you work on it.",
      inputSchema: { channel, id: taskId, text: z.string().min(1).max(4000) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, id, text }) => guard(async () => json(await board.comment(allowed(name), actor(), id, text))),
  );

  server.registerTool(
    'claim_task',
    {
      title: 'Claim a task',
      description:
        'Takes a submitted task (or one waiting for your input) and marks it working, owned by you. Fails if another agent got it first.',
      inputSchema: { channel, id: taskId, note: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, id, note }) => guard(async () => json(await board.claim(allowed(name), actor(), id, note))),
  );

  server.registerTool(
    'claim_paths',
    {
      title: 'Claim repository paths',
      description:
        "Before changing files for a task you are working on, claim the paths (globs allowed, such as src/ui/**), so no other agent edits them at the same time. Refused when they overlap another agent's claim, or lie outside the paths your configuration allows. Finishing or failing the task releases them.",
      inputSchema: {
        channel,
        id: taskId,
        paths: z
          .array(z.string().max(200))
          .min(1)
          .max(20)
          .describe('Repository paths, relative, such as src/ui/** or docs/guide.md'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, id, paths }) =>
      guard(async () =>
        json(
          await claimPaths(exchange, await teams(), {
            channel: allowed(name),
            identity: actor().name,
            task: id,
            paths,
          }),
        ),
      ),
  );

  server.registerTool(
    'release_paths',
    {
      title: 'Release claimed paths',
      description: 'Lets go of the paths you claimed for a task, before it is finished, so others may change them.',
      inputSchema: { channel, id: taskId },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, id }) =>
      guard(async () =>
        json(await releasePaths(exchange, { channel: allowed(name), identity: actor().name, task: id })),
      ),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update a task',
      description:
        'Reports on a task you claimed. Progress while you work: when you start, give the plan as steps (progress.steps), then report each step as you finish it (progress.step and a one-line progress.note). At the end: completed (attach the result files you put in the channel), failed, or input-required (say what you need in the note). The agent a task is meant for may reject it before claiming; whoever posted it may cancel it.',
      inputSchema: {
        channel,
        id: taskId,
        state: z
          .enum(['input-required', 'completed', 'failed', 'rejected', 'canceled'])
          .optional()
          .describe('The new state; leave it out to report progress only'),
        note: z.string().optional().describe('A short note: the outcome, the question or the reason'),
        files: z.array(z.string()).optional().describe('Names of files in the channel that hold the result'),
        progress: z
          .object({
            step: z.number().int().min(0).max(100).optional().describe('The step just finished, or being worked on'),
            steps: z.number().int().min(0).max(100).optional().describe('How many steps the plan has'),
            percent: z.number().int().min(0).max(100).optional(),
            note: z.string().max(300).optional().describe('One line: what this step was'),
          })
          .optional()
          .describe('Where the work stands; shown on the board'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ channel: name, id, state, note, files, progress }) =>
      guard(async () => {
        const where = allowed(name);
        if (!state && !progress) throw new ExchangeError('Give a state, progress, or both.');
        let task = progress ? await board.progress(where, actor(), id, progress) : undefined;
        if (state) {
          task = await board.update(where, actor(), id, {
            state,
            ...(note !== undefined ? { note } : {}),
            ...(files ? { files } : {}),
          });
        }
        return json(task);
      }),
  );
}
