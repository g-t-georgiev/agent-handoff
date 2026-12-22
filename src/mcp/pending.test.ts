import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { APPROVAL_ATTEMPTS, APPROVAL_TTL_MS, MAX_PENDING, PendingError, PendingSignIns } from './pending.ts';

let dir: string;
let clock: number;
let store: PendingSignIns;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-pending-'));
  clock = 1_800_000_000_000;
  store = new PendingSignIns(path.join(dir, 'pending.json'), () => clock);
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const fields = (name = 'Claude') => ({
  client: {
    client_id: `ah-${name}`,
    client_name: name,
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    token_endpoint_auth_method: 'none' as const,
    created_at: 0,
  },
  redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
  code_challenge: 'x'.repeat(43),
  scope: 'mcp',
  resource: 'http://127.0.0.1:8765/mcp',
});

describe('pending sign-ins', () => {
  it('keeps requests in a file without their codes, each with its own label', async () => {
    const a = (await store.open(fields('Claude')))!;
    const b = (await store.open(fields('ChatGPT')))!;
    expect(a.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(a.record.label).toMatch(/^[A-Z2-9]{4}$/);
    expect(a.record.label).not.toBe(b.record.label);
    const file = await fs.readFile(store.file, 'utf8');
    expect(file).not.toContain(a.code);
    expect(file).not.toContain(a.code.replace('-', ''));
    expect((await store.list()).map((p) => p.client.client_name)).toEqual(['Claude', 'ChatGPT']);
    // Another process (the CLI, the app) sees the same requests.
    expect(await new PendingSignIns(store.file, () => clock).get(a.record.id)).toMatchObject({ label: a.record.label });
  });

  it('accepts the right code in any case or spacing, and cancels after five wrong ones', async () => {
    const { record, code } = (await store.open(fields()))!;
    expect(await store.checkCode(record.id, code.toLowerCase().replace('-', ' '))).toMatchObject({ ok: true });
    const other = (await store.open(fields('ChatGPT')))!;
    for (let i = 1; i < APPROVAL_ATTEMPTS; i++) {
      expect(await store.checkCode(other.record.id, 'AAAA-AAAA')).toMatchObject({
        ok: false,
        left: APPROVAL_ATTEMPTS - i,
      });
    }
    expect(await store.checkCode(other.record.id, 'AAAA-AAAA')).toMatchObject({ ok: false, left: 0 });
    expect(await store.get(other.record.id)).toBeUndefined();
    // Even the right code is too late now.
    expect(await store.checkCode(other.record.id, other.code)).toMatchObject({ ok: false, left: 0 });
  });

  it('decides by label or id, once, and refuses unknown or expired requests', async () => {
    const { record } = (await store.open(fields()))!;
    const decided = await store.decide(` ${record.label.toLowerCase()} `, 'approved', 'cli');
    expect(decided).toMatchObject({ decision: 'approved', decided_by: 'cli' });
    await expect(store.decide(record.id, 'denied', 'app')).rejects.toMatchObject({ kind: 'decided' });
    await expect(store.decide('ZZZZ', 'approved', 'cli')).rejects.toBeInstanceOf(PendingError);

    const late = (await store.open(fields('ChatGPT')))!;
    clock += APPROVAL_TTL_MS + 1;
    expect(await store.list()).toEqual([]);
    await expect(store.decide(late.record.label, 'approved', 'cli')).rejects.toMatchObject({ kind: 'not-found' });
  });

  it('hands a request to one finisher only, and limits open requests', async () => {
    const { record } = (await store.open(fields()))!;
    const [first, second] = await Promise.all([store.take(record.id), store.take(record.id)]);
    expect([first?.id, second?.id].filter(Boolean)).toEqual([record.id]);
    for (let i = 0; i < MAX_PENDING; i++) expect(await store.open(fields(`c${i}`))).toBeDefined();
    expect(await store.open(fields('one-too-many'))).toBeUndefined();
    await store.clear();
    expect(await store.list()).toEqual([]);
  });
});
