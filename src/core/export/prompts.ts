// Prompts that carry the handover format with them, so an agent that has never
// heard of agent-handoff can write the files: one to fill a bundle on this
// computer (`handover fill`), and paste-ready ones for a project's coordinator
// and its threads in the cloud (`prompt coordinator`, `prompt thread`).

import { PROJECT_DIR, PROJECT_FILES, THREAD_DIR, THREAD_SECTIONS, TO_FILL } from './layout.ts';

const RULES = [
  'Rules:',
  '- Use only what you can verify: the transcripts, the repository files and its Git history. Never invent decisions, results or plans. Write "Unknown" where you cannot tell.',
  '- After each point, name its source in brackets: a session file, a thread, a commit or a file path.',
  '- Keep facts current: when sources disagree, the newest wins; say so when it matters.',
  '- Never copy secrets, tokens, keys, passwords or personal data.',
];

const threadSections = THREAD_SECTIONS.map((s, i) => `   ## ${i + 1}. ${s.heading} (${s.ask})`);

const projectFileLines = PROJECT_FILES.filter(
  (f) => f.name !== 'START_HERE.md' && f.name !== 'THREAD_HANDOVERS.md',
).map(
  (f) =>
    `   - ${f.name}: ${f.purpose}${f.sections?.length ? ` Sections: ${f.sections.map((s) => `"## ${s.heading}" (${s.ask})`).join('; ')}` : ''}`,
);

/** The prompt `handover fill` gives an agent running in the bundle folder. */
export function fillPrompt(): string {
  return [
    'You are completing an agent-handoff project handover in the current folder. Work only inside this folder: read anything in it, change only the files named below, and do not run commands.',
    '',
    `1. Read ${PROJECT_DIR}/START_HERE.md, then ${PROJECT_DIR}/THREAD_REGISTRY.md, PROJECT_INSTRUCTIONS.md, PROJECT_MEMORY.md and GIT_STATE.md.`,
    `2. Fill every thread handover in ${THREAD_DIR}/ first: read the transcript linked at its top (in CLAUDE_DATA_BACKUP/sessions/) and answer each of its 12 sections.`,
    `3. Then fill the ${PROJECT_DIR}/ files that still have TO FILL blocks (MASTER_CONTEXT, PROJECT_ARCHITECTURE, GLOBAL_DECISIONS, CURRENT_STATE, MASTER_ROADMAP, CROSS_THREAD_DEPENDENCIES, OPEN_QUESTIONS, NEXT_ACTIONS), drawing on the thread handovers and the transcripts, newest first.`,
    `4. A TO FILL block is the line \`${TO_FILL}\` and the "_TO FILL: ..._" line under it. Replace both lines with your answer; keep the headings and the facts the tool wrote above them. Leave no marker behind unless you truly found nothing, and then write "Unknown: <what is missing>" in its place.`,
    '5. Folders marked reference or deprecated are history: use them for background and earlier decisions, not as the current state.',
    '6. Do not edit START_HERE.md, THREAD_HANDOVERS.md, MIGRATION_VERIFICATION.md, manifest.json or anything in CLAUDE_DATA_BACKUP/.',
    '',
    ...RULES,
    '',
    'When done, reply with one line per file you changed.',
  ].join('\n');
}

/** Paste-ready prompt for a project's coordinator (a Code project's main session, or whoever runs the project). */
export function coordinatorPrompt(): string {
  return [
    'Please write a complete project handover so another agent (or another account) can continue this project. It is for the agent-handoff format; you do not need the tool itself.',
    '',
    '1. Inspect, do not recall: read the repositories you can reach (files, README, docs, CI config), their Git state (branches, latest commits, open pull requests) and your threads and their results.',
    `2. Write these files under .handover/${PROJECT_DIR}/ in the main repository, each as Markdown with "# <title>" first:`,
    ...projectFileLines,
    `   THREAD_REGISTRY.md must list every thread you know, including ones that ran in the cloud: title, repository, branch, dates, status, and its session link (https://claude.ai/code/session_...) when you have it.`,
    `3. For each thread whose results matter, write .handover/${THREAD_DIR}/<short-name>.md with these 12 sections (or ask that thread to run the "thread" prompt and write it):`,
    ...threadSections,
    '4. Add a short list at the end of THREAD_REGISTRY.md of what you could not retrieve (threads you cannot open, data that only lived in a chat).',
    '5. Commit the files on a new branch (for example chore/handover) and push it, then tell me the branch. If you cannot write to the repository, reply instead with every file in this exact form, one after another:',
    '',
    '   === FILE: PROJECT_HANDOVER/MASTER_CONTEXT.md ===',
    '   (the file’s Markdown)',
    '   === END FILE ===',
    '',
    ...RULES,
  ].join('\n');
}

/** Paste-ready prompt for one thread (session) of a project. */
export function threadPrompt(name = '<short-name>'): string {
  return [
    'Please write the handover of this thread so another agent can continue its work. It is for the agent-handoff format; you do not need the tool itself.',
    '',
    '1. Inspect, do not recall: look at the repository, the branch and the commits this thread made, and at this conversation.',
    `2. Write .handover/${THREAD_DIR}/${name}.md, starting with "# Thread handover: <thread title>", then a short list (agent, repository, branch, dates, session link if you have it), then these 12 sections:`,
    ...threadSections,
    '3. Commit it on the thread’s branch (or a new branch) and push, then tell me the branch. If you cannot write to the repository, reply with the file in this exact form:',
    '',
    `   === FILE: ${THREAD_DIR}/${name}.md ===`,
    '   (the file’s Markdown)',
    '   === END FILE ===',
    '',
    ...RULES,
  ].join('\n');
}
