// `runner --hub <url>` (or `runner hub`): the runner on a computer other than
// the hub's. It takes one identity's work from the hub over the live link,
// with that identity's key from AGENT_HANDOFF_KEY, runs the identity's CLI
// agent here, and posts the result back:
//
//   list_my_work / wait_for_work -> claim_work -> run the agent -> post_result
//
// How the agent runs (which agent, the folder, write access, remote work) is
// set here with `runner config` and kept in this computer's runner.json; the
// hub never learns local paths. The same rules as the local runner decide
// read-only or write (cli/commands/runner.ts, decideJob): write only where
// this config allows it and the hub says the work is trusted.

import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { RunConfig, Trust } from '../../core/exchange/identities.ts';
import type { ExchangeTask } from '../../core/exchange/tasks.ts';
import type { WorkItem } from '../../core/exchange/work.ts';
import type { TaskContext } from '../../core/exchange/work-context.ts';
import { redact, type Environment } from '../../core/index.ts';
import { UsageError } from './errors.ts';
import { runCapture } from './handover-request.ts';
import { wasStopped, type StopSwitch } from './stop.ts';
import { startHeartbeat } from './run-activity.ts';
import { workCommand } from './work-start.ts';
import type { WorkTool } from './work-session.ts';
import type { RouteDecision } from '../../core/team/route.ts';
import {
  decideJob,
  runJob,
  runRouted,
  parseRunConfig,
  RUNNER_DEFAULTS,
  runnerPrompt,
  type RunnerJob,
  type RunnerResult,
  type RunnerSkip,
} from './runner.ts';

/** Environment variable holding the identity key a runner uses with a hub; read only at run time. */
export const KEY_ENV = 'AGENT_HANDOFF_KEY';

/** This computer's runner settings for a hub. */
export interface WorkerConfig {
  /** The hub's address, e.g. https://hub.example.ts.net. */
  hub?: string;
  /** How the identity's agent runs here. */
  run?: RunConfig;
}

export const workerConfigFile = (env: Environment) => path.join(env.dataDir, 'runner.json');

export async function readWorkerConfig(env: Environment): Promise<WorkerConfig> {
  try {
    const parsed = JSON.parse(await fs.readFile(workerConfigFile(env), 'utf8')) as WorkerConfig;
    return { ...(parsed.hub ? { hub: parsed.hub } : {}), ...(parsed.run ? { run: parsed.run } : {}) };
  } catch {
    return {};
  }
}

/** The MCP endpoint of a hub address: https only (http only for this computer), /mcp added when missing. */
export function hubEndpoint(address: string): string {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    throw new UsageError(`Not a URL: ${address}`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new UsageError('The hub address must use https (http only on this computer).');
  }
  if (url.search || url.hash) throw new UsageError('Give the hub address without a query or fragment.');
  if (!url.pathname.replace(/\/+$/, '').endsWith('/mcp')) url.pathname = `${url.pathname.replace(/\/+$/, '')}/mcp`;
  return url.toString();
}

export interface RunnerConfigInput {
  hub?: string;
  run?: string;
  cwd?: string;
  write?: boolean;
  fromRemote?: boolean;
}

/** `runner config [--hub <url>] [--run <agent> --cwd <folder> [--write] [--from-remote]]`: shows or changes runner.json. */
export async function runnerConfigCommand(
  env: Environment,
  input: RunnerConfigInput = {},
): Promise<{ config: WorkerConfig; file: string; changed: boolean }> {
  const file = workerConfigFile(env);
  const config = await readWorkerConfig(env);
  let changed = false;
  if (input.hub !== undefined) {
    hubEndpoint(input.hub);
    config.hub = input.hub.trim().replace(/\/+$/, '');
    changed = true;
  }
  if (input.run !== undefined) {
    const run = parseRunConfig({
      run: input.run,
      ...(input.cwd ? { cwd: path.resolve(input.cwd) } : {}),
      ...(input.write ? { write: true } : {}),
      ...(input.fromRemote ? { fromRemote: true } : {}),
    });
    if (run && !(await fs.stat(run.cwd).catch(() => undefined))?.isDirectory()) {
      throw new UsageError(`No folder ${run.cwd}.`);
    }
    if (run) config.run = run;
    else delete config.run;
    changed = true;
  }
  if (changed) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  }
  return { config, file, changed };
}

