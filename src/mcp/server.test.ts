import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { resolveEnvironment } from '../core/env.ts';
import { createHandoffMcpServer } from './server.ts';

const env = resolveEnvironment({ homeDir: path.resolve('tests/fixtures/home'), platform: 'win32' });
let client: Client;
let outDir: string;

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
const call = async (name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolResult;
const callJson = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
  const result = await call(name, args);
  expect(result.isError).toBeFalsy();
  return JSON.parse(result.content[0]!.text) as T;
};

beforeAll(async () => {
  outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-handoff-mcp-server-'));
  const server = createHandoffMcpServer(env, '0.0.0-test', outDir);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
});

afterAll(async () => {
  await client.close();
  await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('agent-handoff MCP server', () => {
  it('offers the handover tools and prompt', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'ack_message',
      'claim_paths',
      'claim_task',
      'comment_task',
      'export_handover',
      'get_brief',
      'get_file',
      'get_handover_prompt',
      'get_standup',
      'get_team',
      'get_usage',
      'list_agents',
      'list_channels',
      'list_file_versions',
      'list_files',
      'list_projects',
      'list_tasks',
      'post_message',
      'post_task',
      'propose_team_change',
      'put_file',
      'read_handover',
      'read_messages',
      'read_session',
      'release_paths',
      'request_handover',
      'review_task',
      'update_task',
      'write_handover',
    ]);
    const prompt = await client.getPrompt({ name: 'handover', arguments: { dir: '/tmp/x' } });
    expect(JSON.stringify(prompt.messages)).toContain('write_handover');
  });

  it('asks a local agent which member it works as before giving a brief', async () => {
    const unnamed = await call('get_brief', {});
    expect(unnamed.isError).toBe(true);
    const named = await call('get_brief', { member: 'Codex' });
    expect(named.content[0]!.text).toBe('Codex is not a member of any team on this hub.');
  });

  it('lists projects across agents with redacted titles', async () => {
    const projects = await callJson<Array<{ name: string; agents: string[]; sessions: Array<{ title: string }> }>>(
      'list_projects',
      { query: 'racing' },
    );
    expect(projects).toHaveLength(1);
    expect(projects[0]!.agents.sort()).toEqual(['claude-code', 'codex', 'gemini-cli']);
    expect(JSON.stringify(projects)).not.toContain('sk-ant-');
  });

  it('reads a session as redacted Markdown and reports unknown ids as errors', async () => {
    const session = await call('read_session', { id: 'claude-code:2c8f3da1-1b2e-4a4f-8b62-3a9a7c2d1e02' });
    expect(session.content[0]!.text).toContain('[REDACTED:ANTHROPIC_KEY]');
    expect(session.content[0]!.text).not.toContain('sk-ant-');
    expect((await call('read_session', { id: 'claude-code:missing' })).isError).toBe(true);
  });

  it('exports a bundle, then reads and fills in its handover', async () => {
    const [bundle] = await callJson<Array<{ dir: string }>>('export_handover', {
      projectKey: '/home/dev/tools/telemetry',
      outDir: 'out',
    });
    expect(bundle!.dir).toBe(path.join(outDir, 'out', 'telemetry'));
    const before = await callJson<{ toFill: number; isTemplate: boolean }>('read_handover', { dir: bundle!.dir });
    expect(before.isTemplate).toBe(true);

    const first = await callJson<{ backup?: string; toFill: number }>('write_handover', {
      dir: bundle!.dir,
      file: 'GLOBAL_DECISIONS.md',
      markdown: '# Global decisions\n\nToken: sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE0123',
    });
    expect(first.backup).toBeUndefined();
    expect(first.toFill).toBe(before.toFill - 1);
    const read = await callJson<{ handover: string; toFill: number }>('read_handover', { dir: bundle!.dir });
    expect(read.toFill).toBe(before.toFill - 1);
    expect(read.handover).toContain('[REDACTED:ANTHROPIC_KEY]');

    const second = await callJson<{ backup?: string }>('write_handover', {
      dir: bundle!.dir,
      file: 'GLOBAL_DECISIONS.md',
      markdown: '# v2',
    });
    expect(await fs.readFile(second.backup!, 'utf8')).toContain('# Global decisions');
    // Only handover files can be written.
    expect((await call('write_handover', { dir: bundle!.dir, file: 'manifest.json', markdown: 'x' })).isError).toBe(
      true,
    );
    expect((await call('write_handover', { dir: bundle!.dir, file: '../../evil.md', markdown: 'x' })).isError).toBe(
      true,
    );
  });

  it('refuses to read or write folders that are not bundles', async () => {
    expect((await call('read_handover', { dir: outDir })).isError).toBe(true);
    expect((await call('write_handover', { dir: outDir, file: 'CURRENT_STATE.md', markdown: 'x' })).isError).toBe(true);
    await expect(fs.access(path.join(outDir, 'PROJECT_HANDOVER'))).rejects.toThrow();
  });
});
