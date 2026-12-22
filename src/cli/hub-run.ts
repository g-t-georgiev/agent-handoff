// Runs `agent-handoff hub serve`: the exchange server for an always-on host
// with no terminal attached (a small Linux machine or VPS, started by systemd
// or similar). It is `mcp serve --http` with what such a host needs: the
// public address read from Tailscale, a health check at /health, live events
// at /events, plain log lines, and a clean stop on SIGTERM. Bun-only (it serves).

import { spawnSync } from 'node:child_process';
import type { Environment } from '../core/index.ts';
import { UsageError } from './commands/errors.ts';
import type { StopSwitch } from './commands/stop.ts';
import { findExecutable, installHint, tailscaleUrl } from './commands/tunnel.ts';

export interface HubServeOptions {
  env: Environment;
  version: string;
  port: number;
  /** Address to listen on (default 127.0.0.1). */
  host?: string;
  /** The https origin in front of this server. */
  publicUrl?: string;
  /** Read the public address from `tailscale status` (for a Funnel set up with `tailscale funnel --bg <port>`). */
  tailscale?: boolean;
  /** Ends the hub's API workers and gives their work back. */
  stop?: StopSwitch;
  staticToken?: string;
  allowRedirectHosts?: string[];
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

/** The hub's public address: given, or read from Tailscale. */
export function hubPublicUrl(options: Pick<HubServeOptions, 'publicUrl' | 'tailscale'>): string | undefined {
  if (options.publicUrl && options.tailscale) throw new UsageError('Give --public-url or --tailscale, not both.');
  if (!options.tailscale) return options.publicUrl;
  const exe = findExecutable('tailscale');
  if (!exe) throw new UsageError(`Tailscale is not installed. Install it with:\n  ${installHint('tailscale')}`);
  const status = spawnSync(exe, ['status', '--json'], { encoding: 'utf8' });
  try {
    return tailscaleUrl(status.stdout ?? '');
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

export async function runHub(options: HubServeOptions): Promise<number> {
  const publicUrl = hubPublicUrl(options);
  const host = options.host ?? '127.0.0.1';
  const { startHttpMcpServer } = await import('../mcp/serve-http.ts');
  let started: ReturnType<typeof startHttpMcpServer>;
  try {
    started = startHttpMcpServer({
      env: options.env,
      version: options.version,
      port: options.port,
      host,
      ...(publicUrl ? { publicUrl } : {}),
      ...(options.staticToken ? { staticToken: options.staticToken } : {}),
      ...(options.allowRedirectHosts?.length ? { allowRedirectHosts: options.allowRedirectHosts } : {}),
      onApprovalRequest: (r) =>
        // No code here: service logs are read by more than the operator. Approve by label instead.
        log(
          `sign-in request ${r.label} from "${r.clientName}" (returns to ${r.redirectHost}). ` +
            `If it was started by you or a teammate, approve it with: agent-handoff mcp approve ${r.label}`,
        ),
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }

  log(`agent-handoff hub ${options.version} listening on ${started.local}`);
  log(`data folder ${options.env.dataDir}`);
  log(`health ${started.local}/health, events ${started.issuer}/events (signed in)`);
  log(
    publicUrl
      ? `connector URL ${started.resource}`
      : 'no public address: reachable from this host only. Use --tailscale or --public-url <https origin>.',
  );
  if (!LOOPBACK.has(host)) {
    log(`warning: listening on ${host}, not loopback. Put TLS in front; never expose plain HTTP to the internet.`);
  }

  return await new Promise<number>((resolve) => {
    const stop = (signal: string) => {
      log(`${signal}: stopping`);
      void started.stop();
      options.stop?.stop();
      void (options.stop?.idle() ?? Promise.resolve()).then(() => resolve(0));
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));
  });
}
