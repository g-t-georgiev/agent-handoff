// Vendor APIs for API workers (docs/TEAM_ORCHESTRATION.md, phase 6): one call shape
// for Anthropic's Messages API, OpenAI's Chat Completions API and Google's Gemini API,
// with tool use.
//
// Keys come only from the environment at run time (API_KEY_ENV) and are passed
// to callModel by the caller; they are never stored, logged or put in an error
// message. `fetch` is passed in, so tests never reach a vendor.

import { redact } from '../redact.ts';
import type { Vendor } from '../team/schema.ts';
import type { RunUsage } from '../team/usage.ts';

/** The environment variable each vendor's key is read from. */
export const API_KEY_ENV: Record<Vendor, string> = {
  claude: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
};

/** Whether a vendor's key is set: "set" or "missing", never the value. */
export const keyStatus = (vendor: Vendor, environment: Record<string, string | undefined>) =>
  environment[API_KEY_ENV[vendor]]?.trim() ? ('set' as const) : ('missing' as const);

/** A tool the model may call: a name, what it does, and a JSON schema of its input. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** One turn of the conversation, in a vendor-neutral shape. */
export type Turn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[] }
  | { role: 'tool'; results: Array<{ id: string; name: string; output: string }> };

export interface ModelRequest {
  model: string;
  system: string;
  turns: Turn[];
  tools: ToolSpec[];
  maxTokens: number;
  effort?: 'low' | 'medium' | 'high';
}

export interface ModelReply {
  text: string;
  calls: ToolCall[];
  usage: RunUsage;
  /** done: it answered; tools: it wants tool results; limit: it ran out of output tokens. */
  stop: 'done' | 'tools' | 'limit';
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A vendor refused or failed a call; `model` is set when the model itself was not available. */
export class VendorError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly model = false,
  ) {
    super(message);
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Calls a vendor's API once. Throws VendorError on a refusal. */
export async function callModel(
  vendor: Vendor,
  request: ModelRequest,
  key: string,
  fetchFn: Fetch = fetch,
): Promise<ModelReply> {
  const call = { claude: anthropic, openai, google: gemini }[vendor];
  return call(request, key, fetchFn);
}

async function send(fetchFn: Fetch, url: string, headers: Record<string, string>, body: unknown, key: string) {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new VendorError(`Could not reach ${new URL(url).host}: ${clean((error as Error).message, key)}`, 0);
  }
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON: the status says enough.
  }
  if (!response.ok) {
    const error = json.error as { message?: string } | Array<{ error?: { message?: string } }> | undefined;
    const message = (Array.isArray(error) ? error[0]?.error?.message : error?.message) ?? text.slice(0, 300);
    const model =
      response.status === 404 || /model.*(not found|does not exist|not available|unsupported|no access)/i.test(message);
    throw new VendorError(
      `${new URL(url).host} answered ${response.status}: ${clean(message, key)}`,
      response.status,
      model,
    );
  }
  return json;
}

/** Error text from a vendor, without the key (should it ever be echoed) or other secrets. */
const clean = (message: string, key: string) =>
  redact(key ? message.split(key).join('[key]') : message).text.slice(0, 500);

// ---- Anthropic Messages API ----

async function anthropic(request: ModelRequest, key: string, fetchFn: Fetch): Promise<ModelReply> {
  const messages: unknown[] = [];
  for (const turn of request.turns) {
    if (turn.role === 'user') messages.push({ role: 'user', content: turn.text });
    else if (turn.role === 'assistant')
      messages.push({
        role: 'assistant',
        content: [
          ...(turn.text ? [{ type: 'text', text: turn.text }] : []),
          ...turn.calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
        ],
      });
    else
      messages.push({
        role: 'user',
        content: turn.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.output })),
      });
  }
  const json = await send(
    fetchFn,
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    {
      model: request.model,
      max_tokens: request.maxTokens,
      system: request.system,
      messages,
      tools: request.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    },
    key,
  );
  const content = (json.content as Array<Record<string, unknown>> | undefined) ?? [];
  const usage = (json.usage as Record<string, unknown> | undefined) ?? {};
  const calls = content
    .filter((c) => c.type === 'tool_use')
    .map((c) => ({ id: String(c.id), name: String(c.name), input: (c.input as Record<string, unknown>) ?? {} }));
  return {
    text: content
      .filter((c) => c.type === 'text')
      .map((c) => String(c.text))
      .join('\n')
      .trim(),
    calls,
    usage: {
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
      cacheWrite: num(usage.cache_creation_input_tokens),
    },
    stop: calls.length ? 'tools' : json.stop_reason === 'max_tokens' ? 'limit' : 'done',
  };
}

