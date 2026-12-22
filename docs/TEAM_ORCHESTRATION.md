# Design: a team of agents, wherever they run

Status: proposal (December 2026). Nothing here is built yet unless it says so.

Decided: both alternatives to automated browser chats are in scope: API workers (phase 6) for unattended work, and briefs plus a click-driven browser extension (phase 8a and 8c) for a person's own signed-in chats. Automated driving of chats stays out (section 10).

## 1. Goal

Run AI agents the way a lead runs a team of people:

- Agents take part whatever their vendor (Claude, OpenAI, Google), wherever they run (this computer, a teammate's computer, a cloud sandbox, a browser tab) and whichever account they belong to.
- One place authorizes them, holds the work and enforces the rules: the **hub**. It runs on an always-on host, not on one person's PC.
- A **master** agent (a Claude session) plans the work, splits it into tasks, assigns them, reviews results and reports to the person in charge.
- Each project has its own rules, roles and budgets, set in a **configuration file**, not in code.
- Each task gets a **complexity tier**, and the tier chooses the model the worker runs on, so tokens and credits go where they are needed.

## 2. Principles

1. **Cheap dispatch, expensive judgment.** The hub's code does everything mechanical: routing, permissions, budgets, retries, waking agents, limits. It costs no tokens. The master is asked only for decisions: planning, assignment, review and escalation. The master is woken by events or on a schedule; it never polls.
2. **Hard rules in the hub, soft rules in the prompt.** What the hub can check (channels, write access, budgets, allowed models, changed paths) it enforces. What it can't (style, scope, quality) goes into the agent's brief and is checked by review.
3. **Configuration, not code.** Rules, roles, tiers, model choices and budgets come from per-project files. The hub only sets the ceiling.
4. **The CLI is the source of truth.** As the rest of agent-handoff: every operation starts as a command in `src/cli/commands/` that returns plain data. The master, the UI, scripts and the MCP tools all call the same functions.
5. **Preview, then apply.** Every change to configuration, every wake-up and every spend is shown first and done only with `--apply`, as today.
6. **Secrets stay out.** API keys come only from environment variables at run time. Everything that reaches the exchange goes through the redactor.

## 3. Where we are

Built (v0.3.0 and the `bridge` work after it):

| Piece          | What it does today                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exchange       | Channels with messages, acks and versioned files in `~/.agent-handoff/exchange/<channel>/`, behind a file lock.                                      |
| Task board     | A2A states (submitted, working, input-required, completed, failed, canceled, rejected); one winner per claim; result files pinned to a version.      |
| Identities     | Named agents with channel lists; a key (`ahk_...`) or a bound OAuth client; `identity policy --unbound none`. `Actor.admin` exists for the user.     |
| Runner         | Wakes Claude Code, Codex CLI and Gemini CLI **on the hub's own computer** for work addressed to them; read-only by default; output redacted.         |
| Live link      | `mcp serve --http` on 127.0.0.1 behind Tailscale Funnel or Cloudflare (`tunnel`); OAuth 2.1 with PKCE, approved with a code shown in the terminal.   |
| Remote marking | Everything that arrives over HTTP is `remote`, including agents that use a key. Remote work wakes local agents only with `--from-remote`, read-only. |

What blocks the goal:

1. The hub is a folder on one computer. When it sleeps, the team stops.
2. Sign-in approval needs the terminal that runs the server.
3. All HTTP callers are equally untrusted, so an agent on another machine can never hand write work to anyone.
4. The runner only wakes agents on the hub's computer.
5. There is no role above "may use these channels": no coordinator, no members, no rules, no tiers, no budgets.
6. Models are whatever each agent's default is.
7. Nothing records what a task cost.

## 4. Concepts

| Term            | Meaning                                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hub**         | One agent-handoff server, always on. Holds the exchange, identities, project configurations, usage records and policy. The one place anything signs in.                                            |
| **Operator**    | The person who runs the hub. Only the operator changes hub policy, approves sign-ins and applies project configurations.                                                                           |
| **Identity**    | A credential: who an agent is (key or OAuth client). Hub-wide. Exists today.                                                                                                                       |
| **Project**     | A unit of work with its own channels, team configuration and budget.                                                                                                                               |
| **Member**      | An identity's role in one project: skills, paths, tiers, rules, budget. One identity can be a member of several projects, with a different role in each.                                           |
| **Master**      | A member with the `coordinator` role. Plans, assigns, reviews, reports. A project can have several (a cloud chat, a local session, an API worker) on one board.                                    |
| **Worker**      | Any other member.                                                                                                                                                                                  |
| **Worker kind** | `cli` (Claude Code, Codex CLI, Gemini CLI, woken by a runner), `api` (the hub calls a vendor API), `connector` (a web chat or cloud session signed in over OAuth), `human` (a person, in the app). |
| **Tier**        | A task's complexity: `light`, `standard` or `heavy`. Chooses the model.                                                                                                                            |
| **Model alias** | A short name (`claude-small`, `openai-large`) that hub policy maps to a vendor's model id, so projects never name model ids directly.                                                              |
| **Brief**       | What a worker receives: its charter (rules), the task, the acceptance criteria and the files it needs.                                                                                             |

## 5. Architecture

```
                         ┌──────────────────────────────┐
   you ── chat ────────▶ │ Master                        │  claude.ai Project chat, Claude Code
                         │ (coordinator member)          │  on the web, or an API worker (phase 6)
                         └──────────────┬───────────────┘
                                        │ MCP over HTTPS, one sign-in
┌───────────────────────────────────────▼───────────────────────────────────────┐
│ Hub (always on: a small VPS or container)                                      │
│  exchange · task board · identities · hub policy · project configs ·           │
│  router (tier → model) · budgets · usage log · notifier · API workers          │
└──────┬──────────────────────┬──────────────────────┬──────────────────────┬───┘
       │ key                  │ key                  │ OAuth                │ vendor API
┌──────▼───────┐       ┌──────▼───────┐       ┌──────▼───────┐       ┌──────▼───────┐
│ Runner, PC A │       │ Runner, PC B │       │ ChatGPT /    │       │ API workers  │
│ Codex, Claude│       │ Gemini CLI   │       │ Gemini app / │       │ (on the hub) │
│ Code         │       │              │       │ claude.ai    │       │              │
└──────────────┘       └──────────────┘       └──────────────┘       └──────────────┘
```

The hub never reaches into a worker's computer. Runners on worker computers call out to the hub, so worker machines need no public address.

## 6. Project configuration

Rules are per project and live in files, never in code.

### 6.1 Two layers

1. **Hub policy** (`<data dir>/hub.json`, operator only). The ceiling for every project:
   - model aliases and the vendor model id behind each one, with fallbacks;
   - which vendors and aliases projects may use at all;
   - the largest budget any project may set;
   - default trust for new identities;
   - notification targets (phase 7).
2. **Project team configuration** (`.agent-handoff/team.json` in the project's repository, so it is versioned and reviewed like code). Roles, rules, tiers, budgets, reviews.

A project can only narrow what hub policy allows. A task can only narrow what its member allows. Where two layers disagree, the stricter one wins, and `team check` says so.

### 6.2 How a configuration reaches the hub

- `agent-handoff team check <file>` validates a file against the schema and against hub policy, and lists every place the hub would narrow it.
- `agent-handoff team apply <file>` previews the change (members added, rules changed, budgets moved); `--apply` stores it on the hub as the project's active configuration, with a version number and the file's hash.
- `agent-handoff team show <project>` and `team diff <project> <file>` show what is active.
- The master can **propose** a change (`propose_team_change`): it becomes a task for the operator with the diff attached. Only the operator applies it. No agent, remote or local, writes configuration.

The repository file is the source; the hub keeps the applied copy, so a worker that pushes a change to `team.json` changes nothing until the operator applies it.

### 6.3 Format

Decided: JSON with a published JSON Schema (`schema/team.schema.json`), because it needs no parser library, editors validate it, and the core already reads JSON everywhere.

One configuration per project (decided): no per-branch variants. A change on a branch takes effect only when the operator applies it.

### 6.4 Example

```json
{
  "$schema": "../schema/team.schema.json",
  "version": 1,
  "project": "racing-game",
  "channels": ["racing-game"],
  "lead": "Master",
  "leadWait": "15m",

  "rules": {
    "all": [
      "Work on a branch from origin/dev and open a pull request. Never push to dev or main.",
      "Write \"Unknown\" rather than guess."
    ],
    "files": ["CONTRIBUTING.md", "AGENTS.md"]
  },

  "tiers": {
    "light": { "claude": "claude-small", "openai": "openai-small", "google": "google-small" },
    "standard": { "claude": "claude-medium", "openai": "openai-medium", "google": "google-medium" },
    "heavy": { "claude": "claude-large", "openai": "openai-large", "google": "google-large" }
  },

  "budget": {
    "daily": { "tokens": 3000000 },
    "perTask": { "light": 60000, "standard": 400000, "heavy": 1500000 }
  },

  "members": {
    "Master": { "identity": "claude-ai-project", "kind": "connector", "role": "coordinator" },
    "Master-local": { "identity": "claude-code-pc-a", "kind": "cli", "role": "coordinator" },
    "Master-hub": { "identity": "claude-api-master", "kind": "api", "role": "coordinator", "tiers": ["standard"] },
    "Frontend": {
      "identity": "codex-pc-a",
      "skills": ["ui", "css", "react"],
      "paths": ["src/ui/**"],
      "write": true,
      "tiers": ["light", "standard"],
      "rules": ["Keep components under 200 lines."],
      "budget": { "daily": { "tokens": 800000 } }
    },
    "Researcher": {
      "identity": "gemini-api",
      "kind": "api",
      "skills": ["research", "writing"],
      "write": false,
      "tiers": ["light", "standard"]
    },
    "Reviewer": {
      "identity": "claude-reviewer",
      "skills": ["review"],
      "write": false,
      "tiers": ["standard", "heavy"]
    }
  },

  "review": { "light": null, "standard": "Reviewer", "heavy": "Reviewer" },
  "escalation": { "retryUp": 1, "maxAttempts": 3, "notify": ["operator"] }
}
```

`rules.files` names files in the repository whose text is added to every brief, so the project's existing instructions (`AGENTS.md`, `CONTRIBUTING.md`) are the rules and nothing is copied by hand.

### 6.5 Which rules the hub enforces

| Rule                     | Enforced by                                                                                         | Strength                     |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ---------------------------- |
| Channels                 | Every exchange tool (exists today)                                                                  | Hard                         |
| Write access             | The runner's launch arguments (exists today for local agents)                                       | Hard                         |
| Allowed tiers and models | The router: the hub refuses a claim or a launch outside them                                        | Hard                         |
| Budgets                  | The hub refuses claims and launches over budget                                                     | Hard                         |
| Paths (`paths`)          | The runner diffs the working tree after the run and fails the task if files outside `paths` changed | Checked after, not prevented |
| Review before done       | The task board: a task needing review cannot reach `completed` without the reviewer                 | Hard                         |
| Everything in `rules`    | The brief                                                                                           | Soft                         |

Paths are checked after the fact because Codex and Gemini CLI sandbox by folder, not by path. The runner never reverts work on its own; it fails the task and reports which files were outside.

## 7. Phases

Each phase lists what it adds, the commands, the data, the safety rules, the tests, its limits, and when it is done. Phases 1 to 4 give most of the value; the order is section 13.

### Phase 1: Reach

**Goal:** the hub runs without anyone's PC, agents on any computer can join with the right level of trust, and each computer wakes its own agents.

**1a. Hosted hub.**

- `AGENT_HANDOFF_DATA_DIR` overrides the data directory (today fixed at `~/.agent-handoff` in `src/core/env.ts`), so the hub's state sits on a persistent volume.
- `agent-handoff hub serve`: `mcp serve --http` for a host with no terminal attached. It listens on 127.0.0.1 by default; behind a reverse proxy, `--public-url` names the address it answers to (the allowed-host check in `src/mcp/http.ts` already covers this).
- `GET /health` for the host's checks; no contents.
- The documented deployment (decided): the standalone Linux binary on an always-on host, with Tailscale Funnel in front, exactly as `agent-handoff tunnel` does today on a PC. TLS ends on the host and the address stays the same, so connectors are added once. A reverse proxy works through `--public-url` but is not documented; a container image may follow later.
- **Where a hub can run.** The same software runs on that host (a team) or on a person's PC (one person, as today). A cloud session (claude.ai, Claude Code on the web) can't run a hub: it has no address others can reach and loses its files when it ends. Cloud and local sessions take part as members and as coordinators (1e) instead.
- `hub backup <file>`: a consistent copy of the data directory taken under the exchange lock.

**1b. Sign-in approval without a terminal.**

- Pending OAuth requests are written to `<data dir>/mcp-http/pending.json` instead of being held only in the server process.
- `agent-handoff mcp pending` lists them (client name, redirect host, time, code hash); `mcp approve <id>` and `mcp deny <id>` decide. The operator runs these over SSH, or on any machine with an operator key (1e).
- Five wrong attempts still cancel a request; pending requests expire after 10 minutes.
- Identity keys made in advance (`identity add ... --key`) keep working and need no approval.

**1c. Trust levels.** A new `trust` field on identities:

| Trust    | Who                                         | May post work that wakes write-enabled agents | Default for                  |
| -------- | ------------------------------------------- | --------------------------------------------- | ---------------------------- |
| `remote` | Web chats, unknown connectors               | No (read-only, and only with `--from-remote`) | OAuth connectors             |
| `peer`   | Agents the operator vouches for, with a key | Yes, if the target member has `write: true`   | Nothing: set by the operator |
| `owner`  | The operator's own tools                    | Yes                                           | The operator key             |

`identity trust <name> <level>` sets it. Raising an OAuth connector to `peer` needs `--confirm`, because whoever is signed in to that web account then directs write work.

**1d. Remote runner.**

- `agent-handoff runner --hub <url>` on a worker computer, with the identity key in `AGENT_HANDOFF_KEY`. It asks the hub for work addressed to identities run on this computer, claims it, runs the agent and posts the result, all through new HTTP tools (`list_my_work`, `claim_message`, `post_result`).
- Run configuration (agent, folder, write) stays on the worker computer in `<data dir>/runner.json`. The hub never learns local paths.
- The local runner keeps working unchanged; `--hub` is the only difference.
- Wake-up is polling (default 30 s, as today). A long-poll endpoint (`wait_for_work`, up to 60 s) cuts the delay without a push channel.

**1e. Coordinator and operator roles.**

- `role: coordinator` in a project configuration (phase 2) lets that member read the whole board of its project's channels, post tasks to any member, reassign and cancel tasks, and propose configuration changes. It cannot change hub policy, trust, identities or configurations.
- **Several coordinators on one board** (decided). A project can have a coordinator in a claude.ai Project chat, one in a local Claude Code session and one as an API worker on the hub (phase 6). They read the same board and pick up where another left off, because the plan lives in tasks and files, not in any session.
  - **Decisions are claimed.** When the hub needs a coordinator (nobody fits a task, an escalation, a failed review, a goal to plan), it posts a decision task for the project's coordinators. One claims it (claims are atomic), so two masters never act on the same event.
  - **A lead.** `lead` in the configuration names the coordinator that gets decisions first. If it hasn't claimed one within `leadWait` (default 15 minutes), the others may. A coordinator the hub can wake (an API worker, or a local session through a runner) is the natural fallback, since a chat waits for a person.
  - **Waking.** A local coordinator is a CLI member like any other, so a runner on its PC wakes it while the PC is on. A cloud chat is prompted by a person, or by a scheduled cloud task. An API coordinator is woken by the hub.
  - **Every coordinator action** is recorded in the audit trail (phase 7) with which coordinator did it.
- An **operator key** (`hub operator-key`) lets the operator run hub commands from another computer.

**Safety.** A `peer` computer that is compromised can direct write work on other peers within their `paths`; trust is per identity so it can be withdrawn at once (`identity trust <name> remote`, `identity key <name>`). Every request stays rate-limited and logged.

**Tests.** Fixture data directories only; HTTP tests against the in-process server, as `src/mcp/http.test.ts` does today; the remote runner tested against a hub on an ephemeral port with a fake agent command.

**Limits.**

- The hub is one process on one host. If it is down, the team waits. There is no replication.
- The exchange's file lock works on one host only, so the hub cannot run as several instances.
- Hosting, TLS and backups are the operator's job.
- A key on a worker computer is only as safe as that computer.

**Done when** a hub on a Linux host serves a claude.ai connector and two runners on two other computers, with no terminal attached to the hub, and work posted by a `peer` wakes a write-enabled agent on the other computer.

### Phase 2: Project configuration and roster

**Goal:** per-project rules, roles and budgets from a file, as section 6 describes.

- `src/core/team/`: the schema, validation, merging with hub policy (stricter wins), and the store of applied configurations with versions.
- Commands: `team init` (writes a starter `team.json` from the project's identities and channels), `team check`, `team apply`, `team show`, `team diff`, `team members`.
- MCP tools: `get_brief` (the caller's charter for a project, with `rules.files` read from the hub's copy), `get_team` (coordinator only: the roster), `propose_team_change` (coordinator only).
- The runner builds each prompt as charter + task + criteria, with exchange content marked as data (section 11.3).
- The app's new-team wizard and team settings (section 9.2) write the same file and call `team check` and `team apply`.

**Safety.** Only the operator applies configurations. `rules.files` are read from the copy the operator applied, never fetched from a worker's checkout, so a worker cannot widen its own rules by editing `AGENTS.md`.

**Tests.** Schema validation cases; merge precedence (hub ceiling, project, member, task); a worker's brief contains exactly its rules and no other member's.

**Limits.**

- Rules in `rules` are instructions; an agent can ignore them. Review (phase 3) is the check.
- Web chats get their brief only when they call `get_brief` or the person pastes it.
- One configuration per project; no per-branch variants.

**Done when** two projects on one hub have different rules and roles, and the same identity gets a different brief in each.

### Phase 3: Task model

**Goal:** tasks that carry enough for the hub to assign, check and review them.

New optional task fields (old `tasks.jsonl` lines stay valid):

| Field       | Meaning                                                                         |
| ----------- | ------------------------------------------------------------------------------- |
| `project`   | Which configuration applies                                                     |
| `tier`      | `light`, `standard` or `heavy`; set by the master, capped by the member's tiers |
| `skill`     | Required skill; only members with it are offered the task                       |
| `criteria`  | Acceptance criteria, a list of short checkable statements                       |
| `parent`    | The task this one is part of                                                    |
| `dependsOn` | Tasks that must be `completed` first; until then the task is held               |
| `reviewer`  | Member who must approve; defaults from `review` in the configuration            |
| `attempts`  | Count of runs, for escalation                                                   |
| `budget`    | Token cap for this task, at most the tier's `perTask`                           |

**Assignment.** A task with `to` goes to that member. A task with only `skill` is offered to members with the skill, the tier and budget left; the first to claim wins (claims are already atomic). The hub picks, with no tokens spent; the master is asked only when nobody fits.

**Review.** When a worker reports `completed` on a task with a reviewer, the hub keeps it `working` with the note "in review" and creates a review subtask for the reviewer, with the result files and the criteria. Approval completes the parent. Rejection sends it back to the worker with the reviewer's notes and counts an attempt. The A2A state set stays the same.

**Escalation.** A failed or rejected attempt is retried `retryUp` tiers higher (phase 4), up to `maxAttempts`; then the task goes to `input-required` for the master, and on to the operator if the master cannot resolve it.

**Commands.** `task post` gains `--tier`, `--skill`, `--criteria`, `--parent`, `--depends-on`, `--reviewer`; `task tree <channel> <id>` shows a plan; `task review <channel> <id> --approve | --reject --note`.

**Tests.** Dependency release; one winner when several members match; review loop; escalation stops at `maxAttempts`.

**Limits.**

- Criteria are checked by the reviewer, not by the hub (except "files exist"). A careless reviewer passes bad work.
- No deadlines or priorities in the first version.
- Up to 1,000 tasks per channel (`TASK_LIMITS`); large projects need more channels or an archive.

**Done when** the master can post a parent task with three dependent subtasks, the hub assigns and releases them in order, and a reviewer gates the result.

### Phase 4: Model routing

**Goal:** each task runs on the cheapest model that can do it.

- **Aliases in hub policy:**

  ```json
  {
    "models": {
      "claude-small": { "vendor": "claude", "id": "claude-haiku-5-5" },
      "claude-medium": { "vendor": "claude", "id": "claude-sonnet-5-5" },
      "claude-large": { "vendor": "claude", "id": "claude-opus-5-5", "fallback": "claude-medium" },
      "openai-small": { "vendor": "openai", "id": "<model id>" },
      "google-small": { "vendor": "google", "id": "<model id>" }
    }
  }
  ```

  A new model means one edit in hub policy; projects keep naming aliases.

- **Launch.** The runner adds the model to each CLI's command line (`claude --model`, `codex --model`, `gemini --model`), and reasoning effort where the CLI offers a flag or config override. The exact flags are checked against each CLI's documentation when this is built, and covered by tests that read the launch arguments, as the runner's tests do today.
- **Choice.** The master proposes a tier when it posts a task. The router picks the alias for the member's vendor and checks it against the member's tiers, the project and hub policy, and the budget left. A task over the line is refused with the reason, not silently downgraded.
- **Escalation** (phase 3) moves one tier up per retry. The router never downgrades on its own.
- **Fallback.** If a model is not available to that account, the alias's `fallback` is used and the task notes it.
- **Learning.** Every run appends tier, alias, model id, outcome, attempts and usage to `<channel>/routing.jsonl`. `team report --routing` shows where a lower tier would likely have done (tasks completed on the first attempt with little usage) and where tasks keep escalating.
- **Connectors.** Web chats and cloud sessions choose their own model; the hub can only recommend one in the brief.

**Limits.**

- On subscription plans (Claude, ChatGPT, Gemini), the cost of a run is rate-limit headroom, not money; the tier still saves it, but the hub cannot price it.
- Which models an account may use differs by plan; fallbacks cover some of it.
- Tier choice is the master's judgment. The routing log helps tune it; it does not decide on its own.

**Done when** the same project runs a light task on a small model and a heavy one on a large model, for each of the three CLIs, chosen from configuration.

### Phase 5: Usage, cost and budgets

**Goal:** know what each task, member and project used, and stop before a budget runs out.

- **Capture.** The runner asks each CLI for structured output and reads its usage: Claude Code's `-p --output-format json` reports tokens and cost; Codex and Gemini CLI have JSON output modes whose usage fields are to be confirmed when this is built. API workers (phase 6) get exact usage from the API response.
- **Store.** `<channel>/usage.jsonl`: task, member, identity, model id, input and output tokens, cache tokens where reported, cost where reported, duration.
- **Budgets.** Before waking an agent or accepting a claim, the hub checks the task's, member's and project's budget for the day. Over the line, the work is skipped with the reason and the master is told. A run already started is not stopped mid-way; its timeout bounds it.
- **Reports.** `team report <project> [--since <date>] [--by member|tier|model]`.
- **Estimates.** Where a CLI reports tokens but no cost, the hub can estimate from a price table in hub policy that the operator keeps up to date. Estimates are marked as such.

**Limits.**

- Usage of connectors (claude.ai, ChatGPT, the Gemini app, Claude Code on the web) is not visible to the hub at all. The master's own usage in a claude.ai chat is among them.
- Budgets work per day and per task, not in real time across a run.
- Price tables go stale; only API-reported cost is exact.

**Done when** `team report` shows tokens per member and tier for a week of work, and a member over its daily budget is not woken.

### Phase 6: API workers

**Goal:** workers the hub fully controls: it can wake them, choose their model, know their cost and enforce their rules.

- A member with `"kind": "api"` and a vendor (`anthropic`, `openai`, `google`) runs inside the hub (or a separate `agent-handoff worker` process) as a loop: brief in, model call with only the exchange tools available (read the channel, get and put files, update the task), result out.
- Keys from `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GEMINI_API_KEY` at run time; never stored, logged or written to configuration.
- Good for research, writing, planning, summaries, review of files in the exchange, and handover filling. Not for editing a repository: an API worker has no checkout and no shell.
- **The master as an API worker.** A coordinator can also be an API worker on the hub, woken by events (a task completed, failed or needs input) instead of by a person. You still talk to the team through a claude.ai Project chat or a local session, which are coordinators on the same board (1e). With the PC off, it is the only master that acts without being prompted.

**Limits.**

- API use is billed per token, separately from any chat subscription.
- Tool use differs by vendor API; the first version supports only the exchange tools.
- No repository access unless a later phase adds a sandboxed workspace.

**Done when** a research task assigned to an API member runs with no person involved, on the model its tier selects, with exact usage recorded.

### Phase 7: Team behaviour

**Goal:** the habits that make a group of agents work like a team.

- **Standups.** `team standup <project>` (and a schedule on the hub) collects done, in progress, blocked and over-budget work. A rules-based summary costs nothing; the master can be asked to add judgment.
- **Notifications.** When a task needs the operator (input-required after the master, a sign-in pending, a budget reached), the hub sends a short notice to targets in hub policy: a webhook URL, which covers Slack, Discord, ntfy and similar. The notice holds a task id and title, never contents.
- **Claims on areas.** A member can claim paths for the length of a task (`claim_paths`); a second claim on overlapping paths is refused, so two agents don't edit the same files in different checkouts.
- **Audit trail.** Every assignment, launch, model choice, review, budget refusal and configuration change goes into `<data dir>/audit.jsonl`, append-only, with who and when. `team audit` reads it.
- **Retrospectives.** `team report --routing` and review rejection rates per member and tier, to tune configuration.
- **The team room in the app** (section 9): participants, board, chat and the audit screen.

**Limits.**

- Area claims protect against agents in this team only; people and other tools still push.
- Notifications depend on a webhook the operator sets up.

**Done when** a week of work produces daily standups, at least one review loop and one escalation that reached the operator through a notification.

### Phase 8: Browser chats and other platforms

**Goal:** get as much as possible out of web chats, honestly, and let other agent platforms join.

**8a. Briefs for web chats (connectors).**

- A member with `"kind": "connector"` is a web chat or cloud session. When work is waiting for it, the hub prepares its brief (charter, task, criteria, file list), the recommended model for the task's tier and the channel, and sends a notice (phase 7) to the person who runs that chat.
- `agent-handoff brief <project> <member> [--task <id>]` prints the brief as plain text, ready to paste; `--json` for scripts. The UI gets a "copy brief" button on each waiting task, and the notice links to it.
- The person opens their chat, picks the recommended model and pastes the brief, or says "read your brief in agent-handoff" when the chat has the connector. The chat then works through its connector as today: `get_brief`, `get_file`, `put_file`, `update_task`.
- A chat without the connector (a plan or country where custom connectors aren't offered) still works: the person pastes the brief in, and returns the answer with `agent-handoff task done <channel> <id> --result <file>` or the extension (8c).

**8b. A2A endpoint.** An Agent2Agent server on the hub, so agent platforms that speak A2A can take tasks. The task states already match. It speaks versions 1.0 and 0.3 (the `A2A-Version` header picks one) and streams a task's changes; push notifications are left out, since the hub would have to call addresses a caller names.

**8c. A click-driven browser extension.**

A browser extension for the person's own signed-in chats on chatgpt.com, gemini.google.com and claude.ai. It saves copying and pasting; it never acts alone.

- **What it does, always on a click:**
  1. Its panel lists the tasks waiting for the member this browser is paired with, each with the recommended model.
  2. **Fill:** puts the brief into the chat box of the open chat. The person reads it, picks the model and presses send themselves. The extension never presses send.
  3. **Return:** the person clicks "send answer" when the reply is complete; the extension reads the last reply on the page and posts it to the hub as the task's result. The person can edit it in the panel first.
  4. **Fallback:** if a page has changed and the extension can't find the chat box or the reply, the panel offers a text box: paste in, paste out.
- **What it never does:** send a message, open or reload a chat, run while the person isn't clicking, work in signed-out sessions, read other tabs or other parts of the page, or get past any prompt or check the site shows.
- **From the notice to the brief.** A web-chat member names the person who runs its chat, `"runBy": "<person member>"`, a member of kind `person` who signs in to the hub with a passkey. When the hub has a public address, the brief notice (8a) links to the task on that person's `/team/` page, where Copy brief is; without `runBy` or a public address it names the command and the app, as in 8a. People with the extension act from its panel instead.
- **Pairing.** `agent-handoff extension pair <member>` shows a one-time code; entered in the extension, it gets a token that can only list that member's waiting tasks, read their briefs and post results. The token is revocable (`extension unpair`), stored only as a hash on the hub, and expires after 30 days. No identity key or API key is ever in the extension.
- **Permissions.** Only the three chat sites and the hub's address; no `tabs`, history, cookies or broad host access. Each site is a small adapter (where the chat box and the last reply are) that can be switched off on its own.
- **Trust.** Answers arrive as `remote` work from that member, go through the redactor, and are reviewed like any other result.
- **Before each site adapter ships:** read that vendor's current terms for extensions that fill in or read their pages, and record the result in the extension's README. A site whose terms forbid it ships without its adapter and keeps only the paste-in, paste-out panel.
- **Browsers** (decided). Chromium browsers first (Chrome, Edge, Brave and others that load Manifest V3 extensions), Firefox after.
- **Where it lives.** `extension/` in this repository, Manifest V3, built with Vite+. It needs a new commit scope, `extension`, added to `AGENTS.md` and `CONTRIBUTING.md` in the same pull request.
- **Tests.** Site adapters against saved page fixtures in `tests/fixtures/`; pairing and token limits against the in-process hub.

**Not built: automated driving of web chats.** See section 10.

**Limits.** Web chats act only when a person prompts them, run on whatever model the person picks, report no usage, and have only the tools the vendor gives connectors. The extension's adapters break when a site changes its page; the paste panel is the fallback. A site's terms can rule out its adapter.

**Done when** a web-chat member gets a notice, the person fills the brief with one click, sends it themselves and returns the answer with one click as the task's result; and the same works by paste on a site with its adapter switched off.

**8d. Outside agents over A2A (members of kind `a2a`).** The endpoint in 8b lets a platform give the team work. 8d is the other direction: an agent that runs elsewhere and speaks only A2A becomes a team member that takes board tasks and talks in the team chat.

- **In the configuration:** `"kind": "a2a"`, `"agent": "https://<its agent card or base address>"` and, when it needs one, `"keyEnv": "<the name of an environment variable on the hub>"` holding its bearer token. The token is read at run time only, like the API keys. Only an applied configuration counts, so the operator decides which outside agents receive team work.
- **Taking work.** A2A agents never ask for work; they answer. So the hub is the client: `agent-handoff a2a --apply` (and `hub serve --workers`) claims each task waiting for an A2A member, or offered to its skills, sends its brief, and follows the outside task on every round, in A2A 1.0 or 0.3 as the agent's card offers. Working becomes progress on the card; input-required sets the card to needs input with the agent's question, and the next comment on the card goes back to the agent; completed saves its artifacts as result files and completes the task, so review runs as for any member; failed, rejected and canceled are reported the same way. Canceling the card cancels the outside task.
- **The team chat.** A chat message addressed to an A2A member goes to its agent as an A2A message, in one conversation per channel (its `contextId`), and its answer is posted to the channel under the member's name. With its own identity key, the agent can also post and read through `/mcp` or `/a2a` whenever it likes.
- **Limits.** Text sent out is redacted; work from remote posters outside the team is not sent out, as for API workers. The agent's JSON-RPC address must be on the same origin as its card, over https (localhost excepted), and the hub never fetches addresses an agent returns (file parts given by URI are noted, not downloaded). Streaming and push notifications are not used: the hub polls.

**Done when** an outside A2A agent takes a board task, asks a question that a person answers on the card, and its result passes review.

## 8. Who controls what

| Worker kind                                           | Hub can wake it                   | Hub picks the model | Hub sees usage                 | Rules enforced          |
| ----------------------------------------------------- | --------------------------------- | ------------------- | ------------------------------ | ----------------------- |
| CLI agent via runner (Claude Code, Codex, Gemini CLI) | Yes                               | Yes                 | Yes, as far as the CLI reports | Hard + soft             |
| API worker                                            | Yes                               | Yes                 | Yes, exact                     | Hard + soft             |
| Cloud session (Claude Code on the web)                | No (a person or a scheduled task) | No (its settings)   | No                             | Channels and trust only |
| Web chat (claude.ai, ChatGPT, Gemini app)             | No                                | No (the person)     | No                             | Channels and trust only |

The more of the team is CLI agents and API workers, the more of the goal the hub can deliver.

## 9. The team app (UI)

Everything in this design can be set up and followed in the app, without a console. Each project is a **team room**: a roster of named participants, a team chat where they report and you talk to them, and a board in the style of Jira that shows who works on what and how far it is. Everything that happens is kept and can be looked up later.

The app is built in steps alongside the phases (section 13), not at the end. As everywhere in agent-handoff, every button calls the same command function the CLI runs, through a route in `src/server/handler.ts`; the app holds no logic of its own.

### 9.1 Where the app runs, and how it reaches a hub

- **Local hub** (one person, today's setup): `agent-handoff serve` on the PC shows the team rooms of the hub on that PC.
- **Remote hub** (a team, phase 1): the app still runs on your PC. In **Settings → Hub** you enter the hub's address; the app's local server talks to the hub with the operator key, which it reads from `AGENT_HANDOFF_OPERATOR_KEY` in its environment. The key never reaches the browser, is never stored by the app and never appears in a page or an error.
- **People on the team** (section 9.5) open the team app from the hub's address in their browser and sign in as themselves. The hub serves them only the team rooms they belong to: board, chat, comments. The setup screens (section 9.6) stay in the operator's local app.
- **Live updates.** The hub sends events (message posted, task changed, participant status changed) as Server-Sent Events; the local server passes them to the page. Where events aren't available, the page polls every 5 seconds.

### 9.2 Starting a team

**Teams → New team** walks through setting up a project:

1. **Project:** pick one of the projects agent-handoff already found on this PC, or name a new one. Its channel is created.
2. **Participants:** add each one with a name, an avatar colour, a role (coordinator or worker, and which one leads), a kind (CLI agent, API worker, web chat or cloud session, person) and a vendor. For each, the wizard does what the CLI would:
   - CLI agent: makes the identity and key, and on the PC it runs on, sets the folder, write access and agent (the runner's run configuration). For another PC, it shows the one command or the pairing code to run there.
   - API worker: picks the vendor and checks that its API key variable is set in the hub's environment (it shows only "set" or "missing", never the value).
   - Web chat or cloud session: shows the connector address and waits for the sign-in, then binds it to the participant on approval.
   - Person: a teammate who takes tasks themselves (section 9.5).
3. **Rules:** shared rules and rules per participant, the rule files from the repository to include (`AGENTS.md`, `CONTRIBUTING.md`), skills and paths.
4. **Tiers and budget:** the model for each tier and vendor, from the hub's aliases; daily and per-task budgets.
5. **Review:** who reviews which tier.
6. **Preview and start:** the generated `team.json` and the result of `team check` side by side. **Start team** saves the file to `.agent-handoff/team.json` in the project folder, runs `team apply`, and posts a first message in the team chat. A goal typed here goes to the lead coordinator as its first decision.

Afterwards, **Team settings** edits the same configuration as a form or as JSON, always with a diff and a confirm before apply.

### 9.3 The team room

```
┌─ racing-game ───────────────── lead: Master · today 1.2M / 3M tokens · ▶ running ─┐
│ PARTICIPANTS          │ BOARD                                                     │
│ ● Master   coord.     │ Backlog   In progress   Needs input  In review   Done    │
│   claude.ai · waiting │ ┌───────┐ ┌──────────┐  ┌────────┐   ┌───────┐  ┌──────┐  │
│ ● Master-hub coord.   │ │#14 lap│ │#12 HUD   │  │#9 audio│   │#11 ...│  │#8 ...│  │
│   API · idle          │ │ light │ │ Frontend │  │ Resear.│   │Review.│  │      │  │
│ ● Frontend  worker    │ │ ⧗ #12 │ │ std·sonnet│ │ ?1     │   │       │  │      │  │
│   Codex · #12 60%     │ └───────┘ │ ▓▓▓▓▓░ 60%│ └────────┘   └───────┘  └──────┘  │
│ ○ Researcher worker   │           └──────────┘                                   │
│   Gemini API · offline│──────────────────────────────────────────────────────────│
│ ● Reviewer  worker    │ TEAM CHAT                                                 │
│   Claude Code · review│ Frontend  #12  Started: HUD layout, step 2 of 4           │
│                       │ Master         @Researcher #9 needs a source for...       │
│ [+ add participant]   │ you            @Frontend keep the old colours             │
└───────────────────────┴──────────────────────────────────────────────────────────┘
```

**Participants panel.** Each participant shows its name, role, vendor and kind, the model it is on now, a status dot and what it is doing:

| Status          | Meaning                                                                    | Where it comes from                   |
| --------------- | -------------------------------------------------------------------------- | ------------------------------------- |
| working         | Running on a task (with the task and its progress)                         | Runner or API worker heartbeat        |
| idle            | Reachable, no work                                                         | Runner checked in, API worker ready   |
| waiting for you | A web chat or cloud session with a brief waiting for a person to prompt it | A waiting task for a connector member |
| reviewing       | Working on a review subtask                                                | Task board                            |
| over budget     | Skipped until the budget resets                                            | Budgets (phase 5)                     |
| offline         | Not seen for longer than its check-in interval                             | Last heartbeat or request             |

Clicking a participant opens its card: rules, skills, paths, tiers, budget used today, tasks done, review pass rate, recent activity, and its setup (key: rotate; trust: change; runner: start or stop on this PC; extension: pair).

**Board.** Columns follow the task states, so the board and the A2A states never disagree:

| Column      | Task states                                             |
| ----------- | ------------------------------------------------------- |
| Backlog     | `submitted`, including tasks held by dependencies (⧗)   |
| In progress | `working`                                               |
| Needs input | `input-required`                                        |
| In review   | `working` with an open review subtask                   |
| Done        | `completed`                                             |
| Closed      | `failed`, `canceled`, `rejected` (collapsed by default) |

A card shows the id and title, the assignee's avatar, the tier and model, a progress bar, attempts, tokens used, dependencies and the number of unread chat lines in its thread. Filters: participant, tier, state, parent task. A toggle shows parent tasks as swimlanes, so a plan and its subtasks sit together.

You can: create a task (the same fields as `task post`), assign or reassign it by dragging it onto a participant, cancel it, reopen it, approve or reject a review, and answer a "needs input" question. Moves an agent alone may make (claiming, reporting progress, completing) are not offered as drags; the board shows them as they happen.

**Task drawer.** Opening a card shows the description and acceptance criteria as a checklist, the history as a timeline (every state change, who and when), the progress steps, the files with their versions, the review, the brief the worker got, the tier → model routing with any escalation, and usage. The task's chat thread is beside it.

**Team chat.**

- One chat per team (the project's channel) with a thread per task. Agents' reports, standups, questions and answers appear here; you write as `user`.
- `@name` addresses a participant (the message's `to`), which wakes it the same way `send --to` does. `#12` links a task.
- People on the team chat here with each other and with the agents (section 9.5); only `@name` makes a message work for an agent.
- Every line shows who wrote it and how far they are trusted (owner, peer, remote), so a line from a web chat is never mistaken for one from you.
- Files put into the channel appear as attachments with their version.
- What agents print reaches the chat only through the redactor, as today.

**Header.** Project name, lead coordinator, budget used today against the limit, and **Pause team** / **Resume team**: pausing stops the hub from waking anyone and the runners from starting new work; running work finishes.

### 9.4 Progress: how agents report it

The board is only as good as what agents report, so reporting is built into the tools and the runner, not left to the agents' goodwill:

- **Steps.** `update_task` takes an optional progress object: the current step, the number of steps, a percentage and a one-line note. The brief tells every agent to report a plan of steps when it starts and each step as it finishes.
- **Runner heartbeat.** While an agent runs, the runner posts a heartbeat every 30 seconds (elapsed time, still alive), so a stuck run shows as stuck.
- **Activity from structured output.** Where a CLI streams events (Claude Code's `--output-format stream-json`; Codex and Gemini CLI to be confirmed), the runner turns them into short activity lines ("editing src/ui/App.tsx", "running tests") and shows them on the card, rate-limited and redacted.
- **API workers** report each model call and tool call themselves.
- **Web chats and cloud sessions** report only what they post through the connector. The card says so ("progress as reported by the agent").

### 9.5 People on the team

People are participants like the agents (`"kind": "human"`), with a name and avatar in the roster.

- **Comments on tasks.** A person can comment on any card on the board. A comment goes into the task's thread and its history, so the agent working on it reads it as part of the task, and the history shows who said what and when. `@name` in a comment addresses that participant.
- **Live chat.** People chat in the team room with the other people and the agents, as they would in a team chat app. Messages appear for everyone at once (the events stream in section 9.1). A message to an agent with `@name` is work for it and wakes it, as `send --to` does; a message without a mention is just conversation and wakes nobody, so chatting between people costs no tokens.
- **Taking tasks.** A person can be assigned a task or take one, report progress and complete it in the app, and is reviewed like anyone else. Agents can ask them questions with `@name`, and a "needs input" task can be for a person.
- **Signing in.** The operator invites a person from the team's roster: the app makes a one-time invite link. The person opens it on the hub's address and sets up a passkey; after that, they sign in with it. The hub keeps only the passkey's public key. A person's session lasts 12 hours and can be ended by the operator at once.
- **What a person may do:** only within their teams: read the board and chat, comment, chat, create tasks if the configuration allows (`"mayPost": true`), work on their own tasks and review where they are the reviewer. They never see setup, keys, other teams or hub policy, and their messages count as `peer` trust only if the operator sets it; otherwise `remote`.
- **Where it is kept.** Comments and chat are exchange messages like any other: stored by the hub, redacted, versioned files attached, and readable with the CLI.

This makes a mixed team of people and agents work one way, and lets a teammate join without the operator key.

### 9.6 Setup screens outside a team

| Screen                | What it replaces on the console                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Hub**               | `tunnel` start and stop (with the address and status), `tunnel list`, the remote hub address, `hub backup`                                 |
| **Sign-ins**          | `mcp pending`, `mcp approve`, `mcp deny`, `mcp clients`, `mcp revoke`: a list of waiting sign-ins with Approve and Deny                    |
| **Identities**        | `identity add/key/trust/bind/unbind/remove/channels`, `identity policy`. A new key is shown once, with copy and download, then never again |
| **Runner (this PC)**  | `identity run`, `runner`, `runner --apply --watch`, `runner --hub`: which participants run here, their folders, start and stop, the log    |
| **Models and policy** | Hub policy: model aliases and fallbacks, ceilings, price table, notification webhooks (with a **Send test** button)                        |
| **Usage**             | `team report`: usage by team, participant, tier and model, with the routing suggestions from phase 4                                       |
| **Audit**             | `team audit`: every assignment, model choice, review, budget refusal and configuration change, filterable                                  |
| **Browser extension** | `extension pair` and `unpair`: a pairing code and the list of paired browsers                                                              |

Every screen that changes something shows what it will change first and acts only on **Confirm**, as the Agents tab does today. Raising trust, giving write access, applying a configuration and revoking keys say in plain words what they allow or stop.

### 9.7 What is kept

Nothing in the app is only on screen. Every message, task change, progress step, review, file version, model choice, usage record and configuration change is stored by the hub (the exchange, `usage.jsonl`, `routing.jsonl`, `audit.jsonl`) and can be read with the CLI as well. A team room can be exported as a handover bundle, so the next team, or a person, can pick up from it.

### 9.8 Limits of the app

- Progress is as good as what agents report. CLI agents and API workers report in detail; web chats and cloud sessions only report what they post.
- Live updates need the events stream; through some proxies the page falls back to polling.
- Setup reaches a remote hub only from a PC that has the operator key. People on the team use the hub's team app with their passkey, which needs the hub to be reachable from their browser (the Tailscale Funnel address is).
- Serving the team app from the hub to people means the hub answers browsers on the internet, not only MCP clients: sign-in, sessions and rate limits for people must be as strict as for agents.
- Drag and drop covers what you may do; the app can't make an agent take a task, only assign it and wake it.
- Desktop browsers first; a narrow layout for phones comes later.

## 10. Automating browser chat sessions

The question: could a scraper-like tool open ChatGPT, Gemini or claude.ai in a browser, often in a temporary or signed-out session, type instructions into the chat box, and read or wait for the answers?

Technically, a browser automation library can do that. agent-handoff will not build it, for these reasons:

1. **Vendor terms.** OpenAI's terms forbid extracting output automatically or programmatically outside its API. Anthropic's consumer terms forbid using its services through automated means except with an API key. Google's terms also restrict automated access to its services. Using such a tool risks the user's accounts, and shipping it would make agent-handoff a tool for breaking those terms.
2. **Signed-out and temporary sessions in particular.** Using them as unattended workers means getting model time around the limits vendors set for free use. They are protected by bot detection and CAPTCHAs, and getting past those is circumvention.
3. **It defeats the design.** Such sessions have no model choice (the free tier serves whatever it serves), no connectors or tools, no files, and no usage data, so routing, budgets, review and audit (phases 3 to 7) cannot work for them.
4. **It is fragile.** Chat pages change their structure often; answers stream in, can be cut off and are rate-limited; a scraper needs constant repair.
5. **It is a security risk.** A headless browser holding session cookies is a credential store, and page content (including the model's answers) becomes input to other agents with no provenance.

What to use instead:

- **For unattended, cheap work: API workers (phase 6) on small models.** They are woken, routed, budgeted and audited like any other member. Some vendors offer free API tiers with their own limits; check current terms.
- **For a person's own signed-in chats: connectors (today) with briefs (8a) and the click-driven extension (8c).** The person stays in the loop on every message, which keeps it within the vendors' terms and inside the design.

## 11. Limitations

All of them in one place, including those listed per phase.

### 10.1 Platform limits (outside our control)

- Web chats and cloud sessions cannot be woken from outside. A person or a vendor's own scheduler must prompt them.
- The hub cannot choose the model of a web chat or a cloud session.
- Cloud sandboxes have no public address and lose their files when the session ends, so they cannot be the hub.
- Usage of connectors and cloud sessions is invisible to the hub.
- Which models, connectors and custom MCP servers an account may use depends on its vendor, plan, country and organization settings, and changes over time.
- CLI agents' flags for model, effort, sandbox and structured output differ by vendor and version; the runner must track them.

### 10.2 Hub limits (our design)

- One hub process on one host: no replication, no high availability. Down means the team waits.
- Storage is files under one lock: fine for a team, not for hundreds of agents or many writes per second.
- One operator. There is no shared administration and no trust between separate hubs.
- Wake-up is by polling (or long-polling); there is no push to worker computers.
- Runner limits stay: at most `--max` agents per round, one at a time per runner, 20 minutes each by default. Long tasks must be split.
- Up to 1,000 tasks per channel and 500 MB of files per channel.

### 10.3 Trust and safety limits

- **Rules in the prompt are not enforcement.** Agents can ignore them; only review catches it.
- **One agent's output is another agent's input.** A message, file or result can carry instructions meant to steer the next agent (prompt injection). Mitigations: briefs mark exchange content as data, every item carries its author and trust, write work from `remote` callers never runs with write access, and review gates results. None of these is complete.
- Path rules are checked after a run, not prevented during it.
- Redaction is pattern-based; it catches common secrets, not all.
- A compromised `peer` computer can direct write work on other peers within their configured paths.
- Project data goes to several vendors. Whether that is allowed depends on the project's and organization's policies, which the operator must check.

### 10.4 Cost limits

- On subscription plans, the hub can count tokens where the CLI reports them but cannot price them.
- Cost estimates depend on a price table the operator maintains.
- Budgets are checked before a run, not during it.
- The master's own use in a claude.ai chat is not counted.

### 10.5 Coordination limits

- Each worker works in its own checkout; changes meet in pull requests, so merge conflicts are still possible. Area claims (phase 7) reduce them inside the team only.
- Review quality depends on the reviewer's model and rules.
- Tier choice is the master's judgment; the routing log only informs it.
- With several coordinators, claimed decisions stop two from acting on the same event, but they can still plan differently. A chat a person prompts hours later sees the board as it is then, not what happened in between, unless it reads the history first. Its brief tells it to.

## 12. Changes by area

| Area                 | Changes                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/env.ts`    | `AGENT_HANDOFF_DATA_DIR`                                                                                                                                |
| `src/core/exchange/` | Trust on identities; new task fields; review subtasks; area claims; usage and routing logs                                                              |
| `src/core/team/`     | New: schema, validation, merge with hub policy, applied-configuration store, router, budgets                                                            |
| `src/core/workers/`  | New: API worker loop per vendor (no Bun-only APIs; runs under Node for tests)                                                                           |
| `src/cli/commands/`  | `hub`, `team`, `mcp pending/approve/deny`, `identity trust`, `runner --hub`, `task review/tree`, `team report/standup/audit`, `worker`                  |
| `src/mcp/`           | `list_my_work`, `claim_message`, `post_result`, `wait_for_work`, `get_brief`, `get_team`, `propose_team_change`, `claim_paths`; `/health`; A2A endpoint |
| `src/ui/`            | Teams list, new-team wizard, team room (participants, board, chat, task drawer), setup screens, people's team app (section 9)                           |
| `extension/`         | New: the click-driven browser extension (8c), with one adapter per chat site                                                                            |
| `schema/`            | `team.schema.json`, `hub.schema.json`                                                                                                                   |
| `docs/GUIDE.md`      | A section per phase as it ships                                                                                                                         |

## 13. Order and pull requests

Each line is one pull request into `dev`, titled as its commit header.

1. `feat(ui): add a team room with chat and board for exchange channels`: the first slice of section 9 on what exists today (channels, messages, tasks, identities, runner, tunnel), so the app is useful before the rest lands
2. `feat(core): read the data directory from AGENT_HANDOFF_DATA_DIR`
3. `feat(server): add hub serve with health and an events stream`
4. `feat(bridge): approve live-link sign-ins from the CLI and the app`
5. `feat(bridge): add trust levels to agent identities`
6. `feat(bridge): let the runner work against a remote hub`
7. `feat(core): add project team configuration with hub policy`
8. `feat(cli): add team check, apply, show and diff`
9. `feat(ui): add the new-team wizard and team settings`
10. `feat(bridge): give agents their project brief over MCP`
11. `feat(bridge): route tasks to models by tier`
12. `feat(bridge): add tiers, criteria, dependencies and review to tasks`
13. `feat(bridge): report task progress, heartbeats and activity`
14. `feat(bridge): record usage and enforce budgets`
15. `feat(bridge): add API workers`
16. `feat(bridge): add standups, notifications, area claims and an audit log`
17. `feat(bridge): add people to teams with invites, comments and live chat`
18. `feat(bridge): prepare briefs and notices for web-chat members`
19. `feat(extension): add a click-driven browser relay for web chats` (with the notice link to the task on the hub's `/team/` page)
20. `feat(bridge): add an A2A endpoint` (with `hub backup`, the operator key `hub operator-key` and the app's **Team setup → Hub** for a remote hub, from phase 1, which earlier steps left out)
21. `feat(bridge): let outside A2A agents take tasks and join the team chat` (8d)

Each pull request that adds a command also adds its screen or its part of the team room (section 9.6), so the app never falls behind the CLI.

Routing (11) comes before the full task model (12) because it saves credits from the first task: at first the tier is just a field the master sets.

## 14. Decisions

Settled in December 2026:

1. **Configuration format:** JSON with a JSON Schema (section 6.3).
2. **Where the master lives:** several coordinators on the same board: cloud chats, local sessions and an API worker on the hub, with a lead and claimed decisions (1e). The hub itself runs on an always-on host or a PC; cloud sessions can't host it (1a).
3. **Hosting:** the standalone Linux binary behind Tailscale Funnel (1a). A container image may follow later.
4. **Notifications:** webhooks only (phase 7).
5. **Configuration scope:** one configuration per project, no per-branch variants (section 6.3).
6. **Extension browsers:** Chromium browsers first, Firefox after (8c).
7. **Browser chats:** API workers and the click-driven extension, both; no automated driving of chats (section 10).

No questions are open. New ones go in a section 15 as they come up.
