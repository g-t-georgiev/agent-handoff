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

/**
 * The UI files a standalone binary carries (`bun build --compile --asset=dist/ui`),
 * keyed by URL path. Empty when running from the repo.
 */
function embeddedUi(): Map<string, Blob> {
  const files = new Map<string, Blob>();
  for (const blob of Bun.embeddedFiles) {
    const name = (blob as Blob & { name?: string }).name?.replaceAll('\\', '/');
    if (name?.startsWith('ui/')) files.set(name.slice('ui'.length), blob);
  }
  return files;
}

/** Starts the server on localhost only. Resolves to the URL it listens on. */
export function startServer(env: Environment, options: ServeOptions): string {
  const api = createApiHandler(env);
  const uiDir = options.uiDir ?? DEFAULT_UI_DIR;
  const embedded = options.uiDir ? new Map<string, Blob>() : embeddedUi();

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
      const { pathname } = new URL(request.url);
      if (embedded.size > 0) {
        const blob = embedded.get(decodeURIComponent(pathname)) ?? embedded.get('/index.html')!;
        return new Response(blob, { headers: { 'content-type': blob.type } });
      }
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