// ---- OpenAI Chat Completions API ----

async function openai(request: ModelRequest, key: string, fetchFn: Fetch): Promise<ModelReply> {
  const messages: unknown[] = [{ role: 'system', content: request.system }];
  for (const turn of request.turns) {
    if (turn.role === 'user') messages.push({ role: 'user', content: turn.text });
    else if (turn.role === 'assistant')
      messages.push({
        role: 'assistant',
        content: turn.text || null,
        ...(turn.calls.length
          ? {
              tool_calls: turn.calls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.input) },
              })),
            }
          : {}),
      });
    else for (const r of turn.results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.output });
  }
  const json = await send(
    fetchFn,
    'https://api.openai.com/v1/chat/completions',
    { authorization: `Bearer ${key}` },
    {
      model: request.model,
      messages,
      tools: request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      max_completion_tokens: request.maxTokens,
      ...(request.effort ? { reasoning_effort: request.effort } : {}),
    },
    key,
  );
  const choice = ((json.choices as Array<Record<string, unknown>> | undefined) ?? [])[0] ?? {};
  const message = (choice.message as Record<string, unknown> | undefined) ?? {};
  const usage = (json.usage as Record<string, unknown> | undefined) ?? {};
  const cached = num((usage.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens);
  const calls = ((message.tool_calls as Array<Record<string, unknown>> | undefined) ?? []).map((c) => {
    const fn = (c.function as Record<string, unknown> | undefined) ?? {};
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(typeof fn.arguments === 'string' ? fn.arguments : '{}') as Record<string, unknown>;
    } catch {
      // A malformed call gets an empty input; the tool answers with an error.
    }
    return { id: String(c.id), name: String(fn.name), input };
  });
  return {
    text: typeof message.content === 'string' ? message.content.trim() : '',
    calls,
    usage: {
      input: Math.max(0, num(usage.prompt_tokens) - cached),
      output: num(usage.completion_tokens),
      cacheRead: cached,
    },
    stop: calls.length ? 'tools' : choice.finish_reason === 'length' ? 'limit' : 'done',
  };
}

// ---- Google Gemini API ----

async function gemini(request: ModelRequest, key: string, fetchFn: Fetch): Promise<ModelReply> {
  const contents: unknown[] = [];
  for (const turn of request.turns) {
    if (turn.role === 'user') contents.push({ role: 'user', parts: [{ text: turn.text }] });
    else if (turn.role === 'assistant')
      contents.push({
        role: 'model',
        parts: [
          ...(turn.text ? [{ text: turn.text }] : []),
          ...turn.calls.map((c) => ({ functionCall: { name: c.name, args: c.input } })),
        ],
      });
    else
      contents.push({
        role: 'user',
        parts: turn.results.map((r) => ({ functionResponse: { name: r.name, response: { output: r.output } } })),
      });
  }
  const json = await send(
    fetchFn,
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(request.model)}:generateContent`,
    { 'x-goog-api-key': key },
    {
      systemInstruction: { parts: [{ text: request.system }] },
      contents,
      tools: [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ],
      generationConfig: { maxOutputTokens: request.maxTokens },
    },
    key,
  );
  const candidate = ((json.candidates as Array<Record<string, unknown>> | undefined) ?? [])[0] ?? {};
  const parts =
    ((candidate.content as Record<string, unknown> | undefined)?.parts as Array<Record<string, unknown>> | undefined) ??
    [];
  const usage = (json.usageMetadata as Record<string, unknown> | undefined) ?? {};
  const cached = num(usage.cachedContentTokenCount);
  // Gemini's calls carry no id; one is made up so results can be matched.
  const calls = parts
    .filter((p) => p.functionCall)
    .map((p, i) => {
      const fc = p.functionCall as Record<string, unknown>;
      return {
        id: `${String(fc.name)}-${i}`,
        name: String(fc.name),
        input: (fc.args as Record<string, unknown>) ?? {},
      };
    });
  return {
    text: parts
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => String(p.text))
      .join('')
      .trim(),
    calls,
    usage: {
      input: Math.max(0, num(usage.promptTokenCount) - cached),
      output: num(usage.candidatesTokenCount) + num(usage.thoughtsTokenCount),
      cacheRead: cached,
    },
    stop: calls.length ? 'tools' : candidate.finishReason === 'MAX_TOKENS' ? 'limit' : 'done',
  };
}
