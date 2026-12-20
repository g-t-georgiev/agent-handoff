// START_HERE.md and MIGRATION_VERIFICATION.md are worked out from what a bundle
// holds on disk, so they stay right after `handover fill`, `handover import` or
// an agent's write_handover.

import fs from 'node:fs/promises';
import path from 'node:path';
import { redact } from '../redact.ts';
import type { ProjectGroup } from '../types.ts';
import {
  BACKUP_DIR,
  countToFill,
  NOTES_FILE,
  PROJECT_DIR,
  PROJECT_FILES,
  REPO_DIR,
  REPO_FILES,
  renderStartHere,
  renderThreadIndex,
  THREAD_DIR,
  VERIFICATION_FILE,
  type SessionEntry,
} from './layout.ts';

/** What the manifest records about a bundle (the parts the index needs). */
export interface BundleManifestShape {
  generatedAt?: string;
  project?: Partial<ProjectGroup> & { key?: string; name?: string };
  sessions?: SessionEntry[];
  notes?: string[];
  redacted?: boolean;
  redactions?: Record<string, number>;
  imports?: Array<{ file: string; source: string; action: string; at: string }>;
  gitFolders?: Array<{ folder: string; error?: string }>;
  split?: boolean;
  repos?: Array<{
    name: string;
    path: string;
    role?: string;
    usage: 'worked' | 'reference' | 'deprecated';
    folder?: string;
  }>;
  outside?: Array<{ path: string; kind: string; wrote: boolean; sessions: string[] }>;
  toFill?: Record<string, number>;
  [key: string]: unknown;
}

async function listMd(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  return entries.filter((n) => n.toLowerCase().endsWith('.md')).sort();
}

async function walk(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walk(dir, child)));
    else out.push(child);
  }
  return out;
}

