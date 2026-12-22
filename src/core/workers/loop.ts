// The API worker loop (docs/TEAM_ORCHESTRATION.md, phase 6): a brief and a piece of
// work in, model calls with only exchange tools, the answer out.
//
// The tools are agent-handoff's own for the piece of work (cli/commands/work-session.ts):
// they reach only the channel it is in, as the worker's identity.
//
// There is no shell, no repository and no web: an API worker researches, writes,
// plans, summarizes and reviews files in the exchange. What it prints last is the
// result, posted by the caller like a runner's (core/exchange/work.ts).

import type { Vendor } from '../team/schema.ts';
import { addUsage, type RunUsage } from '../team/usage.ts';
import type { ModelReply, ModelRequest, ToolCall, ToolSpec, Turn } from './vendors.ts';
import { VendorError } from './vendors.ts';

/** Model calls per piece of work, at most; then it stops and fails. */
export const MAX_MODEL_CALLS = 16;
/** Output tokens per model call. */
export const MAX_OUTPUT_TOKENS = 8000;
export interface WorkerRun {
  /** The tools for this work, and how one is run; refusals and errors come back as text. */
  tools: ToolSpec[];
  tool: (name: string, input: Record<string, unknown>) => Promise<string>;
  vendor: Vendor;
  /** The model id, then the fallbacks to try when the vendor says a model is not available. */
  models: Array<{ alias?: string; model: string; effort?: 'low' | 'medium' | 'high' }>;
  system: string;
  prompt: string;
  /** One model call, with the key already bound (vendors.ts callModel). */
  call: (request: ModelRequest) => Promise<ModelReply>;
  /** A short line for each tool call, for the board's activity. */
  onActivity?: (line: string) => void;
  maxCalls?: number;
}

export interface WorkerResult {
  exitCode: number;
  output: string;
  usage?: RunUsage;
  /** The model that answered, and how many were tried. */
  ran?: { alias?: string; model: string };
  attempts: number;
  calls: number;
}

const short = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n)}...` : s);

/** What a tool call says it does, for the activity line. */
export function workerActivity(call: ToolCall): string {
  const name = typeof call.input.name === 'string' ? call.input.name : '';
  switch (call.name) {
    case 'read_messages':
      return 'reading the channel';
    case 'list_tasks':
      return 'looking at the board';
    case 'list_files':
      return 'listing files';
    case 'get_file':
      return `reading ${short(name)}`;
    case 'put_file':
      return `writing ${short(name)}`;
    case 'update_task':
      return 'reporting progress';
    default:
      return `using ${short(call.name, 40)}`;
  }
}

/** Works on one piece of work until the model answers, a limit is hit, or the vendor refuses. */
export async function runWorker(run: WorkerRun): Promise<WorkerResult> {
  const maxCalls = run.maxCalls ?? MAX_MODEL_CALLS;
  const turns: Turn[] = [{ role: 'user', text: run.prompt }];
  let usage: RunUsage | undefined;
  let calls = 0;
  let attempts = 1;
  let index = 0;
  const ran = () => run.models[index]!;
  while (calls < maxCalls) {
    let reply: ModelReply;
    try {
      calls++;
      reply = await run.call({
        model: ran().model,
        system: run.system,
        turns,
        tools: run.tools,
        maxTokens: MAX_OUTPUT_TOKENS,
        ...(ran().effort ? { effort: ran().effort } : {}),
      });
    } catch (error) {
      // Only the first call falls back: later on, the conversation belongs to that model.
      if (error instanceof VendorError && error.model && turns.length === 1 && index + 1 < run.models.length) {
        index++;
        attempts++;
        continue;
      }
      return {
        exitCode: -1,
        output: (error as Error).message,
        ...(usage ? { usage } : {}),
        ran: ran(),
        attempts,
        calls,
      };
    }
    usage = addUsage(usage, reply.usage);
    if (reply.stop !== 'tools') {
      const limited = reply.stop === 'limit' ? '\n\n[stopped at the output limit]' : '';
      return {
        exitCode: 0,
        output: `${reply.text}${limited}`.trim(),
        ...(usage ? { usage } : {}),
        ran: ran(),
        attempts,
        calls,
      };
    }
    turns.push({ role: 'assistant', text: reply.text, calls: reply.calls });
    const results = [];
    for (const call of reply.calls) {
      run.onActivity?.(workerActivity(call));
      results.push({ id: call.id, name: call.name, output: await run.tool(call.name, call.input) });
    }
    turns.push({ role: 'tool', results });
  }
  return {
    exitCode: 1,
    output: `Stopped after ${maxCalls} model calls without an answer.`,
    ...(usage ? { usage } : {}),
    ran: ran(),
    attempts,
    calls,
  };
}
