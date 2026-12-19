import type { SessionAdapter } from './adapter.ts';
import { chatGptAdapter } from './chatgpt.ts';
import { claudeAiAdapter } from './claude-ai.ts';
import { claudeCodeAdapter } from './claude-code.ts';
import { claudeDesktopAdapter } from './claude-desktop.ts';
import { codexAdapter } from './codex.ts';
import { geminiAdapter } from './gemini.ts';
import { geminiWebAdapter } from './gemini-web.ts';

export type { ProjectInfo, SessionAdapter } from './adapter.ts';

/** Every session adapter, in the order their sessions are listed. */
export const ADAPTERS: readonly SessionAdapter[] = [
  claudeCodeAdapter,
  claudeDesktopAdapter,
  codexAdapter,
  geminiAdapter,
  claudeAiAdapter,
  chatGptAdapter,
  geminiWebAdapter,
];

/** Finds the adapter for an agent id. */
export function adapterFor(agent: string): SessionAdapter | undefined {
  return ADAPTERS.find((a) => a.agent === agent);
}
