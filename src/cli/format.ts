import path from 'node:path';
// Human-readable output for the terminal. `--json` bypasses all of this.

import type { HandoverFillPlan, HandoverFillResult, LinkInfo, McpAddResult, PrepareResult } from './commands/index.ts';
import type { MeshyTaskSummary } from '../core/meshy/client.ts';
import type { MeshyExportResult } from '../core/meshy/export.ts';
import type { InboxResult } from './commands/exchange.ts';
import type { ExchangeTask } from '../core/exchange/tasks.ts';
import type { IdentityResult } from './commands/identities.ts';
import type { IdentityView } from '../core/exchange/identities.ts';
import type { RunnerResult } from './commands/runner.ts';
import type { RoomResult } from './commands/room.ts';
import { BOARD_COLUMNS } from '../core/exchange/room.ts';
import type { TunnelChoice } from './commands/tunnel.ts';
import type { MeshyImportResult } from './commands/meshy.ts';
import type { SignInsResult } from './commands/sign-ins.ts';
import type { WorkerConfig } from './commands/hub-runner.ts';
import type { HubPolicyResult } from './commands/hub-policy.ts';
import type { ConfigNote } from '../core/team/check.ts';
import type { ConfigChange } from '../core/team/diff.ts';
import type { TeamReportResult, TeamResult } from './commands/team.ts';
import type { ApiWorkerResult } from './commands/api-worker.ts';
import type { A2AMembersResult } from './commands/a2a-members.ts';
import type { AreaClaim } from '../core/team/areas.ts';
import type { PersonResult } from './commands/people.ts';
import type { HandoverRequestResult } from './commands/handover-request.ts';
import type { MeshyRunResult, RunTask } from '../core/meshy/run.ts';
import type { ExtensionResult } from './commands/extension.ts';
import type {
  AgentInfo,
  ExportResult,
  HandoverContent,
  HandoverImportResult,
  HandoverWriteResult,
  ImportResult,
  McpConfigState,
  McpConnection,
  ProjectGroup,
  ProjectGroupDefinition,
  SessionDetail,
} from '../core/index.ts';

function date(iso?: string): string {
  return iso ? iso.slice(0, 16).replace('T', ' ') : '-';
}

/** Formats the `agents` result. */
export function formatAgents(agents: AgentInfo[]): string {
  const width = Math.max(...agents.map((a) => a.name.length));
  return agents
    .map((a) => {
      const mark = a.installed ? '✔' : '·';
      const extras = [
        a.kind,
        a.sessionsSupported ? 'sessions' : '',
        a.mcpClient ? 'mcp client' : '',
        a.mcpServerUrl ? 'mcp server' : '',
      ].filter(Boolean);
      const where = a.installed ? `  ${a.foundPaths[0]}` : '';
      return `${mark} ${a.name.padEnd(width)}  [${extras.join(', ')}]${where}`;
    })
    .join('\n');
}

/** Formats the `projects` result. */
export function formatProjects(projects: ProjectGroup[]): string {
  if (projects.length === 0) return 'No sessions found.';
  return projects
    .map((p) => {
      const linked = p.linked?.length ? `\n  linked: ${p.linked.map((l) => `${l.name} (${l.key})`).join(', ')}` : '';
      const folders = p.folders?.length
        ? `\n${p.folders.map((f) => `  folder: ${f.path}${f.role ? ` (${f.role})` : ''}, ${f.sessions} sessions`).join('\n')}`
        : '';
      const head = `${p.name}  (${p.sessions.length} sessions, ${p.notes.length} notes, last ${date(p.updatedAt)})\n  key: ${p.key}${linked}${folders}`;
      const rows = p.sessions.map((s) => `  - ${date(s.updatedAt)}  ${s.title}\n    ${s.id}`);
      return [head, ...rows].join('\n');
    })
    .join('\n\n');
}

/** Formats the `session` result. */
export function formatSession(session: SessionDetail): string {
  const head = `${session.title}\n${session.id}  ${session.projectPath ?? ''}\n`;
  const body = session.messages.map((m) => `[${m.role}] ${m.text || `(tools: ${m.toolCalls?.join(', ')})`}`);
  return [head, ...body].join('\n\n');
}

/** Formats the `export` result. */
export function formatExport(result: ExportResult): string {
  const lines = result.projects.map((p) => {
    const redacted = Object.values(p.redactions).reduce((a, b) => a + b, 0);
    return `${p.name}: ${p.sessionCount} sessions → ${p.dir}${redacted ? ` (${redacted} secrets redacted)` : ''}${p.zip ? `\n  zip: ${p.zip}` : ''}${p.meshy ? `\n  meshy: ${p.meshy.tasks} task(s), ${p.meshy.downloaded} file(s)${p.meshy.problems ? `, ${p.meshy.problems} not saved` : ''}` : ''}`;
  });
  return lines.join('\n');
}

/** Formats the `mcp list` result. */
export function formatMcpList(states: McpConfigState[]): string {
  if (states.length === 0) return 'No installed agent with an MCP config was found.';
  return states
    .map((s) => {
      const what = s.error
        ? `error: ${s.error}`
        : s.servers.length
          ? s.servers.join(', ')
          : s.exists
            ? '(none)'
            : '(no file yet)';
      return `${s.agentName}: ${what}
  ${s.path}`;
    })
    .join('\n');
}

const STATE_LABEL: Record<McpConnection['state'], string> = {
  connected: 'connected',
  stale: 'stale',
  'not-connected': 'not connected',
  unsupported: 'unsupported',
  error: 'error',
};

/** Formats the `mcp status` result. */
export function formatMcpStatus(connections: McpConnection[]): string {
  if (connections.length === 0) return 'No installed MCP client agent was found.';
  const width = Math.max(...connections.map((c) => STATE_LABEL[c.state].length));
  const rows = connections.map(
    (c) =>
      `${STATE_LABEL[c.state].padEnd(width)}  ${c.agentName}: ${c.message}${c.path ? `\n${' '.repeat(width + 2)}${c.path}` : ''}`,
  );
  const fixable = connections.filter((c) => c.state === 'stale' || c.state === 'not-connected').length;
  return [
    ...rows,
    ...(fixable ? [`Run "agent-handoff mcp install" to preview connecting ${fixable} agent(s).`] : []),
  ].join('\n');
}

