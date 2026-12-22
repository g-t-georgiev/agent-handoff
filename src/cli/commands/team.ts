// `agent-handoff team check|apply|show|diff`: a project's team configuration
// (.agent-handoff/team.json in its repository) on this hub.
//
//   team check <file>            the file against the schema, hub policy and the
//                                hub's identities: errors, what the hub narrows,
//                                warnings
//   team apply <file> [--apply]  what would change; with --apply, stores it as
//                                the project's active configuration (a new
//                                version), with the text of rules.files read
//                                from the repository now
//   team show [project]          the applied configurations, or one of them
//                                checked against today's policy
//   team diff <project> <file>   what applying the file would change
//
// Only these commands, run by the hub's operator, apply a configuration; no
// agent tool does (docs/TEAM_ORCHESTRATION.md, section 6.2).

import fs from 'node:fs/promises';
import path from 'node:path';
import { checkChannel, Exchange, ExchangeError } from '../../core/exchange/exchange.ts';
import { Identities, USER_NAME, type IdentityView } from '../../core/exchange/identities.ts';
import type { Environment } from '../../core/index.ts';
import {
  aliasAllowed,
  checkTeam,
  checkTeamText,
  DEFAULT_POLICY,
  parseJson,
  parseTeam,
  TeamError,
  type ConfigNote,
} from '../../core/team/check.ts';
import { briefsFor, briefText, loadTeams, type Brief } from '../../core/team/brief.ts';
import { budgetState, readUsage, reportBy, type BudgetState, type ReportRow } from '../../core/team/usage.ts';
import { diffConfig, type ConfigChange } from '../../core/team/diff.ts';
import type { HubPolicy, TeamConfig } from '../../core/team/schema.ts';
import {
  hashText,
  loadPolicy,
  RULES_FILE_LIMIT,
  TeamStore,
  type AppliedSummary,
  type AppliedTeam,
} from '../../core/team/store.ts';
import { UsageError } from './errors.ts';
import { buildStandup, postStandup, type Standup } from '../../core/team/standup.ts';
import { AUDIT_ACTIONS, readAudit, type AuditEntry } from '../../core/exchange/audit.ts';
import type { LoadedTeam } from '../../core/team/brief.ts';

export const TEAM_USAGE = [
  'Use:',
  '  agent-handoff team init [file] --project <name> --channel <a,b> [--apply] [--force]',
  '                                              A starter team.json from this hub (written with --apply)',
  '  agent-handoff team save <file> < team.json  Write a team.json from standard input (checked first)',
  '  agent-handoff team check <file>             Check a team configuration against this hub',
  '  agent-handoff team apply <file> [--apply]   Preview, or store it as the active configuration',
  '  agent-handoff team show [project]           Applied configurations, or one of them',
  '  agent-handoff team show --channel <name>    The configurations of the teams working in a channel',
  '  agent-handoff team diff <project> <file>    What applying the file would change',
  "  agent-handoff team brief <project> <member> A member's brief, as its agent gets it",
  '  agent-handoff team report <project> [--since <date>] [--by member|tier|model|day]  Usage and budgets',
  '  agent-handoff team standup <project> [--since <date>] [--post]  Done, in progress, in review, blocked',
  '  agent-handoff team audit [<project>] [--since <date>] [--action <a,b>] [--actor <name>] [--limit <n>]',
].join('\n');

export interface TeamInput {
  action?: string;
  /** The configuration file (check, apply, diff). */
  file?: string;
  /** The project (show, diff, init). */
  project?: string;
  /** apply: store it, not just preview. */
  apply?: boolean;
  /** apply: the repository the rules files are read from (default: the folder holding .agent-handoff/). */
  repo?: string;
  /** show: only the configurations whose channels include this one, in full (for its team room). */
  channel?: string;
  /** brief: the member or identity. */
  member?: string;
  /** check and save: the configuration text, instead of reading the file. */
  text?: string;
  /** init: the channels (default: the project name). */
  channels?: string[];
  /** init and save: replace an existing file. */
  force?: boolean;
  /** apply: a first message for the team, posted to the lead after the configuration is applied. */
  goal?: string;
  /** report: from this date or time (default: the last 7 days). */
  since?: string;
  /** report: how to group the usage (default: member). */
  by?: string;
  /** standup: post it to the team's channel and tell the operator. */
  post?: boolean;
  /** audit: only these actions. */
  actions?: string[];
  /** audit: only this actor. */
  actor?: string;
  /** audit: at most this many entries, newest first (default 200). */
  limit?: number;
}

export interface TeamStandupResult {
  action: 'standup';
  standup: Standup;
  /** The message id, when posted. */
  posted?: number;
}

