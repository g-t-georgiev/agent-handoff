// GIT_STATE.md: the state of each repository folder, read with read-only Git
// commands. Nothing here changes a repository: no fetch, no checkout.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { redact } from '../redact.ts';

const run = promisify(execFile);

/** One repository's state, or why it could not be read. */
export interface GitState {
  folder: string;
  role?: string;
  error?: string;
  branch?: string;
  head?: { sha: string; subject: string; date: string };
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** Changed, added or untracked files. */
  dirty?: number;
  branches?: string[];
  remote?: string;
}

async function git(folder: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', ['-C', folder, ...args], {
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

/** A remote URL without credentials, redacted. */
function cleanRemote(url: string): string {
  return redact(url.replace(/\/\/[^/@\s]+@/, '//')).text;
}

/** Reads one folder's Git state. */
export async function readGitState(folder: string, role?: string): Promise<GitState> {
  const base: GitState = { folder, ...(role ? { role } : {}) };
  const inside = await git(folder, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return { ...base, error: 'Not a Git repository, or Git is not installed.' };
  const [branch, head, upstream, counts, status, branches, remote] = await Promise.all([
    git(folder, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(folder, ['log', '-1', '--format=%H%x09%cI%x09%s']),
    git(folder, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
    git(folder, ['rev-list', '--left-right', '--count', '@{u}...HEAD']),
    git(folder, ['status', '--porcelain']),
    git(folder, ['branch', '--format=%(refname:short)']),
    git(folder, ['remote', 'get-url', 'origin']),
  ]);
  const [sha, date, ...subject] = (head ?? '').split('\t');
  const [behind, ahead] = (counts ?? '').split(/\s+/).map(Number);
  return {
    ...base,
    ...(branch ? { branch } : {}),
    ...(sha ? { head: { sha, date: date ?? '', subject: redact(subject.join('\t')).text } } : {}),
    ...(upstream ? { upstream } : {}),
    ...(Number.isFinite(ahead) ? { ahead } : {}),
    ...(Number.isFinite(behind) ? { behind } : {}),
    dirty: status ? status.split('\n').filter(Boolean).length : 0,
    branches: branches ? branches.split('\n').filter(Boolean).slice(0, 50) : [],
    ...(remote ? { remote: cleanRemote(remote) } : {}),
  };
}

/** The latest commits on the current branch, newest first: short SHA, date and subject, redacted. */
export async function recentCommits(folder: string, count = 30): Promise<string[]> {
  const log = await git(folder, ['log', `-${count}`, '--format=%h %cs %s']);
  return log ? log.split('\n').map((line) => redact(line).text) : [];
}

/** GIT_STATE.md. */
export function renderGitState(projectName: string, states: GitState[], generatedAt: string): string {
  const lines = [
    `# Git state: ${projectName}`,
    '',
    `Read on this computer at ${generatedAt} with read-only Git commands (nothing was fetched, so "ahead" and "behind" compare with the last fetch).`,
    '',
  ];
  if (!states.length) lines.push('No repository folder is known for this project.', '');
  for (const s of states) {
    lines.push(`## ${path.basename(s.folder)}${s.role ? ` (${s.role})` : ''}`, '', `- **Folder:** \`${s.folder}\``);
    if (s.error) {
      lines.push(`- ${s.error}`, '');
      continue;
    }
    if (s.remote) lines.push(`- **Remote:** ${s.remote}`);
    lines.push(`- **Branch:** \`${s.branch ?? '?'}\`${s.upstream ? ` tracking \`${s.upstream}\`` : ' (no upstream)'}`);
    if (s.head) lines.push(`- **HEAD:** \`${s.head.sha.slice(0, 12)}\` ${s.head.subject} (${s.head.date})`);
    if (s.ahead !== undefined) lines.push(`- **Ahead / behind upstream:** ${s.ahead} / ${s.behind ?? 0}`);
    lines.push(`- **Uncommitted changes:** ${s.dirty ?? 0} file(s)`);
    if (s.branches?.length)
      lines.push(`- **Local branches (${s.branches.length}):** ${s.branches.map((b) => `\`${b}\``).join(', ')}`);
    lines.push('');
  }
  return lines.join('\n');
}
