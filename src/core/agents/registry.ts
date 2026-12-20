// Known agents: where they leave traces on disk, where they keep sessions,
// and where their MCP configuration lives. Probes only check whether a path
// exists; they never read the files.
//
// `verified: true` means the path is documented by the vendor or was seen on a
// real install; `false` means it is still a guess. Sources, checked Dec 2026:
//   Claude Code     https://code.claude.com/docs/en/claude-directory
//   Claude Desktop  https://claude.com/docs/third-party/claude-desktop/data-storage
//                   (third-party installs use `Claude-3p`; standard ones `Claude`) and a Windows install
//   Codex CLI       https://github.com/openai/codex (codex-rs)
//   Gemini CLI      https://github.com/google-gemini/gemini-cli (chatRecordingService.ts, projectRegistry.ts)
//   Meshy           https://docs.meshy.ai/api/remote-mcp, https://github.com/meshy-dev/meshy-3d-agent
//   MCP configs     each vendor's MCP docs; Copilot CLI, Cursor, Windsurf and VS Code as
//                   listed in Meshy's per-client setup guide (docs.meshy.ai/api/remote-mcp)

import fs from 'node:fs';
import path from 'node:path';
import type { Environment } from '../env.ts';
import type { AgentKind, McpConfigFormat, McpConfigLocation } from '../types.ts';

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
  /** The agent can connect to MCP servers, so the bridge can give it tools. */
  mcpClient: boolean;
  /** A hosted MCP server the vendor runs, for agents that are tools rather than clients. */
  mcpServerUrl?: string;
  probes(env: Environment): Probe[];
  /** Where the agent keeps session history. Informational until an adapter reads it. */
  sessionStore?(env: Environment): string;
  /** User-scope MCP config files. Project-scope files are relative to a project root. */
  mcpConfigs?(env: Environment): McpConfigLocation[];
}

const v = (p: string): Probe => ({ path: p, verified: true });
const guess = (p: string): Probe => ({ path: p, verified: false });
const userMcp = (p: string, format: McpConfigFormat, verified = true): McpConfigLocation => ({
  path: p,
  format,
  scope: 'user',
  verified,
});

/**
 * Claude Desktop's data folders. The Windows (MSIX) build keeps its data, its
 * `claude_desktop_config.json` included, in %LOCALAPPDATA%\Claude-Data\<package>\,
 * and leaves only a marker file in %APPDATA%\Claude. Other builds use <appData>/Claude.
 */
export function claudeDesktopDirs(env: Environment): string[] {
  const root = path.join(env.localAppDataDir, 'Claude-Data');
  let packages: string[] = [];
  try {
    packages = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(root, d.name))
      .sort();
  } catch {
    // No MSIX data folder.
  }
  return packages.length > 0 ? packages : [path.join(env.appDataDir, 'Claude')];
}

