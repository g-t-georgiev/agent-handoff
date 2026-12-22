// Bun-only: the built UI's files, from the standalone binary's embedded assets
// (`bun build --compile --asset=dist/ui`) or from dist/ui in the package. Served by
// `agent-handoff serve` (the operator's app) and by the hub to people (/team).

import path from 'node:path';
import { uiCacheControl } from './ui-cache.ts';

const DEFAULT_UI_DIR = path.resolve(import.meta.dir, '..', '..', 'dist', 'ui');

function embeddedUi(): Map<string, Blob> {
  const files = new Map<string, Blob>();
  for (const blob of Bun.embeddedFiles) {
    const name = (blob as Blob & { name?: string }).name?.replaceAll('\\', '/');
    if (name?.startsWith('ui/')) files.set(name.slice('ui'.length), blob);
  }
  return files;
}

/**
 * A reader of the UI's files by URL path; unknown paths give index.html (client-side
 * routing), or undefined when the UI is not built.
 */
export function uiFiles(uiDir?: string): (pathname: string) => Promise<Response | undefined> {
  const dir = uiDir ?? DEFAULT_UI_DIR;
  const embedded = uiDir ? new Map<string, Blob>() : embeddedUi();
  return async (pathname) => {
    const wanted = decodeURIComponent(pathname);
    if (embedded.size > 0) {
      const name = embedded.has(wanted) ? wanted : '/index.html';
      const blob = embedded.get(name)!;
      return new Response(blob, { headers: { 'content-type': blob.type, 'cache-control': uiCacheControl(name) } });
    }
    const target = path.resolve(dir, `.${wanted}`);
    if (target.startsWith(dir + path.sep)) {
      const file = Bun.file(target);
      if (await file.exists()) return new Response(file, { headers: { 'cache-control': uiCacheControl(wanted) } });
    }
    const index = Bun.file(path.join(dir, 'index.html'));
    return (await index.exists())
      ? new Response(index, { headers: { 'cache-control': uiCacheControl('/index.html') } })
      : undefined;
  };
}
