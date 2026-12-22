// `extension`: pair the browser extension with a web-chat member (docs/TEAM_ORCHESTRATION.md, 8c),
// and what a paired extension may do on the hub.
//
//   extension pair <project> <member>     a one-time code to type into the extension
//   extension unpair <project> <member>   end that member's pairing now (or --id <id>)
//   extension list                        pairings, with when each was last used
//
// A paired extension lists its member's waiting tasks, reads their briefs and returns
// answers; nothing else. Answers arrive as remote work from that member, redacted, and
// are reviewed like any other result.

import type { Environment } from '../../core/index.ts';
import { Exchange } from '../../core/exchange/exchange.ts';
import { TaskBoard, type Actor } from '../../core/exchange/tasks.ts';
import { redact } from '../../core/redact.ts';
import { loadTeams } from '../../core/team/brief.ts';
import { ExtensionError, ExtensionStore, type Paired, type PairingView } from '../../core/team/extension.ts';
import { modelAdvice, waitingWork, type ModelAdvice, type WaitingWork } from '../../core/team/work-brief.ts';
import { briefCommand, type BriefResult } from './brief.ts';
import { UsageError } from './errors.ts';
import { hubAddress } from './people.ts';
import { taskCommand, type TaskResult } from './tasks.ts';

export const EXTENSION_USAGE = [
  'Use:',
  '  agent-handoff extension pair <project> <member>     A one-time code for the browser extension',
  '  agent-handoff extension unpair <project> <member>   End that pairing now (or --id <id>)',
  '  agent-handoff extension list                        Pairings',
].join('\n');

/** The longest answer an extension may return. */
export const RESULT_LIMIT = 512 * 1024;

export interface ExtensionInput {
  action?: string;
  project?: string;
  member?: string;
  id?: string;
}

export type ExtensionResult =
  | {
      action: 'pair';
      project: string;
      member: string;
      code: string;
      expires: string;
      /** The hub address to type into the extension, when hub serve recorded one. */
      hub?: string;
    }
  | { action: 'unpair'; removed: number }
  | { action: 'list'; pairings: PairingView[] };

export async function extensionCommand(env: Environment, input: ExtensionInput = {}): Promise<ExtensionResult> {
  const store = new ExtensionStore(env);
  try {
    switch (input.action ?? 'list') {
      case 'pair': {
        if (!input.project || !input.member) throw new UsageError(EXTENSION_USAGE);
        const made = await store.pair(input.project, input.member);
        const hub = await hubAddress(env);
        return {
          action: 'pair',
          project: input.project,
          member: made.member,
          code: made.code,
          expires: made.expires,
          ...(hub ? { hub } : {}),
        };
      }
      case 'unpair': {
        if (!input.id && (!input.project || !input.member)) throw new UsageError(EXTENSION_USAGE);
        const removed = await store.unpair(
          input.id ? { id: input.id } : { project: input.project!, member: input.member! },
        );
        return { action: 'unpair', removed };
      }
      case 'list':
        return { action: 'list', pairings: await store.list() };
      default:
        throw new UsageError(EXTENSION_USAGE);
    }
  } catch (error) {
    throw error instanceof ExtensionError ? new UsageError(error.message) : error;
  }
}

// What a paired extension may do. Each takes the pairing its token stands for.

export interface ExtensionWork extends WaitingWork {
  models: ModelAdvice[];
  modelNote?: string;
}

/** The member's waiting tasks, each with the model to pick. */
export async function extensionWork(
  env: Environment,
  paired: Paired,
): Promise<{ project: string; member: string; expires: string; waiting: ExtensionWork[] }> {
  const loaded = await loadTeams(env);
  const team = loaded.teams.find((t) => t.applied.project === paired.project);
  const base = { project: paired.project, member: paired.member, expires: paired.expires };
  if (!team || !team.effective.members[paired.member]) return { ...base, waiting: [] };
  const waiting = await waitingWork(new Exchange(env), loaded.teams, team, paired.member);
  return {
    ...base,
    waiting: waiting.map((w) => {
      const advice = modelAdvice(loaded.policy, team, paired.member, w.task.tier);
      return { ...w, models: advice.models, ...(advice.note ? { modelNote: advice.note } : {}) };
    }),
  };
}

/** Whether a task is this member's to work on: waiting for it, or already its own. */
async function mine(env: Environment, paired: Paired, id: number, channel?: string) {
  const { waiting } = await extensionWork(env, paired);
  const found = waiting.find((w) => w.task.id === id && (!channel || w.channel === channel));
  if (found) return found.channel;
  // A task it claimed earlier (a first answer that failed half-way, say).
  const loaded = await loadTeams(env);
  const team = loaded.teams.find((t) => t.applied.project === paired.project);
  for (const ch of channel ? [channel] : (team?.effective.channels ?? [])) {
    const task = await new TaskBoard(new Exchange(env)).get(ch, id).catch(() => undefined);
    if (task?.state === 'working' && task.owner?.toLowerCase() === paired.identity.toLowerCase()) return ch;
  }
  throw new UsageError(`Task ${id} is not waiting for ${paired.member}.`);
}

/** The brief for one of the member's tasks. */
export async function extensionBrief(
  env: Environment,
  paired: Paired,
  task: number,
  channel?: string,
): Promise<BriefResult> {
  const ch = await mine(env, paired, task, channel);
  return briefCommand(env, { project: paired.project, member: paired.member, task, channel: ch });
}

export interface ExtensionAnswer {
  task?: number | string;
  channel?: string;
  /** The chat's answer, as the person returned it. */
  text?: string;
  /** For a review: the verdict. */
  verdict?: 'approve' | 'reject';
}

/**
 * Returns a chat's answer: puts it in the channel as a file, redacted, and finishes the
 * task with it (claiming it first). A review is approved or rejected, with the answer as
 * its note.
 */
export async function extensionResult(
  env: Environment,
  paired: Paired,
  input: ExtensionAnswer,
): Promise<{ task: TaskResult; file?: string }> {
  const id = Number(input.task);
  if (!Number.isInteger(id) || id < 1) throw new UsageError('Give the task id.');
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) throw new UsageError('The answer is empty.');
  if (Buffer.byteLength(text) > RESULT_LIMIT) throw new UsageError('The answer is longer than 512 KB.');
  const channel = await mine(env, paired, id, input.channel);
  const actor: Actor = { name: paired.identity, remote: true, verified: true };
  const board = new TaskBoard(new Exchange(env));
  const task = await board.get(channel, id);
  const clean = redact(text).text;
  const note = 'returned through the browser extension';
  if (task.reviewOf !== undefined) {
    if (input.verdict !== 'approve' && input.verdict !== 'reject') {
      throw new UsageError('This is a review: give the verdict, approve or reject.');
    }
    if (task.state === 'submitted') await board.claim(channel, actor, id, note);
    const done = await taskCommand(
      env,
      {
        action: 'review',
        channel,
        args: [String(id)],
        [input.verdict]: true,
        note: clean.slice(0, 2000),
      },
      actor,
    );
    return { task: done };
  }
  const name = `task-${id}-answer.md`;
  const file = await new Exchange(env).put(channel, name, Buffer.from(`${clean}\n`), undefined, actor);
  if (task.state === 'submitted') await board.claim(channel, actor, id, note);
  const done = await taskCommand(
    env,
    { action: 'done', channel, args: [String(id)], note, results: [file.name] },
    actor,
  );
  return { task: done, file: `${file.name} (version ${file.version})` };
}
