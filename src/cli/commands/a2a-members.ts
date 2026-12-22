// `agent-handoff a2a`: outside agents as team members (docs/TEAM_ORCHESTRATION.md, 8d).
//
// A member with "kind": "a2a" is an agent that runs elsewhere and speaks A2A. A2A
// agents answer; they never ask for work. So on each round the hub, as their client:
//
//   1. follows what it already sent (tasks/get): progress onto the card; a question sets
//      the card to input-required, and the next comment on the card goes back to the
//      agent; a finished task becomes the card's result, so review runs as usual;
//   2. sends new work: each task waiting for an A2A member (or offered to its skills)
//      is claimed for it and its brief sent with message/send; each chat message
//      addressed to it is sent in its conversation for that channel, and the answer is
//      posted under the member's name.
//
// Tokens come only from the environment variable the member names in keyEnv, read at
// run time and never stored, logged or printed: a preview says only "set" or "missing".
// Text sent out is redacted. Work from remote posters outside the team is not sent out.

import { Exchange } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import { PulseStore } from '../../core/exchange/pulse.ts';
import { TaskBoard, type ExchangeTask } from '../../core/exchange/tasks.ts';
import { reportWork, workFor, type WorkItem } from '../../core/exchange/work.ts';
import type { Environment } from '../../core/index.ts';
import { redact } from '../../core/redact.ts';
import {
  A2A_FINAL,
  A2AClientError,
  a2aCall,
  asReply,
  partFiles,
  partsText,
  resolveAgent,
  userMessage,
  type A2AAgent,
  type A2AMessage,
  type A2ATask,
  type Fetch,
} from '../../core/team/a2a-client.ts';
import { A2ALinks, contextKey, type A2ALink } from '../../core/team/a2a-links.ts';
import { loadTeams, memberOf, type LoadedTeam } from '../../core/team/brief.ts';
import { offeredTo, retryFor, teamIn } from '../../core/team/tasks.ts';
import { buildWorkBrief } from '../../core/team/work-brief.ts';
import { UsageError } from './errors.ts';
import type { RunnerSkip } from './runner.ts';

export interface A2AMembersInput {
  apply?: boolean;
  /** Only these channels. */
  channels?: string[];
  /** New pieces of work sent per round (default 5). */
  max?: number;
}

export interface A2AMemberView {
  project: string;
  member: string;
  identity: string;
  agent: string;
  keyEnv?: string;
  /** Its token in the hub's environment: set, missing, or none needed. Never the value. */
  key: 'set' | 'missing' | 'none';
  identityExists: boolean;
  /** Tasks and messages sent to it and not finished. */
  open: number;
}

export interface A2AJob {
  identity: string;
  member: string;
  project: string;
  channel: string;
  kind: 'message' | 'task';
  id: number;
  from: string;
  summary: string;
  /** With apply: what happened. */
  outcome?: string;
}

export interface A2AFollowed {
  identity: string;
  channel: string;
  kind: 'message' | 'task';
  id: number;
  /** The outside agent's state. */
  state: string;
  outcome?: string;
}

export interface A2AMembersResult {
  applied: boolean;
  members: A2AMemberView[];
  jobs: A2AJob[];
  followed: A2AFollowed[];
  skipped: RunnerSkip[];
  next: string;
}

export interface A2AMembersDeps {
  environment?: Record<string, string | undefined>;
  fetch?: Fetch;
}

const same = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase();
const FINAL_BOARD = ['completed', 'failed', 'canceled', 'rejected'];
const MAX_FILE_TEXT = 32 * 1024;
const MAX_FILES_TEXT = 128 * 1024;

/** The A2A members of the applied teams. */
export function a2aMembers(
  teams: LoadedTeam[],
  identities: Array<{ name: string }>,
  environment: Record<string, string | undefined>,
  links: A2ALink[] = [],
): A2AMemberView[] {
  const out: A2AMemberView[] = [];
  for (const team of teams) {
    for (const [member, m] of Object.entries(team.effective.members)) {
      if (m.kind !== 'a2a' || !m.agent) continue;
      out.push({
        project: team.applied.project,
        member,
        identity: m.identity,
        agent: m.agent,
        ...(m.keyEnv ? { keyEnv: m.keyEnv } : {}),
        key: !m.keyEnv ? 'none' : environment[m.keyEnv]?.trim() ? 'set' : 'missing',
        identityExists: identities.some((i) => same(i.name, m.identity)),
        open: links.filter((l) => same(l.identity, m.identity)).length,
      });
    }
  }
  return out;
}

