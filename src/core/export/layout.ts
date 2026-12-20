// The handover layout: what every bundle holds, and the Markdown the tool writes
// into it. Files the tool can work out itself (the thread registry, Git state,
// instructions, memory) are filled in; files that need judgement get "TO FILL"
// placeholders with the exact questions to answer, and are never invented.
//
//   <bundle>/
//     PROJECT_HANDOVER/          the project as a whole, read in this order
//       REPOS/<repo>/            one folder per repository worked in, when there are two or more
//     THREAD_HANDOVER/<slug>.md  one per significant session or thread
//     CLAUDE_DATA_BACKUP/        redacted transcripts, notes, raw files, config
//     MIGRATION_VERIFICATION.md  what was generated, what is still to fill, what is missing
//     MIGRATION_NOTES.md         (after an import) notes the other agents sent
//     manifest.json              machine-readable index

import { isHistoryRole } from '../groups.ts';
import type { ProjectGroup } from '../types.ts';
import type { OutsidePlace, ProjectPlace, Usage } from './places.ts';

export const PROJECT_DIR = 'PROJECT_HANDOVER';
export const THREAD_DIR = 'THREAD_HANDOVER';
export const BACKUP_DIR = 'CLAUDE_DATA_BACKUP';
/** Subfolder of PROJECT_HANDOVER/ with one folder per repository, in a bundle that spans several. */
export const REPO_DIR = 'REPOS';
export const VERIFICATION_FILE = 'MIGRATION_VERIFICATION.md';
/** Notes other agents sent with their files (what they could not retrieve); shown in MIGRATION_VERIFICATION.md. */
export const NOTES_FILE = 'MIGRATION_NOTES.md';

/** Marks a placeholder an agent (or `handover fill`) must replace. */
export const TO_FILL = '<!-- agent-handoff:to-fill -->';

/** A session needs its own thread handover from this many messages on. Shorter ones are listed only. */
export const THREAD_MIN_MESSAGES = 4;

/** How a file of PROJECT_HANDOVER/ is made. */
export type FileKind = 'generated' | 'mixed' | 'to-fill';

export interface ProjectFileSpec {
  name: string;
  kind: FileKind;
  /** In a bundle split into REPOS/, this file lives only in each repository's folder. */
  perRepo?: boolean;
  /** One line: what the file is for. */
  purpose: string;
  /** For files with TO FILL sections: heading and the questions to answer. */
  sections?: Array<{ heading: string; ask: string }>;
}

