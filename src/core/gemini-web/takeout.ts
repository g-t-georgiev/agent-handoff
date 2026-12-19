// Reads the Gemini app's history from a Google Takeout export: "My Activity",
// with "Gemini Apps" chosen (takeout.google.com; Google's help page
// support.google.com/gemini/answer/16920332). Best effort: Google does not
// document the format, and Takeout is an activity log, not a list of chats.
// The shape below comes from public parsers of it, checked Dec 2026
// (sgrodnik/gemini-takeout-to-openwebui, matthewmcneill/gemini-takeout-viewer,
// AlexArchitect-Dev/gemini-takeout-refinery, purarue/google_takeout_parser).
//
//   Takeout/My Activity/Gemini Apps/MyActivity.json   (or .html, the default;
//   both names are localized, e.g. MeineAktivitäten.json)
//     [{ header: "Gemini Apps", title: "Prompted <prompt>", titleUrl?, time,
//        products: ["Gemini Apps"], details?: [{ name, url? }],
//        safeHtmlItem?: [{ html: <response> }], attachedFiles?: [<file>],
//        imageFile?: <file> }]
//   Attached files sit next to it as <name>-<16 hex>.<ext>.
//
// Heuristics, named so they can be checked against a real export:
//   1. A link to gemini.google.com/app/<id> (titleUrl, details or the HTML)
//      names the conversation; entries with the same id are one conversation.
//   2. Entries without such a link join the previous one when they are at most
//      GAP_MINUTES apart, else start a new conversation.
//   3. The prompt is the title without a known "Prompted" prefix (several
//      languages); an unknown prefix stays in the text.
//   4. Entries with neither a prompt prefix nor a response ("Used Gemini Apps",
//      feedback) are activity, not conversation, and are left out.
//   5. In HTML, the first line that looks like a date and time splits the
//      prompt from the response.

/** Minutes between entries without a conversation link that still belong together. */
export const GAP_MINUTES = 30;

/** "Prompted" in the languages seen in public exports. */
const PROMPT_PREFIXES = [
  'Prompted ',
  'Prompted: ',
  'Eingegebener Prompt: ',
  'Prompt eingegeben: ',
  'Отправлен запрос ',
  'Отправлен запрос: ',
  'Prompt saisi : ',
  'Has enviado la petición ',
  'Prompt inserito: ',
];
const CANVAS = /gemini canvas/i;
const CONVERSATION_URL = /https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/([0-9a-f]{8,64})/i;

/** One Gemini activity entry. */
export interface GeminiEntry {
  time?: string;
  prompt: string;
  /** The response as plain text. */
  response?: string;
  conversationId?: string;
  attachments: string[];
  kind: 'prompt' | 'canvas';
}

/** One conversation, built from entries by the heuristics above. */
export interface GeminiConversation {
  id: string;
  /** How the entries were joined: by Gemini's link, or by time. */
  groupedBy: 'link' | 'time';
  title: string;
  entries: GeminiEntry[];
}

const str = (value: unknown) => (typeof value === 'string' ? value : undefined);

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', emsp: ' ' };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return named[code.toLowerCase()] ?? whole;
  });
}

