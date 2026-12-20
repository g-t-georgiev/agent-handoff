// Turns a handover bundle into what a new Claude needs to pick the project up,
// since neither claude.ai nor Claude Code has an import API:
//
//   claude.ai  → a folder with PROJECT_INSTRUCTIONS.md (paste into the new
//                Project's custom instructions), knowledge/ (upload as Project
//                knowledge: PROJECT_HANDOVER.md, THREAD_HANDOVERS.md, notes, sessions merged into a few
//                digest files) and HOW_TO_IMPORT.md.
//   Claude Code → the bundle copied into <project folder>/.handover/ and a short
//                block in CLAUDE.md that imports .handover/PROJECT_HANDOVER/ files, so every
//                new session starts from the handover. A dry run unless applied;
//                CLAUDE.md is backed up and an old .handover/ is kept aside.

import fs from 'node:fs/promises';
import path from 'node:path';
import { encodeClaudeProjectDir } from './claude-extras.ts';
import { readHandover } from './handover.ts';
import { BACKUP_DIR, THREAD_DIR } from './layout.ts';

/** The bundle's manifest, as far as preparing needs it. */
interface BundleManifest {
  project?: { name?: string; key?: string; path?: string };
  sessions?: Array<{ file?: string; title?: string; agent?: string; updatedAt?: string }>;
  notes?: string[];
}

/** Thrown when the output would overwrite something. */
export class PrepareConflictError extends Error {}

/** Notes made from a claude.ai Project's description and custom instructions. */
const INSTRUCTIONS_NOTE = `${BACKUP_DIR}/notes/claude-ai-instructions.md`;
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
  /** True when the handover still had TO FILL sections. */
  handoverIsTemplate: boolean;
}

/** Chat apps a bundle can be prepared for by uploading files. */
export type UploadTarget = 'claude-ai' | 'claude-desktop' | 'chatgpt' | 'gemini-web';

interface UploadProfile {
  /** Where things go, as the app names them. */
  space: string;
  instructionsFile: string;
  filesDir: string;
  /** Most knowledge files to write, to fit the app's limit. Unlimited when undefined. */
  maxFiles?: number;
  steps: string[];
  after?: string[];
}

/**
 * Per-app steps and limits, checked 2026-12-20:
 * ChatGPT Projects allow 5 files (Free), 25 (Go, Plus; 20 in older docs) or 40 (Pro, Business),
 * help.openai.com/en/articles/8555545. Gemini Gems take 10 knowledge files of up to 100 MB,
 * workspaceupdates.googleblog.com 2024-11 (no newer official figure found).
 */
const UPLOAD_PROFILES: Record<UploadTarget, UploadProfile> = {
  'claude-ai': {
    space: 'Project',
    instructionsFile: 'PROJECT_INSTRUCTIONS.md',
    filesDir: 'knowledge',
    steps: [
      '1. In claude.ai, create a new Project (Projects → New project).',
      "2. Open PROJECT_INSTRUCTIONS.md, copy everything below the line, and paste it into the Project's custom instructions.",
      '3. Upload every file in `knowledge/` to the Project knowledge.',
    ],
  },
  'claude-desktop': {
    space: 'Project',
    instructionsFile: 'PROJECT_INSTRUCTIONS.md',
    filesDir: 'knowledge',
    steps: [
      "Projects in the desktop app's Chat tab are claude.ai Projects: one set up here shows on claude.ai and in the desktop app alike, for the account you are signed in with.",
      '',
      "1. In the desktop app's Chat tab, open Projects and create a new project.",
      "2. Open PROJECT_INSTRUCTIONS.md, copy everything below the line, and paste it into the Project's custom instructions.",
      '3. Upload every file in `knowledge/` to the Project knowledge.',
    ],
    after: [
      "For the desktop app's Code tab, which runs Claude Code, prepare the project folder instead: `agent-handoff prepare <bundle> --for claude-code --out <folder>`.",
    ],
  },
  chatgpt: {
    space: 'project',
    instructionsFile: 'INSTRUCTIONS.md',
    filesDir: 'files',
    maxFiles: 5,
    steps: [
      '1. In ChatGPT, create a new project (sidebar → Projects → New project).',
      "2. Open the project's menu (•••, top right) → Project settings, and paste everything below the line in INSTRUCTIONS.md into Instructions.",
      '3. Add every file in `files/` to the project files.',
    ],
    after: [
      'The files are merged into at most 5, the Free plan limit (Plus allows 25 and Pro 40). For a custom GPT instead, paste the instructions into Configure → Instructions and upload the same files as Knowledge.',
    ],
  },
  'gemini-web': {
    space: 'Gem',
    instructionsFile: 'INSTRUCTIONS.md',
    filesDir: 'knowledge',
    maxFiles: 10,
    steps: [
      '1. At gemini.google.com on a computer (Gems are created only on the web), open Gem manager (bottom left) → New Gem, and name it.',
      '2. Paste everything below the line in INSTRUCTIONS.md into the Instructions field.',
      '3. Add every file in `knowledge/` under Knowledge (a Gem takes up to 10 files), then save the Gem.',
    ],
    after: [
      'For NotebookLM instead: create a notebook, add the files in `knowledge/` as sources, and paste INSTRUCTIONS.md into the notebook chat or its custom goal.',
    ],
  },
};

