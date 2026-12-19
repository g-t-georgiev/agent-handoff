// Turns a handover bundle into what a new Claude needs to pick the project up,
// since neither claude.ai nor Claude Code has an import API:
//
//   claude.ai  → a folder with PROJECT_INSTRUCTIONS.md (paste into the new
//                Project's custom instructions), knowledge/ (upload as Project
//                knowledge: HANDOVER.md, notes, sessions merged into a few
//                digest files) and HOW_TO_IMPORT.md.
//   Claude Code → the bundle copied into <project folder>/.handover/ and a short
//                block in CLAUDE.md that imports .handover/HANDOVER.md, so every
//                new session starts from the handover. A dry run unless applied;
//                CLAUDE.md is backed up and an old .handover/ is kept aside.

import fs from 'node:fs/promises';
import path from 'node:path';
import { encodeClaudeProjectDir } from './claude-extras.ts';
import { readHandover } from './handover.ts';

/** The bundle's manifest, as far as preparing needs it. */
interface BundleManifest {
  project?: { name?: string; key?: string; path?: string };
  sessions?: Array<{ file?: string; title?: string; agent?: string; updatedAt?: string }>;
  notes?: string[];
}

/** Thrown when the output would overwrite something. */
export class PrepareConflictError extends Error {}

/** Notes made from a claude.ai Project's description and custom instructions. */
const INSTRUCTIONS_NOTE = 'notes/claude-ai-instructions.md';
/** Roughly how much text one knowledge digest holds, so each file stays easy to upload and read. */
const DIGEST_CHARS = 150_000;

async function readBundle(dir: string) {
  const handover = await readHandover(dir);
  const manifest = JSON.parse(await fs.readFile(path.join(handover.dir, 'manifest.json'), 'utf8')) as BundleManifest;
  const inside = (rel: string | undefined) => {
    if (!rel) return undefined;
    const full = path.resolve(handover.dir, rel);
    return full.startsWith(handover.dir + path.sep) ? full : undefined;
  };
  return { handover, manifest, inside, name: manifest.project?.name ?? path.basename(handover.dir) };
}

