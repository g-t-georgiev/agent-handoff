// What the hub has sent to outside A2A agents and is following (docs/TEAM_ORCHESTRATION.md, 8d).
//
//   <dataDir>/a2a-links.json   { links: [...], contexts: { "<identity>|<channel>": contextId } }
//
// A link ties a board task or chat message to the outside agent's task. The context is
// the agent's conversation for one member in one channel, so it keeps what it was told.

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../env.ts';
import { locked } from '../exchange/exchange.ts';

export interface A2ALink {
  identity: string;
  project: string;
  member: string;
  channel: string;
  kind: 'task' | 'message';
  /** Board task or message id. */
  id: number;
  /** The outside agent's task id. */
  remote: string;
  /** Its last state, as the agent reported it. */
  state: string;
  /** The last progress note passed on, so it is not repeated. */
  note?: string;
  /** The last question passed on to the card, so the same one is not asked twice. */
  question?: string;
  /** When the hub set the card to input-required: comments after it go back to the agent. */
  asked?: string;
  sent: string;
  /** Who posted the chat message, for the reply. */
  from?: string;
}

interface State {
  links: A2ALink[];
  contexts: Record<string, string>;
}

const MAX_LINKS = 500;
const file = (env: Environment) => path.join(env.dataDir, 'a2a-links.json');

async function load(env: Environment): Promise<State> {
  try {
    const value = JSON.parse(await fs.readFile(file(env), 'utf8')) as Partial<State>;
    return { links: value.links ?? [], contexts: value.contexts ?? {} };
  } catch {
    return { links: [], contexts: {} };
  }
}

export const contextKey = (identity: string, channel: string) => `${identity.toLowerCase()}|${channel}`;

export class A2ALinks {
  constructor(private readonly env: Environment) {}

  read(): Promise<State> {
    return load(this.env);
  }

  /** Changes the saved state under the data folder's lock. */
  change<T>(run: (state: State) => T): Promise<T> {
    return locked(this.env.dataDir, async () => {
      const state = await load(this.env);
      const result = run(state);
      state.links = state.links.slice(-MAX_LINKS);
      await fs.mkdir(this.env.dataDir, { recursive: true, mode: 0o700 });
      const temp = `${file(this.env)}.${process.pid}.tmp`;
      await fs.writeFile(temp, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
      await fs.rename(temp, file(this.env));
      return result;
    });
  }

  add(link: A2ALink, contextId?: string) {
    return this.change((s) => {
      s.links.push(link);
      if (contextId) s.contexts[contextKey(link.identity, link.channel)] = contextId;
    });
  }

  update(match: Pick<A2ALink, 'channel' | 'kind' | 'id'>, patch: Partial<A2ALink>) {
    return this.change((s) => {
      const link = s.links.find((l) => l.channel === match.channel && l.kind === match.kind && l.id === match.id);
      if (link) Object.assign(link, patch);
    });
  }

  remove(match: Pick<A2ALink, 'channel' | 'kind' | 'id'>) {
    return this.change((s) => {
      s.links = s.links.filter((l) => !(l.channel === match.channel && l.kind === match.kind && l.id === match.id));
    });
  }

  setContext(identity: string, channel: string, contextId: string) {
    return this.change((s) => {
      s.contexts[contextKey(identity, channel)] = contextId;
    });
  }
}
