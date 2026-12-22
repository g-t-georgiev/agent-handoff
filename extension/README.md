# agent-handoff relay (browser extension)

A browser extension for a person's own signed-in web chats (chatgpt.com, claude.ai, gemini.google.com) on an agent-handoff team. It saves copying and pasting; it never acts alone. The design is in [docs/TEAM_ORCHESTRATION.md](../docs/TEAM_ORCHESTRATION.md), section 8c.

## What it does, always on a click

1. **Waiting for you.** The side panel lists the tasks waiting for the web-chat member this browser is paired with, each with the model to pick for its tier.
2. **Fill.** Puts the task's brief into the chat box of the open chat. You read it, pick the model and press send yourself. The extension never presses send.
3. **Return.** When the reply is complete, **Read the last reply** copies it from the page into the answer box. You can edit it, then **Send answer** posts it to the hub as the task's result (for a review: **Approve** or **Reject**, with the text as the note).
4. **Fallback.** **Copy brief** and pasting the answer into the box do the same without touching the page: when an adapter is off, or a site changed its page and the adapter cannot find the chat box or the reply.

## What it never does

Send a message, open or reload a chat, run while you are not clicking, work in signed-out sessions, read other tabs or other parts of the page, or get past any prompt or check a site shows.

## Site adapters are off until you turn them on

Each site has a **Fill** switch and a **Read** switch under **Site adapters** in the panel. All are off when the extension is installed. Turning one on asks the browser for that one site; turning both off for a site gives that access back. Without any adapter the extension never touches a chat page: copy and paste still work.

### The sites' terms (read 22 December 2026)

Before the adapters shipped, the current consumer terms of each site were read (the EEA versions; other regions' versions may differ). None of them mentions browser extensions, or clearly allows or forbids a fill or a read that the person clicks. They are unclear, so the adapters ship switched off, with this summary beside each switch, and turning one on is your decision.

| Site    | Terms read                                                                                                                                                                                                                    | What they say that is closest                                                                                                                                                                                                    |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT | [Terms of Use (Europe)](https://openai.com/policies/terms-of-use/), updated 16 January 2026; [Usage Policies](https://openai.com/policies/usage-policies/), effective 17 December 2026                                        | Forbids automatically or programmatically extracting data or Output, with no exception for a read the user clicks. Filling the chat box is not addressed. The usage policies restrict using outputs to develop competing models. |
| Claude  | [Consumer Terms (EEA and Switzerland)](https://www.anthropic.com/legal/consumer-terms), effective 8 October 2025; [Usage Policy](https://www.anthropic.com/legal/aup), effective 8 December 2026                              | Forbids crawling, scraping or otherwise harvesting data, and access through automated or non-human means such as a bot or script, unless Anthropic permits it. Neither has an exception for an action the user clicks.           |
| Gemini  | [Google Terms of Service (EEA)](https://policies.google.com/terms), effective 30 July 2026; [Generative AI Prohibited Use Policy](https://policies.google.com/terms/generative-ai/use-policy), last modified 17 December 2024 | Forbids using automated means to access content against a site's machine-readable instructions (such as robots.txt), and bypassing protective measures. Nothing about extensions.                                                |

Reading the reply off the page is the riskier half: the wording on extraction and scraping does not separate a single read you click from automated extraction. A site whose terms come to forbid it loses its adapter and keeps the paste-in, paste-out panel. Read the terms again before each release that changes an adapter, and update this table.

## Pairing

1. The operator makes a one-time code: **Pair extension** beside the web chat in a team room, or `agent-handoff extension pair <project> <member>`. The code works for 10 minutes.
2. In the panel, enter the hub's address and the code. The browser asks to let the extension reach that address, and nothing else on the web.
3. The pairing token lasts 30 days. It can only list that member's waiting tasks, read their briefs and post their results. It is kept by the hub only as a hash. **Unpair** in the panel, `agent-handoff extension unpair <project> <member>`, or **Unpair** in the app's Team setup ends it at once.

No identity key, API key or session is ever in the extension.

**Trust.** Answers arrive as remote work from that member, go through the hub's redactor, and are reviewed like any other result.

## Permissions

- `storage`: the hub address, the pairing token and the adapter switches.
- `sidePanel`: the panel.
- `scripting`: to put the adapter into the open chat tab when you click Fill or Read, on a site you turned on.
- Host access, all optional and asked for when needed: the hub's address (at pairing) and each chat site (when you turn on its adapter). The manifest lists `https://*/*` among the optional hosts only so that any hub address can be asked for; the browser grants the one address you pair with.

No `tabs`, history, cookies or broad host access is granted.

## Building and loading

```sh
bun run build:extension
```

This writes `extension/dist`. In Chrome, Edge, Brave or another Chromium browser: open the extensions page, switch on developer mode, choose **Load unpacked** and pick `extension/dist`. Firefox support comes later.

## Tests

The adapters are tested against reduced page fixtures in `tests/fixtures/extension/` (only the chat box and replies of each site, not saved pages); pairing and the token's limits against the hub's routes in `src/mcp/extension-http.test.ts`. `bun run test:browsers` loads the built extension into Chrome and Edge and uses it on a stand-in for chatgpt.com.
