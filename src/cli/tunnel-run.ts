// Runs `agent-handoff tunnel`: the exchange server on 127.0.0.1 plus the
// tunnel in front of it, stopped together with Ctrl+C. Bun-only (it serves).

import { spawn, spawnSync } from 'node:child_process';
import type { Environment } from '../core/index.ts';
import { cloudflaredUrl, findExecutable, installHint, tailscaleUrl, type TunnelTool } from './commands/tunnel.ts';
import { UsageError } from './commands/errors.ts';

export interface TunnelRunOptions {
  env: Environment;
  version: string;
  port: number;
  tool: TunnelTool;
  staticToken?: string;
  allowRedirectHosts?: string[];
}

const say = (line = '') => process.stderr.write(`${line}\n`);

export async function runTunnel(options: TunnelRunOptions): Promise<number> {
  const exe = findExecutable(options.tool);
  if (!exe) {
    throw new UsageError(
      `${options.tool} is not installed. Install it with:\n  ${installHint(options.tool)}\nthen run agent-handoff tunnel again.`,
    );
  }
  const local = `http://127.0.0.1:${options.port}`;
  let publicUrl: string;
  let child: ReturnType<typeof spawn>;

  if (options.tool === 'tailscale') {
    const status = spawnSync(exe, ['status', '--json'], { encoding: 'utf8' });
    try {
      publicUrl = tailscaleUrl(status.stdout ?? '');
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    await startServerNow(options, publicUrl);
    // Foreground Funnel: it is removed again when this process stops.
    child = spawn(exe, ['funnel', String(options.port)], { stdio: ['ignore', 'inherit', 'inherit'] });
  } else {
    child = spawn(exe, ['tunnel', '--no-autoupdate', '--url', local], { stdio: ['ignore', 'pipe', 'pipe'] });
    publicUrl = await new Promise<string>((resolve, reject) => {
      let seen = '';
      const timer = setTimeout(() => reject(new UsageError('cloudflared printed no address within 30 s.')), 30_000);
      const read = (chunk: Buffer) => {
        seen = (seen + chunk.toString()).slice(-8000);
        const url = cloudflaredUrl(seen);
        if (url) {
          clearTimeout(timer);
          resolve(url);
        }
      };
      child.stdout?.on('data', read);
      child.stderr?.on('data', read);
      child.on('exit', (code) => reject(new UsageError(`cloudflared stopped (exit ${code}).`)));
    });
    try {
      await startServerNow(options, publicUrl);
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  say('');
  say(`Connector URL: ${publicUrl}/mcp`);
  say('  claude.ai: Settings → Connectors → Add custom connector, paste the URL.');
  say('  ChatGPT:   chatgpt.com/plugins → + → Add custom MCP server, paste the URL, choose OAuth.');
  say('Sign-in codes appear here. Remote agents see only the exchange (messages and files you share).');
  say('Warning: this address is reachable from the internet while the tunnel runs. Ctrl+C stops it.');
  say('');

  return await new Promise<number>((resolve) => {
    const stop = () => {
      child.kill();
      resolve(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    child.on('exit', (code) => {
      say(`${options.tool} stopped${code ? ` (exit ${code})` : ''}.`);
      resolve(code ? 1 : 0);
    });
  });
}

async function startServerNow(options: TunnelRunOptions, publicUrl: string) {
  const { startHttpMcpServer } = await import('../mcp/serve-http.ts');
  return startHttpMcpServer({
    env: options.env,
    version: options.version,
    port: options.port,
    publicUrl,
    ...(options.staticToken ? { staticToken: options.staticToken } : {}),
    ...(options.allowRedirectHosts?.length ? { allowRedirectHosts: options.allowRedirectHosts } : {}),
    onApprovalRequest: (r) =>
      say(
        `\nSign-in request ${r.label} from "${r.clientName}" (returns to ${r.redirectHost}).\n` +
          `If you started it, type this code on the approval page: ${r.code}\n` +
          `(or run agent-handoff mcp approve ${r.label}). If you did not, ignore it: nothing is granted without approval.\n`,
      ),
  });
}
