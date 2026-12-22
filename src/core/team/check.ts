// Checks a team configuration and a hub policy, and works out what a team may
// actually do on a hub: the stricter layer wins (hub policy, then project, then
// member), and every place the hub narrows the file is listed, so `team check`
// can say so (docs/TEAM_ORCHESTRATION.md, section 6).
//
//   error      the file cannot be applied as it is
//   narrowed   the hub allows less than the file asks; the effective
//              configuration has the smaller value
//   warning    it can be applied, but something will not work as it reads
//              (an identity that does not exist yet, a channel it cannot reach)

import type { z } from 'zod';
import type { IdentityView } from '../exchange/identities.ts';
import { hubPolicySchema, teamConfigSchema, VENDORS, type HubPolicy, type TeamConfig } from './schema.ts';

export type NoteLevel = 'error' | 'narrowed' | 'warning';

export interface ConfigNote {
  level: NoteLevel;
  /** Where in the file, e.g. members.Frontend.tiers. */
  path: string;
  message: string;
}

export class TeamError extends Error {}

const lower = (s: string) => s.toLowerCase();

function zodNotes(error: z.ZodError): ConfigNote[] {
  return error.issues.slice(0, 50).map((issue) => ({
    level: 'error',
    path: issue.path.map(String).join('.') || '(file)',
    message: issue.message,
  }));
}

/** Parses JSON text; a syntax error becomes a note. */
export function parseJson(text: string): { value?: unknown; notes: ConfigNote[] } {
  try {
    return { value: JSON.parse(text.replace(/^\uFEFF/, '')) as unknown, notes: [] };
  } catch (error) {
    return { notes: [{ level: 'error', path: '(file)', message: `Not valid JSON: ${(error as Error).message}` }] };
  }
}

/** Validates a team configuration against the schema. */
export function parseTeam(value: unknown): { config?: TeamConfig; notes: ConfigNote[] } {
  const parsed = teamConfigSchema.safeParse(value);
  return parsed.success ? { config: parsed.data, notes: [] } : { notes: zodNotes(parsed.error) };
}

/** Validates a hub policy against the schema and checks its aliases, fallbacks and allow lists. */
export function parsePolicy(value: unknown): { policy?: HubPolicy; notes: ConfigNote[] } {
  const parsed = hubPolicySchema.safeParse(value);
  if (!parsed.success) return { notes: zodNotes(parsed.error) };
  const policy = parsed.data;
  const notes: ConfigNote[] = [];
  for (const [alias, model] of Object.entries(policy.models)) {
    const seen = new Set([alias]);
    let next = model.fallback;
    while (next) {
      const target = policy.models[next];
      if (!target) {
        notes.push({ level: 'error', path: `models.${alias}.fallback`, message: `No model alias ${next}.` });
        break;
      }
      if (target.vendor !== model.vendor) {
        notes.push({
          level: 'error',
          path: `models.${alias}.fallback`,
          message: `${next} is a ${target.vendor} model; a fallback stays with ${model.vendor}.`,
        });
        break;
      }
      if (seen.has(next)) {
        notes.push({
          level: 'error',
          path: `models.${alias}.fallback`,
          message: 'The fallbacks go round in a circle.',
        });
        break;
      }
      seen.add(next);
      next = target.fallback;
    }
  }
  for (const alias of policy.allow.aliases ?? []) {
    if (!policy.models[alias])
      notes.push({ level: 'error', path: 'allow.aliases', message: `No model alias ${alias}.` });
  }
  return notes.some((n) => n.level === 'error') ? { notes } : { policy, notes };
}

/** The policy of a hub without hub.json: no models yet, every vendor allowed, no ceilings, new identities remote. */
export const DEFAULT_POLICY: HubPolicy = hubPolicySchema.parse({ version: 1 });

/** True when the hub lets projects use this alias. */
export function aliasAllowed(policy: HubPolicy, alias: string): boolean {
  const model = policy.models[alias];
  if (!model) return false;
  if (policy.allow.vendors && !policy.allow.vendors.includes(model.vendor)) return false;
  return !policy.allow.aliases || policy.allow.aliases.includes(alias);
}

export interface TeamCheck {
  /** False when any note is an error. */
  ok: boolean;
  notes: ConfigNote[];
  /** The configuration as the hub would run it: narrowed where the hub allows less. Absent when the file has errors. */
  effective?: TeamConfig;
}

/**
 * Checks a parsed team configuration against a hub policy and, when given, the hub's identities.
 * Never changes `config`; the narrowed copy is `effective`.
 */
