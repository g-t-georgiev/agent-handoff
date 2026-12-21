// Team tools: a member's brief, the roster for coordinators, and change proposals
// (docs/TEAM_ORCHESTRATION.md, phase 2).
//
//   get_brief             the caller's charter: rules, rule files as the operator
//                         applied them, role, tiers, budget, review duties, team
//   get_team              a project's roster; coordinators only
//   get_usage             a project's usage and today's budgets; coordinators only
//   get_standup           done, in progress, in review and blocked work; coordinators only
//   propose_team_change   a task for the operator with the change attached;
//                         coordinators only. No tool applies configuration.
//
// Over the live link these exist only for callers that proved an identity, and
// always answer for that identity. Locally (stdio, the user's own computer) the
// agent names the member it works as.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Environment } from '../core/env.ts';
import { ExchangeError } from '../core/exchange/exchange.ts';
import { mayUse } from '../core/exchange/identities.ts';
import { briefsFor, briefText, rosterFor } from '../core/team/brief.ts';
import { TeamError } from '../core/team/check.ts';
import { proposeTeamChange } from '../core/team/propose.ts';
import { buildWorkBrief, type WaitingWork } from '../core/team/work-brief.ts';
import { REPORT_BY, teamCommand, type TeamReportResult, type TeamStandupResult } from '../cli/commands/team.ts';

const text = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

async function guard(run: () => Promise<ReturnType<typeof text>>) {
  try {
    return await run();
  } catch (error) {
    return text(
      error instanceof TeamError || error instanceof ExchangeError
        ? error.message
        : 'The team tools could not do that.',
      true,
    );
  }
}

/** Who calls: a proven identity over the live link, or a local agent naming its member. */
export type TeamCaller = { identity: string; channels: string[] } | { local: true; name: () => string };

