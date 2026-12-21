import { describe, expect, it } from 'vite-plus/test';
import { EventReader, startHeartbeat, toolActivity, withEvents } from './run-activity.ts';

const event = (value: unknown) => JSON.stringify(value);

describe('run activity', () => {
  it("turns Claude Code's stream-json events into activity lines and its answer", () => {
    expect(withEvents('claude', ['-p'])).toEqual(['-p', '--output-format', 'stream-json', '--verbose']);
    expect(withEvents('codex', ['exec', '-'])).toEqual(['exec', '-']);
    const lines: string[] = [];
    const reader = new EventReader((line) => lines.push(line));
    expect(reader.output()).toBeUndefined();
    reader.line(event({ type: 'system', subtype: 'init' }));
    reader.line(
      event({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Looking at the HUD.' },
            { type: 'tool_use', name: 'Read', input: { file_path: 'src/ui/Hud.tsx' } },
            { type: 'tool_use', name: 'Edit', input: { file_path: 'src/ui/Hud.tsx' } },
            { type: 'tool_use', name: 'Bash', input: { command: 'bun run test' } },
          ],
        },
      }),
    );
    reader.line(
      event({
        type: 'result',
        subtype: 'success',
        result: 'The speed now shows in km/h.',
        usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 56, cache_creation_input_tokens: 7 },
        total_cost_usd: 0.05,
      }),
    );
    expect(lines).toEqual(['reading src/ui/Hud.tsx', 'editing src/ui/Hud.tsx', 'running bun run test']);
    expect(reader.output()).toBe('The speed now shows in km/h.');
    expect(reader.usage()).toEqual({ input: 12, output: 34, cacheRead: 56, cacheWrite: 7, cost: 0.05 });

    // Without a result event, the text it wrote; plain text stays plain.
    const partial = new EventReader(() => {});
    partial.line(event({ type: 'assistant', message: { content: [{ type: 'text', text: 'Half done.' }] } }));
    expect(partial.output()).toBe('Half done.');
    const plain = new EventReader(() => {});
    plain.line('Error: not signed in');
    expect(plain.output()).toBe('Error: not signed in');
    expect(toolActivity({ type: 'tool_use', name: 'WebSearch' })).toBe('using WebSearch');
  });

  it('beats on a timer and sends activity lines soon after they arrive', async () => {
    const beats: string[][] = [];
    const heart = startHeartbeat(async (lines) => {
      beats.push(lines);
    }, 20);
    await new Promise((r) => setTimeout(r, 70));
    heart.activity('editing a.ts');
    await heart.stop();
    expect(beats.length).toBeGreaterThanOrEqual(2);
    expect(beats.at(-1)).toEqual(['editing a.ts']); // sent on stop, not lost
    const failing = startHeartbeat(async () => {
      throw new Error('hub gone');
    }, 10);
    await new Promise((r) => setTimeout(r, 30));
    await expect(failing.stop()).resolves.toBeUndefined();
  });
});
