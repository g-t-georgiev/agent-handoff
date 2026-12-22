// The app in real browsers: `bun run test:browsers` (builds first), or
// `bun scripts/test-browsers.ts [--browser chrome|edge|firefox] [--only <check>] [--shots <dir>] [--headed]`.
//
// Uses the browsers installed on this computer (nothing is downloaded), each with a fresh
// profile, and a scratch home made from tests/fixtures/home. A browser that is not
// installed is skipped, unless it was named. Checks:
//
//   tour       the first-run tour points at every screen, and stays away once finished
//   screens    every tab opens without an error and fits a wide and a narrow window
//   wizard     a team from New team to Start team, with a review tier
//   room       a task and a message appear, live, and work is answered from its card
//   people     an invite, a passkey (a virtual one) and a sign-in on the hub's /team/ page
//   extension  pairing, Fill, Read and Send answer, on a stand-in for chatgpt.com
//
// Virtual passkeys and extensions need Chromium; Firefox opens the people page only.
// No request leaves this computer: other addresses are refused.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type LaunchOptions, type Browser, type Page } from 'puppeteer-core';
import { resolveEnvironment } from '../src/core/env.ts';
import { Exchange } from '../src/core/exchange/exchange.ts';
import { Identities } from '../src/core/exchange/identities.ts';
import { TaskBoard } from '../src/core/exchange/tasks.ts';
import { parseTeam } from '../src/core/team/check.ts';
import { TeamStore } from '../src/core/team/store.ts';

const REPO = path.resolve(import.meta.dir, '..');
const option = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
/** Prints a failure; on GitHub it also shows on the pull request. */
function complain(text: string): void {
  console.log(`FAIL  ${text}`);
  if (process.env.GITHUB_ACTIONS) {
    const escaped = text.slice(0, 3000).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
    console.log(`::error title=Browser test::${escaped}`);
  }
}
const programs = (...parts: string[]) =>
  ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'].flatMap((v) =>
    process.env[v] ? [path.join(process.env[v], ...parts)] : [],
  );
