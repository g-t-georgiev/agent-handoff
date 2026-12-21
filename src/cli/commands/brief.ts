// `brief`: what to paste into a web chat (docs/TEAM_ORCHESTRATION.md, phase 8a).
//
//   brief                                   work waiting for the web-chat members
//   brief --notify                          ... and tell the people who run those chats
//   brief <project> <member> [--task <id>]  the brief for that member's chat: its charter
//                                           and the task (the oldest waiting one by default)

import type { Environment } from '../../core/index.ts';
import { ExchangeError } from '../../core/exchange/exchange.ts';
import { briefText } from '../../core/team/brief.ts';
import { TeamError } from '../../core/team/check.ts';
import {
  buildWorkBrief,
  noticeWaitingChats,
  operatorNotes,
  waitingForChats,
  WorkBriefError,
  type WaitingWork,
  type WorkBrief,
} from '../../core/team/work-brief.ts';
import { UsageError } from './errors.ts';

export const BRIEF_USAGE = [
  'Use:',
  '  agent-handoff brief [--notify]                          Work waiting for web-chat members',
  "  agent-handoff brief <project> <member> [--task <id>]    The brief to paste into that member's chat",
].join('\n');

export interface BriefInput {
  project?: string;
  member?: string;
  task?: number | string;
  channel?: string;
  notify?: boolean;
}

export type BriefResult =
  | { action: 'waiting'; waiting: WaitingWork[]; told?: WaitingWork[] }
  | {
      action: 'brief';
      project: string;
      member: string;
      /** For the task; absent when nothing waits and no task was named. */
      brief?: Omit<WorkBrief, 'charter'>;
      /** The text to paste: the work brief, or the charter alone when nothing waits. */
      text: string;
      /** For the person: the model to pick and how to return an answer by hand. */
      notes: string[];
      waiting: WaitingWork[];
    };

export async function briefCommand(env: Environment, input: BriefInput = {}): Promise<BriefResult> {
  try {
    if (!input.project) {
      if (input.member) throw new UsageError(BRIEF_USAGE);
      const told = input.notify ? await noticeWaitingChats(env) : undefined;
      return { action: 'waiting', waiting: await waitingForChats(env), ...(told ? { told } : {}) };
    }
    if (!input.member) throw new UsageError(BRIEF_USAGE);
    let task: number | undefined;
    if (input.task !== undefined) {
      task = Number(String(input.task).replace(/^#/, ''));
      if (!Number.isInteger(task) || task < 1) throw new UsageError('--task is a task id.');
    }
    const { brief, waiting, charter } = await buildWorkBrief(env, {
      project: input.project,
      member: input.member,
      ...(task !== undefined ? { task } : {}),
      ...(input.channel ? { channel: input.channel } : {}),
    });
    if (!brief) {
      return {
        action: 'brief',
        project: input.project,
        member: charter.member,
        text: briefText(charter),
        notes: [`Nothing waits for ${charter.member} now; this is its charter alone.`],
        waiting,
      };
    }
    const { charter: _c, ...rest } = brief;
    return {
      action: 'brief',
      project: input.project,
      member: brief.member,
      brief: rest,
      text: brief.text,
      notes: [
        ...(brief.kind === 'connector'
          ? []
          : [`${brief.member} is a ${brief.kind} member; briefs are meant for web chats.`]),
        ...operatorNotes(brief),
        ...(waiting.length > 1
          ? [
              `${waiting.length - 1} more task(s) wait for ${brief.member}: ${waiting
                .filter((w) => w.task.id !== brief.task.id)
                .map((w) => `#${w.task.id}`)
                .join(', ')}.`,
            ]
          : []),
      ],
      waiting,
    };
  } catch (error) {
    throw error instanceof WorkBriefError || error instanceof TeamError || error instanceof ExchangeError
      ? new UsageError(error.message)
      : error;
  }
}