/** HTML to readable text: block ends and <br> become line breaks, list items keep a dash. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|tr|pre|blockquote|ul|ol|table)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function promptOf(title: string): { prompt: string; known: boolean } {
  for (const prefix of PROMPT_PREFIXES) {
    if (title.startsWith(prefix)) return { prompt: title.slice(prefix.length).trim(), known: true };
  }
  return { prompt: title.trim(), known: false };
}

function isoTime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

/** Reads MyActivity.json. Entries of other products are left out. */
export function parseActivityJson(raw: unknown): GeminiEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: GeminiEntry[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object') continue;
    const products = Array.isArray(item.products) ? item.products.map(String) : [];
    const header = str(item.header) ?? '';
    const urls = [
      str(item.titleUrl),
      ...(Array.isArray(item.details) ? item.details : []).map((d) => str((d as { url?: unknown })?.url)),
    ];
    const conversationId = urls.map((u) => (u ? CONVERSATION_URL.exec(u)?.[1] : undefined)).find(Boolean);
    const isGemini = /gemini/i.test(header) || products.some((p) => /gemini/i.test(p)) || conversationId !== undefined;
    if (!isGemini) continue;
    const title = str(item.title) ?? '';
    const response = (Array.isArray(item.safeHtmlItem) ? item.safeHtmlItem : [])
      .map((h) => htmlToText(str((h as { html?: unknown })?.html) ?? ''))
      .filter(Boolean)
      .join('\n\n');
    const attachments = [
      ...(Array.isArray(item.attachedFiles) ? item.attachedFiles : []),
      ...(item.imageFile ? [item.imageFile] : []),
    ]
      .map((f) => (typeof f === 'string' ? f : str((f as { name?: unknown })?.name)))
      .filter((f): f is string => Boolean(f));
    const { prompt, known } = promptOf(title);
    const canvas = CANVAS.test(title);
    if (!known && !response && !canvas) continue;
    const time = isoTime(str(item.time));
    out.push({
      ...(time ? { time } : {}),
      prompt,
      ...(response ? { response } : {}),
      ...(conversationId ? { conversationId } : {}),
      attachments,
      kind: canvas ? 'canvas' : 'prompt',
    });
  }
  return out;
}

const looksLikeDate = (line: string) => /\b(19|20)\d\d\b/.test(line) && /\d{1,2}:\d{2}/.test(line) && line.length < 60;

function dateFromLine(line: string): string | undefined {
  // "Dec 5, 2026, 2:03:04 PM CET": drop the zone name, which Date.parse does not know.
  return isoTime(line) ?? isoTime(line.replace(/\s+[A-Z]{2,5}([+-]\d{1,2}(:?\d{2})?)?$/, ''));
}

/** Reads MyActivity.html, the format Takeout uses unless JSON is chosen. */
export function parseActivityHtml(html: string): GeminiEntry[] {
  const out: GeminiEntry[] = [];
  const cells = html.split(/<div[^>]*class="[^"]*\bouter-cell\b[^"]*"[^>]*>/i).slice(1);
  for (const cell of cells) {
    const header = htmlToText(/class="[^"]*\bheader-cell\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(cell)?.[1] ?? '');
    const conversationId = CONVERSATION_URL.exec(cell)?.[1];
    if (!/gemini/i.test(header) && !/gemini/i.test(cell.slice(cell.lastIndexOf('Products'))) && !conversationId)
      continue;
    // The main content cell: body text, not the right-aligned or caption cells.
    const start = cell.search(/<div[^>]*class="[^"]*\bcontent-cell\b(?![^"]*text-right)[^"]*body-1[^"]*"[^>]*>/i);
    if (start < 0) continue;
    const afterOpen = cell.indexOf('>', start) + 1;
    const end = cell.slice(afterOpen).search(/<div[^>]*class="[^"]*\b(content-cell|caption)\b/i);
    const body = end < 0 ? cell.slice(afterOpen) : cell.slice(afterOpen, afterOpen + end);
    const attachments = [...body.matchAll(/<(?:a|img)[^>]+(?:href|src)="([^"]+)"/gi)]
      .map((m) => decodeEntities(m[1]!))
      .filter((href) => !/^(https?:|data:|mailto:)/i.test(href));
    const parts = body.split(/<br\s*\/?>/i);
    const dateAt = parts.findIndex((p) => looksLikeDate(htmlToText(p)));
    const promptHtml = dateAt > 0 ? parts.slice(0, dateAt).join('<br>') : (parts[0] ?? '');
    const responseHtml = dateAt >= 0 ? parts.slice(dateAt + 1).join('<br>') : parts.slice(1).join('<br>');
    const title = htmlToText(promptHtml);
    const response = htmlToText(
      responseHtml.replace(/<(?:a|img)[^>]+(?:href|src)="(?!https?:)[^"]*"[^>]*>(?:[^<]*<\/a>)?/gi, ''),
    );
    const { prompt, known } = promptOf(title);
    const canvas = CANVAS.test(title);
    if (!known && !response && !canvas) continue;
    const time = dateAt >= 0 ? dateFromLine(htmlToText(parts[dateAt]!)) : undefined;
    out.push({
      ...(time ? { time } : {}),
      prompt,
      ...(response ? { response } : {}),
      ...(conversationId ? { conversationId } : {}),
      attachments,
      kind: canvas ? 'canvas' : 'prompt',
    });
  }
  return out;
}

