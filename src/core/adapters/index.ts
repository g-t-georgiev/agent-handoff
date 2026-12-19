import type { SessionAdapter } from './adapter.ts';
import { claudeCodeAdapter } from './claude-code.ts';

export type { SessionAdapter } from './adapter.ts';

/** Every session adapter, in the order their sessions are listed. */
export const ADAPTERS: readonly SessionAdapter[] = [claudeCodeAdapter];

/** Finds the adapter for an agent id. */
export function adapterFor(agent: string): SessionAdapter | undefined {
  return ADAPTERS.find((a) => a.agent === agent);
}