/** Formats the result of `mcp add`, `mcp install`, `mcp remove` and `mcp uninstall`. */
export function formatMcpAdd(result: McpAddResult): string {
  const rows = result.changes.map(
    (c) => `${c.status.padEnd(11)} ${c.agentName}: ${c.message}${c.path ? `\n            ${c.path}` : ''}`,
  );
  const backups = result.result?.written.filter((w) => w.backup).map((w) => `backup      ${w.backup}`) ?? [];
  const footer = result.applied
    ? `Wrote ${result.result?.written.length ?? 0} file(s). Restart the agents to pick up the change.`
    : 'Dry run: nothing was written. Add --apply to make these changes.';
  return [...rows, ...backups, footer].join('\n');
}

/** Formats the `handover read` result. */
export function formatHandover(content: HandoverContent): string {
  const open = content.files.filter((f) => f.toFill);
  const state = content.toFill
    ? `${content.toFill} TO FILL section(s) left in ${open.length} file(s): ${open.map((f) => f.file).join(', ')}`
    : 'Every section is filled in.';
  return [`Bundle: ${content.dir}`, state, '', content.startHere.trim(), '', '---', '', content.handover.trim()].join(
    '\n',
  );
}

/** Formats the `handover import` result. */
export function formatHandoverImport(result: HandoverImportResult): string {
  return [
    `Bundle: ${result.bundle}`,
    ...result.taken.map((t) => `  ${t.action.padEnd(9)} ${t.file}`),
    ...result.skipped.map((s) => `  skipped   ${s.file}: ${s.reason}`),
    `${result.taken.length} file(s) taken. ${result.toFill} TO FILL section(s) left.`,
  ].join('\n');
}

/** Formats `handover request`: the preview, or what was sent and imported. */
export function formatHandoverRequest(r: HandoverRequestResult): string {
  const lines: string[] = [];
  if (r.via === 'exchange') {
    lines.push(
      r.applied
        ? `Posted the ${r.kind} request to channel ${r.channel} (message ${r.messageId}).`
        : `Would post this ${r.kind} request to channel ${r.channel}. The agent answers with ${r.replyFile}.`,
    );
  } else {
    lines.push(
      `${r.applied ? 'Ran' : 'Would run'} in ${r.cwd} (read-only, prompt on standard input):`,
      `  ${r.command} ${r.args?.join(' ')}`,
    );
    if (r.applied) {
      lines.push(`Exit code ${r.exitCode}; ${r.files} file(s) in the reply, saved to ${r.replySaved}.`);
      if (r.imported) lines.push(formatHandoverImport(r.imported));
    }
  }
  if (!r.applied) lines.push('', 'Prompt:', '', r.prompt, '');
  lines.push(r.next);
  return lines.join('\n');
}

/** Formats what `handover fill` is about to run (or would run, with --dry-run). */
export function formatFillPlan(plan: HandoverFillPlan, dryRun: boolean): string {
  const mb = (plan.transcriptBytes / 1024 / 1024).toFixed(1);
  const shown = plan.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  return [
    `${dryRun ? 'Would run' : 'Running'} in ${plan.dir}:`,
    `  ${plan.command} ${shown}`,
    `It reads ${plan.sessions} transcript(s) (${mb} MB) and fills ${plan.toFill} TO FILL section(s) in ${plan.threads} thread handover(s) and the project files.`,
    'This uses your own sign-in and plan, can take a long time, and edits only files inside the bundle.',
    ...(dryRun ? ['', 'Prompt (written to FILL_INSTRUCTIONS.md in the bundle while it runs):', '', plan.prompt] : []),
  ].join('\n');
}

/** Formats the `handover fill` result. */
export function formatHandoverFill(result: HandoverFillResult): string {
  return [
    `${result.plan.command} finished with exit code ${result.exitCode}.`,
    `TO FILL sections: ${result.toFillBefore} before, ${result.toFillAfter} now. See MIGRATION_VERIFICATION.md in the bundle.`,
  ].join('\n');
}

/** Formats the `handover write` result. */
export function formatHandoverWrite(result: HandoverWriteResult): string {
  const redacted = Object.values(result.redactions).reduce((a, b) => a + b, 0);
  return [
    `Wrote ${result.file}. ${result.toFill} TO FILL section(s) left in the bundle.`,
    ...(result.backup ? [`Previous version kept as ${result.backup}`] : []),
    ...(redacted ? [`Redacted ${redacted} likely secret(s).`] : []),
  ].join('\n');
}

/** Formats the `import` result. */
export function formatImport(result: ImportResult): string {
  return [
    result.source === 'chatgpt'
      ? `Imported the ChatGPT export of ${result.exportDate}: ${result.conversations} conversations.`
      : result.source === 'gemini-web'
        ? `Imported the Gemini app's Takeout of ${result.exportDate}: about ${result.conversations} conversations (grouped by best effort).`
        : `Imported the claude.ai export of ${result.exportDate}: ${result.conversations} conversations, ${result.projects} projects.`,
    `Stored in ${result.dir}`,
    ...(result.skipped.length ? [`Skipped ${result.skipped.length} nested file(s).`] : []),
    'Run `projects` to see them, and `link <key> <folder>` to join a web project with its local folder.',
  ].join('\n');
}

/** Formats the `link` list. */
/** Formats one project group. */
export function formatGroup(group: ProjectGroupDefinition): string {
  const rows = group.folders.map((f) => `  - ${f.path}${f.role ? `  (${f.role})` : ''}`);
  return [`${group.name}  (key: group:${group.name})`, ...rows].join('\n');
}

/** Formats the `group list` result. */
export function formatGroups(groups: ProjectGroupDefinition[]): string {
  if (groups.length === 0) return 'No groups. Use `group create <name> <folder>[=<role>]...` to make one.';
  return groups.map(formatGroup).join('\n\n');
}

