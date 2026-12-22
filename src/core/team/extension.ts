// Pairing the browser extension with a web-chat member (docs/TEAM_ORCHESTRATION.md, 8c).
//
//   <dataDir>/extensions.json   { pairings }
//
// - The operator pairs a member of kind "connector": the hub makes a one-time code,
//   valid 10 minutes, and keeps only its hash.
// - The extension trades the code for a token (ahx_...), kept only as a hash and valid
//   30 days. The token can list that member's waiting tasks, read their briefs and post
//   results: nothing else, and never as another member.
// - Unpairing deletes the pairing at once; pairing again replaces the earlier one.

import { createHash, randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { audit } from '../exchange/audit.ts';
import { locked } from '../exchange/exchange.ts';
import { loadTeams, memberOf } from './brief.ts';

export const PAIR_CODE_MINUTES = 10;
export const PAIR_TOKEN_DAYS = 30;
const MAX_PAIRINGS = 100;
/** Letters and digits that are hard to mix up when typed. */
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

interface Pairing {
  id: string;
  project: string;
  member: string;
  identity: string;
  created: string;
  /** Until redeemed. */
  codeHash?: string;
  codeExpires?: string;
  /** After redeemed. */
  tokenHash?: string;
  expires?: string;
  lastUsed?: string;
}

interface State {
  pairings: Pairing[];
}

/** A pairing as the operator sees it: never a code or token. */
export interface PairingView {
  id: string;
  project: string;
  member: string;
  identity: string;
  created: string;
  state: 'waiting for the code' | 'paired';
  expires: string;
  lastUsed?: string;
}

/** Who a token stands for. */
export interface Paired {
  id: string;
  project: string;
  member: string;
  identity: string;
  expires: string;
}

export class ExtensionError extends Error {
  override name = 'ExtensionError';
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const normalCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

export class ExtensionStore {
  private readonly file: string;
  private readonly now: () => number;

  constructor(
    private readonly env: Environment,
    options: { now?: () => number } = {},
  ) {
    this.file = path.join(env.dataDir, 'extensions.json');
    this.now = options.now ?? Date.now;
  }

  private async load(): Promise<State> {
    try {
      const value = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<State>;
      return { pairings: value.pairings ?? [] };
    } catch {
      return { pairings: [] };
    }
  }

  private change<T>(run: (state: State) => Promise<T> | T): Promise<T> {
    return locked(this.env.dataDir, async () => {
      const state = await this.load();
      const now = new Date(this.now()).toISOString();
      state.pairings = state.pairings.filter((p) => (p.tokenHash ? p.expires! > now : p.codeExpires! > now));
      const result = await run(state);
      await fs.mkdir(this.env.dataDir, { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(temp, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
      await fs.rename(temp, this.file);
      return result;
    });
  }

  /** A one-time code for a web-chat member; replaces any earlier pairing of that member. */
  async pair(
    project: string,
    who: string,
  ): Promise<{ code: string; expires: string; member: string; identity: string }> {
    const { teams } = await loadTeams(this.env);
    const team = teams.find((t) => t.applied.project === project);
    if (!team) throw new ExtensionError(`No applied configuration for ${project}.`);
    const member = memberOf(team.effective, who);
    if (!member) throw new ExtensionError(`${project} has no member ${who}.`);
    const m = team.effective.members[member]!;
    if (m.kind !== 'connector') {
      throw new ExtensionError(`${member} is a ${m.kind} member; the extension is for web chats (kind connector).`);
    }
    const raw = Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    const expires = new Date(this.now() + PAIR_CODE_MINUTES * 60_000).toISOString();
    await this.change((state) => {
      state.pairings = state.pairings.filter((p) => !(p.project === project && p.member === member));
      if (state.pairings.length >= MAX_PAIRINGS) throw new ExtensionError('Too many pairings; unpair some first.');
      state.pairings.push({
        id: randomBytes(6).toString('hex'),
        project,
        member,
        identity: m.identity,
        created: new Date(this.now()).toISOString(),
        codeHash: hash(normalCode(code)),
        codeExpires: expires,
      });
    });
    await audit(this.env.dataDir, {
      actor: 'user',
      action: 'extension.pair',
      project,
      text: `pairing code for ${member}'s extension`,
    });
    return { code, expires, member, identity: m.identity };
  }

  /** Trades a code for a token. The code works once. */
  async redeem(code: string): Promise<Paired & { token: string }> {
    const codeHash = hash(normalCode(code));
    const token = `ahx_${randomBytes(24).toString('base64url')}`;
    const paired = await this.change((state) => {
      const p = state.pairings.find((x) => x.codeHash === codeHash);
      if (!p) throw new ExtensionError('This code is used, expired or unknown; ask the operator for a new one.');
      delete p.codeHash;
      delete p.codeExpires;
      p.tokenHash = hash(token);
      p.expires = new Date(this.now() + PAIR_TOKEN_DAYS * 86_400_000).toISOString();
      return { id: p.id, project: p.project, member: p.member, identity: p.identity, expires: p.expires };
    });
    await audit(this.env.dataDir, {
      actor: paired.identity,
      action: 'extension.pair',
      project: paired.project,
      text: `${paired.member}'s extension paired`,
    });
    return { ...paired, token };
  }

  /** Who a token stands for; undefined when it is unknown, expired or unpaired. */
  async verify(token: string): Promise<Paired | undefined> {
    if (!token.startsWith('ahx_')) return undefined;
    const tokenHash = hash(token);
    const now = new Date(this.now()).toISOString();
    const p = (await this.load()).pairings.find((x) => x.tokenHash === tokenHash && x.expires! > now);
    if (!p) return undefined;
    // Last use, at most once a minute, so reads stay reads.
    if (!p.lastUsed || this.now() - Date.parse(p.lastUsed) > 60_000) {
      await this.change((state) => {
        const live = state.pairings.find((x) => x.id === p.id);
        if (live) live.lastUsed = now;
      }).catch(() => undefined);
    }
    return { id: p.id, project: p.project, member: p.member, identity: p.identity, expires: p.expires! };
  }

  /** Ends a member's pairing (or one by id). Returns how many were removed. */
  async unpair(target: { project?: string; member?: string; id?: string }, actor = 'user'): Promise<number> {
    const removed = await this.change((state) => {
      const gone = state.pairings.filter((p) =>
        target.id
          ? p.id === target.id
          : p.project === target.project && p.member.toLowerCase() === target.member?.toLowerCase(),
      );
      state.pairings = state.pairings.filter((p) => !gone.includes(p));
      return gone;
    });
    for (const p of removed) {
      await audit(this.env.dataDir, {
        actor,
        action: 'extension.unpair',
        project: p.project,
        text: `${p.member}'s extension unpaired`,
      });
    }
    return removed.length;
  }

  async list(): Promise<PairingView[]> {
    const now = new Date(this.now()).toISOString();
    return (await this.load()).pairings
      .filter((p) => (p.tokenHash ? p.expires! > now : p.codeExpires! > now))
      .map((p) => ({
        id: p.id,
        project: p.project,
        member: p.member,
        identity: p.identity,
        created: p.created,
        state: p.tokenHash ? 'paired' : 'waiting for the code',
        expires: (p.tokenHash ? p.expires : p.codeExpires)!,
        ...(p.lastUsed ? { lastUsed: p.lastUsed } : {}),
      }));
  }
}
