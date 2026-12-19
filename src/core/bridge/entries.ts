// How each agent spells an MCP server entry. The shapes differ even between
// agents that share the `mcpServers` JSON layout, so every agent gets its own
// builder. Checked against the vendors' docs and Meshy's per-client setup
// guide (docs.meshy.ai/api/remote-mcp), Dec 2026.

/** A server to add, independent of any agent's config format. */
export type McpServerSpec =
  | { name: string; transport: 'http'; url: string; headers?: Record<string, string> }
  | { name: string; transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string> };

type JsonEntry = Record<string, unknown>;

const withHeaders = (entry: JsonEntry, headers?: Record<string, string>): JsonEntry =>
  headers && Object.keys(headers).length > 0 ? { ...entry, headers } : entry;

const stdioEntry = (spec: Extract<McpServerSpec, { transport: 'stdio' }>, extra: JsonEntry = {}): JsonEntry => ({
  ...extra,
  command: spec.command,
  ...(spec.args?.length ? { args: spec.args } : {}),
  ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
});

/**
 * Builds the JSON entry an agent expects, or undefined if this agent has no
 * JSON config the bridge writes. Codex uses TOML: see {@link codexTomlBlock}.
 */
export function jsonEntryFor(agent: string, spec: McpServerSpec): JsonEntry | undefined {
  const http = spec.transport === 'http' ? spec : undefined;
  const stdio = spec.transport === 'stdio' ? spec : undefined;
  switch (agent) {
    case 'claude-code':
      return http ? withHeaders({ type: 'http', url: http.url }, http.headers) : stdioEntry(stdio!, { type: 'stdio' });
    case 'claude-desktop':
      // The config file only runs local (stdio) servers. Remote servers go through
      // the mcp-remote bridge, or through Settings > Connectors in the app.
      if (stdio) return stdioEntry(stdio);
      return {
        command: 'npx',
        args: [
          '-y',
          'mcp-remote',
          http!.url,
          ...Object.entries(http!.headers ?? {}).flatMap(([k, v]) => ['--header', `${k}:${v}`]),
        ],
      };
    case 'cursor':
      return http ? withHeaders({ url: http.url }, http.headers) : stdioEntry(stdio!);
    case 'windsurf':
      return http ? withHeaders({ serverUrl: http.url }, http.headers) : stdioEntry(stdio!);
    case 'gemini-cli':
      return http ? withHeaders({ httpUrl: http.url }, http.headers) : stdioEntry(stdio!);
    case 'github-copilot-cli':
      return http
        ? withHeaders({ type: 'http', url: http.url, tools: ['*'] }, http.headers)
        : stdioEntry(stdio!, { type: 'local', tools: ['*'] });
    case 'vscode':
      return http ? withHeaders({ type: 'http', url: http.url }, http.headers) : stdioEntry(stdio!, { type: 'stdio' });
    default:
      return undefined;
  }
}

const tomlString = (value: string): string => JSON.stringify(value);

const tomlInlineTable = (values: Record<string, string>): string =>
  `{ ${Object.entries(values)
    .map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`)
    .join(', ')} }`;

/** The `[mcp_servers.<name>]` table Codex reads from `~/.codex/config.toml`. */
export function codexTomlBlock(spec: McpServerSpec): string {
  const lines = [`[mcp_servers.${spec.name}]`];
  if (spec.transport === 'http') {
    lines.push(`url = ${tomlString(spec.url)}`);
    if (spec.headers && Object.keys(spec.headers).length > 0) {
      lines.push(`http_headers = ${tomlInlineTable(spec.headers)}`);
    }
  } else {
    lines.push(`command = ${tomlString(spec.command)}`);
    if (spec.args?.length) lines.push(`args = [${spec.args.map(tomlString).join(', ')}]`);
    if (spec.env && Object.keys(spec.env).length > 0) lines.push(`env = ${tomlInlineTable(spec.env)}`);
  }
  return `${lines.join('\n')}\n`;
}
