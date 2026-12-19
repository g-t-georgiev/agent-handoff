/** Identifier of an agent this tool knows about, such as `claude-code` or `cursor`. */
export type AgentId = string;

/** How an agent is delivered. Decides where its data and MCP config live. */
export type AgentKind = 'cli' | 'desktop' | 'ide-extension' | 'web';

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
}