/** Every agent the tool knows about. Add new agents here. */
export const AGENTS: readonly AgentDefinition[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'cli',
    mcpClient: true,
    probes: (env) => [v(env.claudeDir), v(path.join(env.homeDir, '.claude.json'))],
    sessionStore: (env) => path.join(env.claudeDir, 'projects'),
    // Personal servers live in ~/.claude.json; team servers in <project>/.mcp.json.
    mcpConfigs: (env) => [userMcp(path.join(env.homeDir, '.claude.json'), 'json-mcpServers')],
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    kind: 'desktop',
    mcpClient: true,
    // Code tab sessions are Claude Code sessions (transcripts in ~/.claude/projects).
    // Cowork sessions kept locally live in <appData>/Claude(-3p)/local-agent-mode-sessions/
    // (or the MSIX Claude-Data folder); Chat lives on claude.ai. See adapters/claude-desktop.ts.
    probes: (env) => [v(path.join(env.appDataDir, 'Claude')), v(path.join(env.localAppDataDir, 'Claude-Data'))],
    sessionStore: (env) => path.join(env.appDataDir, 'Claude', 'local-agent-mode-sessions'),
    mcpConfigs: (env) =>
      claudeDesktopDirs(env).map((dir) => userMcp(path.join(dir, 'claude_desktop_config.json'), 'json-mcpServers')),
  },
  {
    id: 'github-copilot-cli',
    name: 'GitHub Copilot CLI',
    kind: 'cli',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.copilot'))],
    sessionStore: (env) => path.join(env.homeDir, '.copilot', 'session-state'),
    mcpConfigs: (env) => [userMcp(path.join(env.homeDir, '.copilot', 'mcp-config.json'), 'json-mcpServers')],
  },
  {
    id: 'vscode',
    name: 'VS Code (Copilot Chat and extensions)',
    kind: 'ide-extension',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.vscode')), v(path.join(env.appDataDir, 'Code'))],
    // Workspace servers: <project>/.vscode/mcp.json with a top-level "servers" key.
    mcpConfigs: (env) => [userMcp(path.join(env.appDataDir, 'Code', 'User', 'mcp.json'), 'json-servers', false)],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    kind: 'desktop',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.cursor')), guess(path.join(env.appDataDir, 'Cursor'))],
    mcpConfigs: (env) => [userMcp(path.join(env.homeDir, '.cursor', 'mcp.json'), 'json-mcpServers')],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    kind: 'desktop',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.codeium', 'windsurf'))],
    mcpConfigs: (env) => [
      userMcp(path.join(env.homeDir, '.codeium', 'windsurf', 'mcp_config.json'), 'json-mcpServers'),
    ],
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    kind: 'cli',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.codex'))],
    sessionStore: (env) => path.join(env.homeDir, '.codex', 'sessions'),
    mcpConfigs: (env) => [userMcp(path.join(env.homeDir, '.codex', 'config.toml'), 'toml-mcp_servers')],
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    kind: 'cli',
    mcpClient: true,
    probes: (env) => [v(path.join(env.homeDir, '.gemini'))],
    sessionStore: (env) => path.join(env.homeDir, '.gemini', 'tmp'),
    mcpConfigs: (env) => [userMcp(path.join(env.homeDir, '.gemini', 'settings.json'), 'json-mcpServers')],
  },
  {
    id: 'claude-ai',
    name: 'claude.ai (imported export)',
    kind: 'web',
    // Connectors in claude.ai settings reach remote MCP servers only; there is no local config to write.
    mcpClient: false,
    // Present once a data export has been imported with `agent-handoff import`.
    probes: (env) => [v(path.join(env.dataDir, 'claude-ai'))],
    sessionStore: (env) => path.join(env.dataDir, 'claude-ai'),
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT (imported export)',
    kind: 'web',
    // ChatGPT reaches MCP servers only as remote connectors (developer mode); there is no local config to write.
    mcpClient: false,
    // Present once a ChatGPT data export has been imported with `agent-handoff import`.
    probes: (env) => [v(path.join(env.dataDir, 'chatgpt'))],
    sessionStore: (env) => path.join(env.dataDir, 'chatgpt'),
  },
  {
    id: 'gemini-web',
    name: 'Gemini app (imported Takeout)',
    kind: 'web',
    // The Gemini app reaches MCP servers only as remote connectors; there is no local config to write.
    mcpClient: false,
    // Present once a Google Takeout of "My Activity → Gemini Apps" has been imported with `agent-handoff import`.
    probes: (env) => [v(path.join(env.dataDir, 'gemini-web'))],
    sessionStore: (env) => path.join(env.dataDir, 'gemini-web'),
  },
  {
    id: 'meshy',
    name: 'Meshy',
    kind: 'desktop',
    // Meshy is a tool for agents, not an agent that calls tools. Agents reach it
    // through Meshy's hosted MCP server; the desktop app exposes no local MCP server.
    mcpClient: false,
    mcpServerUrl: 'https://mcp.meshy.ai/mcp',
    // Seen on a Windows install, Dec 2026.
    probes: (env) => [
      v(path.join(env.homeDir, '.meshy-desktop')),
      v(path.join(env.appDataDir, 'Meshy Desktop')),
      v(path.join(env.localAppDataDir, 'Programs', 'Meshy')),
    ],
  },
];
