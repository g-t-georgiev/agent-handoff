import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import {
  handoverFillCommand,
  handoverFillPlan,
  handoverImportCommand,
  handoverRequestCommand,
  promptCommand,
  savePromptCommand,
} from '../../cli/commands/index.ts';
import { Exchange } from '../exchange/exchange.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { exportBundle } from './bundle.ts';
import { readHandover, writeHandover } from './handover.ts';
import { importHandoverFiles, knownName, parsePasted } from './handover-import.ts';
import { THREAD_SECTIONS, TO_FILL } from './layout.ts';
import { coordinatorPrompt, threadPrompt } from './prompts.ts';

// A temp home with one repository folder and a long Claude Code session in it.
let home: string;
let env: Environment;
let repo: string;
const FAKE_KEY = 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE0123';

async function session(id: string, texts: string[], time: string) {
  const dir = path.join(home, '.claude', 'projects', 'repo');
  await fs.mkdir(dir, { recursive: true });
  const lines = texts.map((text, i) =>
    JSON.stringify({
      type: i % 2 ? 'assistant' : 'user',
      cwd: repo,
      gitBranch: 'feat/drift',
      timestamp: time,
      message: { role: i % 2 ? 'assistant' : 'user', content: i % 2 ? [{ type: 'text', text }] : text },
    }),
  );
  await fs.writeFile(path.join(dir, `${id}.jsonl`), `${lines.join('\n')}\n`);
}

const exportIt = async () =>
  (
    await exportBundle(env, {
      projectKeys: [repo],
      outDir: path.join(home, 'out'),
      now: new Date('2026-12-20T00:00:00Z'),
    })
  ).projects[0]!;
const read = (dir: string, rel: string) => fs.readFile(path.join(dir, ...rel.split('/')), 'utf8');

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-layout-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  repo = path.join(home, 'repo');
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'CLAUDE.md'), `# Rules\n\nUse bun. Key ${FAKE_KEY}\n`);
  await session(
    '11111111-1111-4111-8111-111111111111',
    ['Add drift scoring', 'Added it in src/drift.ts', 'Run the tests', 'All 12 pass'],
    '2026-12-18T10:00:00Z',
  );
  await session('22222222-2222-4222-8222-222222222222', ['Quick question'], '2026-12-19T10:00:00Z');
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the PROJECT_HANDOVER layout', () => {
  it('writes a thread handover for long sessions only, with 12 sections to fill', async () => {
    const bundle = await exportIt();
    const threads = bundle.files.filter((f) => f.startsWith('THREAD_HANDOVER/'));
    expect(threads).toHaveLength(1);
    const thread = await read(bundle.dir, threads[0]!);
    for (const [i, s] of THREAD_SECTIONS.entries()) expect(thread).toContain(`## ${i + 1}. ${s.heading}`);
    expect(thread.split(TO_FILL)).toHaveLength(13);
    expect(thread).toContain('- **Branch:** `feat/drift`');
    const registry = await read(bundle.dir, 'PROJECT_HANDOVER/THREAD_REGISTRY.md');
    expect(registry).toContain('Add drift scoring');
    expect(registry).toContain('short, none');
    const instructions = await read(bundle.dir, 'PROJECT_HANDOVER/PROJECT_INSTRUCTIONS.md');
    expect(instructions).toContain('## repo/CLAUDE.md');
    expect(instructions).not.toContain('sk-ant-');
    expect(bundle.secretsLeft).toBe(0);
  });

  it('keeps filled files on a new export and counts what is left', async () => {
    const bundle = await exportIt();
    const before = (await readHandover(bundle.dir)).toFill;
    const thread = bundle.files.find((f) => f.startsWith('THREAD_HANDOVER/'))!;
    const written = await writeHandover(bundle.dir, thread, '# Thread handover: drift\n\nDone.\n');
    expect(written.toFill).toBe(before - 12);
    const again = await exportIt();
    expect(await read(again.dir, thread)).toContain('Done.');
    const verification = await read(again.dir, 'MIGRATION_VERIFICATION.md');
    expect(verification).toContain('**Thread handovers:** 1 (1 filled');
    await expect(writeHandover(bundle.dir, 'manifest.json', 'x')).rejects.toThrow(/not a handover file/);
  });

  it('reads the Git state with read-only commands', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    try {
      git('init', '-q', '-b', 'main');
    } catch {
      return; // No Git on this machine.
    }
    git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'add', 'CLAUDE.md');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'chore: first commit');
    await fs.writeFile(path.join(repo, 'new.txt'), 'x');
    const bundle = await exportIt();
    const state = await read(bundle.dir, 'PROJECT_HANDOVER/GIT_STATE.md');
    expect(state).toContain('- **Branch:** `main` (no upstream)');
    expect(state).toContain('chore: first commit');
    expect(state).toContain('- **Uncommitted changes:** 1 file(s)');
  });
});

