// Writes a handover bundle: plain Markdown any agent can read, plus a JSON
// manifest for tools. One folder per project, laid out as in layout.ts:
// PROJECT_HANDOVER/, THREAD_HANDOVER/, CLAUDE_DATA_BACKUP/ (transcripts, notes,
// raw files, config), MIGRATION_VERIFICATION.md and manifest.json.

import fs from 'node:fs/promises';
import path from 'node:path';
import { readClaudeAiAccountMemory } from '../adapters/claude-ai.ts';
import { findProject, listProjects, readSession } from '../discovery.ts';
import type { Environment } from '../env.ts';
import { redact } from '../redact.ts';
import { type CarriedFile, projectConfigFiles, readConfigFile, redactJsonl, userConfigFiles } from './claude-extras.ts';
import type { ProjectGroup, SessionDetail } from '../types.ts';
import { refreshBundle } from './bundle-index.ts';
import { readGitState, renderGitState, type GitState } from './git-state.ts';
import { collectPlaces, isSplit } from './places.ts';
import { importHandoverFiles, readIncoming } from './handover-import.ts';
import {
  BACKUP_DIR,
  PROJECT_DIR,
  renderInstructions,
  renderMasterContext,
  renderMemory,
  renderReferences,
  renderRepoContext,
  renderThreadHandover,
  renderThreadRegistry,
  renderToFill,
  REPO_DIR,
  REPO_FILES,
  repoScope,
  THREAD_DIR,
  topFiles,
  topScope,
  type GitLine,
  THREAD_MIN_MESSAGES,
  VERIFICATION_FILE,
  type SessionEntry,
} from './layout.ts';

/** Bumped when the manifest shape changes in a way readers must handle. */
export const MANIFEST_VERSION = 2;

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
  /** TO FILL sections left in the bundle. */
  toFill: number;
  /** Likely secrets the final check still found in the bundle (should be 0 with redaction on). */
  secretsLeft: number;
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

/** Instruction files looked for in each project folder, in this order. */
const INSTRUCTION_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md', 'GEMINI.md'];
const INSTRUCTION_MAX = 256 * 1024;

async function findInstructions(
  folders: string[],
  scrub: (text: string) => string,
  webInstructions: Array<{ name: string; text: string }>,
): Promise<Array<{ source: string; text: string }>> {
  const found: Array<{ source: string; text: string }> = [];
  for (const folder of folders) {
    for (const rel of INSTRUCTION_FILES) {
      const file = path.join(folder, ...rel.split('/'));
      const stat = await fs.stat(file).catch(() => undefined);
      if (!stat?.isFile() || stat.size > INSTRUCTION_MAX) continue;
      found.push({ source: `${path.basename(folder)}/${rel}`, text: scrub(await fs.readFile(file, 'utf8')) });
    }
  }
  for (const note of webInstructions) found.push({ source: note.name, text: note.text });
  return found;
}

/** Claude Code keeps a folder's memory under projects/<its path with every other character as ->/. */
const encodedFolder = (folder: string) => folder.replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
const noteBelongsTo = (notePath: string, folder: string) =>
  notePath
    .replace(/\\/g, '/')
    .toLowerCase()
    .includes(`/${encodedFolder(folder)}/`);

