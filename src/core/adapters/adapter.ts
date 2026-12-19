import type { Environment } from '../env.ts';
import type { AgentId, ProjectNote, SessionDetail, SessionSummary } from '../types.ts';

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
}
