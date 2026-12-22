import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment, type Environment } from '../env.ts';
import { eventStreamResponse } from './event-stream.ts';
import { Exchange } from './exchange.ts';
import { Identities } from './identities.ts';
import { TaskBoard } from './tasks.ts';
import { ExchangeWatcher, type ExchangeEvent } from './watch.ts';

let home: string;
let env: Environment;
let ex: Exchange;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-watch-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  ex = new Exchange(env);
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A watcher that only looks when the test calls check(). */
const manual = () => new ExchangeWatcher(env, 60_000);

describe('exchange watcher', () => {
  it('reports new rooms, messages, tasks, files and identity changes, by name only', async () => {
    await ex.ensureChannel('game');
    const watcher = manual();
    const seen: ExchangeEvent[] = [];
    const stop = watcher.subscribe((e) => seen.push(e));
    await watcher.check(); // baseline
    expect(await watcher.check()).toEqual([]);

    await ex.post('game', 'Claude', 'secret plan');
    await new TaskBoard(ex).post('game', { name: 'user' }, { title: 'Build the track' });
    await ex.put('game', 'notes.md', new TextEncoder().encode('# notes'));
    await ex.ensureChannel('docs');
    await new Identities(env).add('Codex', { channels: ['game'] });
    const events = await watcher.check();
    expect(events).toEqual([
      { type: 'rooms', added: ['docs'], removed: [] },
      { type: 'room', channel: 'game', changed: ['messages', 'tasks', 'files'] },
      { type: 'identities' },
    ]);
    expect(seen).toEqual(events);
    expect(JSON.stringify(seen)).not.toContain('secret');

    // Sign-in requests change a file the server shares with the CLI and the app.
    await fs.mkdir(path.join(env.dataDir, 'mcp-http'), { recursive: true });
    await fs.writeFile(path.join(env.dataDir, 'mcp-http', 'pending.json'), '{"pending":[]}');
    expect(await watcher.check()).toEqual([{ type: 'sign-ins' }]);

    await fs.rm(ex.channelDir('docs'), { recursive: true });
    expect(await watcher.check()).toEqual([{ type: 'rooms', added: [], removed: ['docs'] }]);
    stop();
    expect(watcher.listening).toBe(0);
  });

  it('keeps sending to the other listeners when one throws', async () => {
    const watcher = manual();
    const seen: ExchangeEvent[] = [];
    const stops = [
      watcher.subscribe(() => {
        throw new Error('broken');
      }),
      watcher.subscribe((e) => seen.push(e)),
    ];
    await watcher.check();
    await ex.ensureChannel('game');
    await watcher.check();
    expect(seen).toEqual([{ type: 'rooms', added: ['game'], removed: [] }]);
    for (const stop of stops) stop();
  });
});

describe('event stream', () => {
  async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, text: string, seen = '') {
    const decoder = new TextDecoder();
    while (!seen.includes(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value);
    }
    return seen;
  }

  it('sends ready, the selected events and keep-alives, and stops listening when it ends', async () => {
    await ex.ensureChannel('game');
    await ex.ensureChannel('docs');
    const watcher = manual();
    const abort = new AbortController();
    let closed = 0;
    const response = eventStreamResponse(watcher, {
      signal: abort.signal,
      heartbeatMs: 20,
      select: (e) => (e.type === 'room' && e.channel !== 'game' ? undefined : e),
      onClose: () => closed++,
    });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    let seen = await readUntil(reader, 'event: ready');
    expect(watcher.listening).toBe(1);
    await watcher.check(); // baseline
    await ex.post('docs', 'Claude', 'hidden');
    await ex.post('game', 'Claude', 'shown');
    await watcher.check();
    seen = await readUntil(reader, '"channel":"game"', seen);
    seen = await readUntil(reader, ': ping', seen);
    expect(seen).toContain('data: {"type":"room","channel":"game","changed":["messages"]}');
    expect(seen).not.toContain('docs');
    abort.abort();
    expect(watcher.listening).toBe(0);
    expect(closed).toBe(1);
    expect((await reader.read()).done).toBe(true);
  });

  it('ends after an event the caller asks to end on', async () => {
    const watcher = manual();
    const response = eventStreamResponse(watcher, { endOn: (e) => e.type === 'identities' });
    const reader = response.body!.getReader();
    await readUntil(reader, 'event: ready');
    await watcher.check();
    await new Identities(env).add('Codex', { channels: ['game'] });
    await watcher.check();
    const rest = await readUntil(reader, 'never');
    expect(rest).toContain('"type":"identities"');
    expect(watcher.listening).toBe(0);
  });
});
