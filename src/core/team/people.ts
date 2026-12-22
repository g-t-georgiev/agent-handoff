// People on a team (docs/TEAM_ORCHESTRATION.md, section 9.5): invites, passkeys and
// sessions, kept by the hub in one file readable by the operator alone:
//
//   <dataDir>/people.json   { invites, passkeys, sessions, challenges }
//
// - The operator invites a member of kind "person" from a team's configuration. The
//   invite is a one-time link (72 hours by default); only its hash is kept.
// - The person opens it on the hub's address and makes a passkey there. The hub keeps
//   the passkey's public key and nothing else of it.
// - Signing in with the passkey starts a session of 12 hours; only the session
//   token's hash is kept, and the operator can end a person's sessions at once.
// - What a person reaches is worked out at each request from today's team
//   configurations: the teams where a member of kind "person" works as their identity.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { audit } from '../exchange/audit.ts';
import { locked } from '../exchange/exchange.ts';
import { Identities } from '../exchange/identities.ts';
import { loadTeams, type LoadedTeam } from './brief.ts';
import {
  b64url,
  newChallenge,
  PASSKEY_ALGS,
  PasskeyError,
  verifyAssertion,
  verifyRegistration,
  type AssertionResponse,
  type RegistrationResponse,
  type StoredPasskey,
} from './webauthn.ts';

/** Where `hub serve` records the address people open (mcp/http.ts). */
export const hubAddressFile = (dataDir: string) => path.join(dataDir, 'mcp-http', 'address.json');

/** The address people reach the hub at, as `hub serve` recorded it. */
export async function recordedHubAddress(dataDir: string): Promise<string | undefined> {
  try {
    const value = JSON.parse(await fs.readFile(hubAddressFile(dataDir), 'utf8')) as { url?: unknown };
    return typeof value.url === 'string' ? value.url.replace(/\/+$/, '') : undefined;
  } catch {
    return undefined;
  }
}

export const INVITE_HOURS = 72;
export const SESSION_HOURS = 12;
const CHALLENGE_MS = 5 * 60_000;
const MAX_PASSKEYS = 10;

interface Invite {
  hash: string;
  project: string;
  member: string;
  identity: string;
  created: string;
  expires: string;
}

interface Passkey extends StoredPasskey {
  identity: string;
  /** Random per person, the WebAuthn user handle. */
  user: string;
  created: string;
  used?: string;
}

interface Session {
  hash: string;
  identity: string;
  created: string;
  expires: string;
}

interface Challenge {
  value: string;
  kind: 'register' | 'sign-in';
  /** Registration: the invite's hash. */
  invite?: string;
  expires: string;
}

interface State {
  invites: Invite[];
  passkeys: Passkey[];
  sessions: Session[];
  challenges: Challenge[];
}

/** Where a person may go: the teams they are on, as a member of kind person. */
export interface Person {
  identity: string;
  teams: Array<{ project: string; member: string; channels: string[]; mayPost: boolean }>;
  channels: string[];
}

/** What the operator sees of a person: never tokens or keys. */
export interface PersonView {
  identity: string;
  teams: Array<{ project: string; member: string }>;
  passkeys: number;
  sessions: number;
  invites: Array<{ project: string; member: string; expires: string }>;
  lastSignIn?: string;
}

export class PeopleError extends Error {
  override name = 'PeopleError';
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The teams and channels an identity reaches as a person. */
export function personIn(teams: LoadedTeam[], identity: string): Person {
  const out: Person = { identity, teams: [], channels: [] };
  for (const team of teams) {
    for (const [member, config] of Object.entries(team.effective.members)) {
      if (config.kind !== 'person' || !same(config.identity, identity)) continue;
      out.teams.push({
        project: team.applied.project,
        member,
        channels: team.effective.channels,
        mayPost: config.mayPost,
      });
      for (const c of team.effective.channels) if (!out.channels.includes(c)) out.channels.push(c);
    }
  }
  return out;
}

export class PeopleStore {
  private readonly file: string;
  private readonly now: () => number;

