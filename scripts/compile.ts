// Builds agent-handoff as a standalone executable with `bun build --compile`.
// The web UI (dist/ui, from `vp build`) is embedded, so `agent-handoff serve`
// works without the repo.
//
//   bun scripts/compile.ts          this platform  -> <out>/agent-handoff[.exe]
//   bun scripts/compile.ts --all    every target   -> <out>/agent-handoff-<target>[.exe]
//
// <out> is AGENT_HANDOFF_BIN_DIR: from the environment first, then from the
// repo's .env file, else dist/bin. A relative path is taken from the repo root.

import fs from 'node:fs';
import path from 'node:path';

/** Release targets, as Bun names them. */
const TARGETS = ['bun-windows-x64', 'bun-linux-x64', 'bun-darwin-arm64', 'bun-darwin-x64'] as const;

/** Where the binaries go; see the header. */
const BIN_DIR_ENV = 'AGENT_HANDOFF_BIN_DIR';

const root = path.resolve(import.meta.dir, '..');

/** Reads one variable from the repo's .env (KEY=value lines, # comments, optional quotes). */
function fromDotEnv(key: string): string | undefined {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return undefined;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match?.[1] !== key) continue;
    return match[2]!.replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return undefined;
}

// Bun also loads .env into process.env when run from the repo root; reading the
// file here as well makes the result the same from any working directory. A
// variable set in the shell always wins, as with Bun.
const configured = process.env[BIN_DIR_ENV]?.trim() || fromDotEnv(BIN_DIR_ENV);
const outDir = path.resolve(root, configured || path.join('dist', 'bin'));

if (!fs.existsSync(path.join(root, 'dist', 'ui', 'index.html'))) {
  console.error('dist/ui is missing. Run `vp build` first (`bun run compile` does both).');
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });

/**
 * Windows cannot overwrite an executable that is running, and connected agents
 * keep agent-handoff running as their MCP server. Windows does allow renaming it,
 * so the running copy is moved aside to `<name>.old` and removed on a later build,
 * once nothing runs it any more.
 */
function makeRoom(outfile: string): void {
  const old = `${outfile}.old`;
  try {
    fs.rmSync(old, { force: true });
  } catch {
    // Still running from an earlier build; leave it.
  }
  if (!fs.existsSync(outfile)) return;
  try {
    fs.rmSync(outfile);
  } catch {
    if (fs.existsSync(old)) {
      throw new Error(
        `${outfile} and ${old} are both in use. Close the agents that run agent-handoff and build again.`,
      );
    }
    fs.renameSync(outfile, old);
    console.log(
      `${path.basename(outfile)} is in use; moved it to ${path.basename(old)}. Restart your agents to use the new build.`,
    );
  }
}

async function compile(target?: (typeof TARGETS)[number]): Promise<string> {
  const windows = target ? target.includes('windows') : process.platform === 'win32';
  const name = `agent-handoff${target ? `-${target.replace(/^bun-/, '')}` : ''}${windows ? '.exe' : ''}`;
  const outfile = path.join(outDir, name);
  makeRoom(outfile);
  const args = ['build', '--compile', 'src/cli/main.ts', '--asset=dist/ui', `--outfile=${outfile}`];
  if (target) args.push(`--target=${target}`);
  const child = Bun.spawn([process.execPath, ...args], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
  if ((await child.exited) !== 0) throw new Error(`bun build failed for ${target ?? 'this platform'}`);
  return outfile;
}

const built = process.argv.includes('--all') ? await Promise.all(TARGETS.map(compile)) : [await compile()];
for (const file of built)
  console.log(`built ${path.relative(root, file).startsWith('..') ? file : path.relative(root, file)}`);
