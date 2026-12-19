// Bun-only entry point for `agent-handoff mcp serve --http`.

import { createHttpMcpHandler, type HttpServerOptions } from './http.ts';

/** Starts the HTTP MCP server. Resolves to the handler's addresses. */
export function startHttpMcpServer(options: HttpServerOptions) {
  const handler = createHttpMcpHandler(options);
  const server = Bun.serve({
    hostname: options.host ?? '127.0.0.1',
    port: options.port,
    // MCP requests are small; refuse anything large.
    maxRequestBodySize: 4 * 1024 * 1024,
    fetch: (request) => handler.handle(request),
  });
  return { ...handler, port: server.port };
}
