// The two configuration files of team orchestration (docs/TEAM_ORCHESTRATION.md, section 6):
//
//   hub policy      <data dir>/hub.json, written by the hub's operator only. The
//                   ceiling for every project: model aliases, which vendors and
//                   aliases projects may use, the largest budgets, default trust.
//   team config     .agent-handoff/team.json in a project's repository: roles,
//                   rules, tiers, budgets, reviews. It can only narrow hub policy.
//
// These zod schemas are the source; schema/team.schema.json and
// schema/hub.schema.json are generated from them (`bun run schemas`) so
// editors can validate the files, and a test keeps them in step.
// Unknown keys are refused, so a typo is an error rather than a silently
// ignored rule.

import { z } from 'zod';

export const VENDORS = ['claude', 'openai', 'google'] as const;
export type Vendor = (typeof VENDORS)[number];

/** Member kinds: a CLI agent woken by a runner, an API worker on the hub, a connector (a web chat or cloud session), a person, an outside agent the hub reaches over A2A. */
export const MEMBER_KINDS = ['cli', 'api', 'connector', 'person', 'a2a'] as const;
export const ROLES = ['coordinator', 'worker'] as const;

const name = (what: string) =>
  z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/,
      `${what}: 1 to 40 letters, digits, spaces, dots, dashes or underscores`,
    );
const key = (what: string) =>
  z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, `${what}: lowercase letters, digits and dashes`);
const channel = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'a channel: lowercase letters, digits and dashes');
const tokens = z.number().int().positive().max(1_000_000_000);
const rule = z.string().min(1).max(2000);
/** A path inside the repository: relative, forward slashes, no `..`. */
const repoPath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !/^([a-zA-Z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..'), {
    message: 'a path inside the repository: relative, without ..',
  });

const dailyBudget = z.object({ tokens }).strict();

// ---- hub policy ----

export const modelAliasSchema = z
  .object({
    vendor: z.enum(VENDORS),
    id: z.string().min(1).max(100).describe("The vendor's model id"),
    fallback: key('fallback').optional().describe('Alias to use when this model is not available to the account'),
    effort: z.enum(['low', 'medium', 'high']).optional().describe('Reasoning effort, where the CLI or API offers it'),
    price: z
      .object({
        input: z.number().nonnegative().max(10_000),
        output: z.number().nonnegative().max(10_000),
        cacheRead: z.number().nonnegative().max(10_000).optional(),
        cacheWrite: z.number().nonnegative().max(10_000).optional(),
      })
      .strict()
      .optional()
      .describe(
        'US dollars per million tokens, to estimate cost where the CLI reports tokens but no cost; keep it up to date',
      ),
  })
  .strict();

/** What the operator can be told about (core/team/notify.ts). */
export const NOTIFY_EVENTS = ['input-required', 'budget', 'sign-in', 'standup', 'brief'] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

export const notifyTargetSchema = z
  .object({
    name: key('target name').optional().describe('A name for the target, shown instead of its address'),
    url: z
      .string()
      .url()
      .refine((u) => u.startsWith('https://') || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(u), {
        message: 'an https address (or http on localhost)',
      })
      .optional()
      .describe('The webhook address; it may hold a token, so prefer urlEnv'),
    urlEnv: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'an environment variable name, such as SLACK_WEBHOOK_URL')
      .optional()
      .describe('The environment variable the webhook address is read from at send time'),
    format: z
      .enum(['json', 'slack', 'discord', 'ntfy'])
      .default('json')
      .describe('json: {text, event, project, channel, task}; slack: {text}; discord: {content}; ntfy: plain text'),
    events: z.array(z.enum(NOTIFY_EVENTS)).optional().describe('Only these events; all when left out'),
  })
  .strict()
  .refine((t) => Boolean(t.url) !== Boolean(t.urlEnv), { message: 'give url or urlEnv, one of them' });

export const hubPolicySchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1),
    models: z
      .record(key('model alias'), modelAliasSchema)
      .default({})
      .describe('Model aliases projects name in their tiers'),
    allow: z
      .object({
        vendors: z.array(z.enum(VENDORS)).optional().describe('Vendors projects may use; all when left out'),
        aliases: z
          .array(key('model alias'))
          .optional()
          .describe('Aliases projects may use; all defined ones when left out'),
      })
      .strict()
      .default({}),
    ceilings: z
      .object({
        daily: dailyBudget.optional().describe('The largest daily budget a project may set'),
        perTask: tokens.optional().describe('The largest per-task budget for any tier'),
      })
      .strict()
      .default({}),
    defaultTrust: z
      .enum(['remote', 'peer'])
      .default('remote')
      .describe('Trust for new identities; owner is never a default'),
    notify: z
      .array(notifyTargetSchema)
      .max(10)
      .default([])
      .describe('Webhooks told when work needs the operator: a task id and title, never contents'),
  })
  .strict();

