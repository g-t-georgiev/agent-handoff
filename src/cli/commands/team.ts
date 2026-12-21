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
import { checkChannel, ExchangeError } from '../../core/exchange/exchange.ts';
import { Identities } from '../../core/exchange/identities.ts';
import type { Environment } from '../../core/index.ts';
import { checkTeam, checkTeamText, DEFAULT_POLICY, TeamError, type ConfigNote } from '../../core/team/check.ts';
import { diffConfig, type ConfigChange } from '../../core/team/diff.ts';
import type { TeamConfig } from '../../core/team/schema.ts';
import {
  hashText,
  loadPolicy,
  RULES_FILE_LIMIT,
  TeamStore,
  type AppliedSummary,
  type AppliedTeam,
} from '../../core/team/store.ts';
import { UsageError } from './errors.ts';

export const TEAM_USAGE = [
  'Use:',
  '  agent-handoff team check <file>             Check a team configuration against this hub',
  '  agent-handoff team apply <file> [--apply]   Preview, or store it as the active configuration',
  '  agent-handoff team show [project]           Applied configurations, or one of them',
  '  agent-handoff team show --channel <name>    The configurations of the teams working in a channel',
  '  agent-handoff team diff <project> <file>    What applying the file would change',
].join('\n');

export interface TeamInput {
  action?: string;
  /** The configuration file (check, apply, diff). */
  file?: string;
  /** The project (show, diff). */
  project?: string;
  /** apply: store it, not just preview. */
  apply?: boolean;
  /** apply: the repository the rules files are read from (default: the folder holding .agent-handoff/). */
  repo?: string;
  /** show: only the configurations whose channels include this one, in full (for its team room). */
  channel?: string;
}

export interface TeamCheckResult {
  action: 'check';
  file: string;
  project?: string;
  ok: boolean;
  notes: ConfigNote[];
  effective?: TeamConfig;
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

export interface TeamDiffResult {
  action: 'diff';
  project: string;
  file: string;
  current?: number;
  changes: ConfigChange[];
}

export type TeamResult = TeamCheckResult | TeamApplyResult | TeamShowResult | TeamDiffResult;

async function readText(file: string): Promise<string> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    throw new UsageError(`Cannot read ${file}.`);
  }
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

async function check(env: Environment, fileArg: string | undefined) {
  if (!fileArg) throw new UsageError(TEAM_USAGE);
  const file = path.resolve(fileArg);
  const text = await readText(file);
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
        const { file, ok, notes, effective, config } = await check(env, input.file);
        return {
          action,
          file,
          ...(config ? { project: config.project } : {}),
          ok,
          notes,
          ...(effective ? { effective } : {}),
        };
      }
      case 'apply': {
        const checked = await check(env, input.file);
        const { file, config } = checked;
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
        return { ...base, applied: true, version: applied.version };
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
