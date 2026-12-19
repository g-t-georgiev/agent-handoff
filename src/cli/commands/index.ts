// The headless command layer. Each command takes parsed input and returns
// plain data; it never prints. The CLI formats the data for a terminal and
// the server returns it as JSON, so the UI, the tests and scripts all go
// through exactly the same code.

import path from 'node:path';
import {
  detectAgents,
  exportBundle,
  listProjects,
  readSession,
  type AgentInfo,
  type Environment,
  type ExportResult,
  type ProjectGroup,
  type SessionDetail,
} from '../../core/index.ts';

/** Thrown for bad input. The CLI exits with code 2 and the server answers 400. */
export class UsageError extends Error {}

/** Thrown when a requested item does not exist. The CLI exits with code 3 and the server answers 404. */
export class NotFoundError extends Error {}

/** `agents`: which agents are installed. */
export function agentsCommand(env: Environment): Promise<AgentInfo[]> {
  return detectAgents(env);
}

/** `projects`: sessions grouped by project. */
export function projectsCommand(env: Environment): Promise<ProjectGroup[]> {
  return listProjects(env);
}

/** `session <id>`: one session with its messages. */
export async function sessionCommand(env: Environment, id: string | undefined): Promise<SessionDetail> {
  if (!id) throw new UsageError('A session id is required, for example claude-code:1234abcd-...');
  const session = await readSession(env, id);
  if (!session) throw new NotFoundError(`No session with id ${id}`);
  return session;
}

/** Input of the `export` command. */
export interface ExportInput {
  projectKeys?: string[];
  sessionIds?: string[];
  outDir?: string;
  redact?: boolean;
}

/** `export`: write handover bundles. Sessions given without a project export their own projects. */
export async function exportCommand(env: Environment, input: ExportInput, cwd = process.cwd()): Promise<ExportResult> {
  const projectKeys = new Set(input.projectKeys ?? []);
  if (input.sessionIds?.length) {
    const projects = await listProjects(env);
    for (const id of input.sessionIds) {
      const owner = projects.find((p) => p.sessions.some((s) => s.id === id));
      if (!owner) throw new NotFoundError(`No session with id ${id}`);
      projectKeys.add(owner.key);
    }
  }
  if (projectKeys.size === 0) throw new UsageError('Choose at least one project (--project) or session (--session).');
  const outDir = path.resolve(cwd, input.outDir ?? 'handoff-output');
  const result = await exportBundle(env, {
    projectKeys: [...projectKeys],
    ...(input.sessionIds?.length ? { sessionIds: input.sessionIds } : {}),
    outDir,
    redact: input.redact !== false,
  });
  if (result.missing.length) throw new NotFoundError(`Unknown project: ${result.missing.join(', ')}`);
  return result;
}
