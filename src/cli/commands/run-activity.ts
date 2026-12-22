// What a running agent is doing, for the board (docs/TEAM_ORCHESTRATION.md, 9.4).
//
// - A heartbeat every HEARTBEAT_MS while the agent runs, so a stuck run shows.
// - Activity lines from structured output where the CLI streams events. Claude
//   Code does, with --output-format stream-json (which needs --verbose with -p):
//   each tool call becomes a line such as "editing src/ui/App.tsx", and the
//   final answer and its usage (tokens and cost) come from its result event.
//   Codex and Gemini CLI only beat, and report no usage yet.
// Lines are sent with the next beat, at most every ACTIVITY_EVERY_MS, and are
// shortened and redacted before they reach the exchange (core/exchange/pulse.ts).

import type { RunAgent } from '../../core/exchange/identities.ts';
import { HEARTBEAT_MS } from '../../core/exchange/pulse.ts';
import { cleanUsage, type RunUsage } from '../../core/team/usage.ts';
import type { RunOptions } from './handover-request.ts';

type Run = (
  command: string,
  args: string[],
  cwd: string,
  shell: boolean,
  input: string,
  options?: RunOptions,
) => Promise<{ exitCode: number; stdout: string; stderr?: string }>;

/** What a run gave back: its exit code, its answer and, where the CLI reports it, its usage. */
export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
  usage?: RunUsage;
}

/**
 * Starts an agent with event streaming where its CLI has it, sending activity lines
 * to `activity`, and gives back its answer as plain text.
 */
export async function runWithEvents(
  run: Run,
  agent: RunAgent,
  command: string,
  args: string[],
  cwd: string,
  shell: boolean,
  input: string,
  options: RunOptions,
  activity: (line: string) => void,
): Promise<RunResult> {
  if (!streamsEvents(agent)) return run(command, args, cwd, shell, input, options);
  const reader = new EventReader(activity);
  const result = await run(command, withEvents(agent, args), cwd, shell, input, {
    ...options,
    onLine: (line) => reader.line(line),
  });
  const usage = reader.usage();
  return { ...result, stdout: reader.output() ?? result.stdout, ...(usage ? { usage } : {}) };
}

/** Activity lines go out at most this often between heartbeats. */
export const ACTIVITY_EVERY_MS = 5_000;

/** The CLI's arguments with event streaming turned on, where the CLI has it. */
export function withEvents(agent: RunAgent, args: string[]): string[] {
  return agent === 'claude' ? [...args, '--output-format', 'stream-json', '--verbose'] : args;
}

/** Whether the CLI streams events the runner reads. */
export const streamsEvents = (agent: RunAgent) => agent === 'claude';

interface ToolUse {
  type: 'tool_use';
  name?: string;
  input?: Record<string, unknown>;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** One activity line for a tool call, or none for calls not worth showing. */
export function toolActivity(tool: ToolUse): string | undefined {
  const input = tool.input ?? {};
  const file = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
  switch (tool.name) {
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return file ? `editing ${file}` : 'editing a file';
    case 'Read':
      return file ? `reading ${file}` : 'reading a file';
    case 'Glob':
    case 'Grep':
      return `searching ${str(input.pattern) ?? ''}`.trim();
    case 'Bash':
      return `running ${str(input.command) ?? 'a command'}`;
    case 'TodoWrite':
      return 'updating its plan';
    case undefined:
      return undefined;
    default:
      return `using ${tool.name.replace(/^mcp__handoff-work__/, '')}`;
  }
}

/**
 * Reads Claude Code's stream-json output line by line: activity lines as tool calls
 * arrive, and the final answer at the end (its result event, or else the text it wrote).
 */
export class EventReader {
  private texts: string[] = [];
  private result: string | undefined;
  private used: RunUsage | undefined;
  private plain: string[] = [];
  private lines = 0;

  constructor(private readonly onActivity: (line: string) => void) {}

  line(raw: string): void {
    this.lines++;
    const text = raw.trim();
    if (!text) return;
    let event: {
      type?: string;
      result?: unknown;
      message?: { content?: unknown };
      usage?: Record<string, unknown>;
      total_cost_usd?: unknown;
    };
    try {
      event = JSON.parse(text) as typeof event;
    } catch {
      // Not an event: keep it, in case the CLI printed plain text after all.
      this.plain.push(raw);
      return;
    }
    if (event.type === 'result' && typeof event.result === 'string') this.result = event.result;
    if (event.type === 'result' && event.usage) {
      const u = event.usage;
      this.used = cleanUsage({
        input: u.input_tokens as number,
        output: u.output_tokens as number,
        cacheRead: u.cache_read_input_tokens as number,
        cacheWrite: u.cache_creation_input_tokens as number,
        cost: event.total_cost_usd as number,
      });
    }
    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content as Array<{ type?: string; text?: unknown }>) {
        if (block.type === 'text' && typeof block.text === 'string') this.texts.push(block.text);
        if (block.type === 'tool_use') {
          const line = toolActivity(block as ToolUse);
          if (line) this.onActivity(line);
        }
      }
    }
  }

  /** The tokens and cost its result event reported. */
  usage(): RunUsage | undefined {
    return this.used;
  }

  /** What the agent answered; undefined when it printed nothing line by line. */
  output(): string | undefined {
    if (!this.lines) return undefined;
    return this.result ?? (this.texts.length ? this.texts.join('\n\n') : this.plain.join('\n'));
  }
}

/**
 * Beats every HEARTBEAT_MS while a run lasts, sending the activity lines gathered
 * since the last beat; new lines also go out on their own, at most every
 * ACTIVITY_EVERY_MS. A failed beat never stops the run.
 */
export function startHeartbeat(
  beat: (activity: string[]) => Promise<unknown>,
  every = HEARTBEAT_MS,
): { activity: (line: string) => void; stop: () => Promise<void> } {
  let pending: string[] = [];
  let last = Date.now();
  let sending: Promise<unknown> = Promise.resolve();
  const send = () => {
    const lines = pending;
    pending = [];
    last = Date.now();
    sending = sending.then(() => beat(lines)).catch(() => {});
  };
  const timer = setInterval(send, every);
  timer.unref?.();
  let soon: ReturnType<typeof setTimeout> | undefined;
  return {
    activity(line) {
      pending.push(line);
      if (soon) return;
      const wait = Math.max(0, ACTIVITY_EVERY_MS - (Date.now() - last));
      soon = setTimeout(() => {
        soon = undefined;
        if (pending.length) send();
      }, wait);
      soon.unref?.();
    },
    async stop() {
      clearInterval(timer);
      if (soon) clearTimeout(soon);
      // Lines still waiting go out with a last beat.
      if (pending.length) send();
      await sending;
    },
  };
}