export interface TeamAuditResult {
  action: 'audit';
  project?: string;
  entries: AuditEntry[];
}

export const REPORT_BY = ['member', 'tier', 'model', 'day'] as const;

export interface TeamReportResult {
  action: 'report';
  project: string;
  since: string;
  by: (typeof REPORT_BY)[number];
  rows: ReportRow[];
  total: ReportRow;
  /** Today, against the budgets. */
  budget: BudgetState;
  /** Usage the hub cannot see. */
  note: string;
}

export interface TeamCheckResult {
  action: 'check';
  /** The file checked; absent when text was given. */
  file?: string;
  project?: string;
  ok: boolean;
  notes: ConfigNote[];
  effective?: TeamConfig;
  /** The version active on this hub, and what applying this would change. */
  current?: number;
  changes?: ConfigChange[];
}

export interface TeamInitResult {
  action: 'init';
  file: string;
  /** The starter, as it is (or would be) written. */
  text: string;
  written: boolean;
  /** The starter checked against this hub. */
  ok: boolean;
  notes: ConfigNote[];
}

export interface TeamSaveResult {
  action: 'save';
  file: string;
  written: true;
  /** A file was there and was replaced. */
  replaced: boolean;
}

export interface TeamApplyResult {
  action: 'apply';
  file: string;
  project?: string;
  ok: boolean;
  notes: ConfigNote[];
  /** The version active now, before this apply. */
  current?: number;
  changes: ConfigChange[];
  /** The file is the active version already. */
  unchanged: boolean;
  applied: boolean;
  /** The version stored by --apply. */
  version?: number;
  /** Rules files read from the repository, with their size. */
  files: Array<{ name: string; chars: number }>;
  /** The id of the goal message posted after applying. */
  posted?: number;
}

/**
 * An applied configuration as shown: rules files by name and size, not their text, and
 * (for a room) the configuration as the hub runs it today, narrowed by hub policy.
 */
export type AppliedView = Omit<AppliedTeam, 'files'> & {
  files: Array<{ name: string; chars: number }>;
  effective?: TeamConfig;
};

export interface TeamShowResult {
  action: 'show';
  teams?: AppliedSummary[];
  /** With a channel: the configurations of the teams working in it. */
  applied?: AppliedView[];
  team?: AppliedView;
  /** The applied configuration checked against today's hub policy and identities. */
  ok?: boolean;
  notes?: ConfigNote[];
  effective?: TeamConfig;
  history?: Array<{ version: number; hash: string; appliedAt: string; source?: string }>;
}

export interface TeamBriefResult {
  action: 'brief';
  brief: Brief;
  text: string;
}

export interface TeamDiffResult {
  action: 'diff';
  project: string;
  file: string;
  current?: number;
  changes: ConfigChange[];
}

export type TeamResult =
  | TeamStandupResult
  | TeamAuditResult
  | TeamReportResult
  | TeamCheckResult
  | TeamApplyResult
  | TeamShowResult
  | TeamDiffResult
  | TeamInitResult
  | TeamSaveResult
  | TeamBriefResult;

/** The rule files a starter includes when the repository has them. */
export const RULE_FILES = ['AGENTS.md', 'CONTRIBUTING.md', 'CLAUDE.md'] as const;

/**
 * Where a team configuration may be written: a file named team.json in a folder named
 * .agent-handoff. The app can ask the server to write one, so nothing else is allowed.
 */
export function checkConfigPath(fileArg: string): string {
  const file = path.resolve(fileArg);
  if (path.basename(file) !== 'team.json' || path.basename(path.dirname(file)) !== '.agent-handoff') {
    throw new UsageError(
      `A team configuration is written only as .agent-handoff/team.json in a project folder, not ${file}.`,
    );
  }
  return file;
}

const SIZE_ALIAS: Array<[string, RegExp]> = [
  ['light', /(small|mini|lite|light|haiku|flash)/],
  ['standard', /(medium|standard|sonnet)/],
  ['heavy', /(large|max|heavy|opus|pro)/],
];

/**
 * A starter configuration for a project on this hub: its identities that can reach the
 * project's channels as members, tiers from the hub's aliases, the rule files the
 * repository has. A draft to edit, not a decision: everyone starts as a worker.
 */
