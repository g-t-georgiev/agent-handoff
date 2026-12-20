// Prompts that carry the handover format with them, so any agent (Claude,
// ChatGPT, Gemini, Codex or another) that has never heard of agent-handoff can
// write the files: one to fill a bundle on this computer (`handover fill`), and
// self-contained ones for a project's coordinator and its threads (`prompt
// coordinator`, `prompt thread`, and `request_handover` over MCP).

import { PROJECT_DIR, PROJECT_FILES, REPO_DIR, REPO_FILES, THREAD_DIR, THREAD_SECTIONS, TO_FILL } from './layout.ts';

/** Name of the one reply file an agent returns over the exchange. */
export const EXCHANGE_REPLY_FILE = 'handover-reply.md';

const RULES = [
  'Rules:',
  '- Inspect, do not recall: use only what you can verify in the repository files, the Git history and the conversations you can open. Never invent decisions, results or plans. Write "Unknown" where you cannot tell.',
  '- After each point, name its source in brackets: a conversation or thread, a commit, a file path.',
  '- Keep facts current: when sources disagree, the newest wins; say so when it matters.',
  '- Never copy secrets, tokens, keys, passwords or personal data.',
  '- Apart from writing the handover files as the last step says, run read-only commands only (for example git status, git log, git branch -vv) and change no code, branch or setting.',
];

/** What to put in the files the tool itself would derive, for an agent that writes them from scratch. */
const DERIVED_CONTENT: Record<string, string> = {
  'PROJECT_INSTRUCTIONS.md':
    'Copy the standing instructions you find for agents (CLAUDE.md, AGENTS.md, GEMINI.md, .cursor rules, the project instructions or system prompt you were given), each under "## <source>".',
  'PROJECT_MEMORY.md':
    'Notes and memory the project keeps for agents (memory files, notes folders, pinned facts), each under "## <source>".',
  'THREAD_REGISTRY.md':
    'A table with one row per session or thread you know of: title, agent, repository folder and its role, branch, first and last date, status (active, done, abandoned), message count if known, link (session URL or chat link) if known, and its thread handover file name.',
  'REFERENCES.md':
    'Everything only read or history only: under "## History only (deprecated)" the deprecated repositories (with a link to their REPOS/ folder if work happened there), under "## Read only" each repository, folder or file that was only read, with its path, what it was used for, which threads used it and, for a repository, its branch and HEAD commit.',
  'GIT_STATE.md':
    'One section per repository: current branch, HEAD commit SHA and subject, local and remote branches, ahead/behind its upstream, and the number of uncommitted changes. Use read-only Git commands.',
};

const SKIP_IN_PROMPT = new Set(['START_HERE.md', 'THREAD_HANDOVERS.md']);

const repoFileLines = REPO_FILES.map(
  (f) =>
    `     - ${f.name}: ${f.purpose}${f.sections?.length ? ` Sections: ${f.sections.map((s) => `"## ${s.heading}"`).join('; ')}` : ''}`,
);

const threadSections = THREAD_SECTIONS.map((s, i) => `   ## ${i + 1}. ${s.heading} (${s.ask})`);

// Files the tool derives are described in neutral words (their purpose lines name Claude's own files).
const projectFileLines = PROJECT_FILES.filter((f) => !SKIP_IN_PROMPT.has(f.name)).map((f) => {
  const derived = DERIVED_CONTENT[f.name];
  if (derived) return `   - ${f.name}: ${derived}`;
  const what = f.sections?.length
    ? ` Sections: ${f.sections.map((s) => `"## ${s.heading}" (${s.ask})`).join('; ')}`
    : '';
  return `   - ${f.name}: ${f.purpose}${what}`;
});

/** How the receiving agent returns its files. */
export type PromptDelivery =
  /** Commit to the repository, or reply with the files (paste-ready prompt, the default). */
  | { to: 'repo-or-reply' }
  /** Reply with the files only, writing nothing (a local agent run headless). */
  | { to: 'reply' }
  /** Return one file through the agent-handoff exchange (the live link). */
  | { to: 'exchange'; channel: string };

const fileBlock = (rel: string) => [`   === FILE: ${rel} ===`, '   (the file’s Markdown)', '   === END FILE ==='];

function deliveryLines(delivery: PromptDelivery, example: string, commitWhere: string): string[] {
  if (delivery.to === 'reply') {
    return [
      'Do not write or change any file. Reply with every file in this exact form, one after another, and nothing else:',
      '',
      ...fileBlock(example),
    ];
  }
  if (delivery.to === 'exchange') {
    return [
      `Do not write files in any repository. Put every file, in the form below, one after another, into one Markdown file and send it with the put_file tool to channel "${delivery.channel}" as ${EXCHANGE_REPLY_FILE}. Then call post_message in the same channel with "handover ready" and the list of files.`,
      '',
      ...fileBlock(example),
    ];
  }
  return [
    `Commit the files ${commitWhere} and push it, then tell me the branch. If you cannot write to the repository, reply instead with every file in this exact form, one after another:`,
    '',
    ...fileBlock(example),
  ];
}