describe('handover import', () => {
  it('takes pasted files: fills templates, adds cloud threads, refuses the rest and redacts', async () => {
    const bundle = await exportIt();
    const pasted = path.join(home, 'reply.md');
    await fs.writeFile(
      pasted,
      [
        'Here are the files.',
        '=== FILE: PROJECT_HANDOVER/GLOBAL_DECISIONS.md ===',
        `# Global decisions\n\n- Use Unreal for the AAA track [thread 3]. Token ${FAKE_KEY}`,
        '=== END FILE ===',
        '=== FILE: THREAD_HANDOVER/cloud-plan-aaa.md ===',
        '# Thread handover: Plan AAA direction\n\n## 1. Objective\n\nPick an engine.',
        '=== END FILE ===',
        '=== FILE: ../../etc/passwd ===',
        'nope',
        '=== END FILE ===',
        '=== FILE: PROJECT_HANDOVER/START_HERE.md ===',
        'mine',
        '=== END FILE ===',
        '=== FILE: PROJECT_HANDOVER/NEXT_ACTIONS.md ===',
        `${TO_FILL}\n_TO FILL: x_`,
        '=== END FILE ===',
      ].join('\n'),
    );
    const result = await handoverImportCommand(pasted, bundle.dir);
    expect(result.taken).toEqual([
      { file: 'PROJECT_HANDOVER/GLOBAL_DECISIONS.md', action: 'replaced' },
      { file: 'THREAD_HANDOVER/cloud-plan-aaa.md', action: 'created' },
    ]);
    expect(result.skipped.map((s) => s.reason)).toEqual([
      'not a known handover file name',
      'not a known handover file name',
      'still has TO FILL sections',
    ]);
    const decisions = await read(bundle.dir, 'PROJECT_HANDOVER/GLOBAL_DECISIONS.md');
    expect(decisions).toContain('Use Unreal');
    expect(decisions).not.toContain('sk-ant-');
    expect(await read(bundle.dir, 'PROJECT_HANDOVER/THREAD_HANDOVERS.md')).toContain('Plan AAA direction');
    expect(await read(bundle.dir, 'MIGRATION_VERIFICATION.md')).toContain('1 imported without a local transcript');

    // A second import into a filled file is appended under its source.
    const again = await importHandoverFiles(
      bundle.dir,
      [{ path: 'PROJECT_HANDOVER/GLOBAL_DECISIONS.md', text: '# Decisions\n\n- Ship weekly.' }],
      'meridian-drive/.handover',
    );
    expect(again.taken).toEqual([{ file: 'PROJECT_HANDOVER/GLOBAL_DECISIONS.md', action: 'appended' }]);
    expect(await read(bundle.dir, 'PROJECT_HANDOVER/GLOBAL_DECISIONS.md')).toContain(
      '## Imported from meridian-drive/.handover',
    );
  });

  it('takes a zip, and picks up a .handover/ folder committed in the repository', async () => {
    const bundle = await exportIt();
    const zip = path.join(home, 'files.zip');
    await fs.writeFile(
      zip,
      zipSync({ 'handover/PROJECT_HANDOVER/OPEN_QUESTIONS.md': strToU8('# Open questions\n\n- Which car first?') }),
    );
    expect((await handoverImportCommand(zip, bundle.dir)).taken).toHaveLength(1);

    await fs.mkdir(path.join(repo, '.handover', 'PROJECT_HANDOVER'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.handover', 'PROJECT_HANDOVER', 'CURRENT_STATE.md'),
      '# Current state\n\n- v0.4.0 waits on a play-test.',
    );
    const fresh = await exportBundle(env, { projectKeys: [repo], outDir: path.join(home, 'out2') });
    expect(await read(fresh.projects[0]!.dir, 'PROJECT_HANDOVER/CURRENT_STATE.md')).toContain('v0.4.0');
  });

  it('knows only handover file names', () => {
    expect(knownName('a/b/.handover/PROJECT_HANDOVER/OPEN_QUESTIONS.md')).toBe('PROJECT_HANDOVER/OPEN_QUESTIONS.md');
    expect(knownName('THREAD_HANDOVER/x.md')).toBe('THREAD_HANDOVER/x.md');
    expect(knownName('THREAD_HANDOVER/../x.md')).toBeUndefined();
    expect(knownName('PROJECT_HANDOVER/START_HERE.md')).toBeUndefined();
    expect(knownName('.handover/PROJECT_HANDOVER/REPOS/meridian-drive/CURRENT_STATE.md')).toBe(
      'PROJECT_HANDOVER/REPOS/meridian-drive/CURRENT_STATE.md',
    );
    expect(knownName('PROJECT_HANDOVER/REPOS/meridian-drive/README.md')).toBeUndefined();
    expect(knownName('PROJECT_HANDOVER/REPOS/../CURRENT_STATE.md')).toBeUndefined();
    expect(knownName('PROJECT_HANDOVER/REFERENCES.md')).toBe('PROJECT_HANDOVER/REFERENCES.md');
    expect(parsePasted('=== FILE: a ===\nb\n=== END FILE ===')).toEqual([{ path: 'a', text: 'b\n' }]);
  });
});

describe('migration notes', () => {
  it('takes .handover/MIGRATION_NOTES.md into the verification and reports unknown files', async () => {
    const bundle = await exportIt();
    const src = path.join(home, 'clone');
    await fs.mkdir(path.join(src, '.handover', 'THREAD_HANDOVER'), { recursive: true });
    await fs.writeFile(path.join(src, 'README.md'), '# Not a handover file\n');
    await fs.writeFile(
      path.join(src, '.handover', 'THREAD_HANDOVER', 'cloud.md'),
      '# Thread handover: cloud\n\n## 1. Objective\n\nShip.\n',
    );
    await fs.writeFile(
      path.join(src, '.handover', 'MIGRATION_NOTES.md'),
      `# Migration notes\n\n- cloud was summarised from the chat only. Key ${FAKE_KEY}\n`,
    );
    await fs.writeFile(path.join(src, '.handover', 'extra.txt'), 'stray');

    const result = await handoverImportCommand(src, bundle.dir);
    expect(result.taken).toEqual([
      { file: 'MIGRATION_NOTES.md', action: 'created' },
      { file: 'THREAD_HANDOVER/cloud.md', action: 'created' },
    ]);
    expect(result.skipped).toEqual([{ file: 'extra.txt', reason: 'not a known handover file name' }]);
    const verification = await read(bundle.dir, 'MIGRATION_VERIFICATION.md');
    expect(verification).toContain('## Notes from the agent');
    expect(verification).toContain('summarised from the chat only');
    expect(verification).not.toContain(FAKE_KEY);

    // Importing the same files again changes nothing, also for a file appended under a heading.
    await fs.mkdir(path.join(src, '.handover', 'PROJECT_HANDOVER'), { recursive: true });
    await fs.writeFile(
      path.join(src, '.handover', 'PROJECT_HANDOVER', 'GIT_STATE.md'),
      '# Git state\n\n## repo\n\nmain\n',
    );
    await handoverImportCommand(src, bundle.dir);
    const gitState = await read(bundle.dir, 'PROJECT_HANDOVER/GIT_STATE.md');
    expect(verification).not.toMatch(/^## From /m);
    const again = await handoverImportCommand(src, bundle.dir);
    expect(again.taken).toEqual([]);
    expect(await read(bundle.dir, 'PROJECT_HANDOVER/GIT_STATE.md')).toBe(gitState);
    expect(again.skipped).toContainEqual({ file: 'MIGRATION_NOTES.md', reason: 'already in the bundle' });
    expect(knownName('anything/MIGRATION_NOTES.md')).toBe('MIGRATION_NOTES.md');
  });
});

describe('prompts and fill', () => {
  it('carries the file list and the 12 sections in the paste-ready prompts', () => {
    const coordinator = coordinatorPrompt();
    for (const name of ['MASTER_CONTEXT.md', 'GLOBAL_DECISIONS.md', 'THREAD_REGISTRY.md', 'NEXT_ACTIONS.md']) {
      expect(coordinator).toContain(name);
    }
    expect(coordinator).toContain('=== FILE: PROJECT_HANDOVER/MASTER_CONTEXT.md ===');
    expect(threadPrompt('drift')).toContain('.handover/THREAD_HANDOVER/drift.md');
    expect(threadPrompt()).toContain('## 12. What the coordinator must know');
    expect(promptCommand('thread', 'Plan AAA!').prompt).toContain('THREAD_HANDOVER/plan-aaa.md');
    expect(() => promptCommand('other')).toThrow();
  });

  it('plans a fill run without shell or web access, and runs an agent in the bundle', async () => {
    const bundle = await exportIt();
    const plan = await handoverFillPlan(bundle.dir);
    expect(plan.command).toBe('claude');
    expect(plan.args).toContain('acceptEdits');
    expect(plan.args.join(' ')).toContain('--disallowedTools Bash,PowerShell,WebFetch,WebSearch');
    expect(plan.args.join(' ')).toContain('--tools Read,Glob,Grep,Edit,Write ');
    expect(plan.sessions).toBe(2);
    expect((await handoverFillPlan(bundle.dir, 'gemini')).args).toContain('auto_edit');
    await expect(handoverFillPlan(bundle.dir, 'nope')).rejects.toThrow();

    // A stand-in agent: fills one file, as the real one would.
    const script = `require('fs').writeFileSync('PROJECT_HANDOVER/NEXT_ACTIONS.md', '# Next actions\\n\\n- Play-test.')`;
    const result = await handoverFillCommand({
      ...plan,
      command: process.execPath,
      args: ['-e', script],
      shell: false,
    });
    expect(result.exitCode).toBe(0);
    expect(result.toFillAfter).toBe(result.toFillBefore - 2);
    await expect(fs.access(path.join(bundle.dir, 'FILL_INSTRUCTIONS.md'))).rejects.toThrow();
  });

  it('is agent-neutral, asks what could not be retrieved, and changes only how files come back', () => {
    const coordinator = coordinatorPrompt();
    expect(coordinator).not.toMatch(/claude\.ai|Claude Code/);
    expect(coordinator).toContain('## Could not retrieve');
    expect(coordinator).toContain('GIT_STATE.md');
    expect(coordinator).toContain('ahead/behind');
    expect(threadPrompt('x')).toContain('## Could not retrieve');
    const reply = coordinatorPrompt({ to: 'reply' });
    expect(reply).toContain('Do not write or change any file');
    expect(reply).not.toContain('push it');
    const exchange = threadPrompt('x', { to: 'exchange', channel: 'game' });
    expect(exchange).toContain('put_file');
    expect(exchange).toContain('channel "game" as handover-reply.md');
  });

  it('saves a prompt to a file or a zip', async () => {
    const file = path.join(home, 'p', 'coordinator.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const saved = await savePromptCommand('coordinator', { file });
    expect(await fs.readFile(saved.file, 'utf8')).toContain('MASTER_CONTEXT.md');
    const zipped = await savePromptCommand('thread', {
      name: 'Drift',
      file: path.join(home, 'p', 'thread.md'),
      zip: true,
    });
    expect(zipped.file).toMatch(/handover-prompt-thread-drift\.md$/);
    expect((await fs.stat(zipped.zip!)).size).toBeGreaterThan(0);
    await expect(savePromptCommand('coordinator', {})).rejects.toThrow();
  });
});

describe('handover request', () => {
  it('previews, then posts to an exchange channel; the reply imports from exchange:<channel>', async () => {
    const bundle = await exportIt();
    const preview = await handoverRequestCommand(env, { via: 'exchange', channel: 'game' });
    expect(preview.applied).toBe(false);
    const exchange = new Exchange(env);
    expect(await exchange.read('game')).toEqual([]);

    const sent = await handoverRequestCommand(env, { via: 'exchange', channel: 'game', apply: true });
    expect(sent.messageId).toBe(1);
    expect((await exchange.read('game'))[0]!.text).toContain('handover-reply.md');

    // The receiving agent answers with one file of FILE blocks.
    const answer = [
      '=== FILE: PROJECT_HANDOVER/NEXT_ACTIONS.md ===',
      '# Next actions',
      '',
      '- Ship v0.4.1.',
      '=== END FILE ===',
    ].join('\n');
    await exchange.put('game', 'handover-reply.md', strToU8(answer));
    const result = await handoverImportCommand('exchange:game', bundle.dir, env);
    expect(result.taken).toEqual([{ file: 'PROJECT_HANDOVER/NEXT_ACTIONS.md', action: 'replaced' }]);
    await expect(handoverRequestCommand(env, { via: 'exchange' })).rejects.toThrow();
  });

  it('runs a CLI agent read-only with the prompt on standard input and imports its reply', async () => {
    const bundle = await exportIt();
    const preview = await handoverRequestCommand(env, { via: 'agent', cwd: repo, bundle: bundle.dir });
    expect(preview.applied).toBe(false);
    expect(preview.command).toBe('claude');
    // Read and search only, whatever the user's or the repository's settings allow.
    expect(preview.args).toContain('--restricted');
    expect(preview.args!.join(' ')).toContain('--tools Read,Glob,Grep --allowedTools Read,Glob,Grep --disallowedTools');
    // Without a shell of its own, it gets the Git state in the prompt.
    expect(preview.prompt).toContain('read by agent-handoff');
    expect(preview.prompt).toContain('# Git state: ');
    expect(preview.args!.join(' ')).not.toContain('MASTER_CONTEXT');

    let seen: { cwd: string; input: string } | undefined;
    const fake = async (_c: string, _a: string[], cwd: string, _s: boolean, input: string) => {
      seen = { cwd, input };
      return {
        exitCode: 0,
        stdout:
          '=== FILE: THREAD_HANDOVER/cloud-thread.md ===\n# Thread handover: cloud\n\n## 1. Objective\n\nShip.\n=== END FILE ===\n',
      };
    };
    const done = await handoverRequestCommand(
      env,
      { via: 'agent', agent: 'codex', cwd: repo, bundle: bundle.dir, apply: true },
      fake,
    );
    expect(seen!.cwd).toBe(path.resolve(repo));
    expect(seen!.input).toContain('Do not write or change any file');
    expect(done.args).toContain('read-only');
    expect(done.imported!.taken).toEqual([{ file: 'THREAD_HANDOVER/cloud-thread.md', action: 'created' }]);
    await expect(handoverRequestCommand(env, { via: 'agent', cwd: repo })).rejects.toThrow();
  });
});
