// The app runs in one of two modes:
//
// - the operator's app (`agent-handoff serve` on their PC): everything, under /api;
// - the team app the hub serves to people on a team (/team/): their rooms only,
//   under /team/api, signed in with a passkey (mcp/people-http.ts).

export const peopleMode = typeof location !== 'undefined' && location.pathname.startsWith('/team');

/** The API path for this mode: /api/... in the operator's app, /team/api/... for people. */
export const apiPath = (path: string) => (peopleMode && path.startsWith('/api/') ? `/team${path}` : path);

export interface PersonInfo {
  identity: string;
  teams: Array<{ project: string; member: string; channels: string[]; mayPost: boolean }>;
  channels: string[];
  expires: string;
}

let person: PersonInfo | undefined;

/** The signed-in person (people mode). */
export const setPerson = (value: PersonInfo | undefined) => {
  person = value;
};
export const currentPerson = () => person;

/** Whether this person may create tasks in a room. */
export const mayPostIn = (channel: string) =>
  !peopleMode || Boolean(person?.teams.some((t) => t.mayPost && t.channels.includes(channel)));