export function registerTeamTools(server: McpServer, env: Environment, caller: TeamCaller): void {
  const remote = !('local' in caller);
  const project = z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,39}$/)
    .describe('The project, as its team configuration names it');
  const who = (member?: string) => {
    if (remote) return caller.identity;
    if (!member) throw new TeamError('Say which member or identity you work as (member).');
    return member;
  };

  server.registerTool(
    'get_brief',
    {
      title: 'Get my brief',
      description:
        'Your charter for a project: the team rules and your own, the rule files as the operator applied them, your role, tiers, budget, review duties and teammates, and the tasks waiting for you. Read it before working on a team project. With task: the brief for that task (its details, criteria, comments and files, and how to return the work). Without project or channel: every project you are on.',
      inputSchema: {
        project: project.optional(),
        channel: z.string().optional().describe('Only the projects working in this channel'),
        ...(remote ? {} : { member: z.string().max(40).describe('The member or identity you work as') }),
        format: z.enum(['text', 'json']).default('text'),
        task: z.number().int().positive().optional().describe('A task waiting for you: its brief'),
      },
      annotations: { readOnlyHint: true },
    },
    (args: { project?: string; channel?: string; member?: string; format: 'text' | 'json'; task?: number }) =>
      guard(async () => {
        const name = who(args.member);
        if (remote && args.channel && !mayUse(caller, args.channel))
          throw new TeamError(`No access to channel ${args.channel}.`);
        if (args.task !== undefined) {
          const projects = await briefsFor(env, name, {
            ...(args.project ? { project: args.project } : {}),
            ...(args.channel ? { channel: args.channel.toLowerCase() } : {}),
          });
          if (projects.length !== 1) {
            throw new TeamError(
              projects.length ? 'Name the project (or channel) of the task.' : `${name} is not on a team here.`,
            );
          }
          const { brief } = await buildWorkBrief(env, {
            project: projects[0]!.project,
            member: name,
            task: args.task,
            ...(args.channel ? { channel: args.channel.toLowerCase() } : {}),
          });
          if (!brief) throw new TeamError(`No task ${args.task}.`);
          if (remote && !mayUse(caller, brief.channel)) throw new TeamError(`No access to channel ${brief.channel}.`);
          const { charter: _c, text: body, ...rest } = brief;
          return text(args.format === 'json' ? rest : body);
        }
        const briefs = await briefsFor(env, name, {
          ...(args.project ? { project: args.project } : {}),
          ...(args.channel ? { channel: args.channel.toLowerCase() } : {}),
        });
        if (!briefs.length) {
          return text(
            `${name} is not a member of ${args.project ?? (args.channel ? `a team in ${args.channel}` : 'any team')} on this hub.`,
          );
        }
        if (args.format === 'json') return text(briefs);
        // Each charter, then the tasks waiting for this member in that project.
        const parts: string[] = [];
        for (const b of briefs) {
          const { waiting } = await buildWorkBrief(env, { project: b.project, member: b.member }).catch(() => ({
            waiting: [] as WaitingWork[],
          }));
          const mine = waiting.filter((w) => !remote || mayUse(caller, w.channel));
          parts.push(
            briefText(b) +
              (mine.length
                ? `\n## Waiting for you\n\n${mine.map((w) => `- #${w.task.id} ${w.task.title} (channel ${w.channel}${w.task.tier ? `, tier ${w.task.tier}` : ''}); get_brief with task ${w.task.id} gives its brief`).join('\n')}\n`
                : '\nNothing waits for you on the board now.\n'),
          );
        }
        return text(parts.join('\n---\n\n'));
      }),
  );

  server.registerTool(
    'get_team',
    {
      title: 'Get the team roster',
      description:
        "A project's roster for its coordinators: each member's identity, role, kind, skills, tiers, paths and write access, the lead, tiers, review and budgets. Use it to assign work to members who fit.",
      inputSchema: {
        project,
        ...(remote
          ? {}
          : { member: z.string().max(40).optional().describe('The member you work as; left out locally, any roster') }),
      },
      annotations: { readOnlyHint: true },
    },
    (args: { project: string; member?: string }) =>
      guard(async () => text(await rosterFor(env, args.project, remote ? caller.identity : args.member))),
  );

  server.registerTool(
    'get_usage',
    {
      title: 'Get usage and budgets',
      description:
        "A project's tokens and cost per member, tier, model or day, and where it stands against today's budgets. Coordinators only. Use it before assigning large work.",
      inputSchema: {
        project,
        since: z.string().max(40).optional().describe('From this date (default: the last 7 days)'),
        by: z.enum(REPORT_BY).optional().describe('How to group it (default: member)'),
        ...(remote
          ? {}
          : {
              member: z.string().max(40).optional().describe('The member you work as; left out locally, any project'),
            }),
      },
      annotations: { readOnlyHint: true },
    },
    (args: { project: string; since?: string; by?: (typeof REPORT_BY)[number]; member?: string }) =>
      guard(async () => {
        // The roster check refuses anyone but the project's coordinators.
        await rosterFor(env, args.project, remote ? caller.identity : args.member);
        const { action: _a, ...report } = (await teamCommand(env, {
          action: 'report',
          project: args.project,
          ...(args.since ? { since: args.since } : {}),
          ...(args.by ? { by: args.by } : {}),
        })) as TeamReportResult;
        return text(report);
      }),
  );

  server.registerTool(
    'get_standup',
    {
      title: 'Get the standup',
      description:
        "A project's standup: what was done since yesterday (or since a date), what is in progress and in review, what is blocked and why, and budget refusals. Coordinators only. Use it to plan the day and unblock work.",
      inputSchema: {
        project,
        since: z.string().max(40).optional().describe('From this date (default: the last 24 hours)'),
        ...(remote
          ? {}
          : {
              member: z.string().max(40).optional().describe('The member you work as; left out locally, any project'),
            }),
      },
      annotations: { readOnlyHint: true },
    },
    (args: { project: string; since?: string; member?: string }) =>
      guard(async () => {
        await rosterFor(env, args.project, remote ? caller.identity : args.member);
        const result = (await teamCommand(env, {
          action: 'standup',
          project: args.project,
          ...(args.since ? { since: args.since } : {}),
        })) as TeamStandupResult;
        return text(result.standup);
      }),
  );

  server.registerTool(
    'propose_team_change',
    {
      title: 'Propose a team change',
      description:
        "Ask the operator to change a project's team configuration: members, rules, tiers, budgets or review. It becomes a task for the user with the change attached; only the operator applies it. Coordinators only.",
      inputSchema: {
        project,
        summary: z.string().min(1).max(4000).describe('What to change and why'),
        config: z
          .string()
          .max(200_000)
          .optional()
          .describe('The whole proposed team.json, so the change can be shown exactly'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    (args: { project: string; summary: string; config?: string }) =>
      guard(async () =>
        text(
          await proposeTeamChange(env, {
            project: args.project,
            summary: args.summary,
            ...(args.config !== undefined ? { config: args.config } : {}),
            by: remote ? { name: caller.identity, remote: true, verified: true } : { name: caller.name(), local: true },
          }),
        ),
      ),
  );
}
