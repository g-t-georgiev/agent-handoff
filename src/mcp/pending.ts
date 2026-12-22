// Live-link sign-in requests waiting for a decision, kept in
// `<data dir>/mcp-http/pending.json` (readable by the user alone) instead of
// only in the server's memory, so they can be decided without the terminal
// that runs the server: `agent-handoff mcp approve <label>` over SSH on a
// hosted hub, or Team setup in the app.
//
// Each request has two secrets with different jobs:
//
//   - The approval code, given only to whoever runs the server (its terminal).
//     Typed on the sign-in page, it approves there and then. Stored here only
//     as a hash.
//   - The label (e.g. K7QF), shown on the sign-in page and in the list here.
//     It is not a secret: it lets the operator check that the request they
//     approve is the one the person in front of the page started.
//
// Requests expire after 10 minutes, and five wrong codes cancel one. Writes
// take the same file lock as the exchange, so the server, the CLI and the
// app never overwrite each other's changes.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { locked } from '../core/exchange/exchange.ts';
import { readState, replaceFile } from '../core/state-file.ts';

/** How long a request waits for a decision. */
export const APPROVAL_TTL_MS = 10 * 60 * 1000;
/** Wrong codes that cancel a request. */
export const APPROVAL_ATTEMPTS = 5;
/** Open requests at most. */
export const MAX_PENDING = 20;

/** Letters and digits without look-alikes (no I, O, 0, 1). */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const randomChars = (n: number) => [...randomBytes(n)].map((b) => ALPHABET[b % ALPHABET.length]).join('');

/** A code that is easy to type from a terminal: 8 characters without look-alikes. */
export const approvalCode = () => {
  const chars = randomChars(8);
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
};

/** A code as typed or printed, reduced to its letters and digits. */
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

const hashCode = (code: string) => createHash('sha256').update(normalizeCode(code)).digest('hex');

/** The OAuth client a request is for, as the authorization server knows it. */
export interface PendingClient {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
  secret_hash?: string;
  created_at: number;
}

export type Decision = 'approved' | 'denied';

/** A stored request. */
export interface PendingRecord {
  id: string;
  label: string;
  client: PendingClient;
  redirect_uri: string;
  state?: string;
  code_challenge: string;
  scope: string;
  resource: string;
  code_hash: string;
  attempts: number;
  created_at: number;
  expires_at: number;
  decision?: Decision;
  /** Where the decision was made: cli or app. */
  decided_by?: string;
}

/** What the CLI and the app show of a request: never its code or OAuth details. */
export interface PendingView {
  id: string;
  label: string;
  clientName: string;
  redirectHost: string;
  created: string;
  expires: string;
  attempts: number;
  decision?: Decision;
  decidedBy?: string;
}

export const viewOf = (p: PendingRecord): PendingView => ({
  id: p.id,
  label: p.label,
  clientName: p.client.client_name ?? p.client.client_id,
  redirectHost: new URL(p.redirect_uri).hostname,
  created: new Date(p.created_at).toISOString(),
  expires: new Date(p.expires_at).toISOString(),
  attempts: p.attempts,
  ...(p.decision ? { decision: p.decision } : {}),
  ...(p.decided_by ? { decidedBy: p.decided_by } : {}),
});

/** Why a decision could not be made. */
export class PendingError extends Error {
  constructor(
    message: string,
    readonly kind: 'not-found' | 'decided',
  ) {
    super(message);
  }
}

/** Result of checking a typed code. */
export type CodeCheck = { ok: true; record: PendingRecord } | { ok: false; left: number; record?: PendingRecord };