export type HubPolicy = z.infer<typeof hubPolicySchema>;
export type ModelAlias = z.infer<typeof modelAliasSchema>;

// ---- team config ----

export const memberSchema = z
  .object({
    identity: name('identity').describe('The hub identity this member works as'),
    kind: z.enum(MEMBER_KINDS).default('cli'),
    vendor: z
      .enum(VENDORS)
      .optional()
      .describe("API members: whose API it calls; the key comes from the hub's environment"),
    role: z.enum(ROLES).default('worker'),
    skills: z.array(key('skill')).max(20).default([]),
    paths: z.array(repoPath).max(50).optional().describe('Where it may change files; checked after each run'),
    write: z.boolean().default(false).describe('May change files (CLI members, for trusted work)'),
    mayPost: z.boolean().default(false).describe('People: may create tasks in the team app'),
    agent: z
      .url({ protocol: /^https?$/ })
      .max(300)
      .optional()
      .describe('A2A members: the address of its agent card, or the base address it serves the card under'),
    keyEnv: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'keyEnv: an environment variable name such as PARTNER_A2A_TOKEN')
      .optional()
      .describe(
        'A2A members: the environment variable on the hub that holds its bearer token (read at run time, never stored)',
      ),
    runBy: name('runBy')
      .optional()
      .describe('Web chats: the person member who runs this chat; brief notices link to the task on their team page'),
    notify: z
      .array(key('target name'))
      .max(5)
      .optional()
      .describe(
        'Web chats: the hub notification targets told when work waits for it (all that take "brief" when left out)',
      ),
    tiers: z.array(key('tier')).max(10).optional().describe('Tiers it may run; all of the project tiers when left out'),
    rules: z.array(rule).max(50).default([]),
    budget: z.object({ daily: dailyBudget.optional() }).strict().optional(),
  })
  .strict();

export const teamConfigSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1),
    project: key('project'),
    channels: z.array(channel).min(1).max(20),
    lead: name('lead').optional().describe('The coordinator that decides when coordinators disagree'),
    leadWait: z
      .string()
      .regex(/^[1-9][0-9]{0,3}[smh]$/, 'a duration such as 90s, 15m or 2h')
      .optional()
      .describe('How long other coordinators wait for the lead'),
    rules: z
      .object({
        all: z.array(rule).max(100).default([]),
        files: z.array(repoPath).max(20).default([]).describe('Repository files whose text is added to every brief'),
      })
      .strict()
      .default({ all: [], files: [] }),
    tiers: z
      .record(key('tier'), z.partialRecord(z.enum(VENDORS), key('model alias')))
      .default({})
      .describe('Per tier, the model alias for each vendor'),
    budget: z
      .object({
        daily: dailyBudget.optional(),
        perTask: z.record(key('tier'), tokens).optional(),
      })
      .strict()
      .optional(),
    members: z.record(name('member'), memberSchema).refine((m) => Object.keys(m).length > 0, {
      message: 'at least one member',
    }),
    review: z
      .record(
        key('tier'),
        z.union([
          name('reviewer'),
          z
            .object({
              by: name('reviewer').describe('The member that reviews'),
              tier: key('tier').optional().describe("The tier the review runs on; the task's own when left out"),
            })
            .strict(),
          z.null(),
        ]),
      )
      .optional()
      .describe(
        'Per tier, the member that reviews before a task is done (null: none), or that member and the tier its review runs on',
      ),
    escalation: z
      .object({
        retryUp: z.number().int().min(0).max(3).default(1),
        maxAttempts: z.number().int().min(1).max(10).default(3),
        notify: z.array(z.string().min(1).max(40)).default([]),
      })
      .strict()
      .optional(),
  })
  .strict();

export type TeamConfig = z.infer<typeof teamConfigSchema>;
export type TeamMember = z.infer<typeof memberSchema>;

/** Who reviews a tier's tasks, and on which tier; undefined when nobody does. */
export function reviewOfTier(config: TeamConfig, tier: string): { by: string; tier?: string } | undefined {
  const set = config.review?.[tier];
  return typeof set === 'string' ? { by: set } : (set ?? undefined);
}

/** The JSON Schemas published in schema/ for editors. */
export function jsonSchemas(): { team: unknown; hub: unknown } {
  const publish = (schema: z.ZodType, id: string, title: string) => ({
    ...(z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12' }) as Record<string, unknown>),
    $id: `https://github.com/g-t-georgiev/agent-handoff/schema/${id}`,
    title,
  });
  return {
    team: publish(teamConfigSchema, 'team.schema.json', 'agent-handoff project team configuration'),
    hub: publish(hubPolicySchema, 'hub.schema.json', 'agent-handoff hub policy'),
  };
}
