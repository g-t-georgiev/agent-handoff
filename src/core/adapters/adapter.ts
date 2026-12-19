import type { Environment } from '../env.ts';
import type { AgentId, ProjectNote, SessionDetail, SessionSummary } from '../types.ts';

/** How an adapter names a project it knows about, for projects without a folder (such as claude.ai Projects). */
export interface ProjectInfo {
  name: string;
  startedAt?: string;
  updatedAt?: string;
}

/**
 * Reads one agent's sessions. Add an adapter per agent and register it in
 * `adapters/index.ts`; discovery and export work across all of them.
 */
export interface SessionAdapter {
  agent: AgentId;
  /** Whether this agent's session store exists in the environment. */
  available(env: Environment): Promise<boolean>;
  listSessions(env: Environment): Promise<SessionSummary[]>;
  /** `nativeId` is the agent's own session id, without the `<agent>:` prefix. */
  readSession(env: Environment, nativeId: string): Promise<SessionDetail | undefined>;
  /** Per-project notes the agent keeps outside sessions, keyed by project key. */
  listNotes?(env: Environment): Promise<Map<string, ProjectNote[]>>;
  /** Names and dates of projects that have no folder to name them after, keyed by project key. */
  listProjectInfo?(env: Environment): Promise<Map<string, ProjectInfo>>;
}