async function emptyOrMissing(dir: string): Promise<boolean> {
  try {
    return (await fs.readdir(dir)).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

/** Result of {@link prepareForClaudeAi}. */
export interface ClaudeAiPrepared {
  outDir: string;
  files: string[];
  /** True when HANDOVER.md was still the blank template, so the new Project gets no summary. */
  handoverIsTemplate: boolean;
}

/** Writes a folder ready to set up a new claude.ai Project from a bundle. */
export async function prepareForClaudeAi(
  bundle: string,
  outDir: string,
  app: 'claude-ai' | 'claude-desktop' = 'claude-ai',
): Promise<ClaudeAiPrepared> {
  const { handover, manifest, inside, name } = await readBundle(bundle);
  const out = path.resolve(outDir);
  if (!(await emptyOrMissing(out))) throw new PrepareConflictError(`${out} is not empty. Choose a new folder.`);
  const files: string[] = [];
  const write = async (rel: string, content: string) => {
    const target = path.join(out, ...rel.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
    files.push(rel);
  };

  // Custom instructions: the old Project's own, then how to use the knowledge.
  const oldInstructions = manifest.notes?.includes(INSTRUCTIONS_NOTE)
    ? (await fs.readFile(inside(INSTRUCTIONS_NOTE)!, 'utf8')).replace(/^# .*\n+/, '').trim()
    : '';
  await write(
    'PROJECT_INSTRUCTIONS.md',
    [
      `Paste everything below the line into the new Project's custom instructions.`,
      '',
      '---',
      '',
      ...(oldInstructions ? [oldInstructions, ''] : []),
      `## Continuing ${name}`,
      '',
      'This Project continues work handed over from earlier sessions. Before answering anything about the project:',
      '',
      '1. Read HANDOVER.md in the project knowledge: objective, current state, decisions, blockers and next steps.',
      '2. Use the notes and the session digests as history. They can be out of date: check facts against the repository before relying on them, and say when you could not.',
      '3. Keep the decisions recorded in HANDOVER.md unless the user changes them.',
    ].join('\n'),
  );

  if (!handover.isTemplate) await write('knowledge/HANDOVER.md', handover.handover);
  for (const note of manifest.notes ?? []) {
    if (note === INSTRUCTIONS_NOTE) continue;
    const source = inside(note);
    if (source) await write(`knowledge/${path.basename(note)}`, await fs.readFile(source, 'utf8'));
  }

  // Sessions merged newest first into a few digests instead of one upload per session.
  const digests: string[] = [];
  let current = '';
  for (const session of manifest.sessions ?? []) {
    const source = inside(session.file);
    if (!source) continue;
    const text = await fs.readFile(source, 'utf8').catch(() => '');
    if (current && current.length + text.length > DIGEST_CHARS) {
      digests.push(current);
      current = '';
    }
    current += `${current ? '\n\n---\n\n' : ''}${text.trim()}`;
  }
  if (current) digests.push(current);
  for (const [i, digest] of digests.entries()) {
    await write(
      `knowledge/sessions-${i + 1}.md`,
      `# ${name}: session history, part ${i + 1} of ${digests.length}\n\n${digest}`,
    );
  }

  await write(
    'HOW_TO_IMPORT.md',
    [
      `# Setting up ${name} in ${app === 'claude-desktop' ? 'the Claude desktop app' : 'claude.ai'}`,
      '',
      ...(app === 'claude-desktop'
        ? [
            "Projects in the desktop app's Chat tab are claude.ai Projects: one set up here shows on claude.ai and in the desktop app alike, for the account you are signed in with.",
            '',
            "1. In the desktop app's Chat tab, open Projects and create a new project.",
          ]
        : ['1. In claude.ai, create a new Project (Projects → New project).']),
      "2. Open PROJECT_INSTRUCTIONS.md, copy everything below the line, and paste it into the Project's custom instructions.",
      '3. Upload every file in `knowledge/` to the Project knowledge.',
      '4. Start a chat with: "Read HANDOVER.md, then tell me what is done, what is open and what you would do next."',
      '',
      ...(handover.isTemplate
        ? [
            '**HANDOVER.md was still the blank template**, so it was left out. Fill it in (`agent-handoff handover write`, or ask an agent connected over MCP) and run `prepare` again for the best start.',
            '',
          ]
        : []),
      'Review the files before uploading: likely secrets were redacted when the bundle was exported, but pattern matching misses things.',
      ...(app === 'claude-desktop'
        ? [
            '',
            "For the desktop app's Code tab, which runs Claude Code, prepare the project folder instead: `agent-handoff prepare <bundle> --for claude-code --out <folder>`.",
          ]
        : []),
    ].join('\n'),
  );
  return { outDir: out, files, handoverIsTemplate: handover.isTemplate };
}

/** Start and end of the block agent-handoff keeps in CLAUDE.md. */
export const CLAUDE_MD_START = '<!-- agent-handoff:handover -->';
const CLAUDE_MD_END = '<!-- /agent-handoff:handover -->';

/** One file change of a Claude Code preparation. */
export interface PrepareChange {
  path: string;
  action: 'create' | 'update' | 'replace' | 'unchanged' | 'skip';
  message: string;
}

/** Options of {@link prepareForClaudeCode}. */
export interface ClaudeCodePrepareOptions {
  /** Make the changes. Without it nothing is written. */
  apply?: boolean;
  now?: Date;
  /** `~/.claude` on this machine. Needed for `sessions`, `memory` and `userConfig`. */
  claudeDir?: string;
  /** Put the bundle's transcripts (`export --raw`) where `claude --resume` finds them for `folder`. */
  sessions?: boolean;
  /** Put the bundle's auto memory files back for `folder`. */
  memory?: boolean;
  /** Copy the project configuration (`export --config`) into `folder`, never over an existing file. */
  config?: boolean;
  /** Copy the user configuration (`export --user-config`) into `claudeDir`, never over an existing file. */
  userConfig?: boolean;
}

/** Result of {@link prepareForClaudeCode}. */
export interface ClaudeCodePrepared {
  folder: string;
  applied: boolean;
  changes: PrepareChange[];
  /** Backups made while applying. */
  backups: string[];
  handoverIsTemplate: boolean;
  /** Set when transcripts are placed: they were not redacted on export, so they hold everything verbatim. */
  unredactedTranscripts?: boolean;
}

function claudeMdBlock(name: string): string {
  return [
    CLAUDE_MD_START,
    '## Handover',
    '',
    `Earlier work on ${name} is summarised in .handover/HANDOVER.md, imported below. Notes are in .handover/notes/ and transcripts in .handover/sessions/. They can be out of date: check the repository before relying on them.`,
    '',
    '@.handover/HANDOVER.md',
    CLAUDE_MD_END,
  ].join('\n');
}

/** Rewrites `cwd` values that point into the old project folder so they point into the new one. */
export function moveTranscript(jsonl: string, from: string | undefined, to: string): string {
  if (!from) return jsonl;
  const fix = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
      if (key !== 'cwd') return value;
      if (value === from) return to;
      for (const sep of ['/', '\\']) if (value.startsWith(from + sep)) return to + value.slice(from.length);
      return value;
    }
    if (Array.isArray(value)) return value.map((v) => fix(v));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fix(v, k)]));
    }
    return value;
  };
  return jsonl
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.stringify(fix(JSON.parse(line)));
      } catch {
        return line;
      }
    })
    .join('\n')
    .concat('\n');
}

