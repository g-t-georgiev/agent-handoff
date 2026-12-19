// `agent-handoff tunnel`: finds a tunnel tool the user has installed and says
// exactly how to run it in front of `mcp serve --http`. It never starts a
// tunnel itself: that makes the endpoint reachable from the internet, which is
// the user's decision.

import fs from 'node:fs';
import path from 'node:path';

export type TunnelTool = 'cloudflared' | 'tailscale' | 'ngrok';

export interface TunnelOption {
  tool: TunnelTool;
  installed: boolean;
  /** Path of the executable, when found. */
  path?: string;
  /** Command that exposes the local port. */
  command: string;
  /** What the public URL looks like. */
  url: string;
  notes: string[];
}

export interface TunnelResult {
  port: number;
  options: TunnelOption[];
  warning: string;
}

/** Finds an executable on PATH (with Windows' PATHEXT). */
export function findExecutable(
  name: string,
  env: Record<string, string | undefined> = process.env,
  platform = process.platform,
): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext.toLowerCase());
      const upper = path.join(dir, name + ext);
      for (const file of new Set([candidate, upper])) {
        try {
          if (fs.statSync(file).isFile()) return file;
        } catch {
          // Not here.
        }
      }
    }
  }
  return undefined;
}

export function tunnelCommand(port: number, env: Record<string, string | undefined> = process.env): TunnelResult {
  const local = `http://127.0.0.1:${port}`;
  const option = (tool: TunnelTool, command: string, url: string, notes: string[]): TunnelOption => {
    const found = findExecutable(tool, env);
    return { tool, installed: Boolean(found), ...(found ? { path: found } : {}), command, url, notes };
  };
  return {
    port,
    warning:
      'A tunnel makes agent-handoff reachable from the internet. Only signed-in clients can read anything, ' +
      'and only after you type the approval code from this terminal, but stop the tunnel when you are done.',
    options: [
      option('cloudflared', `cloudflared tunnel --url ${local}`, 'https://<random words>.trycloudflare.com', [
        'Free, no account. The URL changes every run, so the connector must be added again each time.',
        'Quick tunnels do not carry server-sent events; agent-handoff answers with plain JSON, so that is fine.',
      ]),
      option('tailscale', `tailscale funnel ${port}`, 'https://<machine>.<tailnet>.ts.net', [
        'Needs a Tailscale account with MagicDNS and HTTPS certificates; the URL stays the same.',
        'Funnel listens publicly on port 443 and forwards to this port.',
      ]),
      option('ngrok', `ngrok http ${port}`, 'https://<your-name>.ngrok-free.app', [
        'Needs a free ngrok account; the free plan gives one stable domain.',
        'Free plans show a warning page once in the browser when you approve; API calls are not affected.',
      ]),
    ],
  };
}