export function formatLinks(links: LinkInfo[]): string {
  if (links.length === 0) return 'No links. Use `link <web project key> <folder>` to add one.';
  return links.map((l) => `${l.key}  →  ${l.folder}`).join('\n');
}

/** Formats the `meshy balance` result. */
export function formatMeshyBalance(result: { balance?: number }): string {
  return result.balance === undefined ? 'Meshy did not report a balance.' : `${result.balance} Meshy credits left.`;
}

/** Formats the `meshy tasks` result. */
export function formatMeshyTasks(tasks: MeshyTaskSummary[]): string {
  if (tasks.length === 0) return 'No Meshy tasks found for this key.';
  const now = Date.now();
  return tasks
    .map((t) => {
      const expiry = t.expiresAt
        ? Date.parse(t.expiresAt) < now
          ? '  files expired'
          : `  files until ${date(t.expiresAt)}`
        : '';
      const head = `${date(t.createdAt)}  ${(t.type ?? '?').padEnd(17)} ${(t.status ?? '?').padEnd(11)} ${t.id}`;
      const detail = [
        t.prompt ? `"${t.prompt.length > 70 ? `${t.prompt.slice(0, 69)}…` : t.prompt}"` : '',
        t.formats.length ? t.formats.join(', ') : '',
        t.credits !== undefined ? `${t.credits} credits` : '',
      ].filter(Boolean);
      return `${head}${expiry}${detail.length ? `\n  ${detail.join('  ·  ')}` : ''}${t.error ? `\n  error: ${t.error}` : ''}`;
    })
    .join('\n');
}

/** Formats the `prepare` result. */
export function formatPrepare(result: PrepareResult): string {
  const warning = result.handoverIsTemplate
    ? ['Note: the handover still has TO FILL sections. Fill them first for the best start (handover fill).']
    : [];
  if (result.kind === 'upload') {
    return [
      `Wrote ${result.files.length} files to ${result.outDir}`,
      ...(result.zip ? [`Zipped to ${result.zip}`] : []),
      'Open HOW_TO_IMPORT.md there and follow its steps.',
      ...warning,
    ].join('\n');
  }
  if (result.kind === 'instructions') {
    return [
      ...result.changes.map((c) => `${c.action.padEnd(9)} ${c.message}\n          ${c.path}`),
      ...result.backups.map((b) => `backup    ${b}`),
      result.applied
        ? `Done. The agent reads ${path.basename(result.file)} in this folder and starts from the handover.`
        : 'Dry run: nothing was written. Add --apply to make these changes.',
      ...warning,
    ].join('\n');
  }
  return [
    ...result.changes.map((c) => `${c.action.padEnd(9)} ${c.message}\n          ${c.path}`),
    ...result.backups.map((b) => `backup    ${b}`),
    ...(result.unredactedTranscripts
      ? ['Warning: these transcripts were exported with --no-redact and hold everything verbatim, secrets included.']
      : []),
    result.applied
      ? 'Done. New Claude Code sessions in this folder start from the handover.'
      : 'Dry run: nothing was written. Add --apply to make these changes.',
    ...warning,
  ].join('\n');
}

/** Formats the `meshy export` result. */
export function formatMeshyExport(result: MeshyExportResult & { zip?: string }): string {
  return [
    `Saved ${result.tasks} task(s) to ${result.outDir}: ${result.downloaded} file(s), ${(result.bytes / 1024 / 1024).toFixed(1)} MB.`,
    ...(result.zip ? [`Zipped to ${result.zip}`] : []),
    ...result.problems.map((p) => `  not saved  ${p.id}: ${p.reason}`),
    'Open CATALOG.md there; catalog.json has each task’s full input.',
  ].join('\n');
}

/** Formats the `meshy run` / `meshy upload` result. */
export function formatMeshyRun(result: MeshyRunResult): string {
  const lines = result.tasks.map((t) => {
    const run = t as Partial<RunTask>;
    const state = result.applied
      ? ` ${run.status}${run.creditsUsed !== undefined ? `, ${run.creditsUsed} credits` : ''}`
      : '';
    return `${t.name.padEnd(24)} ${t.type.padEnd(12)} ~${String(t.credits).padStart(3)} credits${state}  ${t.input}${run.error ? `\n  ${run.error}` : ''}`;
  });
  if (!result.applied) {
    lines.push(`About ${result.estimatedCredits} credits in all (Meshy's price list). Nothing was sent.`);
    lines.push(`Run it with --apply --max-credits ${result.estimatedCredits} --out <folder>.`);
  } else if (result.saved) {
    lines.push(`Results saved to ${result.saved.outDir} (${result.saved.downloaded} files). See CATALOG.md there.`);
  }
  return lines.join('\n');
}

/** Formats the `meshy import` result. */
export function formatMeshyImport(result: MeshyImportResult): string {
  return [
    `Mode: ${result.mode}`,
    ...result.done.map((d) => `moved    ${d.id} → ${d.newTaskIds.join(', ')}`),
    ...result.resumed.map((r) => `resumed  ${r.id}: ${r.status}`),
    ...(result.tasks.length
      ? [formatMeshyRun(result)]
      : [result.done.length ? 'Nothing left to bring over.' : 'Nothing to bring over.']),
    ...result.skipped.map((s) => `skipped  ${s.id}: ${s.reason}`),
    ...(result.map ? [`Id map: ${result.map}`] : []),
  ].join('\n');
}

/** Formats `agent-handoff tunnel list`. */
export function formatTunnelChoices(choices: Array<TunnelChoice & { installed: boolean }>): string {
  const lines: string[] = [];
  for (const c of choices) {
    lines.push(
      `${c.installed ? '✓' : '·'} ${c.tool}${c.recommended ? ' (recommended)' : ''}${c.installed ? '' : ' (not installed)'}`,
    );
    lines.push(`    ${c.encryption}`, `    ${c.account}`, `    Address: ${c.url}`);
    if (!c.installed)
      lines.push(
        `    Install: ${c.install[process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux']}`,
      );
    lines.push('');
  }
  lines.push(
    'Start with: agent-handoff tunnel' +
      (choices.find((c) => c.recommended && !c.installed) ? '   (or --via cloudflared)' : ''),
  );
  return lines.join('\n');
}