export function starterTeam(input: {
  project: string;
  channels: string[];
  identities: IdentityView[];
  policy: HubPolicy;
  ruleFiles: string[];
}): Record<string, unknown> {
  const reach = (i: IdentityView) => i.channels.includes('*') || input.channels.some((c) => i.channels.includes(c));
  const members: Record<string, unknown> = {};
  for (const i of input.identities.filter(reach)) {
    const connector = i.clients.length > 0 && !i.run;
    members[i.name] = {
      identity: i.name,
      kind: connector ? 'connector' : 'cli',
      role: 'worker',
      ...(!connector && i.run?.write ? { write: true } : {}),
    };
  }
  if (!Object.keys(members).length) {
    members.Lead = { identity: 'Lead', kind: 'connector', role: 'coordinator' };
  }
  const tiers: Record<string, Record<string, string>> = {};
  for (const [alias, model] of Object.entries(input.policy.models)) {
    if (!aliasAllowed(input.policy, alias)) continue;
    const tier = SIZE_ALIAS.find(([, re]) => re.test(alias) || re.test(model.id))?.[0] ?? 'standard';
    tiers[tier] ??= {};
    tiers[tier]![model.vendor] ??= alias;
  }
  const daily = input.policy.ceilings.daily;
  return {
    $schema: 'https://github.com/g-t-georgiev/agent-handoff/schema/team.schema.json',
    version: 1,
    project: input.project,
    channels: input.channels,
    rules: { all: [], files: input.ruleFiles },
    tiers,
    ...(daily ? { budget: { daily } } : {}),
    members,
  };
}

async function readText(file: string): Promise<string> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    throw new UsageError(`Cannot read ${file}.`);
  }
}

/** Writes a team.json, making .agent-handoff/; refuses to replace one unless forced. True when it replaced one. */
async function writeConfig(file: string, text: string, force?: boolean): Promise<boolean> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const existed = Boolean(await fs.stat(file).catch(() => undefined));
  if (existed && !force) throw new UsageError(`${file} exists already; edit it, or replace it with --force.`);
  await fs.writeFile(file, text);
  return existed;
}

/** The repository of a configuration file: the folder holding .agent-handoff/, else the file's folder. */
export function repoOf(file: string): string {
  const dir = path.dirname(file);
  return path.basename(dir) === '.agent-handoff' ? path.dirname(dir) : dir;
}

const viewOf = (applied: AppliedTeam): AppliedView => ({
  ...applied,
  files: Object.entries(applied.files).map(([name, text]) => ({ name, chars: text.length })),
});

async function check(env: Environment, fileArg: string | undefined, given?: string) {
  if (!fileArg && given === undefined) throw new UsageError(TEAM_USAGE);
  const file = fileArg ? path.resolve(fileArg) : undefined;
  const text = given ?? (await readText(file!));
  const policy = await loadPolicy(env).catch((error: Error) => {
    throw new UsageError(error.message);
  });
  const { identities } = await new Identities(env).list();
  return { file, text, ...checkTeamText(text, policy, identities) };
}

