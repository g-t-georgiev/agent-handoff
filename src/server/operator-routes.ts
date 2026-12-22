// Which of the app's API routes are the hub's team commands (docs/TEAM_ORCHESTRATION.md, 9.1).
//
// With a remote hub set (`hub remote <url>`, Settings → Hub), the app sends these to
// that hub's operator API (/op/api/...) with the operator key; every other route is about
// this computer (sessions, exports, agents, MCP servers, the runner, tunnels) and stays
// local. The hub's operator API answers these and nothing else.

const TEAM_ROUTES: RegExp[] = [
  /^events$/,
  /^rooms(\/[^/]+)?$/,
  /^send$/,
  /^task$/,
  /^identities$/,
  /^identity$/,
  /^people$/,
  /^teams(\/.*)?$/,
  /^briefs$/,
  /^extensions$/,
  /^workers$/,
  /^a2a-members$/,
  /^audit$/,
  /^hub-notify-test$/,
  /^hub-policy$/,
  /^sign-ins$/,
  /^hub-backup$/,
];

export const isTeamRoute = (route: string) => TEAM_ROUTES.some((r) => r.test(route));