/** Formats `agent-handoff inbox`. */
export function formatInbox(result: InboxResult): string {
  if (result.channels) {
    if (!result.channels.length) return 'The exchange is empty. Post with: agent-handoff send <channel> "<message>"';
    return result.channels
      .map((c) => `${c.channel.padEnd(30)} ${c.messages} message(s), ${c.files} file(s)`)
      .join('\n');
  }
  const lines = (result.messages ?? []).map(
    (m) =>
      `#${m.id} ${m.time.slice(0, 16).replace('T', ' ')} ${m.from}${m.to ? ` → ${m.to}` : ''}${m.replyTo ? ` (re #${m.replyTo})` : ''}${m.ackedBy ? ` [acked by ${m.ackedBy.join(', ')}]` : ''}\n  ${m.text.replace(/\n/g, '\n  ')}`,
  );
  if (!lines.length) lines.push('No messages.');
  if (result.files?.length) {
    lines.push(
      '',
      'Files:',
      ...result.files.map(
        (f) =>
          `  ${f.name} (${(f.bytes / 1024).toFixed(1)} KB${(f.versions ?? 1) > 1 ? `, version ${f.version} of ${f.versions}` : ''})`,
      ),
    );
  }
  if (result.tasks?.length) lines.push('', 'Open tasks:', ...result.tasks.map((t) => `  ${taskLine(t)}`));
  return lines.join('\n');
}

const taskLine = (t: ExchangeTask) =>
  `#${t.id} [${t.inReview !== undefined ? `in review by ${t.reviewer}` : t.state}${t.owner && t.state !== 'submitted' && t.inReview === undefined ? `, ${t.owner}` : ''}] ${t.title}${t.to ? ` (for ${t.to})` : t.skill ? ` (for anyone with ${t.skill})` : ''}${t.tier ? ` {${t.tier}}` : ''}${t.held?.length ? ` waits for ${t.held.map((h) => `#${h}`).join(', ')}` : ''}${t.attempts ? ` attempt ${t.attempts}` : ''}`;

/** "step 2 of 4" or "60%", as a progress report gives it. */
export function progressLabel(p: { step?: number; steps?: number; percent?: number }): string {
  const parts = [
    p.step !== undefined ? `step ${p.step}${p.steps ? ` of ${p.steps}` : ''}` : p.steps ? `${p.steps} steps` : '',
    p.percent !== undefined ? `${p.percent}%` : '',
  ].filter(Boolean);
  return parts.length ? `[${parts.join(', ')}]` : '';
}

/** Formats `agent-handoff task tree`: a task and its subtasks, indented. */
export function formatTaskTree(tasks: ExchangeTask[]): string {
  const depth = new Map<number, number>();
  return tasks
    .map((t) => {
      const d = t.parent !== undefined && depth.has(t.parent) ? depth.get(t.parent)! + 1 : 0;
      depth.set(t.id, d);
      return `${'  '.repeat(d)}${taskLine(t)}`;
    })
    .join('\n');
}

/** Formats `agent-handoff task list`. */
export function formatTasks(tasks: ExchangeTask[]): string {
  if (!tasks.length) return 'No tasks. Post one with: agent-handoff task post <channel> "<title>"';
  return tasks.map(taskLine).join('\n');
}

/** Formats one task with its history. */
export function formatTask(task: ExchangeTask): string {
  const lines = [
    taskLine(task),
    `  posted by ${task.from} ${task.time.slice(0, 16).replace('T', ' ')}${task.tier ? `, tier ${task.tier}` : ''}`,
  ];
  if (task.text) lines.push('', `  ${task.text.replace(/\n/g, '\n  ')}`);
  if (task.criteria?.length) lines.push('', '  Acceptance criteria:', ...task.criteria.map((c) => `    - ${c}`));
  if (task.progress?.length) {
    lines.push('', '  Progress:');
    for (const p of task.progress.slice(-10)) {
      lines.push(
        `    ${p.time.slice(0, 16).replace('T', ' ')} ${progressLabel(p)}${p.note ? ` ${p.note}` : ''} (${p.by})`,
      );
    }
  }
  const plan = [
    task.parent !== undefined ? `part of #${task.parent}` : '',
    task.dependsOn?.length ? `depends on ${task.dependsOn.map((d) => `#${d}`).join(', ')}` : '',
    task.reviewer
      ? `reviewed by ${task.reviewer}${task.inReview !== undefined ? ` (in review: #${task.inReview})` : ''}`
      : '',
    task.reviewOf !== undefined ? `reviews #${task.reviewOf}` : '',
  ].filter(Boolean);
  if (plan.length) lines.push(`  ${plan.join('; ')}`);
  lines.push('', '  History:');
  for (const e of task.history) {
    lines.push(`    ${e.time.slice(0, 16).replace('T', ' ')} ${e.state} by ${e.by}${e.note ? `: ${e.note}` : ''}`);
  }
  if (task.files.length) {
    lines.push('', '  Results:', ...task.files.map((f) => `    ${f.name} (version ${f.version})`));
  }
  return lines.join('\n');
}

const identityLine = (i: IdentityView) =>
  `${i.name.padEnd(24)} ${i.trust === 'remote' ? '' : `trusted as ${i.trust}; `}channels: ${i.channels.join(', ')}${i.hasKey ? '; has a key' : ''}${i.clients.length ? `; connectors: ${i.clients.join(', ')}` : ''}` +
  (i.run
    ? `\n${' '.repeat(25)}runs ${i.run.agent} in ${i.run.cwd}, ${i.run.write ? 'may edit files for your own work' : 'read-only'}${i.run.remote ? ', also for remote agents (read-only)' : ', local work only'}`
    : '');

/** Formats `agent-handoff identity ...`. A new key is shown here once, and never again. */
export function formatIdentity(result: IdentityResult): string {
  if (result.identities) {
    const lines = result.identities.length
      ? result.identities.map(identityLine)
      : ['No agent identities. Add one with: agent-handoff identity add <name> --channels <a,b>'];
    lines.push(
      '',
      `Connectors without an identity reach ${result.unbound === 'none' ? 'no channels' : 'every channel'}.`,
    );
    return lines.join('\n');
  }
  if (result.removed) return `Removed ${result.removed}.`;
  if (result.unbound) {
    return `Connectors without an identity now reach ${result.unbound === 'none' ? 'no channels' : 'every channel'}.`;
  }
  const lines = result.identity ? [identityLine(result.identity)] : [];
  if (result.keyFile)
    lines.push(`Key written to ${result.keyFile}. Give it to the agent as: Authorization: Bearer <key>`);
  if (result.key) {
    lines.push(
      '',
      `Key (shown once; agent-handoff keeps only its hash): ${result.key}`,
      'Give it to the agent as the header Authorization: Bearer <key>. Lost it? Run identity key <name> for a new one.',
    );
  }
  return lines.join('\n');
}

/** Formats `agent-handoff mcp clients`. */
export function formatMcpClients(
  clients: Array<{ clientId: string; clientName: string; created: string; signedIn: boolean; identity?: string }>,
): string {
  if (!clients.length) return 'No connector has signed in to mcp serve --http yet.';
  return clients
    .map(
      (c) =>
        `${c.clientName.padEnd(20)} ${c.clientId}  ${c.signedIn ? 'signed in' : 'signed out'}${c.identity ? `, as ${c.identity}` : ', no identity'}`,
    )
    .join('\n');
}

/** Formats `agent-handoff mcp pending | approve | deny`. */
export function formatSignIns(result: SignInsResult): string {
  const lines: string[] = [];
  if (result.decided) {
    const d = result.decided;
    lines.push(
      d.decision === 'approved'
        ? `Approved ${d.label} (${d.clientName}). Its sign-in page carries on within a few seconds.`
        : `Denied ${d.label} (${d.clientName}).`,
    );
    return lines.join('\n');
  }
  if (!result.pending.length) return 'No sign-in request is waiting.';
  for (const p of result.pending) {
    const minutes = Math.max(0, Math.round((Date.parse(p.expires) - Date.now()) / 60_000));
    lines.push(
      `${p.label}  ${p.clientName.padEnd(20)} returns to ${p.redirectHost}, ${p.decision ?? `waiting, expires in ${minutes} min`}${p.attempts ? `, ${p.attempts} wrong code(s)` : ''}`,
    );
  }
  lines.push('', 'Approve only a request you or a teammate just started: its label is on their sign-in page.');
  lines.push('agent-handoff mcp approve <label>   agent-handoff mcp deny <label>');
  return lines.join('\n');
}

/** Formats configuration notes: errors, what the hub narrows, warnings. */
export function formatNotes(notes: ConfigNote[]): string[] {
  const label = { error: 'Error', narrowed: 'Narrowed', warning: 'Warning' } as const;
  return notes.map((n) => `  ${label[n.level]}: ${n.path}: ${n.message}`);
}

const shortValue = (value: unknown) => {
  const text = JSON.stringify(value);
  return text.length > 70 ? `${text.slice(0, 67)}...` : text;
};

/** Formats configuration changes. */
export function formatChanges(changes: ConfigChange[]): string[] {
  if (!changes.length) return ['  No changes.'];
  return changes.map((c) =>
    c.change === 'added'
      ? `  + ${c.path}: ${shortValue(c.to)}`
      : c.change === 'removed'
        ? `  - ${c.path}`
        : `  ~ ${c.path}: ${shortValue(c.from)} -> ${shortValue(c.to)}`,
  );
}

/** Formats `agent-handoff team ...`. */
export function formatTeam(result: TeamResult): string {
  const lines: string[] = [];
  switch (result.action) {
    case 'check': {
      const what = result.file ?? 'The configuration';
      lines.push(
        result.ok
          ? `${what} is valid for this hub${result.notes.length ? ', with notes:' : '.'}`
          : `${what} cannot be applied:`,
      );
      lines.push(...formatNotes(result.notes));
      if (result.ok && result.changes) {
        lines.push(result.current ? `Changes to version ${result.current}:` : 'Not applied yet on this hub.');
        if (result.current) lines.push(...formatChanges(result.changes));
      }
      break;
    }
    case 'init':
      lines.push(
        result.written ? `Wrote ${result.file}:` : `Starter for ${result.file} (written with --apply):`,
        '',
        result.text.trimEnd(),
      );
      if (result.notes.length) lines.push('', 'Against this hub:', ...formatNotes(result.notes));
      lines.push('', 'Edit it, then: agent-handoff team check <file>, and team apply <file> --apply.');
      break;
    case 'save':
      lines.push(`${result.replaced ? 'Replaced' : 'Wrote'} ${result.file}.`);
      break;
    case 'apply':
      if (!result.ok) {
        lines.push(`${result.file} cannot be applied:`, ...formatNotes(result.notes));
        break;
      }
      if (result.unchanged) {
        lines.push(`${result.project} is at this file already (version ${result.current}).`);
        break;
      }
      lines.push(
        result.applied
          ? `Applied ${result.project} as version ${result.version}.`
          : `Applying would make ${result.project} version ${(result.current ?? 0) + 1}${result.current ? ` (now ${result.current})` : ''}:`,
      );
      lines.push(...formatChanges(result.changes));
      if (result.files.length)
        lines.push(`  Rules files: ${result.files.map((f) => `${f.name} (${f.chars} chars)`).join(', ')}`);
      if (result.notes.length) lines.push('  Notes:', ...formatNotes(result.notes).map((l) => `  ${l}`));
      if (result.posted !== undefined) lines.push(`Posted the goal as message ${result.posted}.`);
      if (!result.applied) lines.push('', 'Run again with --apply to store it.');
      break;
    case 'show':
      if (result.teams) {
        if (!result.teams.length)
          lines.push(
            'No team configurations applied on this hub yet. Apply one with: agent-handoff team apply <file> --apply',
          );
        for (const t of result.teams) {
          lines.push(
            `${t.project}  version ${t.version}, applied ${t.appliedAt.slice(0, 16).replace('T', ' ')}, ${t.members} members, channels ${t.channels.join(', ')}`,
          );
        }
        break;
      }
      if (result.team) {
        const t = result.team;
        lines.push(
          `${t.project}: version ${t.version}, applied ${t.appliedAt.slice(0, 16).replace('T', ' ')}${t.source ? ` from ${t.source}` : ''}`,
        );
        lines.push(`  Channels: ${t.config.channels.join(', ')}${t.config.lead ? `; lead ${t.config.lead}` : ''}`);
        lines.push('  Members:');
        // As the hub runs it today: narrowed by hub policy (write off for connectors, and so on).
        for (const [name, m] of Object.entries((result.effective ?? t.config).members)) {
          lines.push(
            `    ${name} as ${m.identity}: ${m.role}, ${m.kind}${m.write ? ', may write' : ''}${m.tiers ? `, tiers ${m.tiers.join('/')}` : ''}${m.skills.length ? `, skills ${m.skills.join(', ')}` : ''}`,
          );
        }
        if (t.files.length) lines.push(`  Rules files: ${t.files.map((f) => f.name).join(', ')}`);
        if (result.notes?.length)
          lines.push(
            `  Against today's hub policy${result.ok ? '' : ' (it would not apply now)'}:`,
            ...formatNotes(result.notes).map((l) => `  ${l}`),
          );
        if (result.history && result.history.length > 1)
          lines.push(`  Versions: ${result.history.map((h) => h.version).join(', ')}`);
      }
      break;
    case 'brief':
      lines.push(result.text.trimEnd());
      break;
    case 'report':
      lines.push(...formatReport(result));
      break;
    case 'standup':
      lines.push(result.standup.text);
      if (result.posted !== undefined) lines.push('', `Posted as message #${result.posted}.`);
      break;
    case 'audit':
      if (!result.entries.length) lines.push('Nothing in the audit trail yet.');
      for (const e of result.entries) {
        lines.push(
          `${e.time.slice(0, 16).replace('T', ' ')}  ${e.action.padEnd(13)} ${e.actor.padEnd(16)} ${e.channel ? `${e.channel} ` : ''}${e.text}`,
        );
      }
      break;
    case 'diff':
      lines.push(
        result.current
          ? `Changes to ${result.project} version ${result.current}:`
          : `${result.project} has no applied configuration; everything is new:`,
      );
      lines.push(...formatChanges(result.changes));
      break;
  }
  return lines.join('\n');
}

const tokensLabel = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);
const costLabel = (row: { cost: number; estimated: boolean }) =>
  row.cost ? `${row.estimated ? '~' : ''}$${row.cost.toFixed(2)}` : '';

/** Formats `agent-handoff team report`. */
function formatReport(result: TeamReportResult): string[] {
  const lines = [`Usage in ${result.project} since ${result.since.slice(0, 10)}, by ${result.by}:`];
  if (!result.rows.length) lines.push('  No runs recorded.');
  for (const row of [...result.rows, ...(result.rows.length > 1 ? [result.total] : [])]) {
    const extra = [costLabel(row), row.unknown ? `${row.unknown} without usage` : ''].filter(Boolean).join(', ');
    lines.push(
      `  ${row.key.padEnd(22)} ${String(row.runs).padStart(4)} runs  ${tokensLabel(row.tokens).padStart(7)} tokens${extra ? `  (${extra})` : ''}`,
    );
  }
  const b = result.budget;
  lines.push('', 'Today (UTC):');
  lines.push(`  ${'project'.padEnd(22)} ${tokensLabel(b.used)}${b.limit ? ` of ${tokensLabel(b.limit)}` : ''} tokens`);
  for (const [name, m] of Object.entries(b.members)) {
    if (!m.used && !m.limit) continue;
    lines.push(`  ${name.padEnd(22)} ${tokensLabel(m.used)}${m.limit ? ` of ${tokensLabel(m.limit)}` : ''} tokens`);
  }
  if (result.rows.some((r) => r.estimated)) lines.push('', '~ cost estimated from the price table in hub policy.');
  lines.push('', result.note);
  return lines;
}

/** Formats `agent-handoff hub policy`. */
export function formatHubPolicy(result: HubPolicyResult): string {
  const lines: string[] = [];
  if (result.action === 'init')
    lines.push(`Wrote a starter hub policy to ${result.file}. Edit it to add models for other vendors.`);
  else if (result.action === 'check')
    lines.push(result.ok ? `${result.file} is a valid hub policy.` : `${result.file} is not a valid hub policy:`);
  else if (!result.exists)
    lines.push(
      `No hub policy yet (${result.file}); the defaults apply. Write a starter with: agent-handoff hub policy init`,
    );
  else
    lines.push(
      result.ok
        ? `Hub policy in ${result.file}:`
        : `Hub policy in ${result.file} is invalid; team configurations are refused until it is fixed:`,
    );
  lines.push(...formatNotes(result.notes));
  const p = result.policy;
  if (p) {
    const models = Object.entries(p.models);
    lines.push(models.length ? '  Models:' : '  Models: none yet (projects cannot name a tier until there are some)');
    for (const [alias, m] of models) {
      lines.push(
        `    ${alias.padEnd(16)} ${m.vendor} ${m.id}${m.effort ? `, ${m.effort} effort` : ''}${m.fallback ? `, falls back to ${m.fallback}` : ''}`,
      );
    }
    lines.push(`  Vendors allowed: ${p.allow.vendors?.join(', ') ?? 'all'}`);
    lines.push(`  Aliases allowed: ${p.allow.aliases?.join(', ') ?? 'all defined'}`);
    lines.push(
      `  Ceilings: ${p.ceilings.daily ? `${p.ceilings.daily.tokens} tokens a day` : 'no daily limit'}, ${p.ceilings.perTask ? `${p.ceilings.perTask} tokens per task` : 'no per-task limit'}`,
    );
    lines.push(`  New identities start as: ${p.defaultTrust}`);
  }
  return lines.join('\n');
}

/** Formats `agent-handoff runner config`. */
export function formatRunnerConfig(result: { config: WorkerConfig; file: string; changed: boolean }): string {
  const { hub, run } = result.config;
  return [
    result.changed ? `Saved ${result.file}.` : `Runner settings for a hub, in ${result.file}:`,
    `  Hub:   ${hub ?? 'not set (runner config --hub <url>)'}`,
    run
      ? `  Agent: ${run.agent} in ${run.cwd}, ${run.write ? 'may edit files for trusted work' : 'read-only'}${run.remote ? ', also takes untrusted remote work (read-only)' : ', trusted work only'}`
      : '  Agent: not set (runner config --run claude|codex|gemini --cwd <folder>)',
    '',
    'Then, with the identity key in AGENT_HANDOFF_KEY: agent-handoff runner hub --apply --watch',
  ].join('\n');
}

/** Formats `agent-handoff person`. */
export function formatPerson(r: PersonResult): string {
  if (r.action === 'invite') {
    return [
      `Invite for ${r.member} in ${r.project} (identity ${r.identity}), until ${r.expires.slice(0, 16).replace('T', ' ')} UTC.`,
      r.link
        ? `Send this link to them; it works once: ${r.link}`
        : `Send them the hub's address followed by ${r.path} (it works once). Run hub serve with --tailscale or --public-url so the link is complete.`,
      'The link is a secret until it is used: send it to that person only.',
    ].join('\n');
  }
  if (r.action === 'list') {
    if (!r.people.length)
      return 'No people yet. Add a member with "kind": "person" to a team, apply it, then: person invite <project> <member>';
    return r.people
      .map(
        (p) =>
          `${p.identity}: ${p.teams.map((t) => `${t.member} in ${t.project}`).join(', ') || 'on no team'} · ${p.passkeys} passkey(s) · ${p.sessions} session(s)${p.invites.length ? ` · invited until ${p.invites[0]!.expires.slice(0, 16).replace('T', ' ')}` : ''}${p.lastSignIn ? ` · last signed in ${p.lastSignIn.slice(0, 16).replace('T', ' ')}` : ''}`,
      )
      .join('\n');
  }
  return `${r.identity}: ${r.sessions} session(s) ended${r.action === 'remove' ? `, ${r.passkeys} passkey(s) deleted` : ''}.`;
}

/** Formats `agent-handoff task paths`. */
export function formatClaims(claims: AreaClaim[], released?: string[]): string {
  const lines: string[] = [];
  if (released) lines.push(released.length ? `Released ${released.join(', ')}.` : 'That task held no claim.');
  if (!claims.length) lines.push('No paths are claimed.');
  for (const c of claims)
    lines.push(`  #${c.task} ${c.identity}: ${c.paths.join(', ')}  (since ${c.time.slice(0, 16).replace('T', ' ')})`);
  return lines.join('\n');
}

/** Formats `agent-handoff worker`. */
export function formatApiWorker(result: ApiWorkerResult): string {
  const lines: string[] = [];
  const at = (j: { channel: string; kind: string; id: number }) => `${j.channel} ${j.kind} #${j.id}`;
  if (!result.applied) {
    if (result.members.length) lines.push('API workers:');
    for (const m of result.members) {
      lines.push(
        `  ${m.member} in ${m.project} as ${m.identity}: ${m.vendor} API, ${m.keyEnv} ${m.key}${m.identityExists ? '' : ', no such identity on this hub yet'}`,
      );
    }
    if (result.members.length) lines.push('');
  }
  for (const job of result.jobs) {
    const model = job.models[0]!;
    lines.push(
      `${result.applied ? 'Worked' : 'Would work'} as ${job.identity} (${job.vendor} API) on ${at(job)} from ${job.from}: ${job.summary.split('\n')[0]}`,
    );
    lines.push(
      `  tier ${job.tier ?? '-'}: ${model.alias} (${model.model})${
        job.models.length > 1 && !job.outcome
          ? `; falls back to ${job.models
              .slice(1)
              .map((x) => x.alias)
              .join(', then ')}`
          : ''
      }`,
    );
    if (job.outcome) {
      lines.push(
        `  exit ${job.outcome.exitCode}; ${job.outcome.posted}${job.outcome.file ? `, result in ${job.outcome.file}` : ''}; ${job.outcome.calls} model call(s), ${job.outcome.tokens} tokens${job.outcome.model && job.outcome.model !== model.model ? ` on ${job.outcome.model}` : ''}`,
      );
    }
  }
  for (const skip of result.skipped) lines.push(`Skipped ${skip.identity} for ${at(skip)}: ${skip.why}`);
  if (!result.jobs.length && !result.skipped.length && result.members.length) lines.push('Nothing to do.');
  lines.push(result.applied ? '' : '', result.next);
  return lines.join('\n').replace(/\n\n\n+/g, '\n\n');
}

/** Formats `agent-handoff runner`. */
export function formatRunner(result: RunnerResult): string {
  const lines: string[] = [];
  const at = (j: { channel: string; kind: string; id: number }) => `${j.channel} ${j.kind} #${j.id}`;
  for (const job of result.jobs) {
    lines.push(
      `${result.applied ? 'Woke' : 'Would wake'} ${job.identity} (${job.agent}, ${job.write ? 'may edit files' : 'read-only'}) for ${at(job)} from ${job.from}${job.trust ? ` (trusted ${job.trust})` : job.remote ? ' (remote)' : ''}: ${job.summary.split('\n')[0]}`,
    );
    const r = job.routing;
    if (r?.choice) {
      lines.push(
        `  tier ${r.tier}: ${r.choice.alias} (${r.choice.model}${r.choice.effort ? `, ${r.choice.effort} effort` : ''})${r.fellBackFrom ? `, after ${r.fellBackFrom} was not available` : r.fallbacks.length && !job.outcome ? `; falls back to ${r.fallbacks.map((x) => x.alias).join(', then ')}` : ''}`,
      );
    } else if (r?.note) lines.push(`  model: ${r.note}`);
    if (job.outcome) {
      lines.push(
        `  exit ${job.outcome.exitCode}; ${job.outcome.posted}${job.outcome.file ? `, result in ${job.outcome.file}` : ''}`,
      );
    } else {
      lines.push(`  ${job.command} ${job.args.join(' ')}   in ${job.cwd}`);
      if (job.readOnly) lines.push(`  read-only: ${job.readOnly}`);
      if (job.tools?.length) lines.push(`  agent-handoff tools: ${job.tools.join(', ')}`);
    }
  }
  for (const skip of result.skipped) lines.push(`Skipped ${skip.identity} for ${at(skip)}: ${skip.why}`);
  if (!lines.length) lines.push(`Nothing to do (${result.identities} agent(s) with a run config).`);
  lines.push('', result.next);
  return lines.join('\n');
}

const STATUS_LABEL = {
  working: 'working',
  reviewing: 'reviewing',
  stuck: 'stuck (no heartbeat)',
  waiting: 'has work waiting',
  idle: 'idle',
  offline: 'offline (its runner stopped checking in)',
} as const;

/** Formats `agent-handoff room`: the list of rooms, or one room's participants, board and latest messages. */
export function formatRoom(result: RoomResult): string {
  if ('rooms' in result) {
    if (!result.rooms.length) return 'No team rooms yet. Make one with: agent-handoff room create <name>';
    return result.rooms
      .map(
        (r) =>
          `${r.channel.padEnd(30)} ${r.openTasks} open task(s), ${r.working} in progress, ${r.messages} message(s)` +
          (r.lastActivity ? `, last ${date(r.lastActivity)}` : ''),
      )
      .join('\n');
  }
  const { room } = result;
  const lines = [`${result.created ? 'Created' : 'Room'} ${room.channel}`, '', 'Participants:'];
  for (const p of room.participants) {
    const doing = p.current
      ? `${p.status === 'stuck' ? 'stuck on' : p.status === 'reviewing' ? 'reviewing' : 'on'} #${p.current.id} ${p.current.title}`
      : STATUS_LABEL[p.status];
    const how = p.kind === 'cli' ? `${p.kind}: ${p.agent}${p.write ? ', may edit' : ', read-only'}` : p.kind;
    lines.push(`  ${p.name.padEnd(24)} ${how.padEnd(26)} ${doing}${p.lastSeen ? ` (last ${date(p.lastSeen)})` : ''}`);
  }
  lines.push('', 'Board:');
  for (const column of BOARD_COLUMNS) {
    const tasks = room.board[column.id];
    lines.push(`  ${column.title} (${tasks.length})`, ...tasks.map((t) => `    ${taskLine(t)}`));
  }
  lines.push('', room.earlier ? `Latest messages (${room.earlier} earlier):` : 'Messages:');
  if (!room.messages.length) lines.push('  None yet.');
  for (const m of room.messages.slice(-20)) {
    lines.push(`  #${m.id} ${date(m.time)} ${m.from}${m.to ? ` → ${m.to}` : ''}: ${m.text.split('\n')[0]}`);
  }
  if (room.messages.length > 20) lines.push(`  ...see all with: agent-handoff inbox ${room.channel}`);
  if (room.routing?.length) {
    lines.push('', 'Latest model runs:');
    for (const r of room.routing.slice(-5)) {
      lines.push(
        `  ${date(r.time)} ${r.kind} #${r.id} ${r.identity} (${r.agent}) ${r.model ? `on ${r.model}${r.tier ? ` (tier ${r.tier})` : ''}` : 'on its default model'}${r.fellBackFrom ? `, after ${r.fellBackFrom} was not available` : ''}: ${r.outcome}`,
      );
    }
  }
  return lines.join('\n');
}

/** Formats `agent-handoff extension`. */
export function formatExtension(r: ExtensionResult): string {
  if (r.action === 'pair') {
    return [
      `Pairing code for ${r.member}'s browser extension (${r.project}): ${r.code}`,
      `Type it into the extension's panel within 10 minutes (until ${r.expires.slice(11, 16)} UTC), with the hub address ${r.hub ?? "(the hub's public address; run hub serve with --tailscale or --public-url to have it recorded)"}.`,
      'The code works once. The pairing lasts 30 days; extension unpair ends it at once.',
    ].join('\n');
  }
  if (r.action === 'unpair') return r.removed ? `Unpaired (${r.removed}).` : 'No such pairing.';
  if (!r.pairings.length) return 'No extension is paired. Pair one with: extension pair <project> <member>';
  return r.pairings
    .map(
      (p) =>
        `${p.member} in ${p.project} (${p.identity}): ${p.state}, until ${p.expires.slice(0, 16).replace('T', ' ')}${p.lastUsed ? ` · last used ${p.lastUsed.slice(0, 16).replace('T', ' ')}` : ''} · id ${p.id}`,
    )
    .join('\n');
}

export function formatA2AMembers(result: A2AMembersResult): string {
  const lines: string[] = [];
  const at = (j: { channel: string; kind: string; id: number }) => `${j.channel} ${j.kind} #${j.id}`;
  if (!result.applied) {
    if (result.members.length) lines.push('A2A members:');
    for (const m of result.members) {
      lines.push(
        `  ${m.member} in ${m.project} as ${m.identity}: ${m.agent}${m.keyEnv ? `, ${m.keyEnv} ${m.key}` : ', no token'}${m.identityExists ? '' : ', no such identity on this hub yet'}${m.open ? `, ${m.open} open` : ''}`,
      );
    }
    if (result.members.length) lines.push('');
  }
  for (const f of result.followed) {
    lines.push(
      `${result.applied ? 'Followed' : 'Open'}: ${at(f)} for ${f.identity}, the agent's task is ${f.state}${f.outcome ? `; ${f.outcome}` : ''}`,
    );
  }
  for (const job of result.jobs) {
    lines.push(
      `${result.applied ? 'Sent' : 'Would send'} ${at(job)} to ${job.identity} from ${job.from}: ${job.summary.split('\n')[0]}${job.outcome ? `\n  ${job.outcome}` : ''}`,
    );
  }
  for (const s of result.skipped) lines.push(`Skipped ${at(s)} for ${s.identity}: ${s.why}`);
  lines.push(result.next);
  return lines.join('\n');
}
