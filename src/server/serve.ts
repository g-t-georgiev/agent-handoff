// Bun-only entry point for `agent-handoff serve`: the API plus the built UI.

import type { Environment } from '../core/index.ts';
import { createApiHandler } from './handler.ts';
import { uiFiles } from './ui-files.ts';

/** Options of {@link startServer}. */
export interface ServeOptions {
  port: number;
  /** Directory of the built UI. Defaults to `dist/ui` in the package. */
  uiDir?: string;
}

/** Starts the server on localhost only. Resolves to the URL it listens on. */
export function startServer(env: Environment, options: ServeOptions): string {
  const api = createApiHandler(env);
  const ui = uiFiles(options.uiDir);

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port,
    // claude.ai exports are uploaded to POST /api/import; Bun's default limit is 128 MiB.
    maxRequestBodySize: 2 * 1024 * 1024 * 1024,
    // /api/events sends a keep-alive every 20 s; Bun's default idle limit is 10 s.
    idleTimeout: 60,
    async fetch(request) {
      const apiResponse = await api(request);
      if (apiResponse) return apiResponse;

      // Static UI. Unknown paths fall back to index.html for client-side routing.
      const file = await ui(new URL(request.url).pathname);
      if (file) return file;
      return new Response('UI not built. Run `bun run build`, or use `bun run dev` during development.', {
        status: 404,
      });
    },
  });
  return server.url.toString();
}