/** The REPOS/<repo>/ folders a bundle holds. */
export async function repoFolders(dir: string): Promise<string[]> {
  const entries = await fs.readdir(path.join(dir, PROJECT_DIR, REPO_DIR), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/** TO FILL counts per file: PROJECT_HANDOVER/<name>, PROJECT_HANDOVER/REPOS/<repo>/<name> and THREAD_HANDOVER/<name>. */
export async function toFillCounts(dir: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const repo of await repoFolders(dir)) {
    const sub = `${PROJECT_DIR}/${REPO_DIR}/${repo}`;
    for (const name of await listMd(path.join(dir, ...sub.split('/')))) {
      counts[`${sub}/${name}`] = countToFill(await fs.readFile(path.join(dir, ...sub.split('/'), name), 'utf8'));
    }
  }
  for (const sub of [PROJECT_DIR, THREAD_DIR]) {
    for (const name of await listMd(path.join(dir, sub))) {
      counts[`${sub}/${name}`] = countToFill(await fs.readFile(path.join(dir, sub, name), 'utf8'));
    }
  }
  return counts;
}

/** Likely secrets still in the bundle's text files, by kind. Should be empty after redaction. */
export async function scanSecrets(dir: string): Promise<Record<string, number>> {
  const found: Record<string, number> = {};
  for (const rel of await walk(dir)) {
    if (!/\.(md|json|jsonl|txt|toml|ya?ml)$/i.test(rel)) continue;
    const text = await fs.readFile(path.join(dir, rel), 'utf8').catch(() => '');
    for (const [label, n] of Object.entries(redact(text).counts)) found[label] = (found[label] ?? 0) + n;
  }
  return found;
}

const projectOf = (manifest: BundleManifestShape): ProjectGroup => ({
  key: manifest.project?.key ?? '',
  name: manifest.project?.name ?? 'project',
  agents: manifest.project?.agents ?? [],
  sessions: [],
  notes: [],
  ...(manifest.project?.path ? { path: manifest.project.path } : {}),
  ...(manifest.project?.folders ? { folders: manifest.project.folders } : {}),
  ...(manifest.project?.linked ? { linked: manifest.project.linked } : {}),
  ...(manifest.project?.updatedAt ? { updatedAt: manifest.project.updatedAt } : {}),
});

/** Rewrites START_HERE.md, MIGRATION_VERIFICATION.md and the manifest's counts from what the bundle holds. */
export async function refreshBundle(dir: string, now = new Date()): Promise<{ toFill: number; secrets: number }> {
  const manifestFile = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8')) as BundleManifestShape;
  const counts = await toFillCounts(dir);
  const project = projectOf(manifest);
  const generatedAt = manifest.generatedAt ?? now.toISOString();

  const localThreads = new Set((manifest.sessions ?? []).map((s) => s.thread).filter(Boolean));
  const threads = [];
  for (const name of await listMd(path.join(dir, THREAD_DIR))) {
    const file = `${THREAD_DIR}/${name}`;
    const text = await fs.readFile(path.join(dir, THREAD_DIR, name), 'utf8');
    const title = /^# (?:Thread handover: )?(.+)$/m.exec(text)?.[1]?.trim() ?? name;
    threads.push({ file, title, toFill: counts[file] ?? 0, local: localThreads.has(file) });
  }
  await fs.mkdir(path.join(dir, PROJECT_DIR), { recursive: true });
  await fs.writeFile(
    path.join(dir, PROJECT_DIR, 'THREAD_HANDOVERS.md'),
    renderThreadIndex(project.name, threads),
    'utf8',
  );

  const perProjectFile = Object.fromEntries(
    PROJECT_FILES.map((f) => [f.name, counts[`${PROJECT_DIR}/${f.name}`] ?? 0]),
  );
  const repoNames = await repoFolders(dir);
  const repos = repoNames.map((name) => {
    const known = manifest.repos?.find((r) => r.name === name);
    const left = Object.entries(counts)
      .filter(([file]) => file.startsWith(`${PROJECT_DIR}/${REPO_DIR}/${name}/`))
      .reduce((a, [, n]) => a + n, 0);
    return {
      name,
      path: known?.path ?? '(imported)',
      ...(known?.role ? { role: known.role } : {}),
      usage: known?.usage ?? ('worked' as const),
      toFill: left,
    };
  });
  await fs.writeFile(
    path.join(dir, PROJECT_DIR, 'START_HERE.md'),
    renderStartHere(
      project,
      generatedAt,
      perProjectFile,
      (manifest.meshy as { tasks?: number } | undefined)?.tasks,
      repos,
    ),
    'utf8',
  );

  const secrets = await scanSecrets(dir);
  await fs.writeFile(
    path.join(dir, VERIFICATION_FILE),
    await renderVerification(dir, manifest, counts, secrets, now),
    'utf8',
  );
  manifest.toFill = counts;
  await fs.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return {
    toFill: Object.values(counts).reduce((a, b) => a + b, 0),
    secrets: Object.values(secrets).reduce((a, b) => a + b, 0),
  };
}

async function renderVerification(
  dir: string,
  manifest: BundleManifestShape,
  counts: Record<string, number>,
  secrets: Record<string, number>,
  now: Date,
): Promise<string> {
  const sessions = manifest.sessions ?? [];
  const byAgent: Record<string, number> = {};
  for (const s of sessions) byAgent[s.agent] = (byAgent[s.agent] ?? 0) + 1;
  const threadFiles = (await listMd(path.join(dir, THREAD_DIR))).map((n) => `${THREAD_DIR}/${n}`);
  const localThreads = new Set(sessions.map((s) => s.thread).filter(Boolean));
  const importedThreads = threadFiles.filter((f) => !localThreads.has(f));
  const filledThreads = threadFiles.filter((f) => !counts[f]);
  const imports = manifest.imports ?? [];
  const importedFiles = new Set(imports.map((i) => i.file));
  const redactions = Object.entries(manifest.redactions ?? {});
  const leftover = Object.entries(secrets);
  const totalToFill = Object.values(counts).reduce((a, b) => a + b, 0);
  const short = sessions.filter((s) => !s.thread).length;
  const emptyFolders = (manifest.project?.folders ?? []).filter((f) => f.sessions === 0);
  const notGit = (manifest.gitFolders ?? []).filter((g) => g.error);
  const repoNames = await repoFolders(dir);

  const status = (file: string, kind: string) => {
    const left = counts[file] ?? 0;
    const base = left ? `TO FILL (${left} section(s))` : kind === 'generated' ? 'generated' : 'filled';
    return importedFiles.has(file) ? `${base}, imported` : base;
  };

  const lines = [
    `# Migration verification: ${manifest.project?.name ?? ''}`,
    '',
    `Bundle generated ${manifest.generatedAt ?? 'unknown'}; this check ran ${now.toISOString()}.`,
    '',
    '## Summary',
    '',
    `- **Sessions exported:** ${sessions.length}${
      Object.keys(byAgent).length
        ? ` (${Object.entries(byAgent)
            .map(([a, n]) => `${a} ${n}`)
            .join(', ')})`
        : ''
    }`,
    `- **Thread handovers:** ${threadFiles.length} (${filledThreads.length} filled, ${threadFiles.length - filledThreads.length} with TO FILL sections; ${importedThreads.length} imported without a local transcript)`,
    `- **Sessions too short for a thread handover:** ${short} (listed in the thread registry)`,
    `- **Notes:** ${(manifest.notes ?? []).length}`,
    `- **TO FILL sections left:** ${totalToFill}`,
    `- **Secrets redacted at export:** ${redactions.length ? redactions.map(([k, n]) => `${k} ${n}`).join(', ') : 'none found'}${manifest.redacted === false ? ' (redaction was turned OFF)' : ''}`,
    `- **Secret-pattern check of the bundle now:** ${leftover.length ? `**${leftover.map(([k, n]) => `${k} ${n}`).join(', ')}**. Review before sharing.` : 'no matches'}`,
    `- **Files imported from other agents:** ${imports.length}`,
    `- **Repositories:** ${
      repoNames.length ? `split into ${REPO_DIR}/ (${repoNames.join(', ')})` : 'one, not split'
    }; history only: ${(manifest.repos ?? []).filter((r) => r.usage === 'deprecated').length}; outside the project, read only: ${(manifest.outside ?? []).filter((o) => !o.wrote).length}, written: ${(manifest.outside ?? []).filter((o) => o.wrote).length} (see REFERENCES.md)`,
    '',
    '## Files',
    '',
    '| File | Made by | Status |',
    '| --- | --- | --- |',
    ...PROJECT_FILES.filter((f) => !repoNames.length || !f.perRepo).map(
      (f) =>
        `| ${PROJECT_DIR}/${f.name} | ${f.kind === 'generated' ? 'agent-handoff' : f.kind === 'mixed' ? 'agent-handoff + agent' : 'agent'} | ${status(`${PROJECT_DIR}/${f.name}`, f.kind)} |`,
    ),
    ...repoNames.flatMap((repo) =>
      REPO_FILES.map((f) => {
        const file = `${PROJECT_DIR}/${REPO_DIR}/${repo}/${f.name}`;
        return `| ${file} | ${f.kind === 'generated' ? 'agent-handoff' : f.kind === 'mixed' ? 'agent-handoff + agent' : 'agent'} | ${status(file, f.kind)} |`;
      }),
    ),
    ...threadFiles.map(
      (f) => `| ${f} | ${localThreads.has(f) ? 'agent-handoff + agent' : 'imported'} | ${status(f, 'to-fill')} |`,
    ),
    `| ${BACKUP_DIR}/ | agent-handoff | ${sessions.length} transcript(s), ${(manifest.notes ?? []).length} note(s) |`,
    '',
    '## Not retrieved',
    '',
    '- **Cloud sessions.** Sessions that ran only in the cloud (Claude Code on the web, a Code project’s coordinator and its threads) leave nothing on this computer, and no export or API covers them. Bring them in with `agent-handoff prompt coordinator` / `prompt thread` and `handover import`, or `claude --teleport <session>` in the right repository (see the GUIDE).',
    ...emptyFolders.map(
      (f) => `- **${path.basename(f.path)}${f.role ? ` (${f.role})` : ''}:** no sessions on this computer.`,
    ),
    ...notGit.map((g) => `- **Git state of ${path.basename(g.folder)}:** ${g.error}`),
    '- **Uploaded files and artifacts** from claude.ai are not in its data export (only names and extracted text).',
    '',
  ];
  const notes = await fs.readFile(path.join(dir, NOTES_FILE), 'utf8').catch(() => '');
  if (notes.trim()) {
    lines.push(
      '## Notes from the agent',
      '',
      `What the agents that wrote imported files said about their sources, from ${NOTES_FILE}:`,
      '',
      // One level below this section's heading.
      notes.trim().replace(/^(#{1,5}) /gm, '#$1 '),
      '',
    );
  }
  if (imports.length) {
    lines.push(
      '## Imports',
      '',
      ...imports.map((i) => `- ${i.at.slice(0, 10)} ${i.file}: ${i.action} (from ${i.source})`),
      '',
    );
  }
  return lines.join('\n');
}
