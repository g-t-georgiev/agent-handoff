import { afterEach, describe, expect, it } from 'vite-plus/test';
import { MOCK_KEY, mockTasks, startMeshyMock } from '../../../tests/meshy-mock.ts';
import { checkBaseUrl, createMeshyClient, MeshyError, summarizeTask } from './client.ts';

let mock: Awaited<ReturnType<typeof startMeshyMock>> | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

const noSleep = async () => {};

describe('createMeshyClient', () => {
  it('needs a key and an https API root', () => {
    expect(() => createMeshyClient({ apiKey: ' ' })).toThrow(/MESHY_API_KEY/);
    expect(() => checkBaseUrl('http://api.meshy.ai')).toThrow(/https/);
    expect(checkBaseUrl('http://127.0.0.1:9999/x')).toBe('http://127.0.0.1:9999');
  });

  it('reads the balance with a bearer key', async () => {
    mock = await startMeshyMock({ balance: 42 });
    const client = createMeshyClient({ apiKey: MOCK_KEY, baseUrl: mock.url });
    expect(await client.balance()).toBe(42);
    expect(mock.requests[0]).toEqual({ path: '/openapi/v2/balance', auth: `Bearer ${MOCK_KEY}` });
  });

  it('pages through tasks newest first, with type, since and limit', async () => {
    mock = await startMeshyMock({ tasks: mockTasks(250) });
    const client = createMeshyClient({ apiKey: MOCK_KEY, baseUrl: mock.url });
    expect(await client.listTasks()).toHaveLength(250);
    expect(mock.requests.map((r) => r.path)).toEqual([
      '/openapi/v2/tasks?page_num=1&page_size=100&sort_by=-created_at',
      '/openapi/v2/tasks?page_num=2&page_size=100&sort_by=-created_at',
      '/openapi/v2/tasks?page_num=3&page_size=100&sort_by=-created_at',
    ]);
    expect(await client.listTasks({ limit: 5 })).toHaveLength(5);
    const since = new Date(Date.UTC(2026, 11, 18, 12) - 10 * 60 * 60 * 1000);
    expect(await client.listTasks({ since })).toHaveLength(11);
    const remesh = await client.listTasks({ type: 'image-to-3d' });
    expect(remesh.every((t) => t.type === 'image-to-3d')).toBe(true);
    expect(mock.requests.at(-1)?.path).toContain('type=image-to-3d');
  });

  it('waits and retries after a 429', async () => {
    mock = await startMeshyMock({ rateLimitFirst: 2 });
    const waits: number[] = [];
    const client = createMeshyClient({
      apiKey: MOCK_KEY,
      baseUrl: mock.url,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(await client.balance()).toBe(1234);
    expect(waits).toEqual([1000, 1000]);
  });

  it('explains a refused key without echoing it', async () => {
    mock = await startMeshyMock();
    const client = createMeshyClient({ apiKey: 'msy_wrong_secret', baseUrl: mock.url, sleep: noSleep });
    const error = await client.balance().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeshyError);
    expect((error as MeshyError).status).toBe(401);
    expect((error as Error).message).toMatch(/refused the API key/);
    expect((error as Error).message).not.toContain('msy_wrong_secret');
  });

  it('rejects task ids that could change the path', async () => {
    const client = createMeshyClient({ apiKey: MOCK_KEY, baseUrl: 'http://127.0.0.1:1' });
    await expect(client.getTask('../balance')).rejects.toThrow(/Not a Meshy task id/);
  });
});

describe('summarizeTask', () => {
  it('turns Unix-millisecond times into ISO and lists formats', () => {
    expect(summarizeTask(mockTasks(1)[0]!)).toEqual({
      id: 'task-000',
      type: 'text-to-3d',
      status: 'SUCCEEDED',
      prompt: 'race car 0',
      model: 'latest',
      createdAt: '2026-12-18T12:00:00.000Z',
      finishedAt: '2026-12-18T12:01:00.000Z',
      expiresAt: '2026-12-21T12:00:00.000Z',
      credits: 30,
      formats: ['fbx', 'glb', 'obj'],
      thumbnailUrl: 'https://assets.example/task-0.png',
    });
    expect(summarizeTask({ id: 'bare' })).toEqual({ id: 'bare', formats: [] });
  });
});
