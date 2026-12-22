// Bun-only entry point for `agent-handoff mcp serve --http`, `tunnel` and `hub serve`.

import { uiFiles } from '../server/ui-files.ts';
import { createHttpMcpHandler, type HttpServerOptions } from './http.ts';

/** Starts the HTTP MCP server. Resolves to the handler's addresses and a way to stop it. */
export function startHttpMcpServer(options: HttpServerOptions) {
  const handler = createHttpMcpHandler({ ui: uiFiles(), ...options });
  const server = Bun.serve({
    hostname: options.host ?? '127.0.0.1',
    port: options.port,
    // MCP requests are small; refuse anything large.
    maxRequestBodySize: 4 * 1024 * 1024,
    // Event streams send a keep-alive every 20 s; allow that much quiet and some.
    idleTimeout: 60,
    fetch: (request) => handler.handle(request),
  });
  return { ...handler, port: server.port, stop: () => server.stop(true) };
}
