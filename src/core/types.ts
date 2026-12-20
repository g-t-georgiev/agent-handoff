/** Identifier of an agent this tool knows about, such as `claude-code` or `cursor`. */
export type AgentId = string;

/** How an agent is delivered. Decides where its data and MCP config live. */
export type AgentKind = 'cli' | 'desktop' | 'ide-extension' | 'web';

/** How an agent's MCP config file is shaped, so the bridge can write to it. */
export type McpConfigFormat =
  /** `{ "mcpServers": { name: {...} } }`: Claude, Cursor, Windsurf, Gemini CLI, Copilot CLI. */
  | 'json-mcpServers'
  /** `{ "servers": { name: {...} } }`: VS Code. */
  | 'json-servers'
  /** `[mcp_servers.<name>]` tables: Codex. */
  | 'toml-mcp_servers';

/** One MCP config file an agent reads. */
export interface McpConfigLocation {
  path: string;
  format: McpConfigFormat;
  scope: 'user' | 'project';
  verified: boolean;
}

/** Result of probing the machine for one agent. */
export interface AgentInfo {
  id: AgentId;
  name: string;
  kind: AgentKind;
  installed: boolean;
  /** Probe paths that exist on this machine. */
  foundPaths: string[];
  /** Whether the agent can act as an MCP client, so the bridge can wire it up. */
  mcpClient: boolean;
  /** Hosted MCP server the vendor runs, for tools such as Meshy that agents call. */
  mcpServerUrl?: string;
  /** Where the agent keeps session history, whether or not this tool can read it yet. */
  sessionStore?: string;
  /** User-scope MCP config files the agent reads. */
  mcpConfigs: McpConfigLocation[];
  /** Whether this tool can read the agent's sessions yet. */
  sessionsSupported: boolean;
  /** Caveats, such as probe paths that have not been confirmed on a real install. */
  notes?: string;
}

/** One message in a session, reduced to what a handover needs. */
export interface SessionMessage {
  role: 'user' | 'assistant' | 'system';
  text: string;
  timestamp?: string;
  /** Names of tools the assistant called in this message, such as `Edit` or `Bash`. */
  toolCalls?: string[];
  /** Files or folders those tools worked on, where the agent records them (Claude Code). */
  toolTargets?: Array<{ tool: string; path: string }>;
}

/** A session as listed, without its messages. */
export interface SessionSummary {
  /** Unique across agents: `<agent>:<native id>`. */
  id: string;
  agent: AgentId;
  nativeId: string;
  /** Groups sessions that belong to the same project. Usually the working directory. */
  projectKey: string;
  projectPath?: string;
  title: string;
  startedAt?: string;
  updatedAt?: string;
  messageCount: number;
  gitBranch?: string;
  sourceFile: string;
}

/** A session with its messages. */
export interface SessionDetail extends SessionSummary {
  messages: SessionMessage[];
}

/** A note an agent keeps for a project, such as Claude Code's auto memory files. */
export interface ProjectNote {
  name: string;
  path: string;
  content: string;
}

/** Sessions grouped under one project. */
export interface ProjectGroup {
  key: string;
  name: string;
  path?: string;
  agents: AgentId[];
  sessions: SessionSummary[];
  notes: ProjectNote[];
  updatedAt?: string;
  /** Projects merged into this one by a link, such as a claude.ai Project linked to this folder. */
  linked?: Array<{ key: string; name: string }>;
  /** For a project group (`group:<name>`): its folders, newest activity first. */
  folders?: Array<{ path: string; role?: string; sessions: number; updatedAt?: string }>;
}