export async function teamCommand(env: Environment, input: TeamInput = {}): Promise<TeamResult> {
  const store = new TeamStore(env);
  const action = input.action ?? 'show';
  try {
    switch (action) {
      case 'check': {
        const { file, ok, notes, effective, config } = await check(env, input.file, input.text);
        const current = config ? await store.get(config.project) : undefined;
        return {
          action,
          ...(file ? { file } : {}),
          ...(config ? { project: config.project, changes: diffConfig(current?.config, config) } : {}),
          ...(current ? { current: current.version } : {}),
          ok,
          notes,
          ...(effective ? { effective } : {}),
        };
      }
      case 'init': {
        const file = checkConfigPath(input.file ?? path.join('.agent-handoff', 'team.json'));
        if (!input.project) throw new UsageError(TEAM_USAGE);
        const project = input.project.trim().toLowerCase();
        const channels = (input.channels?.length ? input.channels : [project]).map((c) => checkChannel(c));
        const policy = await loadPolicy(env).catch((error: Error) => {
          throw new UsageError(error.message);
        });
        const { identities } = await new Identities(env).list();
        const repo = repoOf(file);
        const ruleFiles: string[] = [];
        for (const name of RULE_FILES) {
          if ((await fs.stat(path.join(repo, name)).catch(() => undefined))?.isFile()) ruleFiles.push(name);
        }
        const text = `${JSON.stringify(starterTeam({ project, channels, identities, policy, ruleFiles }), null, 2)}\n`;
        const checked = checkTeamText(text, policy, identities);
        let written = false;
        if (input.apply) {
          await writeConfig(file, text, input.force);
          written = true;
        }
        return { action, file, text, written, ok: checked.ok, notes: checked.notes };
      }
      case 'save': {
        const file = checkConfigPath(input.file ?? '');
        if (input.text === undefined) throw new UsageError(TEAM_USAGE);
        const json = parseJson(input.text);
        const parsed = json.notes.length ? json : parseTeam(json.value);
        const first = parsed.notes[0];
        if (first) throw new UsageError(`Not saved: ${first.path}: ${first.message}`);
        const text = input.text.endsWith('\n') ? input.text : `${input.text}\n`;
        const replaced = await writeConfig(file, text, input.force);
        return { action, file, written: true, replaced };
      }
      case 'apply': {
        const checked = await check(env, input.file);
        const file = checked.file!;
        const { config } = checked;
        const notes = [...checked.notes];
        const files: Record<string, string> = {};
        if (config) {
          const repo = path.resolve(input.repo ?? repoOf(file));
          for (const name of config.rules.files) {
            const target = path.resolve(repo, name);
            if (path.relative(repo, target).startsWith('..')) continue;
            try {
              const stat = await fs.stat(target);
              if (!stat.isFile()) throw new Error('not a file');
              if (stat.size > RULES_FILE_LIMIT * 4) throw new Error('too large');
              files[name] = await fs.readFile(target, 'utf8');
            } catch {
              notes.push({ level: 'error', path: 'rules.files', message: `Cannot read ${name} in ${repo}.` });
            }
          }
        }
        const ok = checked.ok && !notes.some((n) => n.level === 'error');
        const current = config ? await store.get(config.project) : undefined;
        const hash = hashText(checked.text);
        const unchanged = Boolean(current && current.hash === hash);
        const base = {
          action,
          file,
          ...(config ? { project: config.project } : {}),
          ok,
          notes,
          ...(current ? { current: current.version } : {}),
          changes: config ? diffConfig(current?.config, config) : [],
          unchanged,
          files: Object.entries(files).map(([name, text]) => ({ name, chars: text.length })),
        } satisfies Omit<TeamApplyResult, 'applied'>;
        if (!input.apply || !ok || unchanged || !config) return { ...base, applied: false };
        const applied = await store.apply(config, { hash, source: file, files });
        // Its rooms are there from the start, for the app to open and the agents to post in.
        const exchange = new Exchange(env);
        for (const channel of config.channels) await exchange.ensureChannel(channel);
        let posted: number | undefined;
        const goal = input.goal?.trim();
        if (goal) {
          // The goal goes to the lead coordinator as its first decision, in the project's first channel.
          const message = await exchange.post(
            config.channels[0]!,
            USER_NAME,
            goal,
            config.lead ? { to: config.members[config.lead]?.identity ?? config.lead } : {},
          );
          posted = message.id;
        }
        return { ...base, applied: true, version: applied.version, ...(posted !== undefined ? { posted } : {}) };
      }
      case 'show': {
        if (input.channel) {
          const applied = await teamsForChannel(env, checkChannel(input.channel));
          return {
            action,
            teams: (await store.list()).filter((t) => applied.some((a) => a.project === t.project)),
            applied,
          };
        }
        if (!input.project) return { action, teams: await store.list() };
        const applied = await store.get(input.project);
        if (!applied)
          throw new UsageError(
            `No configuration applied for ${input.project}. Apply one with: agent-handoff team apply <file> --apply`,
          );
        const policy = await loadPolicy(env).catch((error: Error) => {
          throw new UsageError(error.message);
        });
        const { identities } = await new Identities(env).list();
        const now = checkTeam(applied.config, policy, identities);
        const history = (await store.history(input.project)).map(({ project: _p, ...h }) => h);
        return {
          action,
          team: viewOf(applied),
          ok: now.ok,
          notes: now.notes,
          ...(now.effective ? { effective: now.effective } : {}),
          history,
        };
      }
      case 'brief': {
        if (!input.project || !input.member) throw new UsageError(TEAM_USAGE);
        const [brief] = await briefsFor(env, input.member, { project: input.project });
        if (!brief)
          throw new UsageError(
            `${input.member} is not a member of ${input.project}, or it has no valid configuration today.`,
          );
        return { action, brief, text: briefText(brief) };
      }
      case 'diff': {
        if (!input.project || !input.file) throw new UsageError(TEAM_USAGE);
        const file = path.resolve(input.file);
        // Only the file's shape matters here, not what this hub allows.
        const parsed = checkTeamText(await readText(file), DEFAULT_POLICY);
        if (!parsed.config) {
          const first = parsed.notes[0];
          throw new UsageError(
            `${file} is not a valid team configuration${first ? ` (${first.path}: ${first.message})` : ''}.`,
          );
        }
        if (parsed.config.project !== input.project) {
          throw new UsageError(`${file} is for project ${parsed.config.project}, not ${input.project}.`);
        }
        const current = await store.get(input.project);
        return {
          action,
          project: input.project,
          file,
          ...(current ? { current: current.version } : {}),
          changes: diffConfig(current?.config, parsed.config),
        };
      }
      case 'standup': {
        if (!input.project) throw new UsageError(TEAM_USAGE);
        const since = input.since ? new Date(input.since) : undefined;
        if (since && Number.isNaN(since.getTime())) throw new UsageError(`--since: not a date: ${input.since}`);
        const { teams } = await loadTeams(env);
        const team = teams.find((t) => t.applied.project === input.project);
        if (!team) throw new UsageError(`No applied configuration for ${input.project}.`);
        const exchange = new Exchange(env);
        const standup = await buildStandup(exchange, team, since ? { since } : {});
        const posted = input.post ? await postStandup(exchange, team, standup) : undefined;
        return { action, standup, ...(posted !== undefined ? { posted } : {}) };
      }
      case 'audit': {
        const since = input.since ? new Date(input.since) : undefined;
        if (since && Number.isNaN(since.getTime())) throw new UsageError(`--since: not a date: ${input.since}`);
        const limit = input.limit ?? 200;
        if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new UsageError('--limit is 1 to 10000.');
        const bad = (input.actions ?? []).filter((a) => !(AUDIT_ACTIONS as readonly string[]).includes(a));
        if (bad.length) throw new UsageError(`--action is one of ${AUDIT_ACTIONS.join(', ')}.`);
        let channels: string[] | undefined;
        if (input.project) {
          const team = (await loadTeams(env).catch(() => ({ teams: [] as LoadedTeam[] }))).teams.find(
            (t) => t.applied.project === input.project,
          );
          channels = team?.effective.channels ?? [];
        }
        const entries = await readAudit(env.dataDir, {
          ...(since ? { since: since.toISOString() } : {}),
          ...(input.actions?.length ? { actions: input.actions } : {}),
          ...(input.actor ? { actor: input.actor } : {}),
          ...(input.project ? { project: input.project, channels: channels! } : {}),
          limit,
        });
        return { action, ...(input.project ? { project: input.project } : {}), entries };
      }
      case 'report': {
        if (!input.project) throw new UsageError(TEAM_USAGE);
        const by = (input.by ?? 'member') as TeamReportResult['by'];
        if (!REPORT_BY.includes(by)) throw new UsageError(`--by is one of ${REPORT_BY.join(', ')}.`);
        const since = input.since ? new Date(input.since) : new Date(Date.now() - 7 * 86_400_000);
        if (Number.isNaN(since.getTime())) throw new UsageError(`--since: not a date: ${input.since}`);
        const { teams } = await loadTeams(env);
        const team = teams.find((t) => t.applied.project === input.project);
        if (!team) throw new UsageError(`No applied configuration for ${input.project}.`);
        const exchange = new Exchange(env);
        const entries = (
          await Promise.all(team.effective.channels.map((c) => readUsage(exchange, c, since.toISOString())))
        )
          .flat()
          .filter((e) => !e.project || e.project === input.project);
        return {
          action,
          project: input.project,
          since: since.toISOString(),
          by,
          rows: reportBy(entries, by),
          total: reportBy(
            entries.map((e) => ({ ...e, member: 'total', identity: 'total' })),
            'member',
          )[0] ?? {
            key: 'total',
            runs: 0,
            tokens: 0,
            input: 0,
            output: 0,
            cacheRead: 0,
            cost: 0,
            estimated: false,
            unknown: 0,
          },
          budget: await budgetState(exchange, team),
          note: 'Only runs the runners started are counted: connectors (claude.ai, ChatGPT, the Gemini app, cloud sessions) are not visible to the hub.',
        };
      }
      default:
        throw new UsageError(TEAM_USAGE);
    }
  } catch (error) {
    throw error instanceof TeamError || error instanceof ExchangeError ? new UsageError(error.message) : error;
  }
}

/** The applied configurations whose channels include this one (for its team room). */
export async function teamsForChannel(env: Environment, channel: string): Promise<AppliedView[]> {
  const store = new TeamStore(env);
  const out: AppliedView[] = [];
  // An invalid hub policy leaves the configuration without an effective copy, never a wider one.
  const policy = await loadPolicy(env).catch(() => undefined);
  const { identities } = await new Identities(env).list();
  for (const summary of await store.list()) {
    if (!summary.channels.includes(channel)) continue;
    const applied = await store.get(summary.project);
    if (!applied) continue;
    const effective = policy ? checkTeam(applied.config, policy, identities).effective : undefined;
    out.push({ ...viewOf(applied), ...(effective ? { effective } : {}) });
  }
  return out;
}