const BROWSERS: Record<string, string[]> = {
  chrome: [
    ...programs('Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ],
  edge: [
    ...programs('Microsoft', 'Edge', 'Application', 'msedge.exe'),
    '/usr/bin/microsoft-edge',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  firefox: [
    ...programs('Mozilla Firefox', 'firefox.exe'),
    '/usr/bin/firefox',
    '/Applications/Firefox.app/Contents/MacOS/firefox',
  ],
};
const WAIT = 20_000;

interface Context {
  name: string;
  browser: Browser;
  home: string;
  /** The operator's app. */
  app: string;
  open: (url: string, options?: { tour?: boolean }) => Promise<Page>;
}

/** Runs agent-handoff on the scratch home; returns what it printed as JSON. */
async function cli(home: string, ...args: string[]): Promise<Record<string, unknown>> {
  const run = Bun.spawn(['bun', path.join(REPO, 'src/cli/main.ts'), '--home', home, ...args, '--json'], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  assert.equal(await run.exited, 0, `${args.join(' ')}: ${err}`);
  return JSON.parse(out) as Record<string, unknown>;
}

const exact = (text: string) => `xpath/.//button[normalize-space(.)=${JSON.stringify(text)}]`;
/** Where a page is and what it says, for an error: a timeout alone tells neither. */
const state = (page: Page) =>
  page
    .evaluate(() => `${location.href} says: ${document.body.innerText.replace(/\s+/g, ' ').slice(0, 700)}`)
    .catch((error: Error) => `the page does not answer: ${error.message}`);
const naming = (page: Page, what: string) => async (error: Error) => {
  throw new Error(`${what}: ${error.message}\n${await state(page)}`);
};
const press = (page: Page, selector: string) =>
  page
    .locator(selector)
    .setTimeout(WAIT)
    .click()
    .catch(naming(page, `click ${selector}`));
/** Clicks what may still be moving (a live update, a late part of the page) until it opened what it should. */
async function opens(page: Page, selector: string, result: string): Promise<void> {
  const until = Date.now() + WAIT;
  for (;;) {
    await press(page, selector);
    const there = await page.waitForSelector(result, { timeout: 2_000 }).catch(() => null);
    if (there) return;
    if (Date.now() > until) throw new Error(`${selector} does not open ${result}\n${await state(page)}`);
  }
}
const click = (page: Page, text: string) => press(page, exact(text));
const fill = (page: Page, selector: string, text: string) =>
  page
    .locator(selector)
    .setTimeout(WAIT)
    .fill(text)
    .catch(naming(page, `fill ${selector}`));
/** Picks an option once it is there: lists load after the page, and picking a missing one does nothing. */
async function pick(page: Page, select: string, value: string): Promise<void> {
  await page.waitForSelector(`${select} option[value="${value}"]`, { timeout: WAIT });
  assert.deepEqual(await page.select(select, value), [value], `${select} did not take ${value}`);
}
/** Waits until the page, or one part of it, shows a text. */
const shows = (page: Page, text: string, within = 'body') =>
  page
    .waitForFunction(
      (t, w) => [...document.querySelectorAll<HTMLElement>(w)].some((el) => el.innerText.toLowerCase().includes(t)),
      // By the clock: a page behind another one draws no frames.
      { timeout: WAIT, polling: 100 },
      text.toLowerCase(),
      within,
    )
    .catch(async () => {
      throw new Error(`"${text}" does not show in ${within}\n${await state(page)}`);
    });

/** Sets up a team with a lead, a person and a ChatGPT chat, without the app. */
async function team(home: string, project: string): Promise<void> {
  const env = resolveEnvironment({ homeDir: home });
  const ids = new Identities(env);
  for (const name of ['Planner', 'Maria', 'Chat']) await ids.add(`${project}-${name}`, { channels: [project] });
  const parsed = parseTeam({
    version: 1,
    project,
    channels: [project],
    members: {
      Lead: { identity: `${project}-Planner`, role: 'coordinator' },
      Maria: { identity: `${project}-Maria`, kind: 'person', role: 'coordinator' },
      Chat: { identity: `${project}-Chat`, kind: 'connector', vendor: 'openai' },
    },
  });
  assert.deepEqual(
    parsed.notes.filter((n) => n.level === 'error'),
    [],
  );
  await new TeamStore(env).apply(parsed.config!, { hash: 'h' });
  await new Exchange(env).ensureChannel(project);
}

/** Fails when a page needs scrolling sideways in a wide window, or in one as narrow as a phone's. */
async function fits(page: Page, what: string): Promise<void> {
  // Parts of a page load after it shows; measure once its text has been the same for half a second.
  await page.waitForFunction(
    () => {
      const w = window as unknown as { seen?: { text: string; at: number } };
      const text = document.body.innerText;
      if (w.seen?.text !== text) w.seen = { text, at: Date.now() };
      return Date.now() - w.seen!.at > 500;
    },
    { polling: 100, timeout: 10_000 },
  );
  for (const width of [360, 420, 1280]) {
    await page.setViewport({ width, height: 900 });
    const over = await page.evaluate(() => {
      const wide = [...document.querySelectorAll('body *')].find(
        (e) => e.getBoundingClientRect().right > innerWidth + 1,
      );
      const by = document.documentElement.scrollWidth - innerWidth;
      return by > 1 ? `${by} px, first by ${wide?.tagName} ${wide?.className}` : '';
    });
    assert.equal(over, '', `${what} is too wide for a window of ${width}`);
  }
}

const board = (home: string) => new TaskBoard(new Exchange(resolveEnvironment({ homeDir: home })));
const user = { name: 'user', admin: true };

async function hub(home: string): Promise<{ url: string; stop: () => Promise<void> }> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const run = Bun.spawn(
    ['bun', path.join(REPO, 'src/cli/main.ts'), '--home', home, 'hub', 'serve', '--port', String(port)],
    { stdout: 'ignore', stderr: 'ignore' },
  );
  const url = `http://localhost:${port}`;
  for (let i = 0; ; i++) {
    if (
      await fetch(`${url}/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    assert.ok(i < 60, 'the hub did not start');
    await Bun.sleep(250);
  }
  return {
    url,
    stop: async () => {
      run.kill();
      await run.exited;
    },
  };
}

const CHECKS: Record<string, (c: Context) => Promise<string>> = {
  async tour({ app, open }) {
    const page = await open(app, { tour: true });
    let steps = 0;
    for (;;) {
      await page.waitForFunction(
        (n) => {
          const card = document.querySelector<HTMLElement>('.tour-card');
          return (
            card?.style.opacity !== '0' &&
            card?.querySelector('.tour-count')?.textContent?.startsWith(`${n} of`) &&
            (n === 1 || document.querySelector('.tour-spot'))
          );
        },
        { timeout: WAIT },
        steps + 1,
      );
      const now = await page.evaluate(() => {
        const box = (s: string) => document.querySelector(s)?.getBoundingClientRect().toJSON() as DOMRect | undefined;
        const [n, total] = document.querySelector('.tour-count')!.textContent!.split(' of ').map(Number);
        return {
          n: n!,
          total: total!,
          title: document.querySelector('#tour-title')!.textContent,
          card: box('.tour-card')!,
          spot: box('.tour-spot'),
          width: innerWidth,
          height: innerHeight,
        };
      });
      if (now.n > 1) assert.ok(now.spot && now.spot.width > 12, `"${now.title}" points at nothing`);
      assert.ok(
        now.card.left >= 0 && now.card.top >= 0 && now.card.right <= now.width && now.card.bottom <= now.height,
        `"${now.title}" is partly outside the window`,
      );
      steps = now.n;
      await page.click('.tour-actions .primary');
      if (steps === now.total) break;
    }
    await page.waitForSelector('.tour-card', { hidden: true, timeout: WAIT });
    await page.reload();
    await shows(page, 'Projects');
    assert.equal(await page.$('.tour-card'), null, 'the tour came back after it was finished');
    return `${steps} steps`;
  },

  async screens({ app, open }) {
    const page = await open(app);
    const tabs = { '': 'racing-game', teams: 'Team rooms', agents: 'Claude Code', mcp: 'MCP', meshy: 'Meshy' };
    for (const [hash, text] of Object.entries(tabs)) {
      await page.goto(`${app}/#${hash}`);
      await page.reload();
      await shows(page, text);
      await fits(page, hash || 'sessions');
    }
    return `${Object.keys(tabs).length} tabs, wide and narrow`;
  },

  async wizard({ app, open, home }) {
    const folder = path.join(home, 'work', 'kart');
    await fs.mkdir(folder, { recursive: true });
    const env = resolveEnvironment({ homeDir: home });
    await fs.mkdir(env.dataDir, { recursive: true });
    const models = {
      sonnet: { vendor: 'claude', id: 'claude-sonnet-5-5' },
      haiku: { vendor: 'claude', id: 'claude-haiku-5-5' },
    };
    await fs.writeFile(path.join(env.dataDir, 'hub.json'), JSON.stringify({ version: 1, models }));
    await new Identities(env).add('Builder', { channels: ['kart'] });
    await new Identities(env).add('Boss', { channels: ['kart'] });
    const page = await open(`${app}/#teams`);
    // Once the room list is there, the button stays where it is.
    await shows(page, 'No rooms yet');
    await opens(page, '[data-tour="new-team"]', 'section.wizard');
    await fill(page, 'input[placeholder="C:\\\\path\\\\to\\\\repo"]', folder);
    await fill(page, 'input[placeholder="racing-game"]', 'kart');
    await fill(page, 'label:nth-of-type(3) input', 'kart');
    await click(page, 'Next: draft from this hub');
    await page.waitForSelector('.member-form, [aria-label="Add an identity as a member"]', { timeout: WAIT });
    const names = () =>
      page.$$eval('.member-form legend input', (all) => all.map((i) => (i as HTMLInputElement).value));
    for (const name of ['Boss', 'Builder']) {
      if (!(await names()).includes(name)) {
        // This list goes back to its first entry once the member is added.
        await page.waitForSelector(`[aria-label="Add an identity as a member"] option[value="${name}"]`, {
          timeout: WAIT,
        });
        await page.select('[aria-label="Add an identity as a member"]', name);
        await page.waitForFunction(
          (n) =>
            [...document.querySelectorAll<HTMLInputElement>('.member-form legend input')].some((i) => i.value === n),
          { timeout: WAIT },
          name,
        );
      }
    }
    const boss = (await names()).indexOf('Boss');
    const roles = await page.$$('.member-form select:has(option[value="coordinator"])');
    await roles[boss]!.select('coordinator');
    await press(page, '.member-form input[type="radio"]');
    await click(page, 'Next');
    await shows(page, 'Rules for everyone');
    await click(page, 'Next');
    for (const [tier, model] of [
      ['light', 'haiku'],
      ['standard', 'sonnet'],
    ] as const) {
      const select = `select[aria-label="${tier} claude model"]`;
      if (!(await page.$(select))) {
        await fill(page, 'input[placeholder="New tier, e.g. standard"]', tier);
        await press(page, 'input[placeholder="New tier, e.g. standard"] + button');
      }
      await pick(page, select, model);
    }
    await fill(page, 'input[placeholder="New tier, e.g. standard"]', 'spare');
    await press(page, 'input[placeholder="New tier, e.g. standard"] + button');
    await page.waitForSelector('select[aria-label="spare claude model"]', { timeout: WAIT });
    await click(page, 'Next');
    await shows(page, 'standard tasks are reviewed by');
    const row = 'xpath///div[contains(@class,"review-row")][contains(.,"standard tasks")]//select';
    await (await page.waitForSelector(row))!.select('Boss');
    await pick(page, 'select[aria-label="Tier for reviews of standard tasks"]', 'light');
    await click(page, 'Next');
    await shows(page, 'It can be applied.');
    await shows(page, 'Tier spare has no model, so it is left out');
    await click(page, 'Start team');
    await click(page, 'Save and apply');
    await shows(page, 'Board');
    const saved = JSON.parse(await fs.readFile(path.join(folder, '.agent-handoff', 'team.json'), 'utf8')) as {
      review: unknown;
    };
    assert.deepEqual(saved.review, { ...(saved.review as object), standard: { by: 'Boss', tier: 'light' } });
    return 'team.json saved and applied';
  },

  async room({ app, open, home }) {
    await team(home, 'pit');
    const page = await open(`${app}/#teams`);
    await opens(page, 'xpath///button[.//span[normalize-space(.)="pit"]]', 'section.board');
    await press(page, 'section.board button.primary');
    await fill(page, 'input[placeholder="Task title"]', 'Change the tyres');
    await click(page, 'Post task');
    await shows(page, 'Change the tyres', '.board');
    await press(page, '.drawer button[aria-label="Close"]');
    await fits(page, 'the room');
    // Another program changes the room: the page follows without a reload.
    const ex = new Exchange(resolveEnvironment({ homeDir: home }));
    const tasks = board(home);
    await ex.post('pit', 'pit-Planner', 'Box, box!');
    await shows(page, 'Box, box!', '.chat');
    await fill(page, '.chat textarea', 'Coming in');
    await press(page, '.chat button.primary');
    await shows(page, 'Coming in', '.chat');
    const id = (await tasks.list('pit'))[0]!.id;
    await tasks.claim('pit', { name: 'pit-Planner' }, id);
    await tasks.update('pit', { name: 'pit-Planner' }, id, { state: 'input-required', note: 'Soft or hard?' });
    await opens(page, 'xpath///section[contains(@class,"board")]//button[contains(.,"Change the tyres")]', '.drawer');
    await shows(page, 'Soft or hard?', '.drawer');
    await fill(page, '.drawer textarea[placeholder^="A note for the history"]', 'Soft.');
    await click(page, 'Answer');
    await shows(page, 'Soft.', '.drawer');
    const after = await tasks.get('pit', id);
    assert.deepEqual([after.state, after.history.at(-1)!.note], ['submitted', 'Soft.']);
    return 'task, live chat, and an answer from the card';
  },

  async people({ name, open, home }) {
    await team(home, 'crew');
    const { url, stop } = await hub(home);
    try {
      if (name === 'firefox') {
        const page = await open(`${url}/team/`);
        await shows(page, 'Sign in with a passkey');
        assert.equal(await page.$('.error'), null, 'the page says it cannot use passkeys');
        return 'sign-in page only: Firefox has no virtual passkeys';
      }
      const invited = JSON.stringify(await cli(home, 'person', 'invite', 'crew', 'Maria'));
      const token = /#invite=([\w-]+)/.exec(invited)?.[1];
      assert.ok(token, 'no invite link');
      const page = await open('about:blank');
      const cdp = await page.createCDPSession();
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      });
      await page.goto(`${url}/team/#invite=${token}`);
      await shows(page, 'You are invited to crew as Maria');
      assert.ok(!page.url().includes('invite='), 'the invite token stayed in the address');
      await click(page, 'Make a passkey and join');
      await shows(page, 'Maria in crew');
      await fill(page, '.chat textarea', 'Hello from my phone');
      await press(page, '.chat button.primary');
      await shows(page, 'Hello from my phone', '.chat');
      await fits(page, 'the team page');
      await click(page, 'Sign out');
      await click(page, 'Sign in with a passkey');
      await shows(page, 'Hello from my phone', '.chat');
      // Ended by the operator while the page is open.
      await cli(home, 'person', 'end', 'crew-Maria');
      await page.reload();
      await shows(page, 'Sign in with a passkey');
      return 'invite, passkey, chat, sign out and in, sessions ended by the operator';
    } finally {
      await stop();
    }
  },

  async extension({ name, browser, open, home }) {
    if (name === 'firefox') return 'skipped: the extension is for Chromium';
    await team(home, 'relay');
    await board(home).post('relay', user, { title: 'Plan the season', to: 'relay-Chat' });
    // A copy with the access the panel would ask for: a script cannot answer the browser's prompt.
    const copy = path.join(home, 'extension');
    await fs.cp(path.join(REPO, 'extension', 'dist'), copy, { recursive: true });
    const file = path.join(copy, 'manifest.json');
    const { optional_host_permissions, ...manifest } = JSON.parse(await fs.readFile(file, 'utf8')) as Record<
      string,
      unknown
    >;
    await fs.writeFile(file, JSON.stringify({ ...manifest, host_permissions: optional_host_permissions }));
    const { url, stop } = await hub(home);
    try {
      const { id } = await browser.installExtension(copy);
      const chat = await open('https://chatgpt.com/');
      const panel = await open(`chrome-extension://${id}/panel.html`);
      // The panel works on the chat in front, as it does from the browser's side panel.
      await chat.bringToFront();
      const push = (label: string) =>
        panel.evaluate((text) => {
          const button = [...document.querySelectorAll('button')].find((b) => b.textContent!.startsWith(text));
          if (!button) throw new Error(`no button ${text}`);
          button.click();
        }, label);
      const { code } = await cli(home, 'extension', 'pair', 'relay', 'Chat');
      await panel.waitForSelector('input[name="code"]', { timeout: WAIT });
      await panel.evaluate(
        (hubUrl, pairing) => {
          document.querySelector<HTMLInputElement>('input[name="hub"]')!.value = hubUrl;
          document.querySelector<HTMLInputElement>('input[name="code"]')!.value = pairing;
        },
        url,
        code as string,
      );
      await push('Pair');
      await shows(panel, 'Paired with Chat in relay');
      await push('#1 Plan the season');
      await shows(panel, 'Fill into this chat');
      await push('Fill into this chat');
      await shows(panel, 'adapter is off');
      for (const n of [0, 1]) {
        await panel.evaluate((at) => {
          document.querySelector('details:last-of-type')!.setAttribute('open', '');
          document.querySelectorAll<HTMLInputElement>('.site input')[at]!.click();
        }, n);
        await panel.waitForFunction(
          (at) => document.querySelectorAll<HTMLInputElement>('.site input')[at]!.checked,
          { timeout: WAIT, polling: 100 },
          n,
        );
      }
      await push('Fill into this chat');
      await shows(chat, 'Plan the season', '#prompt-textarea');
      await push('Read the last reply');
      await shows(panel, 'The reply is in the answer box');
      await push('Send answer');
      await shows(panel, 'Answer for #1 sent');
      const task = await board(home).get('relay', 1);
      const result = await new Exchange(resolveEnvironment({ homeDir: home })).get('relay', task.files[0]!.name);
      assert.match(result.text ?? '', /Six races over the summer/);
      panel.on('dialog', (d) => void d.accept());
      await push('Unpair');
      await shows(panel, 'Unpaired');
      return 'paired, filled, read, sent and unpaired';
    } finally {
      await stop();
    }
  },
};

async function test(name: string, executablePath: string): Promise<number> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), `agent-handoff-${name}-`));
  await fs.cp(path.join(REPO, 'tests', 'fixtures', 'home'), home, { recursive: true });
  const server = Bun.spawn(
    ['bun', path.join(REPO, 'src/cli/main.ts'), '--home', home, 'serve', '--port', '0', '--json'],
    // Without the user's own keys: no screen may call a real service from here.
    { stdout: 'pipe', stderr: 'ignore', env: { ...process.env, MESHY_API_KEY: '' } },
  );
  let failed = 0;
  let browser: Browser | undefined;
  try {
    const first = await server.stdout.getReader().read();
    const app = (JSON.parse(new TextDecoder().decode(first.value)) as { url: string }).url.replace(/\/$/, '');
    const launch: LaunchOptions = {
      executablePath,
      browser: name === 'firefox' ? 'firefox' : 'chrome',
      headless: !process.argv.includes('--headed'),
      defaultViewport: { width: 1280, height: 900 },
      ...(name === 'firefox' ? {} : { enableExtensions: true }),
      // GitHub's Linux runners do not allow Chromium's sandbox.
      args: process.env.CI && process.platform === 'linux' && name !== 'firefox' ? ['--no-sandbox'] : [],
    };
    // On a busy CI machine a browser now and then does not come up.
    browser = await puppeteer.launch(launch).catch((error: Error) => {
      console.log(`${name}: starting it again: ${error.message}`);
      return puppeteer.launch(launch);
    });
    console.log(`${name}: ${await browser.version()}`);
    const chatgpt = await fs.readFile(path.join(REPO, 'tests', 'fixtures', 'extension', 'chatgpt.html'), 'utf8');
    for (const [check, run] of Object.entries(CHECKS)) {
      if (option('only') && option('only') !== check) continue;
      const pages: Page[] = [];
      const problems: string[] = [];
      const open: Context['open'] = async (url, options = {}) => {
        const page = await browser!.newPage();
        pages.push(page);
        page.setDefaultTimeout(WAIT);
        page.on('pageerror', (error) => problems.push(error instanceof Error ? error.message : String(error)));
        page.on('console', (m) => {
          // A refused sign-in check is how the people page finds out that nobody is signed in.
          // The Meshy screen is told that there is no key.
          const at = m.location().url ?? '';
          if (m.type() === 'error' && !/status of 401/.test(m.text()) && !at.includes('/api/meshy/'))
            problems.push(`${m.text()} ${at}`);
        });
        await page.evaluateOnNewDocument((done) => {
          if (done && location.protocol.startsWith('http')) localStorage.setItem('agent-handoff.tour', 'done');
        }, !options.tour);
        if (!url.startsWith('chrome-extension:')) {
          await page.setRequestInterception(true);
          page.on('request', (request) => {
            const { protocol, hostname, href } = new URL(request.url());
            if (!protocol.startsWith('http') || hostname === '127.0.0.1' || hostname === 'localhost') {
              void request.continue();
            } else if (href === 'https://chatgpt.com/') {
              void request.respond({ contentType: 'text/html', body: chatgpt });
            } else void request.respond({ status: 204 });
          });
        }
        // Firefox may replace a new tab's empty page while it opens the address.
        await page.goto(url).catch((error: Error) => {
          if (!/Frame detached|detached Frame/.test(error.message)) throw error;
          return page.goto(url);
        });
        // The last thing to arrive on the app's page: it moves everything below it.
        if (url.startsWith(app)) await shows(page, 'Connect them so they can read your projects');
        return page;
      };
      const began = Date.now();
      const about = () => `${name} ${check} (${Math.round((Date.now() - began) / 1000)}s)`;
      try {
        const text = await run({ name, browser, home, app, open });
        assert.deepEqual(problems, [], 'errors in the page');
        console.log(`ok    ${about()}: ${text}`);
      } catch (error) {
        failed++;
        // A timeout does not say what it waited for; the line does.
        const { message, stack } = error as Error;
        const line = /test-browsers\.ts:\d+/.exec(stack ?? '')?.[0];
        complain([`${about()}${line ? ` at ${line}` : ''}: ${message}`, ...problems].join('\n      '));
      }
      const shots = option('shots');
      if (shots) {
        await fs.mkdir(shots, { recursive: true });
        for (const [i, page] of pages.entries())
          await page.screenshot({ path: path.join(shots, `${name}-${check}-${i}.png`) }).catch(() => {});
      }
      for (const page of pages) await page.close().catch(() => {});
    }
  } catch (error) {
    failed++;
    complain(`${name}: ${(error as Error).message}`);
  } finally {
    await browser?.close().catch(() => {});
    server.kill();
    await server.exited;
    await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
  }
  return failed;
}

const wanted = option('browser');
assert.ok(!wanted || BROWSERS[wanted], `--browser is one of ${Object.keys(BROWSERS).join(', ')}`);
assert.ok(!option('only') || CHECKS[option('only')!], `--only is one of ${Object.keys(CHECKS).join(', ')}`);
const runs: Array<Promise<number>> = [];
for (const [name, places] of Object.entries(BROWSERS)) {
  if (wanted && wanted !== name) continue;
  let found: string | undefined;
  for (const place of places) if (!found && (await Bun.file(place).exists())) found = place;
  if (found) runs.push(test(name, found));
  else {
    assert.ok(!wanted, `${name} is not installed`);
    console.log(`skip  ${name}: not installed`);
  }
}
assert.ok(runs.length, 'no browser found');
const failures = (await Promise.all(runs)).reduce((sum, n) => sum + n, 0);
console.log(failures ? `${failures} failed` : 'All browsers passed.');
process.exit(failures ? 1 : 0);
