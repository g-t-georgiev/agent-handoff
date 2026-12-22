// Site adapters: where the chat box and the last reply are on each chat site.
//
// Each adapter is off until the person turns it on in the panel, for filling and for
// reading separately; turning one on asks the browser for that one site. The terms
// summary next to each switch is what docs/TEAM_ORCHESTRATION.md (8c) asks for: read
// before an adapter ships, recorded in extension/README.md.
//
// Pure DOM code: it runs in the page (injected on a click) and in tests against saved
// page fixtures. When a site changes its page these selectors break; the panel then
// falls back to copying and pasting.

export type SiteId = 'chatgpt' | 'claude' | 'gemini';

export interface Site {
  id: SiteId;
  name: string;
  /** The page origin, as the browser asks permission for it. */
  origin: string;
  /** The chat box, first match wins. */
  inputs: string[];
  /** Assistant replies; the last match is the latest. */
  replies: string[];
  /** A reply still being written. */
  streaming: string[];
  terms: { url: string; read: string; summary: string };
}

export const SITES: Site[] = [
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    origin: 'https://chatgpt.com',
    inputs: ['#prompt-textarea', 'form [contenteditable="true"]', 'form textarea'],
    replies: ['[data-message-author-role="assistant"] .markdown', '[data-message-author-role="assistant"]'],
    streaming: ['.result-streaming', '[data-message-author-role="assistant"] .streaming-animation'],
    terms: {
      url: 'https://openai.com/policies/terms-of-use/',
      read: 'Terms of Use (Europe), updated 16 January 2026; read 22 December 2026',
      summary:
        'Nothing about extensions. The terms forbid automatically or programmatically extracting data or Output, with no exception for a read you click; filling the chat box is not addressed. Unclear: turn these on at your own risk.',
    },
  },
  {
    id: 'claude',
    name: 'Claude',
    origin: 'https://claude.ai',
    inputs: [
      'div.ProseMirror[contenteditable="true"]',
      '[data-testid="chat-input"] [contenteditable="true"]',
      'fieldset [contenteditable="true"]',
    ],
    replies: ['.font-claude-response', '[data-testid="assistant-message"]', '.font-claude-message'],
    streaming: ['[data-is-streaming="true"]'],
    terms: {
      url: 'https://www.anthropic.com/legal/consumer-terms',
      read: 'Consumer Terms (EEA and Switzerland), effective 8 October 2025; read 22 December 2026',
      summary:
        'Nothing about extensions. The terms forbid scraping or harvesting data, and access through automated or non-human means such as a bot or script, unless Anthropic permits it; neither has an exception for an action you click. Unclear: turn these on at your own risk.',
    },
  },
  {
    id: 'gemini',
    name: 'Gemini',
    origin: 'https://gemini.google.com',
    inputs: [
      'rich-textarea .ql-editor[contenteditable="true"]',
      '.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
    ],
    replies: ['model-response message-content', 'model-response .model-response-text', 'message-content'],
    streaming: ['model-response [aria-busy="true"]'],
    terms: {
      url: 'https://policies.google.com/terms',
      read: 'Google Terms of Service (EEA), effective 30 July 2026, and the Generative AI Prohibited Use Policy; read 22 December 2026',
      summary:
        "Nothing about extensions. The terms forbid using automated means to access content against a site's machine-readable instructions (such as robots.txt), and bypassing protective measures. Unclear: turn these on at your own risk.",
    },
  },
];

export function siteFor(url: string | undefined): Site | undefined {
  if (!url) return undefined;
  try {
    const origin = new URL(url).origin;
    return SITES.find((s) => s.origin === origin);
  } catch {
    return undefined;
  }
}

function first(doc: ParentNode, selectors: string[]): HTMLElement | undefined {
  for (const selector of selectors) {
    const found = doc.querySelector<HTMLElement>(selector);
    if (found) return found;
  }
  return undefined;
}

function last(doc: ParentNode, selectors: string[]): HTMLElement | undefined {
  for (const selector of selectors) {
    const all = doc.querySelectorAll<HTMLElement>(selector);
    if (all.length) return all[all.length - 1];
  }
  return undefined;
}

export const findInput = (doc: ParentNode, site: Site) => first(doc, site.inputs);

/**
 * Puts text in a chat box, replacing what is there. Never presses send. Returns
 * whether the box holds the text afterwards.
 */
export function fillInput(el: HTMLElement, text: string): boolean {
  const doc = el.ownerDocument;
  if (el instanceof doc.defaultView!.HTMLTextAreaElement) {
    // The page's framework listens for input events; set the value the way typing does.
    // Through the prototype's setter, which frameworks such as React watch.
    Reflect.set(doc.defaultView!.HTMLTextAreaElement.prototype, 'value', text, el);
    el.dispatchEvent(new doc.defaultView!.Event('input', { bubbles: true }));
    return el.value === text;
  }
  el.focus();
  // Editors such as ProseMirror and Quill take text best as if pasted or typed.
  const selection = doc.getSelection();
  if (selection) {
    const range = doc.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  let inserted = false;
  try {
    inserted = typeof doc.execCommand === 'function' && doc.execCommand('insertText', false, text);
  } catch {
    inserted = false;
  }
  if (!inserted || textOf(el).trim() !== text.trim()) {
    el.replaceChildren(
      ...text.split('\n').map((line) => {
        const p = doc.createElement('p');
        if (line) p.textContent = line;
        else p.appendChild(doc.createElement('br'));
        return p;
      }),
    );
    el.dispatchEvent(new doc.defaultView!.InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }
  return textOf(el).trim() === text.trim();
}

const BLOCKS = new Set([
  'P',
  'DIV',
  'LI',
  'UL',
  'OL',
  'PRE',
  'BLOCKQUOTE',
  'TABLE',
  'TR',
  'SECTION',
  'ARTICLE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HR',
]);
const SKIP = new Set(['BUTTON', 'SCRIPT', 'STYLE', 'SVG', 'NOSCRIPT', 'TEMPLATE']);

/** The text of an element with line breaks where blocks end, without buttons and scripts. */
export function textOf(el: Node): string {
  let out = '';
  // Ends a line: drops the spaces before it, which came from the page source.
  const newline = () => {
    out = `${out.replace(/ +$/, '')}\n`;
  };
  const walk = (node: Node, pre: boolean) => {
    if (node.nodeType === 3) {
      const raw = node.nodeValue ?? '';
      if (pre) {
        out += raw;
        return;
      }
      // Spaces and line breaks in the page source show as one space, and none at a line's start.
      const text = raw.replace(/\s+/g, ' ');
      out += out === '' || out.endsWith('\n') || out.endsWith(' ') ? text.replace(/^ /, '') : text;
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node as Element).tagName.toUpperCase();
    if (SKIP.has(tag)) return;
    if (tag === 'BR') {
      newline();
      return;
    }
    if (tag === 'LI') out += '- ';
    for (const child of Array.from(node.childNodes)) walk(child, pre || tag === 'PRE');
    if (BLOCKS.has(tag)) newline();
    if (tag === 'TD' || tag === 'TH') out += '\t';
  };
  walk(el, false);
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

export type ReplyRead = { text: string } | { error: 'none' | 'streaming' };

/** The latest reply on the page, unless there is none or it is still being written. */
export function lastReply(doc: ParentNode, site: Site): ReplyRead {
  const el = last(doc, site.replies);
  if (!el) return { error: 'none' };
  const busy = site.streaming.some((s) => el.matches(s) || el.closest(s) || el.querySelector(s));
  if (busy) return { error: 'streaming' };
  const text = textOf(el);
  return text ? { text } : { error: 'none' };
}
