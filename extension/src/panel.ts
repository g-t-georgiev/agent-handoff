// The side panel: pair with a web-chat member, list its waiting tasks, and on a click
// fill a brief into the open chat or return the chat's answer. Every action is a click;
// the panel never sends a chat message. When a site's adapter is off or cannot find
// the chat box or the reply, copying and pasting does the same.

import { SITES, siteFor, type Site, type SiteId } from './adapters.ts';
import * as hub from './hub.ts';

type Switches = Record<SiteId, { fill: boolean; read: boolean }>;

interface State {
  pairing?: hub.Pairing;
  switches: Switches;
  waiting?: hub.WaitingTask[];
  selected?: hub.WaitingTask;
  brief?: hub.Brief;
  answer: string;
  message?: { text: string; error?: boolean };
  busy?: boolean;
  /** Which folded sections are open: the panel redraws on every change. */
  open: { brief: boolean; sites: boolean };
}

const OFF: Switches = {
  chatgpt: { fill: false, read: false },
  claude: { fill: false, read: false },
  gemini: { fill: false, read: false },
};

const state: State = { switches: structuredClone(OFF), answer: '', open: { brief: false, sites: false } };
const app = document.getElementById('app')!;

type Child = Node | string | false | undefined;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, unknown>> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key in el) {
      (el as unknown as Record<string, unknown>)[key] = value;
    } else {
      el.setAttribute(key, String(value as string | number | boolean));
    }
  }
  for (const child of children) if (child) el.append(child);
  return el;
}

function say(text: string, error = false) {
  state.message = { text, error };
  render();
}

async function save() {
  await chrome.storage.local.set({ pairing: state.pairing ?? null, switches: state.switches });
}

async function guarded(run: () => Promise<void>) {
  state.busy = true;
  state.message = undefined;
  render();
  try {
    await run();
  } catch (error) {
    if (error instanceof hub.HubError && error.status === 401) {
      state.pairing = undefined;
      state.waiting = undefined;
      state.selected = undefined;
      await save();
    }
    state.message = { text: (error as Error).message, error: true };
  } finally {
    state.busy = false;
    render();
  }
}

// ---- the open chat tab ----

async function activeChat(): Promise<{ tabId: number; site: Site } | { error: string }> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const site = siteFor(tab?.url);
  if (!tab?.id || !site) {
    return {
      error:
        'Open your chat (on a site whose adapter is on) in this window. Without an adapter, copy the brief and paste it yourself.',
    };
  }
  return { tabId: tab.id, site };
}

async function askPage(
  kind: 'fill' | 'read',
  message: unknown,
): Promise<{ ok?: boolean; text?: string; error?: string }> {
  const chat = await activeChat();
  if ('error' in chat) return chat;
  if (!state.switches[chat.site.id][kind]) {
    return {
      error: `The ${chat.site.name} adapter is off for ${kind === 'fill' ? 'filling' : 'reading'}. Turn it on under Site adapters, or copy and paste.`,
    };
  }
  if (!(await chrome.permissions.contains({ origins: [`${chat.site.origin}/*`] }))) {
    return {
      error: `The browser has not allowed the extension on ${chat.site.name}; turn the adapter off and on again.`,
    };
  }
  await chrome.scripting.executeScript({ target: { tabId: chat.tabId }, files: ['content.js'] });
  return (await chrome.tabs.sendMessage(chat.tabId, message)) as { ok?: boolean; text?: string; error?: string };
}

// ---- actions ----

async function doPair(form: HTMLFormElement) {
  const data = new FormData(form);
  const field = (name: string) => {
    const value = data.get(name);
    return typeof value === 'string' ? value : '';
  };
  let origin: string;
  try {
    origin = hub.hubOrigin(field('hub'));
  } catch (error) {
    say((error as Error).message, true);
    return;
  }
  // Asked here, inside the click: the extension reaches only this hub.
  if (!(await chrome.permissions.request({ origins: [`${origin}/*`] }))) {
    say('The browser did not allow the extension to reach the hub.', true);
    return;
  }
  await guarded(async () => {
    const paired = await hub.pair(origin, field('code'));
    state.pairing = {
      hub: origin,
      token: paired.token,
      project: paired.project,
      member: paired.member,
      expires: paired.expires,
    };
    await save();
    await refresh();
    state.message = { text: `Paired with ${paired.member} in ${paired.project}.` };
  });
}

async function refresh() {
  if (!state.pairing) return;
  const result = await hub.work(state.pairing);
  state.waiting = result.waiting;
  if (state.selected && !result.waiting.some((w) => same(w, state.selected!))) {
    state.selected = undefined;
    state.brief = undefined;
  }
}

