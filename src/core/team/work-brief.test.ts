import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { briefCommand } from '../../cli/commands/brief.ts';
import { readAudit, setNotifyOptions } from '../exchange/audit.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { TaskBoard } from '../exchange/tasks.ts';
import { checkTeam, parseTeam } from './check.ts';
import { loadPolicy, TeamStore } from './store.ts';
import { buildWorkBrief, noticeWaitingChats, waitingForChats } from './work-brief.ts';

let home: string;
let env: Environment;
let sent: Array<{ url: string; body: string }>;

const team = {
  version: 1,
  project: 'kart',
  channels: ['kart'],
  tiers: { standard: { claude: 'sonnet', openai: 'gpt' }, heavy: { claude: 'opus' } },
  members: {
    Lead: { identity: 'Planner', role: 'coordinator' },
    Master: { identity: 'claude-ai', kind: 'connector', vendor: 'claude', notify: ['phone'], skills: ['writing'] },
    Chat: { identity: 'chatgpt', kind: 'connector' },
  },
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-work-brief-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  await fs.mkdir(env.dataDir, { recursive: true });
  await fs.writeFile(
    path.join(env.dataDir, 'hub.json'),
    JSON.stringify({
      version: 1,
      models: {
        sonnet: { vendor: 'claude', id: 'claude-sonnet-5-5' },
        opus: { vendor: 'claude', id: 'claude-opus-5-5', effort: 'high' },
        gpt: { vendor: 'openai', id: 'gpt-6' },
      },
      notify: [
        { name: 'phone', url: 'https://ntfy.example/master', format: 'ntfy' },
        { name: 'team', url: 'https://hooks.example/team', events: ['brief'] },
      ],
    }),
  );
  sent = [];
  setNotifyOptions({
    fetch: async (url, init) => {
      sent.push({ url: String(url), body: init.body as string });
      return new Response('', { status: 200 });
    },
  });
  const ids = new Identities(env);
  for (const name of ['Planner', 'claude-ai', 'chatgpt']) await ids.add(name, { channels: ['*'] });
  await new TeamStore(env).apply(parseTeam(team).config!, { hash: 'h' });
});
afterEach(async () => {
  setNotifyOptions({});
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const post = (input: Parameters<TaskBoard['post']>[2]) =>
  new TaskBoard(new Exchange(env)).post('kart', { name: 'Planner' }, { project: 'kart', ...input });

describe('briefs for web chats', () => {
  it('writes the charter, the task and how to return it, redacted, with the model to pick', async () => {
    const ex = new Exchange(env);
    await ex.put('kart', 'notes.md', Buffer.from('# Notes'));
    await post({
      title: 'Write the season plan',
      to: 'claude-ai',
      tier: 'heavy',
      text: 'Use the notes. Key for the sheet: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
      criteria: ['Six races', 'One page'],
    });
    await new TaskBoard(ex).comment('kart', { name: 'dana' }, 1, 'Keep it short');
    const { brief, waiting } = await buildWorkBrief(env, { project: 'kart', member: 'Master' });
    expect(waiting.map((w) => w.task.id)).toEqual([1]);
    expect(brief!.models).toEqual([{ vendor: 'claude', alias: 'opus', model: 'claude-opus-5-5', effort: 'high' }]);
    const text = brief!.text;
    expect(text).toContain('# Brief: Master on kart');
    expect(text).toContain('# Your task: #1 Write the season plan');
    expect(text).toContain('## Done when\n- Six races\n- One page');
    expect(text).toContain('- dana (');
    expect(text).toContain('notes.md (version 1');
    expect(text).toContain('claim_task (channel kart, id 1)');
    expect(text).toContain('Without the connector');
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');

    const result = await briefCommand(env, { project: 'kart', member: 'Master' });
    if (result.action !== 'brief') throw new Error('no brief');
    expect(result.notes[0]).toBe('Pick claude-opus-5-5 (high effort) on claude in the chat (tier heavy).');
    expect(result.notes[1]).toContain('agent-handoff task done kart 1 --result <file name>');
  });

  it('advises every vendor when the chat has none, and finds offered and review work, not held work', async () => {
    await post({ title: 'Blurb', to: 'chatgpt', tier: 'standard' });
    await post({ title: 'Later', to: 'chatgpt', dependsOn: [1] });
    await post({ title: 'Copy for the menu', skill: 'writing' });
    const chat = await buildWorkBrief(env, { project: 'kart', member: 'Chat' });
    expect(chat.waiting.map((w) => w.task.id)).toEqual([1]);
    expect(chat.brief!.models.map((m) => m.model)).toEqual(['claude-sonnet-5-5', 'gpt-6']);
    expect((await waitingForChats(env)).map((w) => [w.member, w.task.id])).toEqual([
      ['Master', 3],
      ['Chat', 1],
    ]);
    const nothing = await briefCommand(env, { project: 'kart', member: 'Lead' });
    if (nothing.action !== 'brief') throw new Error('no brief');
    expect(nothing.brief).toBeUndefined();
    expect(nothing.notes).toEqual(['Nothing waits for Lead now; this is its charter alone.']);
  });

  it('tells the chat’s own targets once a day, with the title and model, never the text', async () => {
    await post({ title: 'Write the season plan', to: 'claude-ai', tier: 'heavy', text: 'secret plans' });
    await post({ title: 'Blurb', to: 'chatgpt' });
    const told = await noticeWaitingChats(env);
    expect(told.map((w) => w.member)).toEqual(['Master', 'Chat']);
    // Master names its own target; Chat goes to every target taking "brief".
    expect(sent.map((s) => s.url)).toEqual([
      'https://ntfy.example/master',
      'https://ntfy.example/master',
      'https://hooks.example/team',
    ]);
    expect(sent[0]!.body).toBe(
      'agent-handoff · kart: Master\'s chat has work: task #1 "Write the season plan", on claude-opus-5-5. Brief: agent-handoff brief kart Master --task 1, or Copy brief on the task in the app.',
    );
    expect(sent.some((s) => s.body.includes('secret plans'))).toBe(false);
    expect(await noticeWaitingChats(env)).toEqual([]);
    expect((await readAudit(env.dataDir, { actions: ['notify'] })).map((e) => e.text)).toContain(
      'brief for Master: phone ok (200)',
    );
  });

  it('warns about notify targets hub policy does not have', async () => {
    const config = parseTeam({
      ...team,
      members: { ...team.members, Master: { ...team.members.Master, notify: ['pager'] } },
    }).config!;
    const notes = checkTeam(config, await loadPolicy(env)).notes;
    expect(notes).toContainEqual(expect.objectContaining({ path: 'members.Master.notify', level: 'warning' }));
  });
});

describe('the person who runs a web chat', () => {
  const withRunner = (runBy: string, kind = 'person') =>
    parseTeam({
      ...team,
      members: {
        ...team.members,
        Dana: { identity: 'dana', kind },
        Master: { ...team.members.Master, runBy },
      },
    }).config!;

  it('links the brief notice to the task on their team page, when the hub has an address', async () => {
    await new TeamStore(env).apply(withRunner('Dana'), { hash: 'h2' });
    await fs.mkdir(path.join(env.dataDir, 'mcp-http'), { recursive: true });
    await fs.writeFile(
      path.join(env.dataDir, 'mcp-http', 'address.json'),
      JSON.stringify({ url: 'https://hub.example.ts.net/' }),
    );
    await post({ title: 'Write the season plan', to: 'claude-ai', tier: 'heavy' });
    await noticeWaitingChats(env);
    expect(sent[0]!.body).toContain('Copy its brief: https://hub.example.ts.net/team/#task=kart/1');
  });

  it('must be a person on the same team', async () => {
    const policy = await loadPolicy(env);
    expect(checkTeam(withRunner('Dana'), policy).notes.filter((n) => n.path.endsWith('runBy'))).toEqual([]);
    expect(checkTeam(withRunner('Nobody'), policy).notes).toContainEqual(
      expect.objectContaining({ path: 'members.Master.runBy', level: 'error' }),
    );
    expect(checkTeam(withRunner('Lead'), policy).notes).toContainEqual(
      expect.objectContaining({
        path: 'members.Master.runBy',
        level: 'error',
        message: expect.stringContaining('names a person'),
      }),
    );
  });
});
