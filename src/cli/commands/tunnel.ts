// `agent-handoff tunnel`: puts the exchange (`mcp serve --http`) on a public
// https address with one command, for claude.ai, ChatGPT and the Gemini app.
//
// Recommended: Tailscale Funnel. TLS ends on this computer (Tailscale relays
// encrypted traffic it cannot read), the address is stable, and it is free.
// It needs a Tailscale account. Without an account, Cloudflare's quick tunnel
// works too, but TLS ends at Cloudflare and the address changes every run.
// The local server listens on 127.0.0.1 only; nothing is served as plain HTTP
// to the internet.

import fs from 'node:fs';
import path from 'node:path';

export type TunnelTool = 'tailscale' | 'cloudflared';

export interface TunnelChoice {
  tool: TunnelTool;
  recommended: boolean;
  /** Where TLS ends, which says who could read the traffic. */
  encryption: string;
  account: string;
  url: string;
  install: { windows: string; macos: string; linux: string };
}

export const TUNNELS: TunnelChoice[] = [
  {
    tool: 'tailscale',
    recommended: true,
    encryption: 'TLS ends on this computer; Tailscale relays traffic it cannot read.',
    account: 'Free Tailscale account; Funnel is switched on once when first used.',
    url: 'https://<computer>.<tailnet>.ts.net, the same every time.',
    install: {
      windows: 'winget install --id Tailscale.Tailscale',
      macos: 'brew install --cask tailscale',
      linux: 'curl -fsSL https://tailscale.com/install.sh | sh',
    },
  },
  {
    tool: 'cloudflared',
    recommended: false,
    encryption: 'Encrypted to Cloudflare, where TLS ends; Cloudflare could read the traffic.',
    account: 'No account.',
    url: 'https://<random words>.trycloudflare.com, new every run (add the connector again each time).',
    install: {
      windows: 'winget install --id Cloudflare.cloudflared',
      macos: 'brew install cloudflared',
      linux: 'see https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/',
    },
  },
];

/** Finds an executable on PATH (with Windows' PATHEXT). */
export function findExecutable(
  name: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  if (platform === 'win32' && name === 'tailscale') dirs.push('C:\\Program Files\\Tailscale');
  if (platform === 'win32' && name === 'cloudflared') dirs.push('C:\\Program Files (x86)\\cloudflared');
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      for (const file of new Set([path.join(dir, name + ext.toLowerCase()), path.join(dir, name + ext)])) {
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

export const installHint = (tool: TunnelTool, platform: NodeJS.Platform = process.platform) => {
  const choice = TUNNELS.find((t) => t.tool === tool)!;
  return platform === 'win32'
    ? choice.install.windows
    : platform === 'darwin'
      ? choice.install.macos
      : choice.install.linux;
};

/**
 * The https origin of this computer on its tailnet, from `tailscale status --json`.
 * Throws with what to do when Tailscale is not running or not signed in.
 */
export function tailscaleUrl(statusJson: string): string {
  let status: { BackendState?: string; Self?: { DNSName?: string } };
  try {
    status = JSON.parse(statusJson) as typeof status;
  } catch {
    throw new Error('Could not read `tailscale status --json`.');
  }
  if (status.BackendState !== 'Running') {
    throw new Error(
      `Tailscale is ${status.BackendState ?? 'not running'}: open Tailscale and sign in, then try again.`,
    );
  }
  const name = status.Self?.DNSName?.replace(/\.$/, '');
  if (!name) throw new Error('Tailscale has no DNS name for this computer: turn on MagicDNS in the admin console.');
  return `https://${name}`;
}

/** The quick tunnel address cloudflared prints, if this output holds it. */
export function cloudflaredUrl(output: string): string | undefined {
  return /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(output)?.[0];
}

/** What `agent-handoff tunnel --list` shows. */
export function tunnelChoices(env: Record<string, string | undefined> = process.env) {
  return TUNNELS.map((t) => ({ ...t, installed: Boolean(findExecutable(t.tool, env)) }));
}