/** Exports the chosen projects (or sessions) as handover bundles. */
export async function exportBundle(env: Environment, options: ExportOptions): Promise<ExportResult> {
  const scrubOn = options.redact !== false;
  const now = options.now ?? new Date();
  const generatedAt = now.toISOString();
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
    for (const sub of [PROJECT_DIR, THREAD_DIR, `${BACKUP_DIR}/sessions`]) {
      await fs.mkdir(path.join(projectDir, sub), { recursive: true });
    }

    const redactions: Record<string, number> = {};
    const scrub = (text: string): string => {
      if (!scrubOn) return text;
      const result = redact(text);
      addCounts(redactions, result.counts);
      return result.text;
    };
    const written: string[] = [];
    const put = async (rel: string, content: string, keepExisting = false) => {
      await fs.mkdir(path.dirname(path.join(projectDir, rel)), { recursive: true });
      try {
        await fs.writeFile(path.join(projectDir, rel), content, { encoding: 'utf8', flag: keepExisting ? 'wx' : 'w' });
      } catch (error) {
        // Never overwrite what an agent already wrote into a TO FILL file.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      written.push(rel);
    };

    // Git state of the project's folders first: their remotes name the REPOS/ folders.
    const gitFolders = project.folders ?? (project.path ? [{ path: project.path }] : []);
    const gitStates: GitState[] = [];
    for (const f of gitFolders) gitStates.push(await readGitState(f.path, 'role' in f ? f.role : undefined));
    const remotes = new Map(gitStates.map((g) => [g.folder, g.remote]));

    // Transcripts; thread handovers once the places each session touched are known.
    const sessionEntries: SessionEntry[] = [];
    const details: SessionDetail[] = [];
    for (const summary of project.sessions) {
      if (sessionFilter && !sessionFilter.has(summary.id)) continue;
      const session = await readSession(env, summary.id);
      if (!session) continue;
      const safeTitle = scrub(session.title);
      const base = sessionFileName(session, safeTitle);
      const file = `${BACKUP_DIR}/sessions/${base}`;
      await put(file, renderSession(session, safeTitle, scrub));
      const entry: SessionEntry = {
        id: session.id,
        agent: session.agent,
        title: safeTitle,
        file,
        ...(session.projectPath ? { folder: session.projectPath } : {}),
        ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
        ...(session.startedAt ? { startedAt: session.startedAt } : {}),
        ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
        messageCount: session.messageCount,
      };
      if (session.messageCount >= THREAD_MIN_MESSAGES) entry.thread = `${THREAD_DIR}/${base}`;
      sessionEntries.push(entry);
      details.push(session);
    }
    const places = await collectPlaces(env, project, details, remotes);
    const split = isSplit(places.project);
    for (const entry of sessionEntries) {
      const touched = places.bySession.get(entry.id)?.places;
      if (touched?.length) entry.places = touched;
      if (entry.thread) await put(entry.thread, renderThreadHandover(project, entry), true);
    }

    // Notes, as backups and as PROJECT_MEMORY.md.
    const noteFiles: string[] = [];
    const memory: Array<{ name: string; file: string; text: string; source?: string }> = [];
    const webInstructions: Array<{ name: string; text: string }> = [];
    const addNote = async (name: string, content: string, source?: string) => {
      const base = slugify(name.replace(/\.md$/i, ''), 'note');
      let file = `${BACKUP_DIR}/notes/${base}.md`;
      for (let i = 2; noteFiles.includes(file); i++) file = `${BACKUP_DIR}/notes/${base}-${i}.md`;
      const text = scrub(content);
      await put(file, text);
      noteFiles.push(file);
      if (base === 'claude-ai-instructions') webInstructions.push({ name: 'claude.ai Project instructions', text });
      else memory.push({ name, file, text, ...(source ? { source } : {}) });
    };
    for (const note of project.notes) await addNote(note.name, note.content, note.path);
    const accountMemory = options.includeAccountMemory ? await readClaudeAiAccountMemory(env) : undefined;
    if (accountMemory) await addNote('claude-ai-account-memory', accountMemory);

    const raw = options.includeRaw
      ? await writeRawClaudeCode(env, project, sessionEntries, projectDir, scrub)
      : undefined;
    const config = {
      project:
        options.includeProjectConfig && project.path
          ? await writeConfig(await projectConfigFiles(project.path), projectDir, `${BACKUP_DIR}/config/project`, scrub)
          : [],
      user: options.includeUserConfig
        ? await writeConfig(await userConfigFiles(env.claudeDir), projectDir, `${BACKUP_DIR}/config/user`, scrub)
        : [],
    };
    if (raw) written.push(...raw.files);
    written.push(...config.project, ...config.user);

    // PROJECT_HANDOVER/: generated files are rewritten, TO FILL files kept if they exist.
    // With two or more repositories worked in, what belongs to one goes to REPOS/<repo>/.
    const p = (name: string) => `${PROJECT_DIR}/${name}`;
    const repoPlaces = split ? places.project.filter((pl) => pl.repoFolder) : [];
    const inRepo = (source?: string) => (source ? repoPlaces.find((pl) => noteBelongsTo(source, pl.path)) : undefined);
    const top = topScope(project, split);
    await put(p('MASTER_CONTEXT.md'), renderMasterContext(project, sessionEntries), true);
    await put(
      p('PROJECT_INSTRUCTIONS.md'),
      renderInstructions(
        project,
        await findInstructions(split ? [] : gitFolders.map((f) => f.path), scrub, webInstructions),
        top,
      ),
    );
    await put(
      p('PROJECT_MEMORY.md'),
      renderMemory(project, split ? memory.filter((m) => !inRepo(m.source)) : memory, top),
    );
    await put(p('THREAD_REGISTRY.md'), renderThreadRegistry(project, sessionEntries));
    if (!split) await put(p('GIT_STATE.md'), renderGitState(project.name, gitStates, generatedAt));
    // A bundle that became split keeps no stale top-level Git state (it is generated, so nothing is lost).
    else await fs.rm(path.join(projectDir, PROJECT_DIR, 'GIT_STATE.md'), { force: true });
    for (const spec of topFiles(split)) {
      if (spec.kind === 'to-fill') await put(p(spec.name), renderToFill(spec, project), true);
    }

    for (const place of repoPlaces) {
      const r = (name: string) => `${PROJECT_DIR}/${REPO_DIR}/${place.name}/${name}`;
      const scope = repoScope(project, place.name);
      const state = gitStates.find((g) => g.folder === place.path);
      const threads = sessionEntries.filter((s) => s.thread && s.places?.some((x) => x.name === place.name)).length;
      await put(
        r('REPO_CONTEXT.md'),
        renderRepoContext(project, place, { ...(state?.remote ? { remote: state.remote } : {}), threads }),
        true,
      );
      await put(
        r('INSTRUCTIONS.md'),
        renderInstructions(project, await findInstructions([place.path], scrub, []), scope),
      );
      await put(
        r('MEMORY.md'),
        renderMemory(
          project,
          memory.filter((m) => inRepo(m.source) === place),
          scope,
        ),
      );
      await put(r('GIT_STATE.md'), renderGitState(scope.subject, state ? [state] : [], generatedAt));
      for (const spec of REPO_FILES) {
        if (spec.kind === 'to-fill') await put(r(spec.name), renderToFill(spec, project, [], scope.subject), true);
      }
    }

    // REFERENCES.md, with the Git line of each repository only read or history only.
    const gitLines = new Map<string, GitLine>(gitStates.map((g) => [g.folder, g]));
    for (const o of places.outside) {
      if (o.kind === 'repository') gitLines.set(o.path, await readGitState(o.path));
    }
    await put(p('REFERENCES.md'), renderReferences(project, places.project, places.outside, gitLines, generatedAt));
    const manifest = {
      manifestVersion: MANIFEST_VERSION,
      generator: 'agent-handoff',
      layout: 'project-handover',
      generatedAt,
      project: {
        key: project.key,
        name: project.name,
        path: project.path,
        agents: project.agents,
        ...(project.updatedAt ? { updatedAt: project.updatedAt } : {}),
        ...(project.linked?.length ? { linked: project.linked } : {}),
        ...(project.folders?.length ? { folders: project.folders } : {}),
      },
      split,
      repos: places.project.map((pl) => ({
        name: pl.name,
        path: pl.path,
        ...(pl.role ? { role: pl.role } : {}),
        usage: pl.usage,
        folder: pl.repoFolder && split ? `${PROJECT_DIR}/${REPO_DIR}/${pl.name}` : undefined,
      })),
      outside: places.outside,
      sessions: sessionEntries,
      notes: noteFiles,
      gitFolders: gitStates.map((g) => ({ folder: g.folder, ...(g.error ? { error: g.error } : {}) })),
      ...(raw ? { raw: raw.manifest } : {}),
      ...(config.project.length || config.user.length ? { config } : {}),
      redacted: scrubOn,
      redactions,
    };
    await fs.writeFile(path.join(projectDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // Handovers other agents already committed in the project's folders (.handover/).
    for (const folder of gitFolders) {
      const incoming = await readIncoming(path.join(folder.path, '.handover')).catch(() => []);
      if (incoming.length) {
        await importHandoverFiles(projectDir, incoming, `${path.basename(folder.path)}/.handover`, now);
      }
    }
    const checked = await refreshBundle(projectDir, now);
    written.push(p('START_HERE.md'), p('THREAD_HANDOVERS.md'), VERIFICATION_FILE, 'manifest.json');

    projects.push({
      key: project.key,
      name: project.name,
      dir: projectDir,
      files: [...new Set(written)].sort(),
      sessionCount: sessionEntries.length,
      toFill: checked.toFill,
      secretsLeft: checked.secrets,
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
    const file = `${BACKUP_DIR}/raw/claude-code/${session.nativeId}.jsonl`;
    await put(file, text);
    const subagents: string[] = [];
    const subDir = path.join(path.dirname(session.sourceFile), session.nativeId, 'subagents');
    for (const name of (await fs.readdir(subDir).catch(() => [] as string[])).sort()) {
      if (!/^[A-Za-z0-9_.-]{1,160}\.jsonl$/.test(name)) continue;
      const sub = redactJsonl(await fs.readFile(path.join(subDir, name), 'utf8').catch(() => ''), scrub);
      if (!sub) continue;
      const subFile = `${BACKUP_DIR}/raw/claude-code/${session.nativeId}/subagents/${name}`;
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
    const file = `${BACKUP_DIR}/raw/claude-code/memory/${note.name}`;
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
