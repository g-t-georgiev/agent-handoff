import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { FakePasskey } from '../../../tests/fake-passkey.ts';
import { personCommand, personOf, personSend, personTask } from '../../cli/commands/people.ts';
import { taskCommand } from '../../cli/commands/tasks.ts';
import { readAudit } from '../exchange/audit.ts';
import { resolveEnvironment, type Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { parseTeam } from './check.ts';
import { PeopleStore, SESSION_HOURS } from './people.ts';
import { TeamStore } from './store.ts';

let home: string;
let env: Environment;
let clock: number;
const site = { origin: 'https://hub.example.ts.net', rpId: 'hub.example.ts.net' };

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-people-'));
  env = resolveEnvironment({ homeDir: home, platform: 'linux' });
  clock = Date.now();
  const ids = new Identities(env);
  for (const name of ['Planner', 'Codex']) await ids.add(name, { channels: ['*'] });
  await new TeamStore(env).apply(
    parseTeam({
      version: 1,
      project: 'kart',
      channels: ['kart'],
      members: {
        Lead: { identity: 'Planner', role: 'coordinator' },
        Builder: { identity: 'Codex', write: true },
        Designer: { identity: 'dana', kind: 'person', mayPost: true },
        Tester: { identity: 'tom', kind: 'person' },
      },
    }).config!,
    { hash: 'h' },
  );
  await new Exchange(env).ensureChannel('other');
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const store = () => new PeopleStore(env, { now: () => clock });

async function join(member: string, key = new FakePasskey(site.rpId, site.origin)) {
  const people = store();
  const { token, identity } = await people.invite('kart', member);
  const options = await people.registrationOptions(token, { id: site.rpId, name: 'hub' });
  const joined = await people.register(token, key.create(options.challenge), site);
  return { people, token, identity, key, joined };
}

describe('people on a team', () => {
  it('invites a person once, keeps the passkey and starts a 12-hour session', async () => {
    const { people, token, identity, key, joined } = await join('Designer');
    expect(identity).toBe('dana');
    expect((await new Identities(env).list()).identities.find((i) => i.name === 'dana')).toMatchObject({
      channels: ['kart'],
      hasKey: false,
    });
    expect(await people.session(joined.session)).toMatchObject({ identity: 'dana' });
    // The invite is used up.
    await expect(people.registrationOptions(token, { id: site.rpId, name: 'hub' })).rejects.toThrow(/used, expired/);

    // Sign in again with the passkey.
    const options = await people.signInOptions(site.rpId);
    const again = await people.signIn(key.get(options.challenge), site);
    expect(again.identity).toBe('dana');
    // A challenge works once.
    await expect(people.signIn(key.get(options.challenge), site)).rejects.toThrow(/expired or was used/);

    clock += SESSION_HOURS * 3_600_000 + 1;
    expect(await people.session(again.session)).toBeUndefined();

    const stored = await fs.readFile(path.join(env.dataDir, 'people.json'), 'utf8');
    expect(stored).not.toContain(joined.session);
    expect(stored).not.toContain(token);
  });

  it('refuses agents, unknown members and expired invites; the operator ends sessions and removes passkeys', async () => {
    await expect(store().invite('kart', 'Builder')).rejects.toThrow(/only people/);
    await expect(store().invite('kart', 'Nobody')).rejects.toThrow(/no member Nobody/);
    const expired = await store().invite('kart', 'Tester', 1);
    clock += 3_600_001;
    expect(await store().inviteFor(expired.token)).toBeUndefined();

    const { people, joined, key } = await join('Designer');
    const listed = await personCommand(env, { action: 'list' });
    expect(listed).toMatchObject({
      people: [
        { identity: 'dana', passkeys: 1, sessions: 1, teams: [{ project: 'kart', member: 'Designer' }] },
        { identity: 'tom', passkeys: 0, sessions: 0 },
      ],
    });
    expect(await personCommand(env, { action: 'end', identity: 'dana' })).toMatchObject({ sessions: 1 });
    expect(await personCommand(env, { action: 'end', identity: 'tom' })).toMatchObject({ sessions: 0 });
    await expect(personCommand(env, { action: 'end', identity: 'dna' })).rejects.toThrow(/No person signs in as dna/);
    expect(await people.session(joined.session)).toBeUndefined();
    expect(await personCommand(env, { action: 'remove', identity: 'dana' })).toMatchObject({ passkeys: 1 });
    const options = await people.signInOptions(site.rpId);
    await expect(people.signIn(key.get(options.challenge), site)).rejects.toThrow(/not registered/);
    const trail = (await readAudit(env.dataDir)).map((e) => e.action);
    expect(trail).toEqual(expect.arrayContaining(['person.invite', 'person.sign-in', 'person.end']));
  });

  it('gives an invite link from the recorded hub address, the token after #', async () => {
    await fs.mkdir(path.join(env.dataDir, 'mcp-http'), { recursive: true });
    await fs.writeFile(path.join(env.dataDir, 'mcp-http', 'address.json'), '{"url":"https://hub.example.ts.net"}');
    const invite = await personCommand(env, { action: 'invite', project: 'kart', member: 'Tester' });
    expect(invite).toMatchObject({
      link: expect.stringMatching(/^https:\/\/hub\.example\.ts\.net\/team\/#invite=ahi_/),
    });
  });

  it('lets a person chat, comment and work only in their rooms, and post only with mayPost', async () => {
    const dana = await personOf(env, 'dana');
    const tom = await personOf(env, 'tom');
    expect(dana).toMatchObject({ channels: ['kart'], teams: [{ member: 'Designer', mayPost: true }] });

    // Chat: a mention addresses the agent (and wakes it); plain chat addresses nobody.
    const hello = await personSend(env, dana, { channel: 'kart', text: 'Morning all' });
    expect(hello).toMatchObject({ from: 'dana', remote: true, verified: true });
    expect(hello.to).toBeUndefined();
    const ask = await personSend(env, dana, { channel: 'kart', text: '@Builder can you check the HUD?' });
    expect(ask.to).toBe('Codex');
    await expect(personSend(env, dana, { channel: 'other', text: 'hi' })).rejects.toThrow(/not one of your teams/);

    // Tasks: posting needs mayPost; working follows the board's rules.
    const posted = await personTask(env, dana, {
      action: 'post',
      channel: 'kart',
      args: ['Draw the karts'],
      to: 'tom',
    });
    if (!('task' in posted)) throw new Error('no task');
    await expect(personTask(env, tom, { action: 'post', channel: 'kart', args: ['x'] })).rejects.toThrow(/mayPost/);
    await expect(
      personTask(env, tom, { action: 'update', channel: 'kart', args: ['1'], state: 'canceled' }),
    ).rejects.toThrow();
    await personTask(env, tom, { action: 'claim', channel: 'kart', args: ['1'] });
    await personTask(env, tom, {
      action: 'progress',
      channel: 'kart',
      args: ['1'],
      step: 1,
      steps: 2,
      note: 'Sketches',
    });

    // Comments: the thread holds them; a mention also messages that participant.
    await personTask(env, dana, {
      action: 'comment',
      channel: 'kart',
      args: ['1'],
      text: 'Rounder wheels please, @Lead fyi',
    });
    const shown = await taskCommand(env, { action: 'show', channel: 'kart', args: ['1'] });
    if (!('task' in shown)) throw new Error('no task');
    expect(shown.task.comments).toEqual([
      expect.objectContaining({ by: 'dana', text: 'Rounder wheels please, @Lead fyi', remote: true }),
    ]);
    expect(shown.task).toMatchObject({ state: 'working', owner: 'tom' });
    const messages = await new Exchange(env).read('kart');
    expect(messages.at(-1)).toMatchObject({ from: 'dana', to: 'Planner', text: expect.stringContaining('On task #1') });

    await personTask(env, tom, { action: 'done', channel: 'kart', args: ['1'], note: 'Done' });
    await expect(personTask(env, dana, { action: 'paths', channel: 'kart' })).rejects.toThrow(/cannot do that/);
  });
});