/** The brief for an outside agent, with the text of the task's files. */
async function briefFor(
  env: Environment,
  exchange: Exchange,
  job: { project: string; member: string; channel: string; id: number },
  task: ExchangeTask,
) {
  const { brief } = await buildWorkBrief(env, {
    project: job.project,
    member: job.member,
    task: job.id,
    channel: job.channel,
  });
  // The title first: many agents take the first line as what the task is called.
  const out = [task.title, '', brief?.text ?? `# Your task: #${task.id} ${task.title}\n\n${task.text ?? ''}`];
  let total = 0;
  for (const f of task.files) {
    const got = await exchange.get(job.channel, f.name, f.version).catch(() => undefined);
    if (got?.text === undefined || got.text.length > MAX_FILE_TEXT || total + got.text.length > MAX_FILES_TEXT)
      continue;
    total += got.text.length;
    out.push(`\n## ${f.name} (version ${f.version})\n\n${got.text}`);
  }
  return redact(out.join('\n')).text;
}

/** Finds the work for the team's outside agents and, with apply, sends it and follows it. */
export async function a2aMembersCommand(
  env: Environment,
  input: A2AMembersInput = {},
  deps: A2AMembersDeps = {},
): Promise<A2AMembersResult> {
  const max = input.max ?? 5;
  if (!Number.isInteger(max) || max < 1 || max > 50) throw new UsageError('--max is 1 to 50.');
  const environment = deps.environment ?? process.env;
  const fetchFn: Fetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const exchange = new Exchange(env);
  const board = new TaskBoard(exchange);
  const store = new Identities(env);
  const { identities } = await store.list();
  const trust = await store.trustByName();
  const loaded = await loadTeams(env).catch((error: Error) => {
    throw new UsageError(`A2A members need a valid hub policy: ${error.message}`);
  });
  const teams = loaded.teams;
  const linkStore = new A2ALinks(env);
  const saved = await linkStore.read();
  const members = a2aMembers(teams, identities, environment, saved.links);
  const wanted = input.channels?.map((c) => c.trim().toLowerCase());

  type Job = A2AJob & { item: WorkItem };
  const jobs: Job[] = [];
  const skipped: RunnerSkip[] = [];
  const seen = new Set<string>();
  for (const a2a of members) {
    const identity = identities.find((i) => same(i.name, a2a.identity));
    if (!identity || seen.has(identity.name.toLowerCase())) continue;
    seen.add(identity.name.toLowerCase());
    const items = await workFor(exchange, identity, trust, input.channels, (channel, task) =>
      offeredTo(teams, channel, identity.name, task),
    );
    for (const item of items) {
      const skip = (why: string) =>
        skipped.push({ identity: identity.name, channel: item.channel, kind: item.kind, id: item.id, why });
      if (saved.links.some((l) => l.channel === item.channel && l.kind === item.kind && l.id === item.id)) continue;
      const team = teamIn(teams, item.channel, item.task?.project);
      const member = team ? memberOf(team.effective, identity.name) : undefined;
      const m = member ? team!.effective.members[member] : undefined;
      if (!team || !member || m?.kind !== 'a2a') {
        skip(`${identity.name} is not an A2A member of a team in ${item.channel}`);
        continue;
      }
      const fromTeam = Object.values(team.effective.members).some((x) => same(x.identity, item.from));
      if (item.remote && !item.trust && !(item.verified && fromTeam)) {
        skip(`from ${item.from}, a remote agent outside ${team.applied.project}; team work only goes out`);
        continue;
      }
      if (m.keyEnv && !environment[m.keyEnv]?.trim()) {
        skip(`${m.keyEnv} is not set in the hub's environment`);
        continue;
      }
      jobs.push({
        identity: identity.name,
        member,
        project: team.applied.project,
        channel: item.channel,
        kind: item.kind,
        id: item.id,
        from: item.from,
        summary: item.summary.length > 200 ? `${item.summary.slice(0, 200)}...` : item.summary,
        item,
      });
    }
  }
  const open = saved.links.filter((l) => !wanted || wanted.includes(l.channel));
  const strip = ({ item: _i, ...job }: Job): A2AJob => job;

  if (!input.apply) {
    return {
      applied: false,
      members,
      jobs: jobs.map(strip),
      followed: open.map((l) => ({ identity: l.identity, channel: l.channel, kind: l.kind, id: l.id, state: l.state })),
      skipped,
      next:
        jobs.length || open.length
          ? 'Run again with --apply to send the work and follow what was sent, or --apply --watch to keep going.'
          : skipped.length
            ? 'Nothing can go out now; the reasons are above.'
            : members.length
              ? 'Nothing addressed to the A2A members yet.'
              : 'No team has an A2A member ("kind": "a2a" with an agent address).',
    };
  }

  const pulse = new PulseStore(exchange);
  const agents = new Map<string, A2AAgent | Error>();
  const memberOfIdentity = (identity: string) => members.find((m) => same(m.identity, identity));
  const tokenOf = (identity: string) => {
    const m = memberOfIdentity(identity);
    return m?.keyEnv ? environment[m.keyEnv]?.trim() : undefined;
  };
  const agentOf = async (identity: string): Promise<A2AAgent> => {
    const key = identity.toLowerCase();
    if (!agents.has(key)) {
      const m = memberOfIdentity(identity);
      if (!m) agents.set(key, new A2AClientError(`${identity} is no longer an A2A member.`));
      else agents.set(key, await resolveAgent(m.agent, fetchFn, tokenOf(identity)).catch((e: Error) => e));
    }
    const got = agents.get(key)!;
    if (got instanceof Error) throw got;
    return got;
  };
  for (const a2a of members) {
    const team = teams.find((t) => t.applied.project === a2a.project);
    for (const channel of team?.effective.channels ?? []) await pulse.seen(channel, a2a.identity).catch(() => {});
  }
  // Replies to an agent the hub wakes go without a `to`, so two agents never answer each other forever.
  const woken = new Set([
    ...(await store.runnable()).map((i) => i.name.toLowerCase()),
    ...members.map((m) => m.identity.toLowerCase()),
    ...teams.flatMap((t) =>
      Object.values(t.effective.members)
        .filter((m) => m.kind === 'api')
        .map((m) => m.identity.toLowerCase()),
    ),
  ]);
  const retry = (channel: string) => (task: ExchangeTask, after: 'failed' | 'rejected') =>
    retryFor(teams, channel, task, after);

  /** A finished outside task: its text and files become the card's result. */
  async function finishTask(
    link: Pick<A2ALink, 'identity' | 'channel' | 'id'>,
    agent: A2AAgent,
    reply: A2ATask | A2AMessage,
  ) {
    const parts =
      reply.kind === 'task'
        ? [...(reply.artifacts ?? []).flatMap((a) => a.parts), ...(reply.status.message?.parts ?? [])]
        : reply.parts;
    const sections =
      reply.kind === 'task' && (reply.artifacts?.length ?? 0) > 1
        ? reply.artifacts!.map((a) => `## ${a.name ?? a.artifactId ?? 'Result'}\n\n${partsText(a.parts)}`).join('\n\n')
        : partsText(parts);
    const task = await board.get(link.channel, link.id);
    const job = {
      identity: link.identity,
      agent: `A2A agent ${agent.name}`,
      channel: link.channel,
      kind: 'task' as const,
      id: link.id,
      from: task.from,
      remote: true,
    };
    const author = { name: link.identity, remote: true, verified: true };
    if (task.reviewOf !== undefined) {
      await reportWork(exchange, job, 0, sections, false, retry(link.channel));
      return 'review given';
    }
    const files: string[] = [];
    const notes: string[] = [];
    for (const f of partFiles(parts)) {
      const name = `task-${link.id}-${f.name
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, '-')
        .replace(/^-+/, '')}`;
      try {
        files.push((await exchange.put(link.channel, name, f.data, undefined, author)).name);
      } catch (error) {
        notes.push(`${f.name} was not kept: ${(error as Error).message}`);
      }
    }
    const text = redact([sections, ...notes].filter(Boolean).join('\n\n')).text.trim();
    if (text)
      files.unshift(
        (
          await exchange.put(
            link.channel,
            `task-${link.id}-result.md`,
            new TextEncoder().encode(`${text}\n`),
            undefined,
            author,
          )
        ).name,
      );
    const after = await board.update(link.channel, { name: link.identity }, link.id, {
      state: 'completed',
      note: (text.length > 500 ? `${text.slice(0, 500)}...` : text || `Done by ${agent.name}.`).slice(0, 3900),
      ...(files.length ? { files } : {}),
    });
    return after.inReview !== undefined ? `task done, in review (task #${after.inReview})` : 'task completed';
  }

  /** Applies what the agent reports to the card; true when the link is finished. */
  async function applyToTask(
    link: A2ALink,
    agent: A2AAgent,
    reply: A2ATask | A2AMessage,
  ): Promise<{ done: boolean; outcome?: string }> {
    if (reply.kind === 'message') {
      const outcome = await finishTask(link, agent, reply);
      await pulse.end(link.channel, 'task', link.id, 0).catch(() => {});
      return { done: true, outcome };
    }
    const state = reply.status.state;
    const note = partsText(reply.status.message?.parts);
    if (state === 'completed') {
      const outcome = await finishTask(link, agent, reply);
      await pulse.end(link.channel, 'task', link.id, 0).catch(() => {});
      return { done: true, outcome };
    }
    if (state === 'input-required' || state === 'auth-required') {
      if (link.state !== 'input-required' && !(note && note === link.question)) {
        const question =
          note ||
          (state === 'auth-required' ? 'The agent needs a sign-in it does not have.' : 'The agent needs more input.');
        await board.update(link.channel, { name: link.identity }, link.id, {
          state: 'input-required',
          note: `${agent.name} asks: ${question}`.slice(0, 3900),
        });
        await linkStore.update(link, {
          state: 'input-required',
          asked: new Date().toISOString(),
          remote: reply.id,
          ...(note ? { question: note } : {}),
        });
        await pulse.end(link.channel, 'task', link.id, 0).catch(() => {});
        return { done: false, outcome: 'asks for input' };
      }
      return { done: false };
    }
    if (A2A_FINAL.includes(state) || state === 'unknown') {
      const task = await board.get(link.channel, link.id);
      await reportWork(
        exchange,
        {
          identity: link.identity,
          agent: `A2A agent ${agent.name}`,
          channel: link.channel,
          kind: 'task',
          id: link.id,
          from: task.from,
        },
        1,
        `${agent.name} reported ${state}.${note ? ` ${note}` : ''}`,
        false,
        retry(link.channel),
      );
      await pulse.end(link.channel, 'task', link.id, 1).catch(() => {});
      return { done: true, outcome: `the agent reported ${state}` };
    }
    // Submitted or working: pass on a new progress note.
    if (note && note !== link.note) {
      await board
        .progress(link.channel, { name: link.identity }, link.id, { note: note.slice(0, 300) })
        .catch(() => {});
      await linkStore.update(link, { note, state });
    } else if (state !== link.state) await linkStore.update(link, { state });
    await pulse.beat(link.channel, 'task', link.id, note ? [note.slice(0, 200)] : []).catch(() => {});
    return { done: false };
  }

  /** A chat answer: posted under the member's name, replying to the message. */
  async function answerChat(
    link: Pick<A2ALink, 'identity' | 'channel' | 'id'> & { from: string },
    agent: A2AAgent,
    text: string,
    failed = false,
  ) {
    const outcome = await reportWork(
      exchange,
      {
        identity: link.identity,
        agent: `A2A agent ${agent.name}`,
        channel: link.channel,
        kind: 'message',
        id: link.id,
        from: link.from,
      },
      failed ? 1 : 0,
      text,
      !woken.has(link.from.toLowerCase()),
    );
    await pulse.end(link.channel, 'message', link.id, failed ? 1 : 0).catch(() => {});
    return outcome.posted;
  }

  // 1. What was sent before.
  const followed: A2AFollowed[] = [];
  for (const link of open) {
    const record = (state: string, outcome?: string) =>
      followed.push({
        identity: link.identity,
        channel: link.channel,
        kind: link.kind,
        id: link.id,
        state,
        ...(outcome ? { outcome } : {}),
      });
    let agent: A2AAgent;
    try {
      agent = await agentOf(link.identity);
    } catch (error) {
      skipped.push({
        identity: link.identity,
        channel: link.channel,
        kind: link.kind,
        id: link.id,
        why: (error as Error).message,
      });
      continue;
    }
    const token = tokenOf(link.identity);
    const contextId = saved.contexts[contextKey(link.identity, link.channel)];
    try {
      if (link.kind === 'message') {
        const reply = asReply(await a2aCall(agent, 'tasks/get', { id: link.remote, historyLength: 0 }, fetchFn, token));
        const state = reply.kind === 'task' ? reply.status.state : 'completed';
        if (state === 'completed' || state === 'input-required' || state === 'auth-required') {
          const text =
            reply.kind === 'task'
              ? partsText([...(reply.artifacts ?? []).flatMap((a) => a.parts), ...(reply.status.message?.parts ?? [])])
              : partsText(reply.parts);
          record(state, await answerChat({ ...link, from: link.from ?? '' }, agent, text || '(no answer)'));
          await linkStore.remove(link);
        } else if (A2A_FINAL.includes(state)) {
          record(
            state,
            await answerChat({ ...link, from: link.from ?? '' }, agent, `${agent.name} reported ${state}.`, true),
          );
          await linkStore.remove(link);
        } else record(state);
        continue;
      }
      const task = await board.get(link.channel, link.id).catch(() => undefined);
      const answers =
        task && link.state === 'input-required'
          ? [
              ...(task.comments ?? []).map((c) => ({ by: c.by, time: c.time, text: c.text })),
              ...task.history.map((e) => ({ by: e.by, time: e.time, text: e.note ?? '' })),
            ]
              .filter((a) => a.text && !same(a.by, link.identity) && (!link.asked || a.time > link.asked))
              .sort((a, b) => (a.time < b.time ? -1 : 1))
          : [];
      // Answered with a decision (Answer in the app, a coordinator's answer_task): the outside task goes on.
      const back = task?.state === 'submitted' && answers.length > 0 && (!task.to || same(task.to, link.identity));
      if (!task || FINAL_BOARD.includes(task.state) || (!back && !same(task.owner, link.identity))) {
        // Canceled, reassigned or reopened on the board: the outside task stops too.
        if (!A2A_FINAL.includes(link.state)) {
          await a2aCall(agent, 'tasks/cancel', { id: link.remote }, fetchFn, token).catch(() => undefined);
        }
        await linkStore.remove(link);
        await pulse.end(link.channel, 'task', link.id, 1).catch(() => {});
        record(
          'canceled',
          `the card is ${task?.state ?? 'gone'}${task && !FINAL_BOARD.includes(task.state) ? ` with ${task.owner ?? 'nobody'}` : ''}; the agent's task was canceled`,
        );
        continue;
      }
      if (back || (task.state === 'input-required' && link.state === 'input-required')) {
        if (!answers.length) {
          record('input-required');
          continue;
        }
        const text = redact(answers.map((c) => `${c.by}: ${c.text}`).join('\n\n')).text;
        const reply = asReply(
          await a2aCall(
            agent,
            'message/send',
            {
              message: userMessage(text, { taskId: link.remote, ...(contextId ? { contextId } : {}) }),
              configuration: { blocking: false, historyLength: 0 },
            },
            fetchFn,
            token,
          ),
        );
        await board.claim(link.channel, { name: link.identity }, link.id, `answer sent to ${agent.name}`);
        await pulse
          .start(link.channel, { identity: link.identity, agent: `A2A agent ${agent.name}`, kind: 'task', id: link.id })
          .catch(() => {});
        await linkStore.update(link, {
          state: 'working',
          note: undefined,
          ...(reply.kind === 'task' ? { remote: reply.id } : {}),
        });
        const fresh = { ...link, state: 'working', note: undefined } as A2ALink;
        const applied = await applyToTask(fresh, agent, reply);
        if (applied.done) await linkStore.remove(link);
        record(reply.kind === 'task' ? reply.status.state : 'completed', applied.outcome ?? 'answer sent');
        continue;
      }
      const reply = asReply(await a2aCall(agent, 'tasks/get', { id: link.remote, historyLength: 0 }, fetchFn, token));
      const applied = await applyToTask(link, agent, reply);
      if (applied.done) await linkStore.remove(link);
      record(reply.kind === 'task' ? reply.status.state : 'completed', applied.outcome);
    } catch (error) {
      // The agent is unreachable for now: try again next round.
      skipped.push({
        identity: link.identity,
        channel: link.channel,
        kind: link.kind,
        id: link.id,
        why: (error as Error).message,
      });
    }
  }

  // 2. New work.
  const done: A2AJob[] = [];
  for (const job of jobs.slice(0, max)) {
    const pick = { identity: job.identity, channel: job.channel, kind: job.kind, id: job.id };
    let agent: A2AAgent;
    try {
      agent = await agentOf(job.identity);
    } catch (error) {
      skipped.push({ ...pick, why: (error as Error).message });
      continue;
    }
    const token = tokenOf(job.identity);
    const contextId = (await linkStore.read()).contexts[contextKey(job.identity, job.channel)];
    const label = `A2A agent ${agent.name}`;
    if (job.kind === 'message') {
      const text = redact(
        `${job.item.message?.text ?? job.summary}\n\n(${job.from} in channel ${job.channel}, in the team chat)`,
      ).text;
      try {
        const reply = asReply(
          await a2aCall(
            agent,
            'message/send',
            {
              message: userMessage(text, {
                ...(contextId ? { contextId } : {}),
                metadata: { fromHub: { channel: job.channel, message: job.id } },
              }),
              configuration: { blocking: false, acceptedOutputModes: ['text/plain'], historyLength: 0 },
            },
            fetchFn,
            token,
          ),
        );
        if (reply.contextId) await linkStore.setContext(job.identity, job.channel, reply.contextId);
        const state = reply.kind === 'task' ? reply.status.state : 'completed';
        if (reply.kind === 'message' || state === 'completed' || state === 'input-required') {
          const answer =
            reply.kind === 'task'
              ? partsText([...(reply.artifacts ?? []).flatMap((a) => a.parts), ...(reply.status.message?.parts ?? [])])
              : partsText(reply.parts);
          done.push({
            ...strip(job),
            outcome: await answerChat({ ...pick, from: job.from }, agent, answer || '(no answer)'),
          });
        } else {
          await pulse
            .start(job.channel, { identity: job.identity, agent: label, kind: 'message', id: job.id })
            .catch(() => {});
          await linkStore.add({
            ...pick,
            project: job.project,
            member: job.member,
            remote: (reply as A2ATask).id,
            state,
            sent: new Date().toISOString(),
            from: job.from,
          });
          done.push({ ...strip(job), outcome: `sent; the agent's task is ${state}` });
        }
      } catch (error) {
        skipped.push({ ...pick, why: (error as Error).message });
      }
      continue;
    }
    // A task: claim it for the member, then send its brief.
    try {
      await board.claim(job.channel, { name: job.identity }, job.id, `sent to ${agent.name} over A2A`);
    } catch (error) {
      skipped.push({ ...pick, why: (error as Error).message });
      continue;
    }
    await pulse
      .start(job.channel, { identity: job.identity, agent: label, kind: 'task', id: job.id, outside: true })
      .catch(() => {});
    const task = await board.get(job.channel, job.id);
    let reply: A2ATask | A2AMessage;
    try {
      const text = await briefFor(env, exchange, job, task);
      reply = asReply(
        await a2aCall(
          agent,
          'message/send',
          {
            message: userMessage(text, {
              ...(contextId ? { contextId } : {}),
              metadata: { fromHub: { project: job.project, channel: job.channel, task: job.id } },
            }),
            configuration: {
              blocking: false,
              acceptedOutputModes: ['text/plain', 'application/octet-stream'],
              historyLength: 0,
            },
          },
          fetchFn,
          token,
        ),
      );
    } catch (error) {
      const outcome = await reportWork(
        exchange,
        { identity: job.identity, agent: label, channel: job.channel, kind: 'task', id: job.id, from: job.from },
        1,
        `Could not send it to ${agent.name}: ${(error as Error).message}`,
        false,
        retry(job.channel),
      );
      await pulse.end(job.channel, 'task', job.id, 1).catch(() => {});
      done.push({ ...strip(job), outcome: outcome.posted });
      continue;
    }
    if (reply.contextId) await linkStore.setContext(job.identity, job.channel, reply.contextId);
    const link: A2ALink = {
      ...pick,
      kind: 'task',
      project: job.project,
      member: job.member,
      remote: reply.kind === 'task' ? reply.id : '',
      state: 'submitted',
      sent: new Date().toISOString(),
    };
    if (reply.kind === 'task') await linkStore.add(link);
    const applied = await applyToTask(link, agent, reply);
    if (applied.done && reply.kind === 'task') await linkStore.remove(link);
    done.push({
      ...strip(job),
      outcome:
        applied.outcome ?? `sent; the agent's task is ${reply.kind === 'task' ? reply.status.state : 'completed'}`,
    });
  }
  const left = Math.max(0, jobs.length - max);
  return {
    applied: true,
    members: a2aMembers(teams, identities, environment, (await linkStore.read()).links),
    jobs: done,
    followed,
    skipped,
    next: left > 0 ? `${left} more waiting; run again (or use --watch).` : 'Done for now.',
  };
}