/** Every file of PROJECT_HANDOVER/, in reading order. */
export const PROJECT_FILES: readonly ProjectFileSpec[] = [
  { name: 'START_HERE.md', kind: 'generated', purpose: 'This index: reading order and what to paste where.' },
  {
    name: 'MASTER_CONTEXT.md',
    kind: 'mixed',
    purpose: 'What the project is, its goals and constraints, and how its folders fit together.',
    sections: [
      { heading: 'What the project is', ask: 'What is being built, for whom, and why? One paragraph.' },
      { heading: 'Goals', ask: 'The goals the user has stated, short and long term.' },
      { heading: 'Constraints', ask: 'Platforms, budgets, deadlines, licences, tools that must or must not be used.' },
      { heading: 'Tech stack', ask: 'Languages, frameworks, engines and services in use, with versions where known.' },
    ],
  },
  {
    name: 'PROJECT_INSTRUCTIONS.md',
    kind: 'generated',
    purpose: 'Standing instructions found for agents: CLAUDE.md, AGENTS.md, GEMINI.md, claude.ai Project instructions.',
  },
  {
    name: 'PROJECT_MEMORY.md',
    kind: 'generated',
    purpose: "The agents' own project notes, such as Claude Code auto memory.",
  },
  {
    name: 'PROJECT_ARCHITECTURE.md',
    kind: 'to-fill',
    perRepo: true,
    purpose: 'How the system is built.',
    sections: [
      { heading: 'Components', ask: 'The main modules, packages or services, what each one does, and where it lives.' },
      { heading: 'Data flow', ask: 'How data and control move between the components.' },
      { heading: 'Build, test and deploy', ask: 'The commands, CI and hosting, as the repositories define them.' },
      { heading: 'Conventions', ask: 'Branching, commit, code style and review rules the project follows.' },
    ],
  },
  {
    name: 'GLOBAL_DECISIONS.md',
    kind: 'to-fill',
    purpose: 'Decisions that hold for the whole project.',
    sections: [
      {
        heading: 'Decisions',
        ask: 'One entry per decision: what was decided, why, the alternatives rejected, when, and the session it came from. Say if it is still valid.',
      },
    ],
  },
  {
    name: 'THREAD_REGISTRY.md',
    kind: 'generated',
    purpose: 'Every session and thread, with its folder, branch and dates.',
  },
  {
    name: 'CURRENT_STATE.md',
    kind: 'to-fill',
    purpose: 'Where the project stands today.',
    sections: [
      { heading: 'Done and verified', ask: 'What works, and how it was verified (tests, play-tests, CI).' },
      { heading: 'In progress', ask: 'What is half done, in which thread and branch.' },
      { heading: 'Broken or unverified', ask: 'What is known to be broken, or was never checked.' },
      { heading: 'Releases', ask: 'The latest version or release of each folder, and what is waiting on the user.' },
    ],
  },
  {
    name: 'MASTER_ROADMAP.md',
    kind: 'to-fill',
    purpose: 'The plan: milestones and their order.',
    sections: [{ heading: 'Milestones', ask: 'Milestones or phases, in order, each with its status and its threads.' }],
  },
  { name: 'THREAD_HANDOVERS.md', kind: 'generated', purpose: 'Index of the files in THREAD_HANDOVER/.' },
  {
    name: 'GIT_STATE.md',
    kind: 'generated',
    perRepo: true,
    purpose: 'Branch, last commit and changes of each repository folder.',
  },
  {
    name: 'CROSS_THREAD_DEPENDENCIES.md',
    kind: 'to-fill',
    purpose: 'How threads and repositories depend on each other.',
    sections: [
      {
        heading: 'Dependencies',
        ask: 'Which thread or repository waits on which, the shared contracts (APIs, file formats, assets) and the order work must happen in.',
      },
    ],
  },
  {
    name: 'REFERENCES.md',
    kind: 'generated',
    purpose:
      'Repositories, folders and files the agents only read, or that are history only (deprecated), with the commit they are at.',
  },
  {
    name: 'OPEN_QUESTIONS.md',
    kind: 'to-fill',
    purpose: 'What is not decided yet.',
    sections: [
      { heading: 'Open questions', ask: 'Each unresolved question, who has to answer it, and what it blocks.' },
      { heading: 'Blockers', ask: 'What stops work right now, and what would unblock it.' },
    ],
  },
  {
    name: 'NEXT_ACTIONS.md',
    kind: 'to-fill',
    purpose: 'What to do next.',
    sections: [
      { heading: 'Short term', ask: 'The next concrete steps, in order, each with its folder and branch.' },
      { heading: 'Long term', ask: 'What comes after, from the roadmap and the user’s stated plans.' },
    ],
  },
];

/** The files of PROJECT_HANDOVER/ itself: all of them, or in a split bundle those not kept per repository. */
export const topFiles = (split: boolean) => PROJECT_FILES.filter((f) => !split || !f.perRepo);

