// Builds agent-handoff as a standalone executable with `bun build --compile`.
// The web UI (dist/ui, from `vp build`) is embedded, so `agent-handoff serve`
// works without the repo.
//
//   bun scripts/compile.ts          this platform  -> dist/bin/agent-handoff[.exe]
//   bun scripts/compile.ts --all    every target   -> dist/bin/agent-handoff-<target>[.exe]

import fs from 'node:fs';
import path from 'node:path';

/** Release targets, as Bun names them. */
const TARGETS = ['bun-windows-x64', 'bun-linux-x64', 'bun-darwin-arm64', 'bun-darwin-x64'] as const;

const root = path.resolve(import.meta.dir, '..');
const outDir = path.join(root, 'dist', 'bin');

if (!fs.existsSync(path.join(root, 'dist', 'ui', 'index.html'))) {
  console.error('dist/ui is missing. Run `vp build` first (`bun run compile` does both).');
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });

async function compile(target?: (typeof TARGETS)[number]): Promise<string> {
  const windows = target ? target.includes('windows') : process.platform === 'win32';
  const name = `agent-handoff${target ? `-${target.replace(/^bun-/, '')}` : ''}${windows ? '.exe' : ''}`;
  const outfile = path.join(outDir, name);
  const args = ['build', '--compile', 'src/cli/main.ts', '--asset=dist/ui', `--outfile=${outfile}`];
  if (target) args.push(`--target=${target}`);
  const child = Bun.spawn([process.execPath, ...args], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
  if ((await child.exited) !== 0) throw new Error(`bun build failed for ${target ?? 'this platform'}`);
  return outfile;
}

const built = process.argv.includes('--all') ? await Promise.all(TARGETS.map(compile)) : [await compile()];
for (const file of built) console.log(`built ${path.relative(root, file)}`);
