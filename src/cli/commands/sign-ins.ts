// `agent-handoff mcp pending | approve <label> | deny <label>`: decide live-link
// sign-in requests without the terminal that runs the server (over SSH on a
// hosted hub, or from the app). Shows only names, hosts, times and labels;
// never approval codes, tokens or OAuth details.

import path from 'node:path';
import type { Environment } from '../../core/index.ts';
import { httpStateDir } from '../../mcp/http.ts';
import { PendingError, PendingSignIns, viewOf, type PendingView } from '../../mcp/pending.ts';
import { NotFoundError, UsageError } from './errors.ts';

export type SignInAction = 'list' | 'approve' | 'deny';

export interface SignInsInput {
  action?: SignInAction;
  /** The request's label (as on the sign-in page) or id. */
  request?: string;
  /** Where the decision is made, recorded on the request: cli or app. */
  by?: string;
}

export interface SignInsResult {
  /** Requests waiting or decided and not yet finished, oldest first. */
  pending: PendingView[];
  /** The request just decided. */
  decided?: PendingView;
}

export const pendingSignIns = (env: Environment, now?: () => number) =>
  new PendingSignIns(path.join(httpStateDir(env), 'pending.json'), now);

export async function signInsCommand(env: Environment, input: SignInsInput = {}): Promise<SignInsResult> {
  const store = pendingSignIns(env);
  const action = input.action ?? 'list';
  if (action !== 'list' && action !== 'approve' && action !== 'deny') {
    throw new UsageError(`Unknown action ${String(action)}: use list, approve or deny.`);
  }
  let decided: PendingView | undefined;
  if (action !== 'list') {
    if (!input.request?.trim()) throw new UsageError(`Usage: agent-handoff mcp ${action} <label>`);
    try {
      decided = viewOf(
        await store.decide(input.request, action === 'approve' ? 'approved' : 'denied', input.by ?? 'cli'),
      );
    } catch (error) {
      if (error instanceof PendingError) {
        throw error.kind === 'not-found' ? new NotFoundError(error.message) : new UsageError(error.message);
      }
      throw error;
    }
  }
  const pending = (await store.list()).map(viewOf);
  return { pending, ...(decided ? { decided } : {}) };
}
