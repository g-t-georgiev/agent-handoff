// Writes a handover bundle: plain Markdown any agent can read, plus a JSON
// manifest for tools. Layout (one folder per project):
//
//   <out>/<project>/START_HERE.md      entry point: what the bundle is and how to use it
//   <out>/<project>/HANDOVER.md        findings, decisions, blockers, next steps (filled by an agent)
//   <out>/<project>/sessions/*.md      one transcript per session
//   <out>/<project>/notes/*.md         the agent's own project notes, such as Claude Code auto memory
//   <out>/<project>/manifest.json      machine-readable index of the above

import fs from 'node:fs/promises';
import path from 'node:path';
import { readClaudeAiAccountMemory } from '../adapters/claude-ai.ts';
import { isHistoryRole } from '../groups.ts';
import { findProject, listProjects, readSession } from '../discovery.ts';
import type { Environment } from '../env.ts';
import { redact } from '../redact.ts';
import { type CarriedFile, projectConfigFiles, readConfigFile, redactJsonl, userConfigFiles } from './claude-extras.ts';
import type { ProjectGroup, SessionDetail } from '../types.ts';

/** Bumped when the manifest shape changes in a way readers must handle. */
export const MANIFEST_VERSION = 1;

/** What to export. */
export interface ExportOptions {
  /** Project keys to export, as returned by `listProjects`. */
  projectKeys: string[];
  /** Limit the export to these session ids. Exports every session of the projects when omitted. */
  sessionIds?: string[];
  outDir: string;
  /** Replace likely secrets. On unless explicitly turned off. */
  redact?: boolean;
  /**
   * Also carry Claude Code's own files under `raw/claude-code/`: session
   * transcripts as JSONL (every string redacted unless `redact` is off), their
   * subagent transcripts and the auto memory files, so `prepare --for
   * claude-code` can put them back for `claude --resume`.
   */
  includeRaw?: boolean;
  /** Also carry the project's Claude Code configuration under `config/project/`. */
  includeProjectConfig?: boolean;
  /** Also carry `~/.claude` configuration (CLAUDE.md, rules, skills, agents, commands) under `config/user/`. */
  includeUserConfig?: boolean;
  /** Also add the claude.ai account memory (from an imported export) as a note. Off by default: it covers every project. */
  includeAccountMemory?: boolean;
  /** Fixed timestamp for reproducible output in tests. */
  now?: Date;
}

/** One project's part of an export. */
export interface ExportedProject {
  key: string;
  name: string;
  dir: string;
  files: string[];
  sessionCount: number;
  redactions: Record<string, number>;
  /** The bundle as one zip, when asked for. */
  zip?: string;
  /** The Meshy catalog added with `export --meshy`. */
  meshy?: { tasks: number; downloaded: number; problems: number };
}

/** Result of {@link exportBundle}. */
export interface ExportResult {
  outDir: string;
  projects: ExportedProject[];
  /** Requested project keys that were not found. */
  missing: string[];
}

/** Lowercase, hyphenated, filesystem-safe name. */
export function slugify(raw: string, fallback = 'item'): string {
  const slug = raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || fallback;
}

function addCounts(into: Record<string, number>, from: Record<string, number>): void {
  for (const [label, n] of Object.entries(from)) into[label] = (into[label] ?? 0) + n;
}

/** Builds the file name from the already redacted title, so secrets cannot leak into paths. */
function sessionFileName(session: SessionDetail, safeTitle: string): string {
  const date = session.startedAt?.slice(0, 10) ?? 'undated';
  return `${date}-${slugify(safeTitle, 'session')}-${session.nativeId.slice(0, 8)}.md`;
}

/** A session as Markdown with likely secrets redacted, the same as in a bundle's `sessions/` folder. */
export function renderSessionMarkdown(session: SessionDetail): string {
  const scrub = (text: string): string => redact(text).text;
  return renderSession(session, scrub(session.title), scrub);
}

function renderSession(session: SessionDetail, safeTitle: string, scrub: (s: string) => string): string {
  const lines = [
    `# ${safeTitle}`,
    '',
    `- **Agent:** ${session.agent}`,
    `- **Session id:** \`${session.id}\``,
    ...(session.projectPath ? [`- **Project path:** \`${session.projectPath}\``] : []),
    ...(session.gitBranch ? [`- **Git branch:** \`${session.gitBranch}\``] : []),
    `- **Started:** ${session.startedAt ?? 'unknown'}`,
    `- **Last activity:** ${session.updatedAt ?? 'unknown'}`,
    `- **Messages:** ${session.messageCount}`,
    '',
    '---',
    '',
  ];
  for (const message of session.messages) {
    const who = message.role === 'user' ? 'User' : message.role === 'assistant' ? 'Assistant' : 'System';
    lines.push(`## ${who}${message.timestamp ? ` · ${message.timestamp}` : ''}`, '');
    if (message.text) lines.push(scrub(message.text), '');
    if (message.toolCalls?.length) lines.push(`_Tools used: ${message.toolCalls.join(', ')}_`, '');
  }
  return lines.join('\n');
}