/** Groups entries into conversations: by Gemini's link, else by time (see the heuristics above). */
export function groupConversations(entries: GeminiEntry[], gapMinutes = GAP_MINUTES): GeminiConversation[] {
  // Takeout lists the newest first; entries without a time keep their order.
  const ordered = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      if (a.entry.time && b.entry.time) return a.entry.time.localeCompare(b.entry.time);
      return b.index - a.index;
    })
    .map((e) => e.entry);
  const byLink = new Map<string, GeminiConversation>();
  const conversations: GeminiConversation[] = [];
  let open: GeminiConversation | undefined;
  let last: number | undefined;
  for (const entry of ordered) {
    if (entry.conversationId) {
      let conversation = byLink.get(entry.conversationId);
      if (!conversation) {
        conversation = { id: entry.conversationId, groupedBy: 'link', title: '', entries: [] };
        byLink.set(entry.conversationId, conversation);
        conversations.push(conversation);
      }
      conversation.entries.push(entry);
      continue;
    }
    const at = entry.time ? Date.parse(entry.time) : undefined;
    const near = open && (at === undefined || last === undefined || at - last <= gapMinutes * 60_000);
    if (!open || !near) {
      const stamp = entry.time ? entry.time.replace(/\D/g, '').slice(0, 14) : `n${conversations.length}`;
      open = { id: `t${stamp}`, groupedBy: 'time', title: '', entries: [] };
      conversations.push(open);
    }
    open.entries.push(entry);
    if (at !== undefined) last = at;
  }
  // Ids from time can collide when two entries share a second: number them.
  const seen = new Map<string, number>();
  for (const c of conversations) {
    const n = seen.get(c.id) ?? 0;
    seen.set(c.id, n + 1);
    if (n) c.id = `${c.id}-${n + 1}`;
    const first = c.entries.find((e) => e.kind === 'prompt' && e.prompt) ?? c.entries[0];
    c.title = first?.prompt.split('\n')[0]?.slice(0, 80) || 'Gemini conversation';
  }
  return conversations;
}

/** Whether a parsed JSON file is a Gemini activity file. */
export function isGeminiActivityJson(raw: unknown): boolean {
  return parseActivityJson(raw).length > 0;
}

/** Whether an HTML file is a Gemini activity file. */
export function isGeminiActivityHtml(html: string): boolean {
  return /\bouter-cell\b/.test(html) && /gemini/i.test(html);
}

/** Gem definitions, if a Takeout holds them. The format is not documented: names and instructions under any key. */
export interface GeminiGem {
  name: string;
  description?: string;
  instructions?: string;
}

export function parseGems(raw: unknown): GeminiGem[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? (Object.values(raw).find(Array.isArray) ?? [raw])
      : [];
  const gems: GeminiGem[] = [];
  for (const item of list as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object') continue;
    const name = str(item.name) ?? str(item.title) ?? str(item.displayName);
    const instructions = str(item.instructions) ?? str(item.systemInstruction) ?? str(item.prompt);
    const description = str(item.description);
    if (name && (instructions || description)) {
      gems.push({ name, ...(description ? { description } : {}), ...(instructions ? { instructions } : {}) });
    }
  }
  return gems;
}
