// propose_team_change: a coordinator asks for a change to its team's configuration.
// The proposal becomes a task for the user (the hub's operator) in the project's
// first channel, with what would change attached. Only the operator applies it;
// no agent writes configuration (docs/TEAM_ORCHESTRATION.md, section 6.2).

import type { Environment } from '../env.ts';
import { Exchange } from '../exchange/exchange.ts';
import { USER_NAME } from '../exchange/identities.ts';
import { TaskBoard, type Actor } from '../exchange/tasks.ts';
import { memberOf } from './brief.ts';
import { parseJson, parseTeam, TeamError } from './check.ts';
import { diffConfig, type ConfigChange } from './diff.ts';
import { TeamStore } from './store.ts';

export interface Proposal {
  project: string;
  channel: string;
  task: number;
  changes: ConfigChange[];
}

const show = (value: unknown) => {
  const text = JSON.stringify(value);
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
};

/**
 * Posts a proposed change as a task for the operator. `by.coordinator` is checked here:
 * only a coordinator of the project (or the user, locally) may propose.
 */
export async function proposeTeamChange(
  env: Environment,
  input: { project: string; summary: string; config?: string; by: Actor & { local?: boolean } },
): Promise<Proposal> {
  const store = new TeamStore(env);
  const applied = await store.get(input.project);
  if (!applied) throw new TeamError(`No configuration applied for ${input.project}.`);
  if (!input.by.local) {
    const name = memberOf(applied.config, input.by.name);
    if (!name || applied.config.members[name]!.role !== 'coordinator') {
      throw new TeamError(`Only coordinators of ${input.project} propose changes to it.`);
    }
  }
  const summary = input.summary.trim();
  if (!summary) throw new TeamError('Say what to change and why.');
  let changes: ConfigChange[] = [];
  let proposed: string | undefined;
  if (input.config !== undefined) {
    const json = parseJson(input.config);
    const parsed = json.notes.length ? json : parseTeam(json.value);
    const first = parsed.notes[0];
    if (first || !('config' in parsed) || !parsed.config) {
      throw new TeamError(
        `The proposed configuration is not valid${first ? ` (${first.path}: ${first.message})` : ''}.`,
      );
    }
    if (parsed.config.project !== input.project)
      throw new TeamError(`The proposed configuration is for ${parsed.config.project}.`);
    changes = diffConfig(applied.config, parsed.config);
    if (!changes.length) throw new TeamError('The proposed configuration is the same as the applied one.');
    proposed = JSON.stringify(parsed.config, null, 2);
  }
  const lines = [
    `${input.by.name} proposes a change to the ${input.project} team configuration (version ${applied.version}):`,
    '',
    summary.slice(0, 4000),
  ];
  if (changes.length) {
    lines.push('', 'What would change:');
    for (const c of changes) {
      lines.push(
        c.change === 'added'
          ? `+ ${c.path}: ${show(c.to)}`
          : c.change === 'removed'
            ? `- ${c.path}`
            : `~ ${c.path}: ${show(c.from)} -> ${show(c.to)}`,
      );
    }
    lines.push('', 'The proposed team.json:', '', '```json', proposed!, '```');
  }
  lines.push(
    '',
    'Only the operator applies it: edit .agent-handoff/team.json in the repository, then agent-handoff team apply <file> --apply (or Team settings in the app).',
  );
  const channel = applied.config.channels[0]!;
  const task = await new TaskBoard(new Exchange(env)).post(channel, input.by, {
    title: `Team change for ${input.project}: ${summary.split('\n')[0]!.slice(0, 100)}`,
    text: lines.join('\n'),
    to: USER_NAME,
  });
  return { project: input.project, channel, task: task.id, changes };
}