/** A connection to a hub: calls its tools and returns their JSON. */
export interface HubClient {
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

/** Connects to a hub's MCP endpoint with an identity key. Tests pass their own fetch. */
export async function connectHub(
  endpoint: string,
  key: string,
  fetchImpl?: (url: string | URL, init?: RequestInit) => Promise<Response>,
): Promise<HubClient> {
  const client = new Client({ name: 'agent-handoff-runner', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  try {
    await client.connect(transport);
  } catch (error) {
    const message = (error as Error).message;
    // Never echo the key; the hub's answer is enough.
    throw new UsageError(
      /401|Sign in/i.test(message)
        ? `The hub refused the key in ${KEY_ENV}. Check it, or make a new one on the hub: agent-handoff identity key <name>`
        : `Could not reach the hub at ${endpoint}: ${message}`,
    );
  }
  return {
    async call(tool, args) {
      const result = (await client.callTool({ name: tool, arguments: args })) as {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      const body = result.content?.find((c) => c.type === 'text')?.text ?? '';
      if (result.isError) {
        throw new UsageError(
          /Unknown tool|not found/i.test(body)
            ? `The hub has no ${tool} tool: its key must belong to an identity, and the hub must run agent-handoff with runners support.`
            : body,
        );
      }
      // Most tools answer JSON; some (get_brief as text) answer plain text.
      try {
        return JSON.parse(body) as unknown;
      } catch {
        return body;
      }
    },
    close: () => client.close(),
  };
}

/** An item as list_my_work sends it. */
interface HubItem {
  channel: string;
  kind: 'message' | 'task';
  id: number;
  from: string;
  remote: boolean;
  verified: boolean;
  trust?: Trust;
  summary: string;
  text?: string;
  tier?: string;
  criteria?: string[];
  reviewer?: string;
  reviewOf?: number;
  /** The hub's routing decision for this worker's agent. */
  route?: RouteDecision;
}

export interface HubRunnerInput {
  /** Hub address; else the one in runner.json. */
  hub?: string;
  /** The identity key (from AGENT_HANDOFF_KEY). */
  key?: string;
  apply?: boolean;
  max?: number;
  timeoutMinutes?: number;
  /** Wait this many seconds for work when there is none (wait_for_work), for --watch. */
  waitSeconds?: number;
  /** Ends the running agent and gives its work back to the hub. */
  stop?: StopSwitch;
}

export type HubRunnerResult = RunnerResult & { hub: string; identity?: string };

/** One round against a hub: lists (or waits for) the identity's work and, with apply, runs it. */
export async function hubRunnerCommand(
  env: Environment,
  input: HubRunnerInput,
  run = runCapture,
  connect: (endpoint: string, key: string) => Promise<HubClient> = connectHub,
): Promise<HubRunnerResult> {
  const config = await readWorkerConfig(env);
  const address = input.hub ?? config.hub;
  if (!address)
    throw new UsageError('Give the hub address: runner --hub <url>, or save it with runner config --hub <url>.');
  const endpoint = hubEndpoint(address);
  if (!config.run) {
    throw new UsageError(
      'Set how the agent runs on this computer first: agent-handoff runner config --run claude|codex|gemini --cwd <folder> [--write]',
    );
  }
  if (!input.key)
    throw new UsageError(
      `Set ${KEY_ENV} to the identity's key (from agent-handoff identity add ... --key on the hub).`,
    );
  const max = input.max ?? RUNNER_DEFAULTS.max;
  if (!Number.isInteger(max) || max < 1 || max > 50) throw new UsageError('--max is 1 to 50.');
  const minutes = input.timeoutMinutes ?? RUNNER_DEFAULTS.timeoutMinutes;
  if (!(minutes > 0 && minutes <= 240)) throw new UsageError('--timeout is 1 to 240 minutes.');

  const hub = await connect(endpoint, input.key);
  try {
    const listed = (await hub.call(
      input.waitSeconds ? 'wait_for_work' : 'list_my_work',
      input.waitSeconds ? { seconds: input.waitSeconds, agent: config.run.agent } : { agent: config.run.agent },
    )) as { identity: string; items: HubItem[] };
    const identity = listed.identity;
    const jobs: Array<RunnerJob & { text: string; task?: ExchangeTask }> = [];
    const skipped: RunnerSkip[] = [];
    for (const item of listed.items) {
      const decided = decideJob(identity, config.run, item as WorkItem, item.route);
      if ('why' in decided) skipped.push(decided);
      else {
        const { message: _m, task: _t, ...job } = decided;
        jobs.push({
          ...job,
          text: item.text ?? item.summary,
          // The prompt needs the task's title and text; the rest stays on the hub.
          ...(item.kind === 'task'
            ? {
                task: {
                  id: item.id,
                  title: item.summary,
                  ...(item.text ? { text: item.text } : {}),
                  ...(item.criteria ? { criteria: item.criteria } : {}),
                  ...(item.reviewer ? { reviewer: item.reviewer } : {}),
                  ...(item.reviewOf !== undefined ? { reviewOf: item.reviewOf } : {}),
                } as ExchangeTask,
              }
            : {}),
        });
      }
    }
    const strip = ({ text: _x, task: _t, ...job }: (typeof jobs)[number]): RunnerJob => job;
    const base = { hub: endpoint, identity, identities: 1 };
    if (!input.apply) {
      return {
        ...base,
        applied: false,
        jobs: jobs.map(strip),
        skipped,
        next: jobs.length
          ? 'Run again with --apply to wake the agent for these (it uses your own plan), or --apply --watch to keep going.'
          : `Nothing waiting for ${identity} on the hub.`,
      };
    }
    // The identity's brief from the hub, per channel; a hub without team tools, or no team, gives none.
    const briefs = new Map<string, Promise<string | undefined>>();
    const briefOf = (channel: string) => {
      if (!briefs.has(channel)) {
        briefs.set(
          channel,
          hub.call('get_brief', { channel, format: 'text' }).then(
            (value) => (typeof value === 'string' && value.startsWith('# Brief') ? value : undefined),
            () => undefined,
          ),
        );
      }
      return briefs.get(channel)!;
    };
    const done: RunnerJob[] = [];
    const work = async (job: (typeof jobs)[number]) => {
      const claim = (await hub.call('claim_work', {
        channel: job.channel,
        kind: job.kind,
        id: job.id,
        agent: job.agent,
      })) as {
        claimed: boolean;
        why?: string;
        context?: TaskContext;
      };
      if (!claim.claimed) {
        skipped.push({
          identity,
          channel: job.channel,
          kind: job.kind,
          id: job.id,
          why: claim.why ?? 'taken already',
        });
        return;
      }
      const brief = await briefOf(job.channel);
      // The hub says which tools this work gives; a hub from before them has none.
      const { channel, kind, id, write } = job;
      const tools = await hub.call('use_work_tool', { channel, kind, id, write }).then(
        (answer) => (answer as { tools: WorkTool[] }).tools,
        () => undefined,
      );
      const server = tools && workCommand(env, { identity, channel, kind, id, write, hub: endpoint });
      const prompt = runnerPrompt(job, {
        text: job.text,
        ...(claim.context ? { context: claim.context } : {}),
        ...(job.task ? { task: job.task } : {}),
        ...(brief ? { brief } : {}),
        ...(tools ? { tools } : {}),
      });
      // Heartbeats and activity lines go to the hub while the agent runs.
      const began = Date.now();
      const beats = startHeartbeat((activity) =>
        hub.call('heartbeat_work', { channel: job.channel, kind: job.kind, id: job.id, activity }),
      );
      const ran = await runRouted(job, prompt, (args) =>
        runJob(
          run,
          job,
          args,
          prompt,
          { timeoutMs: minutes * 60_000, ...(input.stop ? { signal: input.stop.signal } : {}) },
          beats.activity,
          server,
          true,
        ),
      );
      await beats.stop();
      const { exitCode, stdout } = ran;
      if (await wasStopped(input.stop, exitCode)) {
        const outcome = (await hub.call('release_work', { channel, kind, id }).catch((error: Error) => ({
          exitCode: -1,
          posted: `stopped, but the hub was not told: ${error.message}`,
        }))) as RunnerJob['outcome'];
        done.push({ ...strip(job), ...(outcome ? { outcome } : {}) });
        return;
      }
      // Redacted here before it leaves this computer, and again on the hub.
      const outcome = (await hub.call('post_result', {
        channel: job.channel,
        kind: job.kind,
        id: job.id,
        output: redact(stdout.trim()).text,
        exitCode,
        agent: job.agent,
        ...(ran.routing?.choice ? { alias: ran.routing.choice.alias, attempts: ran.routing.attempts ?? 1 } : {}),
        usage: { ...ran.usage, durationMs: Date.now() - began },
      })) as RunnerJob['outcome'];
      done.push({
        ...strip(job),
        ...(tools ? { tools } : {}),
        ...(ran.routing ? { routing: ran.routing } : {}),
        ...(outcome ? { outcome } : {}),
      });
    };
    for (const job of jobs.slice(0, max)) {
      if (input.stop?.stopped) break;
      await (input.stop ? input.stop.during(() => work(job)) : work(job));
    }
    const left = Math.max(0, jobs.length - max);
    return {
      ...base,
      applied: true,
      jobs: done,
      skipped,
      next: left > 0 ? `${left} more waiting; run again (or use --watch).` : 'Done for now.',
    };
  } finally {
    await hub.close().catch(() => {});
  }
}
