// Where a hub keeps its policy and the team configurations the operator applied.
//
//   <data dir>/hub.json                      hub policy (operator only)
//   <data dir>/teams/<project>/active.json   the applied configuration
//   <data dir>/teams/<project>/v<n>.json     every applied version, kept
//
// The repository file is the source; the hub keeps the applied copy, so a
// worker that pushes a change to team.json changes nothing until the operator
// applies it. The text of rules.files is stored with it for the same reason:
// briefs read the applied copy, never a worker's checkout.

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { locked } from '../exchange/exchange.ts';
import { redact } from '../redact.ts';
import { DEFAULT_POLICY, parseJson, parsePolicy, TeamError, type ConfigNote } from './check.ts';
import { audit } from '../exchange/audit.ts';
import type { HubPolicy, TeamConfig } from './schema.ts';
import { replaceFile } from '../state-file.ts';

export const policyFile = (env: Environment) => path.join(env.dataDir, 'hub.json');
const teamsDir = (env: Environment) => path.join(env.dataDir, 'teams');

/** The most text kept from one rules file, and from all of them. */
export const RULES_FILE_LIMIT = 100_000;
export const RULES_TOTAL_LIMIT = 400_000;

export interface PolicyState {
  file: string;
  exists: boolean;
  /** The policy in force: the file's, or the default when there is none. Absent when the file is invalid. */
  policy?: HubPolicy;
  notes: ConfigNote[];
}

/** Reads hub policy. A missing file means the default policy; an invalid one gives notes and no policy. */
export async function readPolicy(env: Environment): Promise<PolicyState> {
  const file = policyFile(env);
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { file, exists: false, policy: DEFAULT_POLICY, notes: [] };
    throw error;
  }
  const json = parseJson(text);
  if (json.notes.length) return { file, exists: true, notes: json.notes };
  return { file, exists: true, ...parsePolicy(json.value) };
}

/** The policy in force; refuses when hub.json is invalid, so a broken file never means "allow everything". */
export async function loadPolicy(env: Environment): Promise<HubPolicy> {
  const state = await readPolicy(env);
  if (!state.policy) {
    const first = state.notes.find((n) => n.level === 'error');
    throw new TeamError(
      `Hub policy in ${state.file} is invalid${first ? ` (${first.path}: ${first.message})` : ''}. Fix it first.`,
    );
  }
  return state.policy;
}

/** SHA-256 of a configuration file's text, as stored with each applied version. */
export const hashText = (text: string) => createHash('sha256').update(text).digest('hex');

export interface AppliedTeam {
  project: string;
  version: number;
  /** SHA-256 of the file as applied. */
  hash: string;
  appliedAt: string;
  /** Where it was applied from, e.g. the file path; for people, not checked. */
  source?: string;
  config: TeamConfig;
  /** The text of rules.files at apply time, redacted, by repository path. */
  files: Record<string, string>;
}

export interface AppliedSummary {
  project: string;
  version: number;
  hash: string;
  appliedAt: string;
  channels: string[];
  members: number;
}

export class TeamStore {
  constructor(private readonly env: Environment) {}

  private dir(project: string): string {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(project)) throw new TeamError(`Not a project name: ${project}`);
    return path.join(teamsDir(this.env), project);
  }

  private async readJson<T>(file: string): Promise<T | undefined> {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8')) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  /** The applied configuration of a project, or of one version of it. */
  async get(project: string, version?: number): Promise<AppliedTeam | undefined> {
    const dir = this.dir(project);
    return this.readJson<AppliedTeam>(path.join(dir, version === undefined ? 'active.json' : `v${version}.json`));
  }

  /** Every project with an applied configuration. */
  async list(): Promise<AppliedSummary[]> {
    let names: string[];
    try {
      names = await fs.readdir(teamsDir(this.env));
    } catch {
      return [];
    }
    const out: AppliedSummary[] = [];
    for (const name of names.sort()) {
      const applied = await this.get(name).catch(() => undefined);
      if (!applied) continue;
      out.push({
        project: applied.project,
        version: applied.version,
        hash: applied.hash,
        appliedAt: applied.appliedAt,
        channels: applied.config.channels,
        members: Object.keys(applied.config.members).length,
      });
    }
    return out;
  }

  /** Versions applied for a project, newest first. */
  async history(project: string): Promise<Array<Omit<AppliedTeam, 'config' | 'files'>>> {
    const dir = this.dir(project);
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }
    const versions = names
      .map((n) => /^v(\d+)\.json$/.exec(n)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number)
      .sort((a, b) => b - a);
    const out: Array<Omit<AppliedTeam, 'config' | 'files'>> = [];
    for (const v of versions) {
      const applied = await this.get(project, v);
      if (applied) {
        const { config: _c, files: _f, ...rest } = applied;
        out.push(rest);
      }
    }
    return out;
  }

  /**
   * Stores a checked configuration as the project's active one, with the next version number.
   * Only the operator's commands call this; no agent tool does.
   */
  async apply(
    config: TeamConfig,
    input: { hash: string; source?: string; files?: Record<string, string> },
  ): Promise<AppliedTeam> {
    const dir = this.dir(config.project);
    const files: Record<string, string> = {};
    let total = 0;
    for (const [name, text] of Object.entries(input.files ?? {})) {
      if (!config.rules.files.includes(name)) continue;
      if (text.length > RULES_FILE_LIMIT) throw new TeamError(`${name} is over ${RULES_FILE_LIMIT} characters.`);
      total += text.length;
      if (total > RULES_TOTAL_LIMIT)
        throw new TeamError(`The rules files are over ${RULES_TOTAL_LIMIT} characters together.`);
      files[name] = redact(text).text;
    }
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return locked(dir, async () => {
      const current = await this.get(config.project);
      const applied: AppliedTeam = {
        project: config.project,
        version: (current?.version ?? 0) + 1,
        hash: input.hash,
        appliedAt: new Date().toISOString(),
        ...(input.source ? { source: input.source } : {}),
        config,
        files,
      };
      const text = `${JSON.stringify(applied, null, 2)}\n`;
      await fs.writeFile(path.join(dir, `v${applied.version}.json`), text, { mode: 0o600 });
      const temp = path.join(dir, `active.json.${process.pid}.tmp`);
      await fs.writeFile(temp, text, { mode: 0o600 });
      await replaceFile(temp, path.join(dir, 'active.json'));
      await audit(this.env.dataDir, {
        actor: 'user',
        action: 'config.apply',
        project: config.project,
        text: `version ${applied.version} applied${input.source ? ` from ${path.basename(input.source)}` : ''} (${Object.keys(config.members).length} members)`,
      });
      return applied;
    });
  }
}
