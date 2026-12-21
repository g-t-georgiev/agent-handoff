// Model routing (docs/TEAM_ORCHESTRATION.md, phase 4): a task's tier, chosen by
// whoever posted it, becomes a model for the member that runs it.
//
//   tier  ->  the alias the project names for the member's vendor in that tier
//         ->  the model id (and effort) hub policy gives the alias, with its fallbacks
//
// It is refused, with the reason, when the member may not run that tier, the
// project has no such tier, or the tier has no model for the member's vendor.
// The router never picks a lower tier on its own. Without a tier, or outside
// any team, the CLI runs its own default model.
//
// Every run is logged in <channel>/routing.jsonl (tier, alias, model, fallback,
// outcome), so the operator can see later where a lower tier would have done.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Exchange } from '../exchange/exchange.ts';
import type { RunAgent } from '../exchange/identities.ts';
import type { LoadedTeam } from './brief.ts';
import { memberOf } from './brief.ts';
import { audit } from '../exchange/audit.ts';
import type { HubPolicy, Vendor } from './schema.ts';

/** The vendor of each CLI agent the runner starts. */
export const AGENT_VENDOR: Record<RunAgent, Vendor> = { claude: 'claude', codex: 'openai', gemini: 'google' };

export interface ModelChoice {
  alias: string;
  model: string;
  effort?: 'low' | 'medium' | 'high';
}

export interface Route {
  project?: string;
  member?: string;
  tier?: string;
  /** The model to start with; absent: the CLI's default. */
  choice?: ModelChoice;
  /** Fallbacks in order, when the model is not available to the account. */
  fallbacks: ModelChoice[];
  /** Why there is no model choice, when there is none. */
  note?: string;
}

export type RouteDecision = { route: Route } | { refused: string };

/** The fallback chain of an alias, as policy defines it (vendor and cycles were checked with the policy). */
function chain(policy: HubPolicy, alias: string): ModelChoice[] {
  const out: ModelChoice[] = [];
  const seen = new Set<string>();
  let next: string | undefined = alias;
  while (next && !seen.has(next)) {
    seen.add(next);
    const model: HubPolicy['models'][string] | undefined = policy.models[next];
    if (!model) break;
    out.push({ alias: next, model: model.id, ...(model.effort ? { effort: model.effort } : {}) });
    next = model.fallback;
  }
  return out;
}

/** Picks the model for a piece of work, or refuses it with the reason. */
export function routeWork(
  loaded: { policy: HubPolicy; teams: LoadedTeam[] },
  work: { identity: string; channel: string; tier?: string } & ({ agent: RunAgent } | { vendor: Vendor }),
): RouteDecision {
  const team = loaded.teams.find(
    (t) => t.effective.channels.includes(work.channel) && memberOf(t.effective, work.identity) !== undefined,
  );
  if (!team) {
    return {
      route: {
        fallbacks: [],
        ...(work.tier
          ? {
              tier: work.tier,
              note: `no team in ${work.channel} has ${work.identity} as a member; the CLI's default model`,
            }
          : {}),
      },
    };
  }
  const { effective } = team;
  const member = memberOf(effective, work.identity)!;
  const base = { project: team.applied.project, member };
  if (!work.tier) return { route: { ...base, fallbacks: [], note: "no tier; the CLI's default model" } };
  const tier = work.tier;
  const byVendor = effective.tiers[tier];
  if (!byVendor) {
    return {
      refused: `${team.applied.project} has no tier ${tier} (its tiers: ${Object.keys(effective.tiers).join(', ') || 'none'})`,
    };
  }
  const allowed = effective.members[member]!.tiers;
  if (allowed?.length && !allowed.includes(tier)) {
    return {
      refused: `${member} may not run ${tier} tasks in ${team.applied.project} (its tiers: ${allowed.join(', ')})`,
    };
  }
  const vendor = 'vendor' in work ? work.vendor : AGENT_VENDOR[work.agent];
  const alias = byVendor[vendor];
  if (!alias) {
    return {
      refused: `the ${tier} tier of ${team.applied.project} has no ${vendor} model for ${member} (it runs ${'vendor' in work ? `the ${vendor} API` : work.agent})`,
    };
  }
  const [choice, ...fallbacks] = chain(loaded.policy, alias);
  if (!choice) return { refused: `hub policy has no model alias ${alias}` };
  return { route: { ...base, tier, choice, fallbacks } };
}

/**
 * Command-line arguments that start a CLI agent on a model. Claude Code takes --model;
 * Codex takes -m and, for effort, the model_reasoning_effort config override; Gemini CLI
 * takes -m. Codex's go after its exec subcommand.
 */
export function withModel(agent: RunAgent, args: readonly string[], choice: ModelChoice | undefined): string[] {
  if (!choice) return [...args];
  if (agent === 'claude') return ['--model', choice.model, ...args];
  if (agent === 'gemini') return ['-m', choice.model, ...args];
  const flags = ['-m', choice.model, ...(choice.effort ? ['-c', `model_reasoning_effort="${choice.effort}"`] : [])];
  return args[0] === 'exec' ? ['exec', ...flags, ...args.slice(1)] : [...flags, ...args];
}

/** True when an agent's output says the model it was started on is not available to the account. */
export function modelUnavailable(output: string): boolean {
  return /model\b[^\n]{0,80}\b(not found|not available|unavailable|does not exist|not supported|unsupported|no access|not have access|invalid)/i.test(
    output,
  );
}

export interface RoutingEntry {
  time: string;
  kind: 'message' | 'task';
  id: number;
  identity: string;
  /** The CLI agent, or "<vendor> API" for an API worker. */
  agent: string;
  project?: string;
  member?: string;
  tier?: string;
  alias?: string;
  model?: string;
  /** The alias first chosen, when a fallback ran instead. */
  fellBackFrom?: string;
  attempts: number;
  exitCode: number;
  outcome: 'done' | 'failed';
}

/** Appends a run to the channel's routing log. */
export async function logRouting(
  exchange: Exchange,
  channel: string,
  entry: Omit<RoutingEntry, 'time'>,
): Promise<void> {
  const dir = exchange.channelDir(channel);
  await fs.mkdir(dir, { recursive: true });
  await exchange.withLock(channel, async () => {
    await fs.appendFile(
      path.join(dir, 'routing.jsonl'),
      `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`,
      {
        mode: 0o600,
      },
    );
  });
  await audit(exchange.dataDir, {
    actor: entry.identity,
    action: 'run',
    channel,
    kind: entry.kind,
    id: entry.id,
    ...(entry.project ? { project: entry.project } : {}),
    text: `${entry.agent} ran ${entry.kind} #${entry.id}${entry.model ? ` on ${entry.model}` : ''}${entry.tier ? ` (tier ${entry.tier})` : ''}${entry.fellBackFrom ? ` after ${entry.fellBackFrom}` : ''}: ${entry.outcome}, exit ${entry.exitCode}`,
  });
}

/** The routing log of a channel, newest last. */
export async function readRouting(exchange: Exchange, channel: string): Promise<RoutingEntry[]> {
  try {
    const text = await fs.readFile(path.join(exchange.channelDir(channel), 'routing.jsonl'), 'utf8');
    return text
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as RoutingEntry];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