/** Headings every HANDOVER.md has, in order. */
export const HANDOVER_SECTIONS = [
  'Objective',
  'Current state',
  'Findings',
  'Decisions (and why)',
  'Approaches tried and rejected',
  'Blockers and open questions',
  'Next steps',
  'Dependencies between sessions or workstreams',
] as const;

function renderHandoverTemplate(project: ProjectGroup): string {
  return `# Handover: ${project.name}

> Fill this in by asking an agent that worked on the project to read the
> transcripts in \`sessions/\` and the notes in \`notes/\`, inspect the
> repository and its Git state, and complete each section. It must say what it
> could not verify instead of guessing.

## Objective

## Current state

## Findings

## Decisions (and why)

## Approaches tried and rejected

## Blockers and open questions

## Next steps

### Short term

### Long term

## Dependencies between sessions or workstreams
`;
}

/** For a project group: which folder (and role) a session ran in. */
function folderNote(project: ProjectGroup, folder?: string): string {
  if (!project.folders || !folder) return '';
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const match = project.folders.find((f) => norm(folder).startsWith(norm(f.path)));
  const name = (match?.path ?? folder).split(/[\\/]/).filter(Boolean).at(-1);
  return match?.role ? ` (${name}, ${match.role})` : ` (${name})`;
}

function renderStartHere(
  project: ProjectGroup,
  sessions: Array<{ file: string; agent: string; folder?: string }>,
  noteFiles: string[],
  generatedAt: string,
): string {
  const sessionFiles = sessions.map((s) => s.file);
  const fromWeb = sessions.filter((s) => s.agent === 'claude-ai').length;
  const webNotes = noteFiles.filter((f) => f.startsWith('notes/claude-ai-'));
  const lines = [
    `# ${project.name}: agent handover`,
    '',
    `Generated by agent-handoff on ${generatedAt}.`,
    '',
    'This folder carries what earlier agent sessions learned about this project, so a new agent (Claude or any other) can continue the work.',
    '',
    '## How to use it',
    '',
    '1. Read `HANDOVER.md` first. If it is still a blank template, fill it in from the sessions and notes below before changing anything.',
    '2. Read the notes, then skim the sessions newest first.',
    '3. Check the repository itself before trusting anything here: code may have moved on since these sessions.',
    '',
    '## Project',
    '',
    ...(project.path && !project.folders ? [`- **Path:** \`${project.path}\``] : []),
    `- **Agents:** ${project.agents.join(', ')}`,
    `- **Sessions:** ${sessionFiles.length}${fromWeb ? ` (${fromWeb} from claude.ai, marked below)` : ''}`,
    ...(project.linked?.length
      ? [`- **Linked claude.ai Projects:** ${project.linked.map((l) => `${l.name} (\`${l.key}\`)`).join(', ')}`]
      : []),
    `- **Last activity:** ${project.updatedAt ?? 'unknown'}`,
    '',
  ];
  if (project.folders?.length) {
    const history = project.folders.filter((f) => isHistoryRole(f.role));
    lines.push(
      '## Folders',
      '',
      'This project spans several folders (repositories), newest activity first:',
      '',
      '| Folder | Role | Sessions | Last activity |',
      '| --- | --- | --- | --- |',
      ...project.folders.map((f) => `| \`${f.path}\` | ${f.role ?? ''} | ${f.sessions} | ${f.updatedAt ?? 'none'} |`),
      '',
      ...(history.length
        ? [
            `Folders marked ${[...new Set(history.map((f) => f.role))].join(', ')} are history only: read them for background and earlier decisions, but do the work in the other folders.`,
            '',
          ]
        : []),
    );
  }
  if (webNotes.length) {
    lines.push(
      '## claude.ai Project instructions and documents',
      '',
      "From the claude.ai data export: the Project's custom instructions and its knowledge documents.",
      '',
      ...webNotes.map((f) => `- [${f}](${f})`),
      '',
    );
  }
  const otherNotes = noteFiles.filter((f) => !webNotes.includes(f));
  if (otherNotes.length) {
    lines.push('## Notes', '', ...otherNotes.map((f) => `- [${f}](${f})`), '');
  }
  if (sessions.length) {
    lines.push(
      '## Sessions (newest first)',
      '',
      ...sessions.map(
        (s) =>
          `- [${s.file}](${s.file})${s.agent === 'claude-ai' ? ' (claude.ai web chat)' : ''}${folderNote(project, s.folder)}`,
      ),
      '',
    );
  }
  lines.push(
    '## Privacy',
    '',
    'Likely secrets were replaced with `[REDACTED:...]` markers. Pattern matching misses things, so review this folder before sharing it.',
    '',
  );
  return lines.join('\n');
}