/** The files of each PROJECT_HANDOVER/REPOS/<repo>/ folder, in reading order. */
export const REPO_FILES: readonly ProjectFileSpec[] = [
  {
    name: 'REPO_CONTEXT.md',
    kind: 'mixed',
    purpose: 'What this repository is and the part it plays in the project.',
    sections: [
      { heading: 'What lives here', ask: 'What this repository holds: code, assets, engine project, docs.' },
      {
        heading: 'Role in the project',
        ask: 'How it relates to the other repositories, and whether it is active, frozen or history only.',
      },
    ],
  },
  { name: 'INSTRUCTIONS.md', kind: 'generated', purpose: 'Standing instructions for agents found in this repository.' },
  { name: 'MEMORY.md', kind: 'generated', purpose: 'The agents’ own notes kept for this folder.' },
  {
    name: 'ARCHITECTURE.md',
    kind: 'to-fill',
    purpose: 'How this repository is built.',
    sections: PROJECT_FILES.find((f) => f.name === 'PROJECT_ARCHITECTURE.md')!.sections!,
  },
  {
    name: 'DECISIONS.md',
    kind: 'to-fill',
    purpose: 'Decisions that hold only for this repository (project-wide ones are in GLOBAL_DECISIONS.md).',
    sections: [
      {
        heading: 'Decisions',
        ask: 'One entry per decision: what was decided, why, the alternatives rejected, when, and the session it came from. Say if it is still valid.',
      },
    ],
  },
  {
    name: 'CURRENT_STATE.md',
    kind: 'to-fill',
    purpose: 'Where this repository stands today.',
    sections: PROJECT_FILES.find((f) => f.name === 'CURRENT_STATE.md')!.sections!,
  },
  { name: 'GIT_STATE.md', kind: 'generated', purpose: 'Branch, last commit and changes of this repository.' },
  {
    name: 'NEXT_ACTIONS.md',
    kind: 'to-fill',
    purpose: 'What to do next in this repository.',
    sections: PROJECT_FILES.find((f) => f.name === 'NEXT_ACTIONS.md')!.sections!,
  },
];

/** The sections of every thread handover, numbered 1 to 12. */
export const THREAD_SECTIONS: ReadonlyArray<{ heading: string; ask: string }> = [
  { heading: 'Objective', ask: 'What this thread was asked to do.' },
  { heading: 'Investigated and discovered', ask: 'What was looked into and what was found.' },
  { heading: 'Reasoning and decisions', ask: 'The decisions made here, and why.' },
  { heading: 'Files created, modified or deleted', ask: 'Paths, with one line on each change.' },
  { heading: 'Git branch and commits', ask: 'Branch, pull requests and the commits that matter.' },
  { heading: 'Implemented and verified', ask: 'What was built, and how it was checked.' },
  { heading: 'Bugs and blockers', ask: 'Bugs found (fixed or not) and what blocked the work.' },
  { heading: 'Rejected approaches', ask: 'What was tried or considered and dropped, and why.' },
  { heading: 'Remaining work', ask: 'What this thread left undone.' },
  { heading: 'Exact next steps', ask: 'The next steps, precise enough to start on without rereading the thread.' },
  { heading: 'Dependencies on other threads', ask: 'What this thread needs from other threads, or they from it.' },
  {
    heading: 'What the coordinator must know',
    ask: 'Anything the person or agent running the whole project has to know.',
  },
];

/** A placeholder block: the marker and the question. */
export const placeholder = (ask: string) =>
  `${TO_FILL}\n_TO FILL: ${ask} Cite the source session for each point; write "Unknown" rather than guess._`;

/** How many placeholders a text still holds. */
export const countToFill = (text: string) => text.split(TO_FILL).length - 1;

/** One exported session, as the manifest and the registry list it. */
export interface SessionEntry {
  id: string;
  agent: string;
  title: string;
  /** Transcript, bundle-relative. */
  file: string;
  /** Its thread handover, bundle-relative, when the session is long enough for one. */
  thread?: string;
  folder?: string;
  gitBranch?: string;
  startedAt?: string;
  updatedAt?: string;
  messageCount: number;
  /** Repositories, folders and files the session worked in or read, by name. */
  places?: Array<{ name: string; usage: Usage | 'written outside the project' }>;
}

const placesLine = (s: SessionEntry) =>
  s.places?.length ? s.places.map((p) => `${p.name} (${p.usage})`).join(', ') : '';

const name = (folder: string) => folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder;
const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();