const same = (a: hub.WaitingTask, b: hub.WaitingTask) => a.channel === b.channel && a.task.id === b.task.id;

async function select(task: hub.WaitingTask) {
  state.selected = task;
  state.brief = undefined;
  state.answer = '';
  await guarded(async () => {
    state.brief = await hub.brief(state.pairing!, task);
  });
}

async function fill() {
  await guarded(async () => {
    const result = await askPage('fill', { type: 'fill', text: state.brief!.text });
    if (result.error) throw new Error(result.error);
    state.message = { text: 'The brief is in the chat box. Read it, pick the model and press send yourself.' };
  });
}

async function copyBrief() {
  try {
    await navigator.clipboard.writeText(state.brief!.text);
    say('Copied. Paste it into your chat, pick the model and send it.');
  } catch {
    say('The browser did not allow copying; open "Show the brief" and copy it from there.', true);
  }
}

async function readReply() {
  await guarded(async () => {
    const result = await askPage('read', { type: 'read' });
    if (result.error) throw new Error(result.error);
    state.answer = result.text ?? '';
    state.message = { text: 'The reply is in the answer box. Check it, edit it if needed, then send it.' };
  });
}

async function send(verdict?: 'approve' | 'reject') {
  const task = state.selected!;
  const text = state.answer.trim();
  if (!text) {
    say('The answer is empty: read the reply or paste it in first.', true);
    return;
  }
  await guarded(async () => {
    const result = await hub.answer(state.pairing!, task, text, verdict);
    state.selected = undefined;
    state.brief = undefined;
    state.answer = '';
    await refresh();
    state.message = {
      text: verdict
        ? `Review of #${task.task.id} sent: ${verdict === 'approve' ? 'approved' : 'rejected'}.`
        : `Answer for #${task.task.id} sent${result.file ? ` as ${result.file}` : ''}.`,
    };
  });
}

async function unpairNow() {
  if (!state.pairing || !confirm('Unpair this browser? The operator has to pair it again.')) return;
  const pairing = state.pairing;
  await hub.unpair(pairing).catch(() => undefined);
  await chrome.permissions.remove({ origins: [`${pairing.hub}/*`] }).catch(() => false);
  state.pairing = undefined;
  state.waiting = undefined;
  state.selected = undefined;
  state.brief = undefined;
  await save();
  say('Unpaired.');
}

async function toggle(site: Site, kind: 'fill' | 'read', on: boolean) {
  if (on && !(await chrome.permissions.request({ origins: [`${site.origin}/*`] }))) {
    say(`The browser did not allow the extension on ${site.name}.`, true);
    return;
  }
  state.switches[site.id][kind] = on;
  const s = state.switches[site.id];
  // With both off, give the site back.
  if (!s.fill && !s.read) await chrome.permissions.remove({ origins: [`${site.origin}/*`] }).catch(() => false);
  await save();
  render();
}

// ---- view ----

function pairView() {
  return h(
    'section',
    {},
    h(
      'p',
      {},
      'Pair this browser with a web chat on your team. The operator gets the code from the team room (Pair extension beside the chat) or with:',
    ),
    h('p', {}, h('code', {}, 'agent-handoff extension pair <project> <member>')),
    h(
      'form',
      {
        onsubmit: (e: Event) => {
          e.preventDefault();
          void doPair(e.target as HTMLFormElement);
        },
      },
      h(
        'label',
        {},
        'Hub address',
        h('input', { type: 'text', name: 'hub', required: true, placeholder: 'https://hub.example.ts.net' }),
      ),
      h(
        'label',
        {},
        'Pairing code',
        h('input', { type: 'text', name: 'code', required: true, placeholder: 'ABCD-EFGH', autocomplete: 'off' }),
      ),
      h('button', { type: 'submit', className: 'primary', disabled: state.busy }, 'Pair'),
    ),
  );
}

function taskLabel(w: hub.WaitingTask) {
  return `#${w.task.id} ${w.task.title}${w.task.tier ? ` · ${w.task.tier}` : ''}${w.task.review !== undefined ? ` · review of #${w.task.review}` : ''}`;
}

function modelLine(w: hub.WaitingTask) {
  return w.models.length
    ? `Pick ${w.models.map((m) => `${m.model}${m.effort ? ` (${m.effort} effort)` : ''}`).join(' or ')}`
    : (w.modelNote ?? '');
}