/** Exports the chosen projects (or sessions) as handover bundles. */
export async function exportBundle(env: Environment, options: ExportOptions): Promise<ExportResult> {
  const scrubOn = options.redact !== false;
  const generatedAt = (options.now ?? new Date()).toISOString();
  const outDir = path.resolve(options.outDir);
  const all = await listProjects(env);
  // A linked key (a claude.ai Project) exports the folder project it was merged into.
  const selected = [...new Set(options.projectKeys.map((k) => findProject(all, k)).filter((p) => p !== undefined))];
  const missing = options.projectKeys.filter((k) => !findProject(all, k));
  const sessionFilter = options.sessionIds ? new Set(options.sessionIds) : undefined;

  const usedDirs = new Set<string>();
  const projects: ExportedProject[] = [];

  for (const project of selected) {
    let dirName = slugify(project.name, 'project');
    for (let i = 2; usedDirs.has(dirName); i++) dirName = `${slugify(project.name, 'project')}-${i}`;
    usedDirs.add(dirName);
    const projectDir = path.join(outDir, dirName);
    await fs.mkdir(path.join(projectDir, 'sessions'), { recursive: true });

    const redactions: Record<string, number> = {};
    const scrub = (text: string): string => {
      if (!scrubOn) return text;
      const result = redact(text);
      addCounts(redactions, result.counts);
      return result.text;
    };

    const written: string[] = [];
    const sessionEntries: Array<{
      id: string;
      agent: string;
      title: string;
      file: string;
      folder?: string;
      startedAt?: string;
      updatedAt?: string;
    }> = [];
    for (const summary of project.sessions) {
      if (sessionFilter && !sessionFilter.has(summary.id)) continue;
      const session = await readSession(env, summary.id);
      if (!session) continue;
      const safeTitle = scrub(session.title);
      const file = `sessions/${sessionFileName(session, safeTitle)}`;
      await fs.writeFile(path.join(projectDir, file), renderSession(session, safeTitle, scrub), 'utf8');
      written.push(file);
      sessionEntries.push({
        id: session.id,
        agent: session.agent,
        title: safeTitle,
        file,
        ...(project.folders && session.projectPath ? { folder: session.projectPath } : {}),
        startedAt: session.startedAt,
        updatedAt: session.updatedAt,
      });
    }

    const noteFiles: string[] = [];
    if (project.notes.length) {
      await fs.mkdir(path.join(projectDir, 'notes'), { recursive: true });
      for (const note of project.notes) {
        const base = slugify(note.name.replace(/\.md$/i, ''), 'note');
        let file = `notes/${base}.md`;
        for (let i = 2; noteFiles.includes(file); i++) file = `notes/${base}-${i}.md`;
        await fs.writeFile(path.join(projectDir, file), scrub(note.content), 'utf8');
        noteFiles.push(file);
        written.push(file);
      }
    }

    const accountMemory = options.includeAccountMemory ? await readClaudeAiAccountMemory(env) : undefined;
    if (accountMemory) {
      await fs.mkdir(path.join(projectDir, 'notes'), { recursive: true });
      const file = 'notes/claude-ai-account-memory.md';
      await fs.writeFile(path.join(projectDir, file), scrub(accountMemory), 'utf8');
      noteFiles.push(file);
      written.push(file);
    }

    const raw = options.includeRaw
      ? await writeRawClaudeCode(env, project, sessionEntries, projectDir, scrub)
      : undefined;
    const config = {
      project:
        options.includeProjectConfig && project.path
          ? await writeConfig(await projectConfigFiles(project.path), projectDir, 'config/project', scrub)
          : [],
      user: options.includeUserConfig
        ? await writeConfig(await userConfigFiles(env.claudeDir), projectDir, 'config/user', scrub)
        : [],
    };
    if (raw) written.push(...raw.files);
    written.push(...config.project, ...config.user);

    // Never overwrite a handover an agent has already filled in.
    const handoverPath = path.join(projectDir, 'HANDOVER.md');
    try {
      await fs.writeFile(handoverPath, renderHandoverTemplate(project), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    written.push('HANDOVER.md');

    await fs.writeFile(
      path.join(projectDir, 'START_HERE.md'),
      renderStartHere(project, sessionEntries, noteFiles, generatedAt),
      'utf8',
    );
    written.push('START_HERE.md');

    const manifest = {
      manifestVersion: MANIFEST_VERSION,
      generator: 'agent-handoff',
      generatedAt,
      project: {
        key: project.key,
        name: project.name,
        path: project.path,
        agents: project.agents,
        ...(project.linked?.length ? { linked: project.linked } : {}),
        ...(project.folders?.length ? { folders: project.folders } : {}),
      },
      sessions: sessionEntries,
      notes: noteFiles,
      ...(raw ? { raw: raw.manifest } : {}),
      ...(config.project.length || config.user.length ? { config } : {}),
      redacted: scrubOn,
      redactions,
    };
    await fs.writeFile(path.join(projectDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    written.push('manifest.json');

    projects.push({
      key: project.key,
      name: project.name,
      dir: projectDir,
      files: written.sort(),
      sessionCount: sessionEntries.length,
      redactions,
    });
  }

  return { outDir, projects, missing };
}

/** What `raw/claude-code/` holds, as listed in the manifest. */
export interface RawClaudeCodeManifest {
  /** Transcripts: bundle-relative file, the session's native id and its subagent transcripts. */
  sessions: Array<{ id: string; file: string; subagents: string[] }>;
  /** Auto memory files, with their original names. */
  memory: string[];
}

async function writeRawClaudeCode(
  env: Environment,
  project: ProjectGroup,
  exported: Array<{ id: string }>,
  projectDir: string,
  scrub: (text: string) => string,
): Promise<{ manifest: RawClaudeCodeManifest; files: string[] }> {
  const files: string[] = [];
  const manifest: RawClaudeCodeManifest = { sessions: [], memory: [] };
  const put = async (rel: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(projectDir, rel)), { recursive: true });
    await fs.writeFile(path.join(projectDir, rel), content, 'utf8');
    files.push(rel);
  };
  const exportedIds = new Set(exported.map((s) => s.id));
  for (const session of project.sessions) {
    if (session.agent !== 'claude-code' || !exportedIds.has(session.id)) continue;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(session.nativeId)) continue;
    const text = redactJsonl(await fs.readFile(session.sourceFile, 'utf8').catch(() => ''), scrub);
    if (!text) continue;
    const file = `raw/claude-code/${session.nativeId}.jsonl`;
    await put(file, text);
    const subagents: string[] = [];
    const subDir = path.join(path.dirname(session.sourceFile), session.nativeId, 'subagents');
    for (const name of (await fs.readdir(subDir).catch(() => [] as string[])).sort()) {
      if (!/^[A-Za-z0-9_.-]{1,160}\.jsonl$/.test(name)) continue;
      const sub = redactJsonl(await fs.readFile(path.join(subDir, name), 'utf8').catch(() => ''), scrub);
      if (!sub) continue;
      const subFile = `raw/claude-code/${session.nativeId}/subagents/${name}`;
      await put(subFile, sub);
      subagents.push(subFile);
    }
    manifest.sessions.push({ id: session.nativeId, file, subagents });
  }
  const memoryRoot = path.join(env.claudeDir, 'projects') + path.sep;
  for (const note of project.notes) {
    const dir = path.dirname(note.path);
    if (!note.path.startsWith(memoryRoot) || path.basename(dir) !== 'memory') continue;
    if (!/^[A-Za-z0-9_.-]{1,160}\.md$/.test(note.name)) continue;
    const file = `raw/claude-code/memory/${note.name}`;
    if (files.includes(file)) continue;
    await put(file, scrub(note.content));
    manifest.memory.push(file);
  }
  return { manifest, files };
}

async function writeConfig(
  carried: CarriedFile[],
  projectDir: string,
  prefix: string,
  scrub: (text: string) => string,
): Promise<string[]> {
  const files: string[] = [];
  for (const file of carried) {
    const content = await readConfigFile(file.source, scrub);
    if (content === undefined) continue;
    const rel = `${prefix}/${file.rel}`;
    await fs.mkdir(path.dirname(path.join(projectDir, rel)), { recursive: true });
    await fs.writeFile(path.join(projectDir, rel), content, 'utf8');
    files.push(rel);
  }
  return files;
}