/** The group folder (and role) a session ran in. */
export function folderOf(project: ProjectGroup, folder?: string): { name: string; role?: string } | undefined {
  if (!folder) return project.path ? { name: name(project.path) } : undefined;
  const match = project.folders?.find((f) => norm(folder).startsWith(norm(f.path)));
  return match ? { name: name(match.path), ...(match.role ? { role: match.role } : {}) } : { name: name(folder) };
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const day = (iso?: string) => iso?.slice(0, 10) ?? '?';

/** A file with sections: the generated part, then each section with its placeholder. */
export function renderToFill(
  spec: ProjectFileSpec,
  project: ProjectGroup,
  intro: string[] = [],
  subject = project.name,
): string {
  const lines = [`# ${spec.name.replace(/\.md$/, '').replace(/_/g, ' ')}: ${subject}`, '', `_${spec.purpose}_`, ''];
  lines.push(...intro);
  for (const section of spec.sections ?? []) lines.push(`## ${section.heading}`, '', placeholder(section.ask), '');
  return lines.join('\n');
}

/** MASTER_CONTEXT.md: the facts the tool knows, then the sections to fill. */
export function renderMasterContext(project: ProjectGroup, sessions: SessionEntry[]): string {
  const spec = PROJECT_FILES.find((f) => f.name === 'MASTER_CONTEXT.md')!;
  const facts = [
    '## Facts from this computer',
    '',
    `- **Project:** ${project.name}`,
    ...(project.folders?.length
      ? project.folders.map(
          (f) =>
            `- **Folder:** \`${f.path}\`${f.role ? ` (${f.role}${isHistoryRole(f.role) ? ', history only' : ''})` : ''}`,
        )
      : project.path
        ? [`- **Folder:** \`${project.path}\``]
        : []),
    `- **Agents:** ${project.agents.join(', ')}`,
    `- **Sessions on this computer:** ${sessions.length}`,
    ...(project.linked?.length ? [`- **Linked web projects:** ${project.linked.map((l) => l.name).join(', ')}`] : []),
    `- **Last activity:** ${project.updatedAt ?? 'unknown'}`,
    '',
  ];
  return renderToFill(spec, project, facts);
}

/** THREAD_REGISTRY.md: every session, newest first. */
export function renderThreadRegistry(project: ProjectGroup, sessions: SessionEntry[]): string {
  const lines = [
    `# Thread registry: ${project.name}`,
    '',
    'Every session found on this computer, newest first. Sessions that ran only in the cloud (Claude Code on the web, a Code project’s coordinator and threads) are not on this computer; see MIGRATION_VERIFICATION.md.',
    '',
    '| Thread | Agent | Folder | Repos worked / read | Branch | Started | Last activity | Messages | Handover | Transcript |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const s of sessions) {
    const folder = folderOf(project, s.folder);
    lines.push(
      `| ${cell(s.title)} | ${s.agent} | ${folder ? cell(folder.name + (folder.role ? ` (${folder.role})` : '')) : ''} | ${cell(placesLine(s))} | ${s.gitBranch ? `\`${cell(s.gitBranch)}\`` : ''} | ${day(s.startedAt)} | ${day(s.updatedAt)} | ${s.messageCount} | ${s.thread ? `[open](../${s.thread})` : 'short, none'} | [open](../${s.file}) |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

/** THREAD_HANDOVERS.md: index of THREAD_HANDOVER/, from the files themselves. */
export function renderThreadIndex(
  projectName: string,
  threads: Array<{ file: string; title: string; toFill: number; local: boolean }>,
): string {
  return [
    `# Thread handovers: ${projectName}`,
    '',
    `One file per session or thread, each with the same 12 sections. Sessions on this computer get one from ${THREAD_MIN_MESSAGES} messages on; imported ones come from agents elsewhere (such as cloud threads).`,
    '',
    ...(threads.length
      ? threads.map(
          (t) =>
            `- [${t.title}](../${t.file})${t.local ? '' : ' (imported)'}${t.toFill ? ` (${t.toFill} section(s) TO FILL)` : ''}`,
        )
      : ['None yet.']),
    '',
  ].join('\n');
}

/** One THREAD_HANDOVER/<slug>.md: what the tool knows, then the 12 sections to fill. */
export function renderThreadHandover(project: ProjectGroup, s: SessionEntry): string {
  const folder = folderOf(project, s.folder);
  const lines = [
    `# Thread handover: ${s.title}`,
    '',
    `- **Agent:** ${s.agent}`,
    `- **Session id:** \`${s.id}\``,
    ...(folder ? [`- **Folder:** ${folder.name}${folder.role ? ` (${folder.role})` : ''}`] : []),
    ...(s.places?.length ? [`- **Repos:** ${placesLine(s)}`] : []),
    ...(s.gitBranch ? [`- **Branch:** \`${s.gitBranch}\``] : []),
    `- **Started:** ${s.startedAt ?? 'unknown'}`,
    `- **Last activity:** ${s.updatedAt ?? 'unknown'}`,
    `- **Messages:** ${s.messageCount}`,
    `- **Transcript:** [${s.file}](../${s.file})`,
    '',
  ];
  THREAD_SECTIONS.forEach((section, i) => {
    lines.push(`## ${i + 1}. ${section.heading}`, '', placeholder(section.ask), '');
  });
  return lines.join('\n');
}

/** Where a file sits, for titles and links: PROJECT_HANDOVER/ itself or one REPOS/<repo>/ folder. */
export interface FileScope {
  /** Title after the colon: the project, or "<repo> (<project>)". */
  subject: string;
  /** Path from the file back to the bundle's root. */
  up: string;
  /** Set in a split bundle's top-level files: they hold only what belongs to no single repository. */
  projectWideOnly?: boolean;
}

export const topScope = (project: ProjectGroup, split = false): FileScope => ({
  subject: project.name,
  up: '../',
  ...(split ? { projectWideOnly: true } : {}),
});
export const repoScope = (project: ProjectGroup, repo: string): FileScope => ({
  subject: `${repo} (${project.name})`,
  up: '../../../',
});

const SPLIT_NOTE = `This project spans several repositories: what belongs to one of them is in ${REPO_DIR}/<repo>/. This file holds only what applies to the whole project.`;

/** PROJECT_INSTRUCTIONS.md (or a repository's INSTRUCTIONS.md) from the instruction files found. */
export function renderInstructions(
  project: ProjectGroup,
  found: Array<{ source: string; text: string }>,
  scope: FileScope = topScope(project),
): string {
  const lines = [
    `# ${scope.up === '../' ? 'Project instructions' : 'Instructions'}: ${scope.subject}`,
    '',
    'Standing instructions for agents, copied from the files below (likely secrets redacted). Paste them into a new claude.ai Project’s instructions, or keep them in the repository’s CLAUDE.md or AGENTS.md.',
    '',
    ...(scope.projectWideOnly ? [SPLIT_NOTE, ''] : []),
  ];
  if (!found.length) lines.push('No CLAUDE.md, AGENTS.md, GEMINI.md or claude.ai Project instructions were found.', '');
  for (const f of found) lines.push(`## ${f.source}`, '', f.text.trim(), '');
  return lines.join('\n');
}

/** PROJECT_MEMORY.md (or a repository's MEMORY.md) from the notes. */
export function renderMemory(
  project: ProjectGroup,
  notes: Array<{ name: string; file: string; text: string }>,
  scope: FileScope = topScope(project),
): string {
  const lines = [
    `# ${scope.up === '../' ? 'Project memory' : 'Memory'}: ${scope.subject}`,
    '',
    'Notes the agents kept (Claude Code auto memory, claude.ai Project documents, Codex and Gemini notes). They can be out of date.',
    '',
    ...(scope.projectWideOnly ? [SPLIT_NOTE, ''] : []),
  ];
  if (!notes.length) lines.push('No notes were found.', '');
  for (const n of notes) {
    lines.push(`## ${n.name}`, '', `_From [${n.file}](${scope.up}${n.file})._`, '', n.text.trim(), '');
  }
  return lines.join('\n');
}

/** REPOS/<repo>/REPO_CONTEXT.md: the facts, then the sections to fill. */
export function renderRepoContext(
  project: ProjectGroup,
  place: ProjectPlace,
  extra: { remote?: string; threads: number },
): string {
  const spec = REPO_FILES.find((f) => f.name === 'REPO_CONTEXT.md')!;
  const facts = [
    '## Facts from this computer',
    '',
    `- **Folder:** \`${place.path}\``,
    ...(extra.remote ? [`- **Remote:** ${extra.remote}`] : []),
    `- **Use:** ${place.usage}${place.role ? ` (role: ${place.role})` : ''}`,
    ...(place.usage === 'deprecated'
      ? ['- **History only:** read it for background and earlier decisions; do new work in the other repositories.']
      : []),
    `- **Sessions on this computer:** ${place.sessions}, ${extra.threads} with a thread handover`,
    '',
  ];
  return renderToFill(spec, project, facts, `${place.name} (${project.name})`);
}

/** A repository's GIT_STATE line, as REFERENCES.md shows it. */
export interface GitLine {
  branch?: string;
  head?: { sha: string; subject: string; date: string };
  remote?: string;
  error?: string;
}

const gitLine = (g?: GitLine) =>
  !g
    ? ''
    : g.error
      ? 'not a Git repository'
      : `\`${g.branch ?? '?'}\` at \`${g.head?.sha.slice(0, 12) ?? '?'}\` ${g.head?.subject ?? ''}`.trim();

/** REFERENCES.md: what was only read, what is history only, and what was written outside the project. */
export function renderReferences(
  project: ProjectGroup,
  places: ProjectPlace[],
  outside: OutsidePlace[],
  git: Map<string, GitLine>,
  generatedAt: string,
): string {
  const history = places.filter((p) => p.usage !== 'worked');
  const read = outside.filter((o) => !o.wrote);
  const written = outside.filter((o) => o.wrote);
  const lines = [
    `# References: ${project.name}`,
    '',
    `Repositories, folders and files this project's agents only read, or that are history only. Git lines show the branch and HEAD on this computer at ${generatedAt} (read-only Git; the agents may have read an earlier commit).`,
    '',
    '## History only (deprecated)',
    '',
  ];
  if (!history.length) lines.push('None.', '');
  for (const p of history) {
    lines.push(
      `- **${p.name}**${p.role ? ` (${p.role})` : ''}: \`${p.path}\`. ${p.repoFolder ? `Work happened here earlier: see [${REPO_DIR}/${p.name}/](${REPO_DIR}/${p.name}/). ` : ''}Git: ${gitLine(git.get(p.path)) || 'unknown'}.`,
    );
  }
  if (history.length) lines.push('');
  lines.push('## Read only', '');
  if (!read.length) lines.push('Nothing outside the project’s folders was read, as far as the transcripts show.', '');
  for (const o of read) {
    const g = gitLine(git.get(o.path));
    lines.push(
      `- **${o.kind}** \`${o.path}\` (${o.sessions.length} session(s))${o.exists ? '' : ', no longer on this computer'}${g ? `. Git: ${g}` : ''}`,
    );
  }
  if (read.length) lines.push('');
  if (written.length) {
    lines.push(
      '## Written outside the project’s folders',
      '',
      'Sessions also changed these. If one belongs to the project, add it (`agent-handoff group add`) and export again.',
      '',
      ...written.map((o) => {
        const g = gitLine(git.get(o.path));
        return `- **${o.kind}** \`${o.path}\` (${o.sessions.length} session(s))${o.exists ? '' : ', no longer on this computer'}${g ? `. Git: ${g}` : ''}`;
      }),
      '',
    );
  }
  lines.push(
    '_Sessions from agents that do not record file paths (and cloud threads) are not covered: their agents list what they read in THREAD_REGISTRY.md._',
    '',
  );
  return lines.join('\n');
}
/** START_HERE.md: the index. */
export function renderStartHere(
  project: ProjectGroup,
  generatedAt: string,
  toFill: Record<string, number>,
  meshyTasks?: number,
  /** The REPOS/ folders of a split bundle, with the TO FILL sections left in each. */
  repos: Array<{ name: string; path: string; role?: string; usage: Usage; toFill: number }> = [],
): string {
  const split = repos.length > 0;
  const lines = [
    `# ${project.name}: project handover`,
    '',
    `Generated by agent-handoff on ${generatedAt}. Everything an agent (Claude, Codex, Gemini or any other) needs to continue this project.`,
    '',
    '## Reading order',
    '',
    ...topFiles(split)
      .filter((f) => f.name !== 'START_HERE.md')
      .map((f, i) => {
        const left = toFill[f.name] ?? 0;
        return `${i + 1}. [${f.name}](${f.name}): ${f.purpose}${left ? ` (**${left} section(s) TO FILL**)` : ''}`;
      }),
    '',
    ...(split
      ? [
          '## Repositories',
          '',
          `This project spans ${repos.length} repositories. Each folder below holds the same files: ${REPO_FILES.map((f) => f.name).join(', ')}. Read the top-level files first, then the folder of the repository you work in.`,
          '',
          ...repos.map(
            (r) =>
              `- [${REPO_DIR}/${r.name}/](${REPO_DIR}/${r.name}/REPO_CONTEXT.md): \`${r.path}\`${r.role ? ` (${r.role})` : ''}, ${r.usage}${r.usage === 'deprecated' ? ', history only' : ''}${r.toFill ? `, ${r.toFill} section(s) TO FILL` : ''}`,
          ),
          '',
        ]
      : []),
    `Then the thread handovers in [../${THREAD_DIR}/](../${THREAD_DIR}/) and, for detail, the transcripts in [../${BACKUP_DIR}/](../${BACKUP_DIR}/). Check the repositories before trusting anything here: code moves on.`,
    '',
  ];
  if (project.folders?.length) {
    lines.push(
      '## Folders',
      '',
      '| Folder | Role | Sessions | Last activity |',
      '| --- | --- | --- | --- |',
      ...project.folders.map((f) => `| \`${f.path}\` | ${f.role ?? ''} | ${f.sessions} | ${f.updatedAt ?? 'none'} |`),
      '',
    );
    const history = project.folders.filter((f) => isHistoryRole(f.role));
    if (history.length) {
      lines.push(
        `Folders marked ${[...new Set(history.map((f) => f.role))].join(', ')} are history only: read them for background and earlier decisions, but do the work in the other folders.`,
        '',
      );
    }
  }
  const total = Object.values(toFill).reduce((a, b) => a + b, 0) + repos.reduce((a, r) => a + r.toFill, 0);
  lines.push(
    '## Filling in the TO FILL sections',
    '',
    total
      ? `${total} section(s) still say TO FILL. Fill them from the transcripts, never by guessing:`
      : 'Every section is filled in.',
    '',
    ...(total
      ? [
          `- On this computer: \`agent-handoff handover fill <this bundle>\` runs Claude Code (or \`--agent codex|gemini\`) on it.`,
          '- From a cloud session (a Code project’s coordinator or a thread): `agent-handoff prompt coordinator` or `agent-handoff prompt thread` prints a prompt to paste there. Bring its files back with `agent-handoff handover import <files> <this bundle>`.',
          '- By hand, or with any agent: replace each TO FILL block.',
          '',
        ]
      : []),
    '## What to paste where',
    '',
    '- **A new claude.ai Project:** `agent-handoff prepare <bundle> --for claude-ai` writes PROJECT_INSTRUCTIONS to paste and knowledge files to upload.',
    '- **Claude Code in a repository:** `agent-handoff prepare <bundle> --for claude-code --out <repo>` copies this bundle into `.handover/` and adds a CLAUDE.md block.',
    '- **Codex, Cursor, Copilot, Gemini CLI:** `--for codex` (AGENTS.md) or `--for gemini-cli` (GEMINI.md).',
    '- **ChatGPT or Gemini app:** `--for chatgpt` or `--for gemini-web`.',
    '',
    ...(meshyTasks !== undefined
      ? [
          '## Meshy assets',
          '',
          `${meshyTasks} Meshy task(s) are listed in ../meshy/CATALOG.md, with their files in ../meshy/models/ and full inputs in ../meshy/catalog.json.`,
          '',
        ]
      : []),
    '## Privacy',
    '',
    'Likely secrets were replaced with `[REDACTED:...]` markers. Pattern matching misses things, so review this folder before sharing it.',
    '',
  );
  return lines.join('\n');
}