function taskView(w: hub.WaitingTask) {
  const review = w.task.review !== undefined;
  return h(
    'section',
    {},
    h('h2', {}, taskLabel(w)),
    h('p', { className: 'meta' }, modelLine(w)),
    state.brief
      ? h(
          'div',
          {},
          h(
            'button',
            { className: 'primary', onclick: () => void fill(), disabled: state.busy },
            'Fill into this chat',
          ),
          h('button', { onclick: () => void copyBrief() }, 'Copy brief'),
          h(
            'details',
            {
              open: state.open.brief,
              ontoggle: (e: Event) => (state.open.brief = (e.target as HTMLDetailsElement).open),
            },
            h('summary', {}, 'Show the brief'),
            h('textarea', { readOnly: true, value: state.brief.text, rows: 12 }),
          ),
        )
      : h('p', { className: 'meta' }, 'Loading the brief…'),
    h('h2', {}, review ? 'Your verdict and note' : "The chat's answer"),
    h(
      'p',
      { className: 'meta' },
      'When the reply is complete: read it from the page, or paste it here. You can edit it before it goes.',
    ),
    h('button', { onclick: () => void readReply(), disabled: state.busy }, 'Read the last reply'),
    h('textarea', {
      value: state.answer,
      placeholder: 'Paste the answer here',
      oninput: (e: Event) => {
        state.answer = (e.target as HTMLTextAreaElement).value;
      },
    }),
    review
      ? h(
          'div',
          {},
          h('button', { className: 'primary', onclick: () => void send('approve'), disabled: state.busy }, 'Approve'),
          h('button', { onclick: () => void send('reject'), disabled: state.busy }, 'Reject'),
        )
      : h('button', { className: 'primary', onclick: () => void send(), disabled: state.busy }, 'Send answer'),
  );
}

function sitesView() {
  return h(
    'details',
    { open: state.open.sites, ontoggle: (e: Event) => (state.open.sites = (e.target as HTMLDetailsElement).open) },
    h('summary', {}, 'Site adapters (all off until you turn them on)'),
    h(
      'p',
      { className: 'meta' },
      'An adapter fills the brief into the chat box, or reads the last reply, when you click. It never sends. Turning one on lets the extension reach that site. The terms of each site, as read before release:',
    ),
    ...SITES.map((site) =>
      h(
        'div',
        { className: 'site' },
        h('strong', {}, site.name),
        ' ',
        h(
          'label',
          {},
          h('input', {
            type: 'checkbox',
            checked: state.switches[site.id].fill,
            onchange: (e: Event) => void toggle(site, 'fill', (e.target as HTMLInputElement).checked),
          }),
          ' Fill',
        ),
        h(
          'label',
          {},
          h('input', {
            type: 'checkbox',
            checked: state.switches[site.id].read,
            onchange: (e: Event) => void toggle(site, 'read', (e.target as HTMLInputElement).checked),
          }),
          ' Read',
        ),
        h(
          'p',
          { className: 'meta' },
          site.terms.summary,
          ' ',
          h('a', { href: site.terms.url, target: '_blank', rel: 'noreferrer' }, site.terms.read),
        ),
      ),
    ),
  );
}

function render() {
  const p = state.pairing;
  const parts: Array<Node | undefined> = [
    h('h1', {}, 'agent-handoff relay'),
    state.message
      ? h('p', { className: state.message.error ? 'error' : 'ok', role: 'status' }, state.message.text)
      : undefined,
    p
      ? h(
          'div',
          {},
          h(
            'p',
            { className: 'meta' },
            `${p.member} in ${p.project} · ${new URL(p.hub).host} · paired until ${new Date(p.expires).toLocaleDateString()} `,
            h('button', { onclick: () => void guarded(refresh), disabled: state.busy }, 'Refresh'),
            h('button', { onclick: () => void unpairNow() }, 'Unpair'),
          ),
          h('h2', {}, 'Waiting for you'),
          state.waiting === undefined
            ? h('p', { className: 'meta' }, 'Loading…')
            : state.waiting.length
              ? h(
                  'ul',
                  { className: 'tasks' },
                  ...state.waiting.map((w) =>
                    h(
                      'li',
                      { className: state.selected && same(w, state.selected) ? 'selected' : '' },
                      h(
                        'button',
                        { onclick: () => void select(w) },
                        taskLabel(w),
                        h('br', {}),
                        h('span', { className: 'meta' }, modelLine(w)),
                      ),
                    ),
                  ),
                )
              : h('p', { className: 'meta' }, 'Nothing waits for this chat now.'),
          state.selected ? taskView(state.selected) : undefined,
        )
      : pairView(),
    sitesView(),
  ];
  app.replaceChildren(...parts.filter((x): x is Node => x !== undefined));
}

async function start() {
  const stored = await chrome.storage.local.get(['pairing', 'switches']);
  state.pairing = (stored.pairing as hub.Pairing | null) ?? undefined;
  state.switches = { ...structuredClone(OFF), ...(stored.switches as Switches | undefined) };
  render();
  if (state.pairing) await guarded(refresh);
}

void start();