export function checkTeam(config: TeamConfig, policy: HubPolicy, identities?: IdentityView[]): TeamCheck {
  const notes: ConfigNote[] = [];
  const error = (path: string, message: string) => notes.push({ level: 'error', path, message });
  const narrowed = (path: string, message: string) => notes.push({ level: 'narrowed', path, message });
  const warning = (path: string, message: string) => notes.push({ level: 'warning', path, message });
  const effective = structuredClone(config);

  // Tiers: each alias must exist on the hub and belong to the vendor it is listed under.
  for (const [tier, byVendor] of Object.entries(config.tiers)) {
    for (const vendor of VENDORS) {
      const alias = byVendor[vendor];
      if (!alias) continue;
      const path = `tiers.${tier}.${vendor}`;
      const model = policy.models[alias];
      if (!model) {
        error(path, `This hub has no model alias ${alias}. The operator defines aliases in hub policy.`);
      } else if (model.vendor !== vendor) {
        error(path, `${alias} is a ${model.vendor} model, listed under ${vendor}.`);
      } else if (!aliasAllowed(policy, alias)) {
        narrowed(path, `Hub policy does not allow ${alias}; ${tier} tasks get no ${vendor} model.`);
        delete effective.tiers[tier]![vendor];
      }
    }
    if (!Object.keys(effective.tiers[tier] ?? {}).length && Object.keys(byVendor).length) {
      warning(`tiers.${tier}`, `No model this hub allows is left for the ${tier} tier.`);
    }
  }
  const tiers = new Set(Object.keys(config.tiers));

  // Budgets: the hub's ceilings, then the project's.
  const ceilingDaily = policy.ceilings.daily?.tokens;
  const projectDaily = config.budget?.daily?.tokens;
  if (ceilingDaily && projectDaily && projectDaily > ceilingDaily) {
    narrowed('budget.daily.tokens', `The hub allows at most ${ceilingDaily} tokens a day.`);
    effective.budget!.daily = { tokens: ceilingDaily };
  }
  if (ceilingDaily && !projectDaily) {
    narrowed('budget.daily.tokens', `No daily budget set; the hub's ceiling of ${ceilingDaily} tokens applies.`);
    effective.budget = { ...effective.budget, daily: { tokens: ceilingDaily } };
  }
  for (const [tier, value] of Object.entries(config.budget?.perTask ?? {})) {
    const path = `budget.perTask.${tier}`;
    if (!tiers.has(tier)) error(path, `No tier ${tier} in tiers.`);
    const ceiling = policy.ceilings.perTask;
    if (ceiling && value > ceiling) {
      narrowed(path, `The hub allows at most ${ceiling} tokens per task.`);
      effective.budget!.perTask![tier] = ceiling;
    }
  }
  const dailyLimit = effective.budget?.daily?.tokens;

  // Members.
  const members = Object.entries(config.members);
  const memberNames = new Map(members.map(([name]) => [lower(name), name]));
  const byIdentity = new Map<string, string>();
  const hubIdentities = identities ? new Map(identities.map((i) => [lower(i.name), i])) : undefined;
  for (const [name, member] of members) {
    const path = `members.${name}`;
    const other = byIdentity.get(lower(member.identity));
    if (other) error(`${path}.identity`, `${member.identity} is already member ${other}; one identity is one member.`);
    byIdentity.set(lower(member.identity), name);
    for (const tier of member.tiers ?? []) {
      if (!tiers.has(tier)) error(`${path}.tiers`, `No tier ${tier} in tiers.`);
    }
    if (member.write && member.kind !== 'cli') {
      narrowed(`${path}.write`, `Only CLI members change files; a ${member.kind} member does not.`);
      effective.members[name]!.write = false;
    }
    if (member.runBy !== undefined) {
      const runner = Object.entries(config.members).find(([n]) => n.toLowerCase() === member.runBy!.toLowerCase());
      if (member.kind !== 'connector') {
        warning(`${path}.runBy`, 'Only web chats (kind connector) are run by a person.');
      } else if (!runner) {
        error(`${path}.runBy`, `${member.runBy} is not a member of this team.`);
      } else if (runner[1].kind !== 'person') {
        error(
          `${path}.runBy`,
          `${runner[0]} is a ${runner[1].kind} member; runBy names a person (kind person) who signs in to the hub.`,
        );
      }
    }
    for (const target of member.notify ?? []) {
      if (!policy.notify.some((t) => t.name === target)) {
        warning(`${path}.notify`, `Hub policy has no notification target named ${target}; nobody is told.`);
      }
    }
    if (member.notify?.length && member.kind !== 'connector') {
      warning(`${path}.notify`, 'Only web chats (kind connector) are told about waiting work.');
    }
    if (member.kind === 'api') {
      if (!member.vendor) error(`${path}.vendor`, 'An API member needs a vendor: claude, openai or google.');
      else {
        if (policy.allow.vendors && !policy.allow.vendors.includes(member.vendor)) {
          error(`${path}.vendor`, `This hub does not allow ${member.vendor}.`);
        }
        const usable = [...tiers].filter(
          (tier) => config.tiers[tier]?.[member.vendor!] && (!member.tiers?.length || member.tiers.includes(tier)),
        );
        if (!usable.length) {
          error(`${path}.vendor`, `No tier it may run names a model for ${member.vendor}; an API member needs one.`);
        }
      }
    } else if (member.vendor && member.kind !== 'connector') {
      warning(`${path}.vendor`, 'Only API members and web chats use a vendor; CLI members follow their run config.');
    }
    if (member.kind === 'a2a') {
      if (!member.agent) error(`${path}.agent`, 'An A2A member needs the address of its agent card.');
      else {
        const url = new URL(member.agent);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if (url.protocol !== 'https:' && !local) {
          error(`${path}.agent`, 'An outside agent is reached over https only.');
        }
      }
      if (member.role === 'coordinator') {
        warning(
          `${path}.role`,
          'An A2A agent takes tasks and answers chat; it cannot act on the board as a coordinator.',
        );
      }
    } else if (member.agent || member.keyEnv) {
      warning(`${path}.agent`, 'Only A2A members (kind a2a) have an agent address and keyEnv.');
    }
    if (member.paths?.length && !member.write) {
      warning(`${path}.paths`, 'Paths only matter for a member that may write.');
    }
    const memberDaily = member.budget?.daily?.tokens;
    if (memberDaily && dailyLimit && memberDaily > dailyLimit) {
      narrowed(`${path}.budget.daily.tokens`, `More than the project's ${dailyLimit} tokens a day; that is its limit.`);
      effective.members[name]!.budget = { daily: { tokens: dailyLimit } };
    }
    if (hubIdentities) {
      const identity = hubIdentities.get(lower(member.identity));
      if (!identity) {
        warning(
          `${path}.identity`,
          `No identity ${member.identity} on this hub yet; the member cannot work until it exists.`,
        );
      } else if (!identity.channels.includes('*')) {
        const missing = config.channels.filter((c) => !identity.channels.includes(c));
        if (missing.length) {
          warning(
            `${path}.identity`,
            `${identity.name} cannot reach ${missing.join(', ')}; give it the channels on the hub.`,
          );
        }
      }
    }
  }
  const coordinators = members.filter(([, m]) => m.role === 'coordinator').map(([n]) => n);
  if (!coordinators.length) warning('members', 'No coordinator: nobody plans and assigns the work.');
  if (config.lead) {
    const lead = memberNames.get(lower(config.lead));
    if (!lead) error('lead', `No member ${config.lead}.`);
    else if (config.members[lead]!.role !== 'coordinator') error('lead', `${lead} is not a coordinator.`);
  }
  if (config.leadWait && !config.lead) warning('leadWait', 'leadWait has no effect without a lead.');

  for (const [tier, reviewer] of Object.entries(config.review ?? {})) {
    const path = `review.${tier}`;
    if (!tiers.has(tier)) error(path, `No tier ${tier} in tiers.`);
    if (reviewer === null) continue;
    const { by, tier: on = tier } = typeof reviewer === 'string' ? { by: reviewer } : reviewer;
    const name = memberNames.get(lower(by));
    if (!name) error(path, `No member ${by}.`);
    if (!tiers.has(on)) {
      if (on !== tier) error(`${path}.tier`, `No tier ${on} in tiers.`);
    } else if (name && config.members[name]!.tiers?.length && !config.members[name]!.tiers!.includes(on)) {
      warning(path, `${name} may not run ${on} tasks, so its reviews run on the nearest tier it may run.`);
    }
  }

  const ok = !notes.some((n) => n.level === 'error');
  return { ok, notes, ...(ok ? { effective } : {}) };
}

/** Parses and checks team configuration text in one go. */
export function checkTeamText(
  text: string,
  policy: HubPolicy,
  identities?: IdentityView[],
): TeamCheck & { config?: TeamConfig } {
  const json = parseJson(text);
  if (json.notes.length) return { ok: false, notes: json.notes };
  const parsed = parseTeam(json.value);
  if (!parsed.config) return { ok: false, notes: parsed.notes };
  return { ...checkTeam(parsed.config, policy, identities), config: parsed.config };
}
