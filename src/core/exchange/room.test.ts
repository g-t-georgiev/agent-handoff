import { describe, expect, it } from 'vite-plus/test';
import type { ExchangeMessage } from './exchange.ts';
import type { IdentityView } from './identities.ts';
import { boardOf, buildRoom, summarizeRoom } from './room.ts';
import type { ExchangeTask } from './tasks.ts';

const at = (minute: number) => `2026-12-21T10:${String(minute).padStart(2, '0')}:00.000Z`;

const task = (id: number, over: Partial<ExchangeTask>): ExchangeTask => ({
  id,
  title: `Task ${id}`,
  from: 'user',
  state: 'submitted',
  time: at(0),
  updated: at(id),
  files: [],
  history: [{ state: 'submitted', by: 'user', time: at(0) }],
  ...over,
});

const message = (id: number, from: string, over: Partial<ExchangeMessage> = {}): ExchangeMessage => ({
  id,
  time: at(id),
  from,
  text: `message ${id}`,
  ...over,
});

const identity = (name: string, over: Partial<IdentityView> = {}): IdentityView => ({
  name,
  channels: ['racing-game'],
  hasKey: false,
  clients: [],
  trust: 'remote',
  created: at(0),
  ...over,
});

describe('team room', () => {
  it('sorts tasks into board columns, newest change first', () => {
    const board = boardOf([
      task(1, { state: 'submitted' }),
      task(2, { state: 'working', owner: 'Codex' }),
      task(3, { state: 'submitted' }),
      task(4, { state: 'input-required' }),
      task(5, { state: 'completed' }),
      task(6, { state: 'canceled' }),
      task(7, { state: 'failed' }),
    ]);
    expect(Object.keys(board)).toEqual(['backlog', 'progress', 'input', 'review', 'done', 'closed']);
    expect(board.backlog.map((t) => t.id)).toEqual([3, 1]);
    expect(board.progress.map((t) => t.id)).toEqual([2]);
    expect(board.input.map((t) => t.id)).toEqual([4]);
    expect(board.done.map((t) => t.id)).toEqual([5]);
    expect(board.closed.map((t) => t.id)).toEqual([7, 6]);
  });

  it('lists identities that reach the channel and everyone who posted, with what each does', () => {
    const room = buildRoom({
      channel: 'racing-game',
      identities: [
        identity('Codex', { run: { agent: 'codex', cwd: '/repo', write: true, remote: false } }),
        identity('claude.ai', { clients: ['client-1'] }),
        identity('Gemini', { hasKey: true, channels: ['*'] }),
        identity('Elsewhere', { channels: ['other'] }),
      ],
      messages: [
        message(1, 'user', { to: 'Codex' }),
        message(2, 'claude.ai', { remote: true }),
        message(3, 'Stranger (unverified)', { remote: true }),
        message(4, 'user', { to: 'Gemini', ackedBy: ['Gemini'] }),
      ],
      tasks: [
        task(1, {
          state: 'working',
          owner: 'Codex',
          to: 'Codex',
          history: [
            { state: 'submitted', by: 'user', time: at(0) },
            { state: 'working', by: 'Codex', time: at(30) },
          ],
        }),
        task(2, { state: 'submitted', to: 'Gemini' }),
        task(3, { state: 'completed', owner: 'claude.ai' }),
      ],
      files: [],
    });
    const byName = Object.fromEntries(room.participants.map((p) => [p.name, p]));
    expect(room.participants.map((p) => p.name)).toEqual([
      'user',
      'claude.ai',
      'Codex',
      'Gemini',
      'Stranger (unverified)',
    ]);
    expect(byName.Elsewhere).toBeUndefined();
    expect(byName.Codex).toMatchObject({
      kind: 'cli',
      agent: 'codex',
      write: true,
      status: 'working',
      current: { id: 1, title: 'Task 1' },
      openTasks: 1,
      unread: 1,
      lastSeen: at(30),
    });
    expect(byName.Gemini).toMatchObject({ kind: 'key', status: 'waiting', openTasks: 1, unread: 0 });
    expect(byName['claude.ai']).toMatchObject({ kind: 'connector', remote: true, status: 'idle', messages: 1 });
    expect(byName['Stranger (unverified)']).toMatchObject({ kind: 'unverified', identity: false });
    expect(byName.user).toMatchObject({ kind: 'you', messages: 2 });
  });

  it('keeps only the latest messages and counts the rest', () => {
    const messages = Array.from({ length: 5 }, (_, i) => message(i + 1, 'user'));
    const room = buildRoom({ channel: 'c', identities: [], messages, tasks: [], files: [], keep: 2 });
    expect(room.messages.map((m) => m.id)).toEqual([4, 5]);
    expect(room.earlier).toBe(3);
  });

  it('sums up a room by its open work and latest activity', () => {
    const summary = summarizeRoom({ channel: 'c', messages: 2, files: 0 }, message(2, 'user'), [
      task(1, { state: 'working', updated: at(50) }),
      task(2, { state: 'completed' }),
      task(3, { state: 'submitted' }),
    ]);
    expect(summary).toEqual({ channel: 'c', messages: 2, files: 0, openTasks: 2, working: 1, lastActivity: at(50) });
  });
});
