// The API worker loop (docs/TEAM_ORCHESTRATION.md, phase 6): a brief and a piece of
// work in, model calls with only exchange tools, the answer out.
//
// The tools reach only the channel the work is in, as the worker's identity:
//
//   read_messages     the channel's latest messages
//   list_tasks        the channel's tasks
//   list_files        the channel's files
//   get_file          a file's text
//   put_file          write a file (a new version)
//   report_progress   steps of the task being worked on
//
// There is no shell, no repository and no web: an API worker researches, writes,
// plans, summarizes and reviews files in the exchange. What it prints last is the
// result, posted by the caller like a runner's (core/exchange/work.ts).

import type { Exchange } from '../exchange/exchange.ts';
import { TaskBoard, type ExchangeTask } from '../exchange/tasks.ts';
import { redact } from '../redact.ts';
import type { Vendor } from '../team/schema.ts';
import { addUsage, type RunUsage } from '../team/usage.ts';
import type { ModelReply, ModelRequest, ToolCall, ToolSpec, Turn } from './vendors.ts';
import { VendorError } from './vendors.ts';

/** Model calls per piece of work, at most; then it stops and fails. */
export const MAX_MODEL_CALLS = 16;
/** Output tokens per model call. */
export const MAX_OUTPUT_TOKENS = 8000;
/** Characters of a file or tool answer a model gets, at most. */
const TOOL_CHARS = 60_000;

export const WORKER_TOOLS: ToolSpec[] = [
  {
    name: 'read_messages',
    description: "The channel's latest messages (who, to whom, when, text), oldest first.",
    parameters: { type: 'object', properties: { limit: { type: 'number', description: 'How many, 1 to 100 (20)' } } },
  },
  {
    name: 'list_tasks',
    description: "The channel's tasks: id, title, state, who it is for and who works on it.",
    parameters: {
      type: 'object',
      properties: { state: { type: 'string', description: 'Only this state (submitted, working, completed, ...)' } },
    },
  },
  {
    name: 'list_files',
    description: "The channel's files: name, bytes and version.",
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_file',
    description: "A file's text (latest version).",
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'put_file',
    description: 'Write a text file in the channel; an existing name gets a new version.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' }, text: { type: 'string' } },
      required: ['name', 'text'],
    },
  },
  {
    name: 'report_progress',
    description:
      'Report where the task stands: the plan as a number of steps when you start, then each step as it is done.',
    parameters: {
      type: 'object',
      properties: {
        step: { type: 'number' },
        steps: { type: 'number' },
        note: { type: 'string', description: 'One line' },
      },
    },
  },
];

export interface WorkerRun {
  exchange: Exchange;
  identity: string;
  channel: string;
  /** The task being worked on, if the work is a task. */
  task?: ExchangeTask;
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
    case 'report_progress':
      return 'reporting progress';
    default:
      return `using ${short(call.name, 40)}`;
  }
}

/** Runs one tool call against the exchange; errors come back as text for the model. */
export async function runTool(run: WorkerRun, call: ToolCall): Promise<string> {
  const { exchange, channel, identity } = run;
  const board = new TaskBoard(exchange);
  const input = call.input;
  const text = (value: unknown) => {
    const out = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
    return out.length > TOOL_CHARS ? `${out.slice(0, TOOL_CHARS)}\n[cut at ${TOOL_CHARS} characters]` : out;
  };
  try {
    switch (call.name) {
      case 'read_messages': {
        const limit = Math.min(100, Math.max(1, Math.round(Number(input.limit) || 20)));
        const all = await exchange.read(channel, 0, 1_000_000);
        return text(all.slice(-limit).map((m) => ({ id: m.id, from: m.from, to: m.to, time: m.time, text: m.text })));
      }
      case 'list_tasks': {
        const tasks = await board.list(channel, typeof input.state === 'string' ? { state: input.state as never } : {});
        return text(
          tasks.map((t) => ({ id: t.id, title: t.title, state: t.state, to: t.to, owner: t.owner, files: t.files })),
        );
      }
      case 'list_files':
        return text((await exchange.files(channel)).map((f) => ({ name: f.name, bytes: f.bytes, version: f.version })));
      case 'get_file': {
        if (typeof input.name !== 'string') return 'Error: name is required.';
        const got = await exchange.get(channel, input.name);
        return got.text === undefined ? `${input.name} is not a text file.` : text(got.text);
      }
      case 'put_file': {
        if (typeof input.name !== 'string' || typeof input.text !== 'string')
          return 'Error: name and text are required.';
        // What a worker writes goes through the redactor, like everything it posts.
        const file = await exchange.put(channel, input.name, new TextEncoder().encode(redact(input.text).text));
        return `Saved ${file.name}, version ${file.version}.`;
      }
      case 'report_progress': {
        if (!run.task) return 'Error: this work is a message, not a task.';
        const progress = {
          ...(typeof input.step === 'number' ? { step: Math.round(input.step) } : {}),
          ...(typeof input.steps === 'number' ? { steps: Math.round(input.steps) } : {}),
          ...(typeof input.note === 'string' ? { note: input.note } : {}),
        };
        await board.progress(channel, { name: identity }, run.task.id, progress);
        return 'Noted.';
      }
      default:
        return `Error: there is no tool ${call.name}.`;
    }
  } catch (error) {
    return `Error: ${(error as Error).message}`;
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
        tools: WORKER_TOOLS,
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
      results.push({ id: call.id, name: call.name, output: await runTool(run, call) });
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
