// Bun-only entry point for `agent-handoff serve`: the API plus the built UI.

import path from 'node:path';
import type { Environment } from '../core/index.ts';
import { createApiHandler } from './handler.ts';

/** Options of {@link startServer}. */
export interface ServeOptions {
  port: number;
  /** Directory of the built UI. Defaults to `dist/ui` in the package. */
  uiDir?: string;
}

const DEFAULT_UI_DIR = path.resolve(import.meta.dir, '..', '..', 'dist', 'ui');

/** Starts the server on localhost only. Resolves to the URL it listens on. */
export function startServer(env: Environment, options: ServeOptions): string {
  const api = createApiHandler(env);
  const uiDir = options.uiDir ?? DEFAULT_UI_DIR;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port,
    async fetch(request) {
      const apiResponse = await api(request);
      if (apiResponse) return apiResponse;

      // Static UI. Unknown paths fall back to index.html for client-side routing.
      const { pathname } = new URL(request.url);
      const target = path.resolve(uiDir, `.${decodeURIComponent(pathname)}`);
      if (target.startsWith(uiDir + path.sep)) {
        const file = Bun.file(target);
        if (await file.exists()) return new Response(file);
      }
      const index = Bun.file(path.join(uiDir, 'index.html'));
      if (await index.exists()) return new Response(index);
      return new Response('UI not built. Run `bun run build`, or use `bun run dev` during development.', {
        status: 404,
      });
    },
  });
  return server.url.toString();
}
