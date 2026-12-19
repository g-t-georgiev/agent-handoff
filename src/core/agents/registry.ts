// Known agents and where they leave traces on disk. Probes only check whether
// a path exists; they never read the files. Paths marked `verified: false`
// are educated guesses that still need checking on a real install.
// TODO(bridge): verify the unverified probes on Windows, macOS and Linux.

import path from 'node:path';
import type { Environment } from '../env.ts';
import type { AgentKind } from '../types.ts';

/** A path that, if present, shows an agent is installed. */
export interface Probe {
  path: string;
  verified: boolean;
}

/** Static description of an agent. */
export interface AgentDefinition {
  id: string;
  name: string;
  kind: AgentKind;
  mcpClient: boolean;
  probes(env: Environment): Probe[];
}

const v = (p: string): Probe => ({ path: p, verified: true });
const guess = (p: string): Probe => ({ path: p, verified: false });

/** Every agent the tool knows about. Add new agents here. */
export const AGENTS: readonly AgentDefinition[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'cli',
    mcpClient: true,
    probes: (env) => [v(env.claudeDir), v(path.join(env.homeDir, '.claude.json'))],
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    kind: 'desktop',
    mcpClient: true,
    probes: (env) => [v(path.join(env.appDataDir, 'Claude'))],
  },
  {
    id: 'claude-code-vscode',
    name: 'Claude Code for VS Code',
    kind: 'ide-extension',
    mcpClient: true,
    probes: (env) => [guess(path.join(env.homeDir, '.vscode', 'extensions'))],
  },
  {
    id: 'github-copilot',
    name: 'GitHub Copilot (VS Code)',
    kind: 'ide-extension',
    mcpClient: true,
    probes: (env) => [guess(path.join(env.appDataDir, 'Code', 'User', 'globalStorage', 'github.copilot-chat'))],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    kind: 'desktop',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.cursor')), guess(path.join(env.appDataDir, 'Cursor'))],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    kind: 'desktop',
    mcpClient: true,
    probes: (env) => [guess(path.join(env.homeDir, '.codeium', 'windsurf'))],
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    kind: 'cli',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.codex'))],
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    kind: 'cli',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.gemini'))],
  },
  {
    id: 'meshy',
    name: 'Meshy',
    kind: 'desktop',
    mcpClient: false,
    probes: (env) => [
      guess(path.join(env.localAppDataDir, 'Programs', 'Meshy')),
      guess(path.join(env.appDataDir, 'Meshy')),
    ],
  },
];
