import fs from 'node:fs/promises';
import { describe, expect, it } from 'vite-plus/test';

/** The commands in the CLI's help: the first word, and the second when it names a subcommand. */
function helpCommands(main: string): string[] {
  const help = main.slice(main.indexOf('Commands:'), main.indexOf('Global options:'));
  const out = new Set<string>();
  for (const line of help.split('\n')) {
    const m = /^ {2}([a-z][a-z0-9-]*)(?: ([a-z][a-z0-9|-]*))?/.exec(line);
    if (!m) continue;
    const [, command, sub] = m;
    if (!sub) out.add(command!);
    else for (const s of sub.split('|')) out.add(`${command} ${s}`);
  }
  return [...out];
}

describe('the manual', () => {
  it('lists every command the CLI offers', async () => {
    const [main, manual] = await Promise.all([
      fs.readFile('src/cli/main.ts', 'utf8'),
      fs.readFile('docs/MANUAL.md', 'utf8'),
    ]);
    const commands = helpCommands(main);
    expect(commands.length).toBeGreaterThan(80);
    // Commands are written in backticks, alone or with arguments: `task post`, `team show [project]`.
    const missing = commands.filter((c) => !new RegExp(`\`${c.replace(/[|]/g, '\\|')}[\` ]`).test(manual));
    expect(missing).toEqual([]);
  });
});
