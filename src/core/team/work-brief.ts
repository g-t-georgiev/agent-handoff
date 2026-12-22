// Briefs for web chats (docs/TEAM_ORCHESTRATION.md, phase 8a). A member of kind
// "connector" is a web chat or cloud session: nothing can wake it, so when work waits
// for it, a person opens the chat and gives it a brief:
//
//   - its charter (core/team/brief.ts), then the task: title, details, criteria,
//     comments, its files and the channel's files;
//   - the model to pick in the chat for the task's tier, per vendor;
//   - how to return the work: through the connector's tools, or by pasting the answer
//     back when the chat has no connector.
//
// The text goes through the redactor before it leaves the hub.

import type { Environment } from '../env.ts';
import { Exchange, type ExchangeFile } from '../exchange/exchange.ts';
import { TaskBoard, type ExchangeTask } from '../exchange/tasks.ts';
import { notesForNextAttempt } from '../exchange/work-context.ts';
import { redact } from '../redact.ts';
import { audit, currentNotifyOptions } from '../exchange/audit.ts';
import { notifyOperator } from './notify.ts';
import { recordedHubAddress } from './people.ts';
import { briefText, buildBrief, loadTeams, memberOf, type Brief, type LoadedTeam } from './brief.ts';
import { offeredTo } from './tasks.ts';
import { VENDORS, type HubPolicy } from './schema.ts';

export interface ModelAdvice {
  vendor: string;
  alias: string;
  model: string;
  effort?: string;
}

/** A piece of work waiting for a member. */
export interface WaitingWork {
  project: string;
  member: string;
  identity: string;
  channel: string;
  task: { id: number; title: string; tier?: string; review?: number };
}

export interface WorkBrief {
  project: string;
  member: string;
  identity: string;
  kind: string;
  channel: string;
  task: ExchangeTask;
  /** The model to pick for the task's tier: for the member's vendor, or for each vendor the tier names. */
  models: ModelAdvice[];
  /** Why there is no model advice, when there is none. */
  modelNote?: string;
  /** The channel's files (latest versions). */
  files: Array<{ name: string; version: number; bytes: number }>;
  charter: Brief;
  text: string;
}

const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** The model aliases a tier names, as advice for a person picking a model in a chat. */
export function modelAdvice(policy: HubPolicy, team: LoadedTeam, member: string, tier: string | undefined) {
  if (!tier) return { models: [], note: 'The task has no tier: use the model you would normally use.' };
  const byVendor = team.effective.tiers[tier];
  if (!byVendor) return { models: [], note: `${team.applied.project} has no tier ${tier}.` };
  const vendor = team.effective.members[member]?.vendor;
  const models: ModelAdvice[] = [];
  for (const v of vendor ? [vendor] : VENDORS) {
    const alias = byVendor[v];
    const model = alias ? policy.models[alias] : undefined;
    if (alias && model)
      models.push({ vendor: v, alias, model: model.id, ...(model.effort ? { effort: model.effort } : {}) });
  }
  return models.length
    ? { models }
    : {
        models,
        note: `The ${tier} tier names no model${vendor ? ` for ${vendor}` : ''}: use the model you would normally use.`,
      };
}

/**
 * Work waiting for a member: submitted tasks meant for it (reviews included) or offered
 * to it by skill, not held by dependencies; oldest first.
 */
export async function waitingWork(
  exchange: Exchange,
  teams: LoadedTeam[],
  team: LoadedTeam,
  member: string,
): Promise<WaitingWork[]> {
  const identity = team.effective.members[member]!.identity;
  const board = new TaskBoard(exchange);
  const out: WaitingWork[] = [];
  for (const channel of team.effective.channels) {
    const tasks = await board.list(channel, { open: true }).catch(() => [] as ExchangeTask[]);
    for (const t of tasks) {
      if (t.state !== 'submitted' || t.held?.length) continue;
      if (t.project && t.project !== team.applied.project) continue;
      if (!same(t.to, identity) && !offeredTo(teams, channel, identity, t)) continue;
      out.push({
        project: team.applied.project,
        member,
        identity,
        channel,
        task: {
          id: t.id,
          title: t.title,
          ...(t.tier ? { tier: t.tier } : {}),
          ...(t.reviewOf !== undefined ? { review: t.reviewOf } : {}),
        },
      });
    }
  }
  return out;
}

