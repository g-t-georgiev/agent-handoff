import { describe, expect, it } from 'vite-plus/test';
import { callModel, keyStatus, VendorError, type ModelRequest } from './vendors.ts';

const KEY = 'sk-test-key-0123456789';

/** A fake vendor: records the request, answers with `body` and `status`. */
function fake(body: unknown, status = 200) {
  const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    return new Response(JSON.stringify(body), { status });
  };
  return { seen, fetchFn };
}

const request: ModelRequest = {
  model: 'm',
  system: 'Be brief.',
  maxTokens: 100,
  tools: [
    {
      name: 'get_file',
      description: 'A file',
      parameters: { type: 'object', properties: { name: { type: 'string' } } },
    },
  ],
  turns: [
    { role: 'user', text: 'Summarize notes.md' },
    { role: 'assistant', text: 'Reading it.', calls: [{ id: 'c1', name: 'get_file', input: { name: 'notes.md' } }] },
    { role: 'tool', results: [{ id: 'c1', name: 'get_file', output: 'Laps: 3' }] },
  ],
};

describe('vendor APIs', () => {
  it('says whether a key is set, never what it is', () => {
    expect(keyStatus('claude', { ANTHROPIC_API_KEY: KEY })).toBe('set');
    expect(keyStatus('openai', { OPENAI_API_KEY: '  ' })).toBe('missing');
    expect(keyStatus('google', {})).toBe('missing');
  });

  it("speaks Anthropic's Messages API", async () => {
    const { seen, fetchFn } = fake({
      content: [
        { type: 'text', text: 'Need more.' },
        { type: 'tool_use', id: 't2', name: 'get_file', input: { name: 'b.md' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 },
    });
    const reply = await callModel('claude', request, KEY, fetchFn);
    expect(seen[0]!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(seen[0]!.headers['x-api-key']).toBe(KEY);
    expect(seen[0]!.body).toMatchObject({
      model: 'm',
      system: 'Be brief.',
      max_tokens: 100,
      tools: [{ name: 'get_file', input_schema: { type: 'object' } }],
      messages: [
        { role: 'user', content: 'Summarize notes.md' },
        { role: 'assistant', content: [{ type: 'text' }, { type: 'tool_use', id: 'c1', input: { name: 'notes.md' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'Laps: 3' }] },
      ],
    });
    expect(reply).toEqual({
      text: 'Need more.',
      calls: [{ id: 't2', name: 'get_file', input: { name: 'b.md' } }],
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
      stop: 'tools',
    });
  });

  it("speaks OpenAI's Chat Completions API", async () => {
    const { seen, fetchFn } = fake({
      choices: [{ message: { content: 'Three laps.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 } },
    });
    const reply = await callModel('openai', { ...request, effort: 'high' }, KEY, fetchFn);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.body).toMatchObject({
      reasoning_effort: 'high',
      max_completion_tokens: 100,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user' },
        {
          role: 'assistant',
          tool_calls: [{ id: 'c1', function: { name: 'get_file', arguments: '{"name":"notes.md"}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'Laps: 3' },
      ],
    });
    expect(reply).toEqual({
      text: 'Three laps.',
      calls: [],
      usage: { input: 60, output: 7, cacheRead: 40 },
      stop: 'done',
    });
  });

  it("speaks Google's Gemini API", async () => {
    const { seen, fetchFn } = fake({
      candidates: [
        {
          content: {
            parts: [
              { text: 'thinking', thought: true },
              { functionCall: { name: 'get_file', args: { name: 'c.md' } } },
            ],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, thoughtsTokenCount: 3 },
    });
    const reply = await callModel('google', request, KEY, fetchFn);
    expect(seen[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/m:generateContent');
    expect(seen[0]!.headers['x-goog-api-key']).toBe(KEY);
    expect(seen[0]!.body.contents[2]).toEqual({
      role: 'user',
      parts: [{ functionResponse: { name: 'get_file', response: { output: 'Laps: 3' } } }],
    });
    expect(reply).toMatchObject({ text: '', calls: [{ name: 'get_file', input: { name: 'c.md' } }], stop: 'tools' });
    expect(reply.usage).toEqual({ input: 50, output: 8, cacheRead: 0 });
  });

  it('turns refusals into errors without the key, and marks a missing model', async () => {
    const missing = fake({ error: { message: `model m not found for key ${KEY}` } }, 404);
    const error = (await callModel('claude', request, KEY, missing.fetchFn).catch((e: unknown) => e)) as VendorError;
    expect(error).toBeInstanceOf(VendorError);
    expect(error.model).toBe(true);
    expect(error.message).toContain('404');
    expect(error.message).not.toContain(KEY);
    const limited = fake({ error: { message: 'rate limited' } }, 429);
    const e2 = await callModel('openai', request, KEY, limited.fetchFn).catch((e: VendorError) => e);
    expect(e2).toMatchObject({ status: 429, model: false });
    const down = async () => {
      throw new Error('ECONNREFUSED');
    };
    await expect(callModel('google', request, KEY, down)).rejects.toThrow(/Could not reach generativelanguage/);
  });
});