const APP_NAME: Record<UploadTarget, string> = {
  'claude-ai': 'claude.ai',
  'claude-desktop': 'the Claude desktop app',
  chatgpt: 'ChatGPT',
  'gemini-web': 'Gemini',
};

/** Splits texts, newest first, into digests of about `size` characters. */
function digest(texts: string[], size: number): string[] {
  const out: string[] = [];
  let current = '';
  for (const text of texts) {
    if (current && current.length + text.length > size) {
      out.push(current);
      current = '';
    }
    current += `${current ? '\n\n---\n\n' : ''}${text.trim()}`;
  }
  if (current) out.push(current);
  return out;
}

/** Writes a folder ready to set up a Project (or Gem) in a chat app from a bundle. */
export async function prepareUploadFolder(
  bundle: string,
  outDir: string,
  target: UploadTarget = 'claude-ai',
): Promise<ClaudeAiPrepared> {
  const profile = UPLOAD_PROFILES[target];
  const { handover, manifest, inside, name } = await readBundle(bundle);
  const out = path.resolve(outDir);
  if (!(await emptyOrMissing(out))) throw new PrepareConflictError(`${out} is not empty. Choose a new folder.`);
  const files: string[] = [];
  const write = async (rel: string, content: string) => {
    const file = path.join(out, ...rel.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
    files.push(rel);
  };
  const where = profile.space === 'Gem' ? 'the Gem’s knowledge' : 'the project files';

  // Instructions: the old Project's own, then how to use the knowledge.
  const oldInstructions = manifest.notes?.includes(INSTRUCTIONS_NOTE)
    ? (await fs.readFile(inside(INSTRUCTIONS_NOTE)!, 'utf8')).replace(/^# .*\n+/, '').trim()
    : '';
  await write(
    profile.instructionsFile,
    [
      `Paste everything below the line into the new ${profile.space}'s ${target.startsWith('claude') ? 'custom instructions' : 'instructions'}.`,
      '',
      '---',
      '',
      ...(oldInstructions ? [oldInstructions, ''] : []),
      `## Continuing ${name}`,
      '',
      `This ${profile.space} continues work handed over from earlier sessions. Before answering anything about the project:`,
      '',
      `1. Read PROJECT_HANDOVER.md in ${target.startsWith('claude') ? 'the project knowledge' : where}: context, architecture, decisions, thread registry, current state, roadmap, open questions and next actions. Then THREAD_HANDOVERS.md for each thread's details.`,
      '2. Use the notes and the session digests as history. They can be out of date: check facts against the repository before relying on them, and say when you could not.',
      '3. Keep the decisions recorded in PROJECT_HANDOVER.md unless the user changes them.',
    ].join('\n'),
  );

  const notes: Array<{ name: string; text: string }> = [];
  for (const note of manifest.notes ?? []) {
    if (note === INSTRUCTIONS_NOTE) continue;
    const source = inside(note);
    if (source) notes.push({ name: path.basename(note), text: await fs.readFile(source, 'utf8') });
  }
  const sessions: string[] = [];
  for (const session of manifest.sessions ?? []) {
    const source = inside(session.file);
    if (source) sessions.push(await fs.readFile(source, 'utf8').catch(() => ''));
  }

  const dir = profile.filesDir;
  await write(`${dir}/PROJECT_HANDOVER.md`, `# ${name}: project handover\n\n${handover.handover}`);
  const threads: string[] = [];
  for (const f of handover.files) {
    if (!f.file.startsWith(`${THREAD_DIR}/`)) continue;
    const source = inside(f.file);
    if (source) threads.push(await fs.readFile(source, 'utf8').catch(() => ''));
  }
  if (threads.length)
    await write(`${dir}/THREAD_HANDOVERS.md`, `# ${name}: thread handovers\n\n${threads.join('\n\n---\n\n')}`);
  let slots = profile.maxFiles === undefined ? Infinity : profile.maxFiles - 1 - (threads.length ? 1 : 0);
  if (notes.length && notes.length + (sessions.length ? 1 : 0) > slots) {
    // Too many files for the app: one notes file instead of one per note.
    await write(
      `${dir}/notes.md`,
      `# ${name}: notes\n\n${notes.map((n) => `## ${n.name}\n\n${n.text.trim()}`).join('\n\n')}`,
    );
    slots -= 1;
  } else {
    for (const note of notes) await write(`${dir}/${note.name}`, note.text);
    slots -= notes.length;
  }
  const total = sessions.reduce((n, t) => n + t.length, 0);
  const size =
    Number.isFinite(slots) && slots > 0 ? Math.max(DIGEST_CHARS, Math.ceil(total / slots) + 1) : DIGEST_CHARS;
  const digests = slots > 0 ? digest(sessions, size) : [];
  for (const [i, text] of digests.entries()) {
    await write(
      `${dir}/sessions-${i + 1}.md`,
      `# ${name}: session history, part ${i + 1} of ${digests.length}\n\n${text}`,
    );
  }

  await write(
    'HOW_TO_IMPORT.md',
    [
      `# Setting up ${name} in ${APP_NAME[target]}`,
      '',
      ...profile.steps,
      '4. Start a chat with: "Read PROJECT_HANDOVER.md, then tell me what is done, what is open and what you would do next."',
      '',
      ...(handover.isTemplate
        ? [
            `**The handover still has ${handover.toFill} TO FILL section(s).** Fill them first for the best start (\`agent-handoff handover fill <bundle>\`), then run \`prepare\` again.`,
            '',
          ]
        : []),
      'Review the files before uploading: likely secrets were redacted when the bundle was exported, but pattern matching misses things.',
      ...(profile.after ? ['', ...profile.after] : []),
    ].join('\n'),
  );
  return { outDir: out, files, handoverIsTemplate: handover.isTemplate };
}

/** Writes a folder ready to set up a new claude.ai (or desktop app) Project from a bundle. */
export function prepareForClaudeAi(
  bundle: string,
  outDir: string,
  app: 'claude-ai' | 'claude-desktop' = 'claude-ai',
): Promise<ClaudeAiPrepared> {
  return prepareUploadFolder(bundle, outDir, app);
}

/** Agents that read an instructions file in the project folder. */
export type InstructionsTarget = 'codex' | 'gemini-cli';

/** Result of {@link prepareInstructionsFile}. */
export interface InstructionsPrepared {
  folder: string;
  file: string;
  applied: boolean;
  changes: PrepareChange[];
  backups: string[];
  handoverIsTemplate: boolean;
}

const INSTRUCTIONS_FILE: Record<InstructionsTarget, string> = { codex: 'AGENTS.md', 'gemini-cli': 'GEMINI.md' };

function instructionsBlock(target: InstructionsTarget, name: string): string {
  const intro = `Earlier work on ${name} is handed over in .handover/PROJECT_HANDOVER/ (start with START_HERE.md there), with one file per thread in .handover/THREAD_HANDOVER/ and transcripts in .handover/CLAUDE_DATA_BACKUP/. They can be out of date: check the repository before relying on them.`;
  return [
    CLAUDE_MD_START,
    '## Handover',
    '',
    intro,
    '',
    // Gemini CLI imports @file references into its context; AGENTS.md readers (Codex, Cursor,
    // Copilot) have no import syntax, so they are told to read the file.
    target === 'gemini-cli'
      ? [
          '@' + '.handover/PROJECT_HANDOVER/MASTER_CONTEXT.md',
          '@.handover/PROJECT_HANDOVER/CURRENT_STATE.md',
          '@.handover/PROJECT_HANDOVER/NEXT_ACTIONS.md',
        ].join('\n')
      : 'Before starting work, read .handover/PROJECT_HANDOVER/START_HERE.md and the files it lists: context, decisions, current state and next actions.',
    CLAUDE_MD_END,
  ].join('\n');
}

/**
 * Copies a bundle into `<folder>/.handover/` and adds a Handover block to the
 * agent's instructions file: AGENTS.md (Codex; also read by Cursor and GitHub
 * Copilot) or GEMINI.md (Gemini CLI). A preview unless `apply`.
 */
export async function prepareInstructionsFile(
  bundle: string,
  folder: string,
  target: InstructionsTarget,
  options: { apply?: boolean; now?: Date } = {},
): Promise<InstructionsPrepared> {
  const { handover, name } = await readBundle(bundle);
  const root = path.resolve(folder);
  if (!(await fs.stat(root).catch(() => undefined))?.isDirectory())
    throw new PrepareConflictError(`Not a folder: ${root}`);
  const handoverDir = path.join(root, '.handover');
  if (path.resolve(handover.dir) === handoverDir) {
    throw new PrepareConflictError('The bundle is already the project folder’s .handover/.');
  }
  const file = path.join(root, INSTRUCTIONS_FILE[target]);
  const fileName = INSTRUCTIONS_FILE[target];
  const changes: PrepareChange[] = [];
  const hadHandover = await fs.stat(handoverDir).then(
    () => true,
    () => false,
  );
  changes.push({
    path: handoverDir,
    action: hadHandover ? 'replace' : 'create',
    message: hadHandover
      ? 'Replace .handover/ with this bundle (the old one is kept as .handover.<time>/).'
      : 'Copy the bundle into .handover/.',
  });
  const current = await fs.readFile(file, 'utf8').catch(() => undefined);
  const block = instructionsBlock(target, name);
  let next: string | undefined;
  if (current === undefined) {
    next = `${block}\n`;
    changes.push({
      path: file,
      action: 'create',
      message: `Create ${fileName} that points at the handover in .handover/.`,
    });
  } else if (current.includes(CLAUDE_MD_START)) {
    changes.push({ path: file, action: 'unchanged', message: `${fileName} already points at the handover.` });
  } else {
    next = `${current.replace(/\s*$/, '')}\n\n${block}\n`;
    changes.push({
      path: file,
      action: 'update',
      message: `Add a Handover block to the end of ${fileName} (backed up first).`,
    });
  }
  const backups: string[] = [];
  if (options.apply) {
    const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
    if (hadHandover) {
      const aside = path.join(root, `.handover.${stamp}`);
      await fs.rename(handoverDir, aside);
      backups.push(aside);
    }
    await fs.cp(handover.dir, handoverDir, { recursive: true });
    if (next !== undefined) {
      if (current !== undefined) {
        const backup = `${file}.agent-handoff-${stamp}.bak`;
        await fs.copyFile(file, backup);
        backups.push(backup);
      }
      await fs.writeFile(file, next, 'utf8');
    }
  }
  return {
    folder: root,
    file,
    applied: options.apply === true,
    changes,
    backups,
    handoverIsTemplate: handover.isTemplate,
  };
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
    `Earlier work on ${name} is handed over in .handover/PROJECT_HANDOVER/ (start with START_HERE.md there; the context, current state and next actions are imported below), with one file per thread in .handover/THREAD_HANDOVER/ and transcripts in .handover/CLAUDE_DATA_BACKUP/. They can be out of date: check the repository before relying on them.`,
    '',
    '@.handover/PROJECT_HANDOVER/MASTER_CONTEXT.md',
    '@.handover/PROJECT_HANDOVER/CURRENT_STATE.md',
    '@.handover/PROJECT_HANDOVER/NEXT_ACTIONS.md',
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
      const relInProject = rel.replace(/^CLAUDE_DATA_BACKUP\/config\/project\//, '');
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
      const relInHome = rel.replace(/^CLAUDE_DATA_BACKUP\/config\/user\//, '');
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
    changes.push({ path: claudeMd, action: 'create', message: 'Create CLAUDE.md that imports the handover.' });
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
