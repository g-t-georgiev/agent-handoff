// The first-run tour: its steps and where each card goes. Kept free of React so
// it can be tested on its own; Tour.tsx draws it.

export type TourView = 'sessions' | 'teams' | 'agents' | 'mcp' | 'meshy';

export interface TourStep {
  /** The tab to show for this step. */
  view: TourView;
  /** The `data-tour` value of the element to point at; none for a card in the middle. */
  target?: string;
  title: string;
  text: string;
}

/** localStorage key: set once the tour was finished or closed. */
export const TOUR_KEY = 'agent-handoff.tour';

export const MANUAL_URL = 'https://github.com/g-t-georgiev/agent-handoff/blob/dev/docs/MANUAL.md';

export const TOUR_STEPS: readonly TourStep[] = [
  {
    view: 'sessions',
    title: 'Welcome to agent-handoff',
    text: 'It finds the work your AI agents did, writes it up so another agent or account can carry on, connects your agents, and lets several of them work as a team. This tour shows where everything is. It takes a minute.',
  },
  {
    view: 'sessions',
    target: 'agent-bar',
    title: 'Your agents',
    text: 'Every agent agent-handoff knows, and whether it was found on this computer. Hover over one to see where.',
  },
  {
    view: 'sessions',
    target: 'projects',
    title: 'Projects',
    text: 'Each project is a folder your agents worked in, or a web project you imported, newest first. Pick one to see its sessions; click a session to read it.',
  },
  {
    view: 'sessions',
    target: 'export',
    title: 'Export a handover',
    text: 'Tick the sessions you want (or none for all), choose a folder and press Export. You get a handover bundle: start with PROJECT_HANDOVER/START_HERE.md. From here you can also prepare it for claude.ai, ChatGPT, Gemini, Claude Code or Codex, and copy prompts that ask the agent who did the work to fill in the rest.',
  },
  {
    view: 'sessions',
    target: 'import',
    title: 'Bring in web chats',
    text: 'Import the data export of claude.ai, ChatGPT or Gemini (a zip you request on the website). Its chats then show up as projects. Rescan looks for new sessions and agents.',
  },
  {
    view: 'teams',
    target: 'rooms',
    title: 'Team rooms',
    text: 'Agents and people work together in rooms: a task board, a team chat and shared files. Each room is a channel of the exchange. Make one with the box below the list.',
  },
  {
    view: 'teams',
    target: 'new-team',
    title: 'New team',
    text: 'A wizard that sets up a project team: its members, roles, rules, which model handles which kind of task, budgets and who reviews the work.',
  },
  {
    view: 'teams',
    target: 'team-setup',
    title: 'Team setup',
    text: 'The hub settings: approve web chats that sign in, give agents identities, choose which agents wake on this computer, invite people, back up, and work with a hub on another computer.',
  },
  {
    view: 'agents',
    target: 'agents-panel',
    title: 'Connect your agents',
    text: 'Let Claude Code, Codex, Gemini CLI and others use agent-handoff. Every change is shown first and written only when you press Confirm; the file is backed up.',
  },
  {
    view: 'mcp',
    target: 'mcp-panel',
    title: 'MCP servers',
    text: 'The tool servers each agent uses. Add one to several agents at once, or remove it, the same careful way.',
  },
  {
    view: 'meshy',
    target: 'meshy-panel',
    title: 'Meshy',
    text: 'If you make 3D models with Meshy: your credits, your tasks, and an export of models and textures before their links expire. It needs MESHY_API_KEY in the environment.',
  },
  {
    view: 'sessions',
    target: 'tour-button',
    title: 'Come back any time',
    text: 'Press ? to see this tour again. The manual explains every screen and command, step by step.',
  },
];

export interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** Where the card goes: below the target if it fits, else above, else beside it; always inside the window. */
export function placeCard(
  target: Rect | undefined,
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 12,
): { top: number; left: number; side: 'below' | 'above' | 'center' } {
  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, Math.max(min, max)));
  const margin = 8;
  if (!target) {
    return {
      top: clamp((viewport.height - card.height) / 2, margin, viewport.height - card.height - margin),
      left: clamp((viewport.width - card.width) / 2, margin, viewport.width - card.width - margin),
      side: 'center',
    };
  }
  const left = clamp(target.left + target.width / 2 - card.width / 2, margin, viewport.width - card.width - margin);
  const below = target.top + target.height + gap;
  if (below + card.height <= viewport.height - margin) return { top: below, left, side: 'below' };
  const above = target.top - gap - card.height;
  if (above >= margin) return { top: above, left, side: 'above' };
  // A tall target (a whole panel): lay the card over its lower part.
  return {
    top: clamp(viewport.height - card.height - margin * 3, margin, viewport.height - card.height - margin),
    left,
    side: 'center',
  };
}