interface BundleExtras {
  raw?: { sessions?: Array<{ id?: string; file?: string; subagents?: string[] }>; memory?: string[] };
  config?: { project?: string[]; user?: string[] };
  redacted?: boolean;
}

/**
 * Plans (and with `apply`, makes) the files that let Claude Code in `folder`
 * start from a bundle: `.handover/`, a CLAUDE.md block and, when asked, the
 * transcripts, memory and configuration the bundle carries. Never overwrites a
 * transcript, memory or config file that already exists.
 */
export async function prepareForClaudeCode(
  bundle: string,
  folder: string,
  options: ClaudeCodePrepareOptions = {},
): Promise<ClaudeCodePrepared> {
  const { handover, manifest, inside, name } = await readBundle(bundle);
  const extras = manifest as BundleManifest & BundleExtras;
  const apply = options.apply === true;
  const target = path.resolve(folder);
  const stat = await fs.stat(target).catch(() => undefined);
  if (!stat?.isDirectory()) throw new PrepareConflictError(`Not a folder: ${target}`);
  const handoverDir = path.join(target, '.handover');
  if (path.resolve(handover.dir) === handoverDir) {
    throw new PrepareConflictError('The bundle is already the project folder’s .handover/.');
  }
  const wantsHome = options.sessions || options.memory || options.userConfig;
  if (wantsHome && !options.claudeDir)
    throw new PrepareConflictError('Placing sessions, memory or user config needs ~/.claude.');
  const projectStore = options.claudeDir
    ? path.join(options.claudeDir, 'projects', encodeClaudeProjectDir(target))
    : '';

  const changes: PrepareChange[] = [];
  /** Files to write when applying: target path and content producer. */
  const copies: Array<{ to: string; content: () => Promise<string> }> = [];
  const exists = (file: string) =>
    fs.lstat(file).then(
      () => true,
      () => false,
    );
  const plan = async (from: string | undefined, to: string, what: string, transform?: (s: string) => string) => {
    if (!from) return;
    if (await exists(to)) {
      changes.push({ path: to, action: 'skip', message: `Keep the existing ${what}.` });
      return;
    }
    changes.push({ path: to, action: 'create', message: `Add ${what}.` });
    copies.push({
      to,
      content: async () => {
        const text = await fs.readFile(from, 'utf8');
        return transform ? transform(text) : text;
      },
    });
  };

  const hadHandover = await exists(handoverDir);
  changes.push({
    path: handoverDir,
    action: hadHandover ? 'replace' : 'create',
    message: hadHandover
      ? 'Replace .handover/ with this bundle (the old one is kept as .handover.<time>/).'
      : 'Copy the bundle into .handover/.',
  });

  // Project configuration; CLAUDE.md is handled with the handover block below.
  let bundledClaudeMd: string | undefined;
  if (options.config) {
    for (const rel of extras.config?.project ?? []) {
      const source = inside(rel);
      const relInProject = rel.replace(/^config\/project\//, '');
      if (!source || relInProject === rel) continue;
      if (relInProject === 'CLAUDE.md') {
        bundledClaudeMd = await fs.readFile(source, 'utf8');
        continue;
      }
      await plan(source, path.join(target, ...relInProject.split('/')), `project config ${relInProject}`);
    }
  }
  if (options.userConfig) {
    for (const rel of extras.config?.user ?? []) {
      const relInHome = rel.replace(/^config\/user\//, '');
      if (relInHome === rel) continue;
      await plan(inside(rel), path.join(options.claudeDir!, ...relInHome.split('/')), `user config ${relInHome}`);
    }
  }

  let placedTranscripts = false;
  if (options.sessions) {
    for (const session of extras.raw?.sessions ?? []) {
      if (!session.id || !/^[A-Za-z0-9_-]{1,128}$/.test(session.id)) continue;
      const move = (text: string) => moveTranscript(text, manifest.project?.path, target);
      const before = copies.length;
      await plan(inside(session.file), path.join(projectStore, `${session.id}.jsonl`), `session ${session.id}`, move);
      if (copies.length > before) placedTranscripts = true;
      for (const sub of session.subagents ?? []) {
        await plan(
          inside(sub),
          path.join(projectStore, session.id, 'subagents', path.basename(sub)),
          `subagent transcript ${path.basename(sub)}`,
          move,
        );
      }
    }
    if (!extras.raw?.sessions?.length) {
      changes.push({
        path: projectStore,
        action: 'skip',
        message: 'The bundle has no transcripts: export it with --raw.',
      });
    }
  }
  if (options.memory) {
    for (const rel of extras.raw?.memory ?? []) {
      await plan(inside(rel), path.join(projectStore, 'memory', path.basename(rel)), `memory ${path.basename(rel)}`);
    }
  }

  const claudeMd = path.join(target, 'CLAUDE.md');
  const existing = await fs.readFile(claudeMd, 'utf8').catch(() => undefined);
  const current = existing ?? bundledClaudeMd;
  const block = claudeMdBlock(name);
  let nextClaudeMd: string | undefined;
  if (current === undefined) {
    nextClaudeMd = `${block}\n`;
    changes.push({ path: claudeMd, action: 'create', message: 'Create CLAUDE.md that imports .handover/HANDOVER.md.' });
  } else if (current.includes(CLAUDE_MD_START)) {
    if (existing === undefined) nextClaudeMd = current;
    changes.push({
      path: claudeMd,
      action: existing === undefined ? 'create' : 'unchanged',
      message: existing === undefined ? 'Add the bundled CLAUDE.md.' : 'CLAUDE.md already imports the handover.',
    });
  } else {
    nextClaudeMd = `${current.replace(/\s*$/, '')}\n\n${block}\n`;
    changes.push({
      path: claudeMd,
      action: existing === undefined ? 'create' : 'update',
      message:
        existing === undefined
          ? 'Add the bundled CLAUDE.md with a Handover block.'
          : 'Add a Handover block to the end of CLAUDE.md (backed up first).',
    });
  }

  const backups: string[] = [];
  if (apply) {
    const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
    if (hadHandover) {
      const aside = path.join(target, `.handover.${stamp}`);
      await fs.rename(handoverDir, aside);
      backups.push(aside);
    }
    await fs.cp(handover.dir, handoverDir, { recursive: true });
    if (nextClaudeMd !== undefined) {
      if (existing !== undefined) {
        const backup = `${claudeMd}.agent-handoff-${stamp}.bak`;
        await fs.copyFile(claudeMd, backup);
        backups.push(backup);
      }
      await fs.writeFile(claudeMd, nextClaudeMd, 'utf8');
    }
    for (const copy of copies) {
      await fs.mkdir(path.dirname(copy.to), { recursive: true });
      // 'wx': never replace a file that appeared since planning.
      await fs.writeFile(copy.to, await copy.content(), { encoding: 'utf8', flag: 'wx' }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
    }
  }
  return {
    folder: target,
    applied: apply,
    changes,
    backups,
    handoverIsTemplate: handover.isTemplate,
    ...(placedTranscripts && extras.redacted === false ? { unredactedTranscripts: true } : {}),
  };
}