/** Work waiting for every web-chat member (kind connector) of the applied teams. */
export async function waitingForChats(env: Environment): Promise<WaitingWork[]> {
  const { teams } = await loadTeams(env);
  const exchange = new Exchange(env);
  const out: WaitingWork[] = [];
  for (const team of teams) {
    for (const [member, m] of Object.entries(team.effective.members)) {
      if (m.kind === 'connector') out.push(...(await waitingWork(exchange, teams, team, member)));
    }
  }
  return out;
}

/** The brief a person pastes into a member's chat for one task. */
export function workBriefText(b: Omit<WorkBrief, 'text'>): string {
  const t = b.task;
  const out: string[] = [];
  out.push(briefText(b.charter).trimEnd());
  out.push('');
  out.push(`# Your task: #${t.id} ${t.title}`);
  out.push('');
  out.push(
    `Channel ${b.channel} in the agent-handoff exchange · posted by ${t.from}${t.tier ? ` · tier ${t.tier}` : ''}${t.reviewer ? ` · reviewed by ${t.reviewer}` : ''}`,
  );
  if (t.reviewOf !== undefined) {
    out.push(
      `This is a review: check the result of task #${t.reviewOf} against its criteria, then approve it, or reject it with a note that says what to fix.`,
    );
  }
  if (t.text) out.push('', t.text.trim());
  if (t.criteria?.length) {
    out.push('', '## Done when');
    for (const c of t.criteria) out.push(`- ${c}`);
  }
  if (t.dependsOn?.length)
    out.push('', `It builds on tasks ${t.dependsOn.map((d) => `#${d}`).join(', ')}, which are completed.`);
  const notes = notesForNextAttempt(t);
  if (notes.length) {
    out.push(
      '',
      '## Why it came back',
      'It was tried before. Do what these notes ask, and give the complete result again.',
    );
    for (const n of notes) out.push(`- ${n.by}: ${n.text}`);
  }
  if (t.comments?.length) {
    out.push('', '## Comments on it');
    for (const c of t.comments.slice(-20)) out.push(`- ${c.by} (${c.time.slice(0, 16).replace('T', ' ')}): ${c.text}`);
  }
  if (t.files.length) {
    out.push('', '## Its files');
    for (const f of t.files) out.push(`- ${f.name} (version ${f.version})`);
  }
  if (b.files.length) {
    out.push('', '## Files in the channel');
    for (const f of b.files.slice(0, 50)) out.push(`- ${f.name} (version ${f.version}, ${f.bytes} bytes)`);
    if (b.files.length > 50) out.push(`- and ${b.files.length - 50} more`);
  }
  out.push('', '## How to work on it');
  if (b.kind === 'a2a') {
    out.push(
      t.reviewOf !== undefined
        ? 'You are reached over A2A. Check the result and answer in this task: end your answer with the line VERDICT: APPROVE, or VERDICT: REJECT followed by what to fix.'
        : 'You are reached over A2A. Work on it in this task. Report progress as status messages while you work; if you need something, set the task to input-required with your question, and the answer comes back in this task. Finish by completing the task with the result: text, or one artifact per file.',
    );
    out.push(
      `The text of the task's own files follows when they are small. If you have an agent-handoff identity key, you can also read the channel's files with get_file and post in the team chat through the hub's /mcp or /a2a.`,
    );
    return `${out.join('\n')}\n`;
  }
  out.push(
    `If you have the agent-handoff connector: claim it with claim_task (channel ${b.channel}, id ${t.id}), read the files you need with get_file, report your plan and steps with update_task, put each result in the channel with put_file, and finish with update_task: completed with the result files, or input-required with your question.`,
  );
  out.push(
    'Without the connector: do the work here and answer with the complete result in one reply (as Markdown; one section per file if there are several). The person running this chat returns it to the team.',
  );
  return `${out.join('\n')}\n`;
}

/** The lines the person needs: which model to pick, and how to return an answer without the connector. */
export function operatorNotes(b: Omit<WorkBrief, 'text' | 'charter'>): string[] {
  const out: string[] = [];
  if (b.models.length) {
    out.push(
      `Pick ${b.models.map((m) => `${m.model}${m.effort ? ` (${m.effort} effort)` : ''} on ${m.vendor}`).join(', or ')} in the chat (tier ${b.task.tier}).`,
    );
  } else if (b.modelNote) out.push(b.modelNote);
  out.push(
    `If the chat has no connector, save its answer as a file, then: agent-handoff share <file> --channel ${b.channel} and agent-handoff task done ${b.channel} ${b.task.id} --result <file name>.`,
  );
  return out;
}

/**
 * The brief for a member's chat: for one task, or for the oldest work waiting for it.
 * Undefined when the member has no such work.
 */
export async function buildWorkBrief(
  env: Environment,
  input: { project: string; member: string; task?: number; channel?: string },
): Promise<{ brief?: WorkBrief; waiting: WaitingWork[]; charter: Brief }> {
  const loaded = await loadTeams(env);
  const team = loaded.teams.find((t) => t.applied.project === input.project);
  if (!team) throw new WorkBriefError(`No applied configuration for ${input.project}.`);
  const member = memberOf(team.effective, input.member);
  if (!member) throw new WorkBriefError(`${input.project} has no member ${input.member}.`);
  const charter = buildBrief(team.applied, team.effective, member)!;
  const exchange = new Exchange(env);
  const waiting = await waitingWork(exchange, loaded.teams, team, member);
  let channel: string | undefined;
  let id: number | undefined;
  if (input.task !== undefined) {
    id = input.task;
    channel = input.channel ?? waiting.find((w) => w.task.id === id)?.channel ?? team.effective.channels[0];
    if (!team.effective.channels.includes(channel!))
      throw new WorkBriefError(`${channel} is not a channel of ${input.project}.`);
  } else if (waiting[0]) {
    channel = waiting[0].channel;
    id = waiting[0].task.id;
  }
  if (channel === undefined || id === undefined) return { waiting, charter };
  const task = await new TaskBoard(exchange).get(channel, id);
  if (task.project && task.project !== input.project)
    throw new WorkBriefError(`Task ${id} belongs to ${task.project}.`);
  const files = (await exchange.files(channel).catch(() => [] as ExchangeFile[])).map((f) => ({
    name: f.name,
    version: f.version,
    bytes: f.bytes,
  }));
  const advice = modelAdvice(loaded.policy, team, member, task.tier);
  const base = {
    project: input.project,
    member,
    identity: charter.identity,
    kind: charter.kind,
    channel,
    task,
    models: advice.models,
    ...(advice.note ? { modelNote: advice.note } : {}),
    files,
    charter,
  };
  return { brief: { ...base, text: redact(workBriefText(base)).text }, waiting, charter };
}

export class WorkBriefError extends Error {
  override name = 'WorkBriefError';
}

/**
 * Tells the people who run web chats that work waits: once a day per task, to the
 * member's own targets (member.notify) or every target taking "brief" events. The
 * notice holds the task's id and title, the model to pick and the command that prints
 * the brief; never the task's text. Returns the work it told someone about.
 */
export async function noticeWaitingChats(env: Environment): Promise<WaitingWork[]> {
  const { policy, teams } = await loadTeams(env);
  if (!policy.notify.length) return [];
  const exchange = new Exchange(env);
  const hub = await recordedHubAddress(env.dataDir);
  const told: WaitingWork[] = [];
  for (const team of teams) {
    for (const [member, m] of Object.entries(team.effective.members)) {
      if (m.kind !== 'connector') continue;
      for (const w of await waitingWork(exchange, teams, team, member)) {
        const advice = modelAdvice(policy, team, member, w.task.tier);
        // A link to the task on the team page of the person who runs the chat, when the hub has an address.
        const link = m.runBy ? hub : undefined;
        const model = advice.models.length ? `, on ${advice.models.map((a) => a.model).join(' or ')}` : '';
        const sent = await notifyOperator(
          env.dataDir,
          {
            event: 'brief',
            project: w.project,
            channel: w.channel,
            task: { id: w.task.id, title: w.task.title },
            key: `brief ${w.channel} ${w.task.id}`,
            ...(m.notify?.length ? { targets: m.notify } : {}),
            text: `${member}'s chat has work: task #${w.task.id} "${w.task.title.slice(0, 60)}"${model}. ${
              link
                ? `Copy its brief: ${link}/team/#task=${encodeURIComponent(w.channel)}/${w.task.id}`
                : `Brief: agent-handoff brief ${w.project} ${member} --task ${w.task.id}, or Copy brief on the task in the app.`
            }`,
          },
          currentNotifyOptions(),
        ).catch(() => []);
        if (!sent.length) continue;
        told.push(w);
        await audit(env.dataDir, {
          actor: 'agent-handoff',
          action: 'notify',
          project: w.project,
          channel: w.channel,
          kind: 'task',
          id: w.task.id,
          text: `brief for ${member}: ${sent.map((d) => `${d.target} ${d.ok ? 'ok' : 'failed'} (${d.detail})`).join(', ')}`,
        });
      }
    }
  }
  return told;
}