  constructor(
    private readonly env: Environment,
    options: { now?: () => number } = {},
  ) {
    this.file = path.join(env.dataDir, 'people.json');
    this.now = options.now ?? Date.now;
  }

  private async load(): Promise<State> {
    try {
      const value = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<State>;
      return {
        invites: value.invites ?? [],
        passkeys: value.passkeys ?? [],
        sessions: value.sessions ?? [],
        challenges: value.challenges ?? [],
      };
    } catch {
      return { invites: [], passkeys: [], sessions: [], challenges: [] };
    }
  }

  /** Changes the state under the data folder's lock; expired entries go on every write. */
  private change<T>(run: (state: State) => T | Promise<T>): Promise<T> {
    return locked(this.env.dataDir, async () => {
      const state = await this.load();
      const now = new Date(this.now()).toISOString();
      state.invites = state.invites.filter((i) => i.expires > now);
      state.sessions = state.sessions.filter((s) => s.expires > now);
      state.challenges = state.challenges.filter((c) => c.expires > now);
      const result = await run(state);
      await fs.mkdir(this.env.dataDir, { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(temp, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
      await fs.rename(temp, this.file);
      return result;
    });
  }

  private at(offsetMs = 0) {
    return new Date(this.now() + offsetMs).toISOString();
  }

  /**
   * Invites a member of kind person: a one-time token, shown once. Makes the member's
   * identity (with the team's channels, no key) when the hub has none yet.
   */
  async invite(
    project: string,
    member: string,
    hours = INVITE_HOURS,
  ): Promise<{ token: string; identity: string; expires: string }> {
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 14)
      throw new PeopleError('An invite lasts 1 to 336 hours.');
    const { teams } = await loadTeams(this.env);
    const team = teams.find((t) => t.applied.project === project);
    if (!team) throw new PeopleError(`No applied configuration for ${project}.`);
    const name = Object.keys(team.effective.members).find((m) => same(m, member));
    const config = name ? team.effective.members[name] : undefined;
    if (!name || !config) throw new PeopleError(`${project} has no member ${member}.`);
    if (config.kind !== 'person')
      throw new PeopleError(`${name} is a ${config.kind} member; only people (kind "person") are invited.`);
    const identities = new Identities(this.env);
    const known = (await identities.list()).identities.some((i) => same(i.name, config.identity));
    if (!known) await identities.add(config.identity, { channels: team.effective.channels });
    const token = `ahi_${b64url(randomBytes(32))}`;
    const expires = this.at(hours * 3_600_000);
    await this.change((state) => {
      // A new invite replaces an unused one for the same member.
      state.invites = state.invites.filter((i) => !(i.project === project && i.member === name));
      state.invites.push({
        hash: hash(token),
        project,
        member: name,
        identity: config.identity,
        created: this.at(),
        expires,
      });
    });
    await audit(this.env.dataDir, {
      actor: 'user',
      action: 'person.invite',
      project,
      text: `invited ${name} (${config.identity}), valid until ${expires.slice(0, 16).replace('T', ' ')} UTC`,
    });
    return { token, identity: config.identity, expires };
  }

  /** What an invite is for, if it is still good. */
  async inviteFor(token: string): Promise<{ project: string; member: string; identity: string } | undefined> {
    const found = (await this.load()).invites.find((i) => i.hash === hash(token) && i.expires > this.at());
    return found ? { project: found.project, member: found.member, identity: found.identity } : undefined;
  }

  /** Options for navigator.credentials.create, for the person an invite is for. */
  async registrationOptions(token: string, rp: { id: string; name: string }) {
    const invite = await this.inviteFor(token);
    if (!invite) throw new PeopleError('This invite is used, expired or unknown; ask the operator for a new one.');
    const challenge = newChallenge();
    const user = await this.change((state) => {
      state.challenges.push({
        value: challenge,
        kind: 'register',
        invite: hash(token),
        expires: this.at(CHALLENGE_MS),
      });
      return state.passkeys.find((p) => same(p.identity, invite.identity))?.user ?? b64url(randomBytes(16));
    });
    const mine = (await this.load()).passkeys.filter((p) => same(p.identity, invite.identity));
    return {
      challenge,
      rp,
      user: { id: user, name: invite.identity, displayName: `${invite.member} (${invite.project})` },
      pubKeyCredParams: PASSKEY_ALGS.map((alg) => ({ type: 'public-key' as const, alg })),
      authenticatorSelection: { residentKey: 'required' as const, userVerification: 'preferred' as const },
      attestation: 'none' as const,
      timeout: CHALLENGE_MS,
      excludeCredentials: mine.map((p) => ({ type: 'public-key' as const, id: p.id })),
    };
  }

  /** Keeps a new passkey, uses up the invite and starts a session. */
  async register(
    token: string,
    response: RegistrationResponse & { user?: string },
    site: { origin: string; rpId: string },
  ): Promise<{ session: string; identity: string; expires: string }> {
    const result = await this.change((state) => {
      const invite = state.invites.find((i) => i.hash === hash(token));
      if (!invite) throw new PeopleError('This invite is used, expired or unknown; ask the operator for a new one.');
      const challenge = this.takeChallenge(state, response.clientDataJSON, 'register');
      if (challenge.invite !== invite.hash) throw new PasskeyError('The challenge was for another invite.');
      const passkey = verifyRegistration(response, { challenge: challenge.value, ...site });
      if (state.passkeys.some((p) => p.id === passkey.id)) throw new PeopleError('This passkey is registered already.');
      if (state.passkeys.filter((p) => same(p.identity, invite.identity)).length >= MAX_PASSKEYS) {
        throw new PeopleError(`At most ${MAX_PASSKEYS} passkeys per person; ask the operator to remove old ones.`);
      }
      const user =
        state.passkeys.find((p) => same(p.identity, invite.identity))?.user ?? response.user ?? b64url(randomBytes(16));
      state.passkeys.push({ ...passkey, identity: invite.identity, user, created: this.at(), used: this.at() });
      state.invites = state.invites.filter((i) => i !== invite);
      return { identity: invite.identity, project: invite.project, ...this.startSession(state, invite.identity) };
    });
    await audit(this.env.dataDir, {
      actor: result.identity,
      action: 'person.sign-in',
      project: result.project,
      text: `${result.identity} made a passkey and signed in`,
    });
    return { session: result.session, identity: result.identity, expires: result.expires };
  }

  /** Options for navigator.credentials.get: any passkey of this hub (discoverable). */
  async signInOptions(rpId: string) {
    const challenge = newChallenge();
    await this.change((state) => {
      if (state.challenges.length > 500) state.challenges.splice(0, state.challenges.length - 500);
      state.challenges.push({ value: challenge, kind: 'sign-in', expires: this.at(CHALLENGE_MS) });
    });
    return { challenge, rpId, userVerification: 'preferred' as const, timeout: CHALLENGE_MS };
  }

  /** Checks a passkey sign-in and starts a session. */
  async signIn(
    response: AssertionResponse,
    site: { origin: string; rpId: string },
  ): Promise<{ session: string; identity: string; expires: string }> {
    const result = await this.change((state) => {
      const challenge = this.takeChallenge(state, response.clientDataJSON, 'sign-in');
      const passkey = state.passkeys.find((p) => p.id === response.id);
      if (!passkey) throw new PeopleError('This passkey is not registered on this hub (it may have been removed).');
      passkey.counter = verifyAssertion(response, { challenge: challenge.value, ...site }, passkey);
      passkey.used = this.at();
      return { identity: passkey.identity, ...this.startSession(state, passkey.identity) };
    });
    await audit(this.env.dataDir, {
      actor: result.identity,
      action: 'person.sign-in',
      text: `${result.identity} signed in`,
    });
    return result;
  }

  private takeChallenge(state: State, clientDataJSON: string, kind: Challenge['kind']): Challenge {
    let sent: unknown;
    try {
      sent = (JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')) as { challenge?: unknown })
        .challenge;
    } catch {
      throw new PasskeyError('Client data is not JSON.');
    }
    const challenge = state.challenges.find((c) => c.value === sent && c.kind === kind);
    if (!challenge) throw new PasskeyError('The challenge expired or was used; start again.');
    state.challenges = state.challenges.filter((c) => c !== challenge);
    return challenge;
  }

  private startSession(state: State, identity: string) {
    const session = `ahs_${b64url(randomBytes(32))}`;
    const expires = this.at(SESSION_HOURS * 3_600_000);
    state.sessions.push({ hash: hash(session), identity, created: this.at(), expires });
    return { session, expires };
  }

  /** The identity a session token belongs to, while it lasts. */
  async session(token: string | undefined): Promise<{ identity: string; expires: string } | undefined> {
    if (!token || !token.startsWith('ahs_')) return undefined;
    const found = (await this.load()).sessions.find((s) => s.hash === hash(token) && s.expires > this.at());
    return found ? { identity: found.identity, expires: found.expires } : undefined;
  }

  /** Ends one session (signing out). */
  async signOut(token: string): Promise<void> {
    await this.change((state) => {
      state.sessions = state.sessions.filter((s) => s.hash !== hash(token));
    });
  }

  /** Ends every session of a person at once; with `remove`, also deletes their passkeys and invites. */
  async end(identity: string, remove = false): Promise<{ sessions: number; passkeys: number }> {
    const result = await this.change((state) => {
      const sessions = state.sessions.filter((s) => same(s.identity, identity)).length;
      state.sessions = state.sessions.filter((s) => !same(s.identity, identity));
      let passkeys = 0;
      if (remove) {
        passkeys = state.passkeys.filter((p) => same(p.identity, identity)).length;
        state.passkeys = state.passkeys.filter((p) => !same(p.identity, identity));
        state.invites = state.invites.filter((i) => !same(i.identity, identity));
      }
      return { sessions, passkeys };
    });
    await audit(this.env.dataDir, {
      actor: 'user',
      action: 'person.end',
      text: `${remove ? 'removed' : 'signed out'} ${identity}: ${result.sessions} session(s) ended${remove ? `, ${result.passkeys} passkey(s) deleted` : ''}`,
    });
    return result;
  }

  /** The people of the applied teams and those with passkeys or invites. */
  async list(teams: LoadedTeam[]): Promise<PersonView[]> {
    const state = await this.load();
    const now = this.at();
    const names = new Map<string, PersonView>();
    const view = (identity: string) => {
      const key = identity.toLowerCase();
      let v = names.get(key);
      if (!v) {
        v = { identity, teams: [], passkeys: 0, sessions: 0, invites: [] };
        names.set(key, v);
      }
      return v;
    };
    for (const team of teams) {
      for (const [member, m] of Object.entries(team.effective.members)) {
        if (m.kind === 'person') view(m.identity).teams.push({ project: team.applied.project, member });
      }
    }
    for (const p of state.passkeys) {
      const v = view(p.identity);
      v.passkeys++;
      if (p.used && (!v.lastSignIn || p.used > v.lastSignIn)) v.lastSignIn = p.used;
    }
    for (const s of state.sessions) if (s.expires > now) view(s.identity).sessions++;
    for (const i of state.invites) {
      if (i.expires > now) view(i.identity).invites.push({ project: i.project, member: i.member, expires: i.expires });
    }
    return [...names.values()].sort((a, b) => a.identity.localeCompare(b.identity));
  }
}