export class PendingSignIns {
  constructor(
    readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  private async read(): Promise<PendingRecord[]> {
    const parsed = ((await readState(this.file)) ?? {}) as { pending?: PendingRecord[] };
    const now = this.now();
    return (parsed.pending ?? []).filter((p) => p.expires_at > now);
  }

  private async write(pending: PendingRecord[]): Promise<void> {
    const temp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ pending }, null, 2), { mode: 0o600 });
    await replaceFile(temp, this.file);
    await fs.chmod(this.file, 0o600).catch(() => {});
  }

  /** Changes the list under the lock; `change` returns what to give back. */
  private change<T>(change: (pending: PendingRecord[]) => T): Promise<T> {
    return locked(this.file, async () => {
      const pending = await this.read();
      const result = change(pending);
      await this.write(pending);
      return result;
    });
  }

  /** Open and decided requests that have not expired, oldest first. */
  async list(): Promise<PendingRecord[]> {
    return (await this.read()).sort((a, b) => a.created_at - b.created_at);
  }

  async get(id: string): Promise<PendingRecord | undefined> {
    return (await this.read()).find((p) => p.id === id);
  }

  /**
   * Opens a request. Returns it with its approval code (to give to whoever runs
   * the server), or undefined when too many are open.
   */
  open(
    fields: Omit<PendingRecord, 'id' | 'label' | 'code_hash' | 'attempts' | 'created_at' | 'expires_at'>,
  ): Promise<{ record: PendingRecord; code: string } | undefined> {
    return this.change((pending) => {
      if (pending.length >= MAX_PENDING) return undefined;
      const labels = new Set(pending.map((p) => p.label));
      let label = randomChars(4);
      while (labels.has(label)) label = randomChars(4);
      const code = approvalCode();
      const now = this.now();
      const record: PendingRecord = {
        ...fields,
        id: randomBytes(24).toString('base64url'),
        label,
        code_hash: hashCode(code),
        attempts: 0,
        created_at: now,
        expires_at: now + APPROVAL_TTL_MS,
      };
      pending.push(record);
      return { record, code };
    });
  }

  /** Checks a code typed on the sign-in page. Wrong codes count; the last one cancels the request. */
  checkCode(id: string, typed: string): Promise<CodeCheck> {
    return this.change((pending): CodeCheck => {
      const index = pending.findIndex((p) => p.id === id);
      const record = pending[index];
      if (!record) return { ok: false, left: 0 };
      const given = Buffer.from(hashCode(typed));
      const expected = Buffer.from(record.code_hash);
      if (normalizeCode(typed).length === 8 && timingSafeEqual(given, expected)) return { ok: true, record };
      record.attempts++;
      const left = APPROVAL_ATTEMPTS - record.attempts;
      if (left <= 0) pending.splice(index, 1);
      return { ok: false, left: Math.max(0, left), record };
    });
  }

  /**
   * Approves or denies a request by its label (any case) or id. A request decided
   * already, or one that is gone (expired, finished or cancelled), cannot be decided.
   */
  decide(which: string, decision: Decision, by: string): Promise<PendingRecord> {
    const wanted = which.trim();
    return this.change((pending) => {
      const record = pending.find((p) => p.id === wanted || p.label === normalizeCode(wanted));
      if (!record) {
        throw new PendingError(
          `No sign-in request ${wanted}. It may have expired (after 10 minutes) or finished.`,
          'not-found',
        );
      }
      if (record.decision)
        throw new PendingError(`Sign-in request ${record.label} was ${record.decision} already.`, 'decided');
      record.decision = decision;
      record.decided_by = by;
      return { ...record };
    });
  }

  /** Removes a request once it is finished. */
  remove(id: string): Promise<void> {
    return this.change((pending) => {
      const index = pending.findIndex((p) => p.id === id);
      if (index >= 0) pending.splice(index, 1);
    });
  }

  /** Removes a request and returns it, once: of two callers finishing the same request, only one gets it. */
  take(id: string): Promise<PendingRecord | undefined> {
    return this.change((pending) => {
      const index = pending.findIndex((p) => p.id === id);
      return index >= 0 ? pending.splice(index, 1)[0] : undefined;
    });
  }

  /** Removes every request. */
  clear(): Promise<void> {
    return this.change((pending) => {
      pending.length = 0;
    });
  }
}