/** The prompt `handover fill` gives an agent running in the bundle folder. */
export function fillPrompt(): string {
  return [
    'You are completing an agent-handoff project handover in the current folder. Work only inside this folder: read anything in it, change only the files named below, and do not run commands.',
    '',
    `1. Read ${PROJECT_DIR}/START_HERE.md, then ${PROJECT_DIR}/THREAD_REGISTRY.md, PROJECT_INSTRUCTIONS.md, PROJECT_MEMORY.md and GIT_STATE.md.`,
    `2. Fill every thread handover in ${THREAD_DIR}/ first: read the transcript linked at its top (in CLAUDE_DATA_BACKUP/sessions/) and answer each of its 12 sections.`,
    `3. Then fill the ${PROJECT_DIR}/ files that still have TO FILL blocks (MASTER_CONTEXT, PROJECT_ARCHITECTURE, GLOBAL_DECISIONS, CURRENT_STATE, MASTER_ROADMAP, CROSS_THREAD_DEPENDENCIES, OPEN_QUESTIONS, NEXT_ACTIONS), drawing on the thread handovers and the transcripts, newest first. If ${PROJECT_DIR}/${REPO_DIR}/ exists, fill each repository's folder too, with only what belongs to that repository; the top-level files then cover the whole project.`,
    `4. A TO FILL block is the line \`${TO_FILL}\` and the "_TO FILL: ..._" line under it. Replace both lines with your answer; keep the headings and the facts the tool wrote above them. Leave no marker behind unless you truly found nothing, and then write "Unknown: <what is missing>" in its place.`,
    '5. Folders marked reference or deprecated are history: use them for background and earlier decisions, not as the current state.',
    '6. Do not edit START_HERE.md, THREAD_HANDOVERS.md, MIGRATION_VERIFICATION.md, manifest.json or anything in CLAUDE_DATA_BACKUP/.',
    '',
    ...RULES.filter((r) => !r.startsWith('- Apart from')),
    '- Cite the transcript file (CLAUDE_DATA_BACKUP/sessions/...) each point comes from.',
    '',
    'When done, reply with one line per file you changed.',
  ].join('\n');
}

/** Prompt for a project's coordinator: the main session, or whoever runs the project. */
export function coordinatorPrompt(delivery: PromptDelivery = { to: 'repo-or-reply' }): string {
  return [
    'Please write a complete project handover so another agent, on any platform or account, can continue this project. The format is described in full below; you need no other tool.',
    '',
    '1. Inspect the repositories you can reach (files, README, docs, CI config), their Git state (branches, latest commits, open pull requests), and your conversations and threads and their results.',
    `2. Write these files, each as Markdown starting with "# <title>", under .handover/${PROJECT_DIR}/ in the main repository:`,
    ...projectFileLines,
    '   THREAD_REGISTRY.md must list every thread you know, including ones that ran in the cloud or in another app, with the repositories each one worked in or only read.',
    `   Label every repository, folder or file by how it was used: worked (edited, written or committed there), reference (only read) or deprecated (history only).`,
    `   If two or more repositories were worked in (deprecated ones where work happened count too), split the handover: PROJECT_ARCHITECTURE.md and GIT_STATE.md move into one folder per repository, .handover/${PROJECT_DIR}/${REPO_DIR}/<repository name>/, and every such folder holds these files; the other files above stay at the top and cover the whole project only:`,
    ...repoFileLines,
    `   Repositories that were only read get no folder: list them in REFERENCES.md. A deprecated repository with past work gets its folder and is also listed in REFERENCES.md as deprecated.`,
    `3. For each thread whose results matter, write .handover/${THREAD_DIR}/<short-name>.md (lowercase, hyphens) with these 12 sections, or ask that thread to answer the "thread" version of this prompt:`,
    ...threadSections,
    `4. End THREAD_REGISTRY.md with "## Could not retrieve": the threads you cannot open and the data that only lived in a chat you cannot read.`,
    `5. ${deliveryLines(delivery, `${PROJECT_DIR}/MASTER_CONTEXT.md`, 'on a new branch (for example chore/handover)').join('\n')}`,
    '',
    ...RULES,
  ].join('\n');
}

/** Prompt for one thread (session) of a project. */
export function threadPrompt(name = '<short-name>', delivery: PromptDelivery = { to: 'repo-or-reply' }): string {
  return [
    'Please write the handover of this thread so another agent, on any platform or account, can continue its work. The format is described in full below; you need no other tool.',
    '',
    '1. Inspect the repository, the branch and the commits this thread made, and this conversation.',
    `2. Write .handover/${THREAD_DIR}/${name}.md, starting with "# Thread handover: <thread title>", then a short list (agent, repository, branch, dates, link to this thread if you have one, and a "Repos:" line naming each repository, folder or file it used as worked, reference or deprecated), then these 12 sections (section 5 with one block per repository worked in):`,
    ...threadSections,
    '3. End with "## Could not retrieve": anything you could not check, such as messages compacted away or work done elsewhere.',
    `4. ${deliveryLines(delivery, `${THREAD_DIR}/${name}.md`, 'on the thread’s branch (or a new branch)').join('\n')}`,
    '',
    ...RULES,
  ].join('\n');
}
