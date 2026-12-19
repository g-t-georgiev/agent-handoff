// A fake Google Takeout of the Gemini app, in both formats. Invented data,
// shaped after public parsers of the export (see src/core/gemini-web/takeout.ts).

import { strToU8, zipSync } from 'fflate';

export const CONV = 'a1b2c3d4e5f60718';

/** MyActivity.json: newest first, as Takeout writes it. */
export const activityJson = [
  {
    header: 'Gemini Apps',
    title: 'Prompted And for the wet track?',
    titleUrl: `https://gemini.google.com/app/${CONV}`,
    time: '2026-12-10T09:05:00.000Z',
    products: ['Gemini Apps'],
    safeHtmlItem: [{ html: '<p>Use <b>intermediate</b> tyres.</p><ul><li>Softer setup</li></ul>' }],
  },
  {
    header: 'Gemini Apps',
    title: 'Prompted Which tyres for a dry track?',
    time: '2026-12-10T09:00:00.000Z',
    products: ['Gemini Apps'],
    details: [{ name: 'Conversation', url: `https://gemini.google.com/app/${CONV}` }],
    safeHtmlItem: [{ html: '<p>Slicks &amp; a stiff setup.</p>' }],
    attachedFiles: ['track-map-0123456789abcdef.png'],
  },
  // No link: these two are 10 minutes apart, so one conversation.
  {
    header: 'Gemini Apps',
    title: 'Eingegebener Prompt: Wie schnell ist zu schnell?',
    time: '2026-12-09T18:10:00.000Z',
    products: ['Gemini Apps'],
    safeHtmlItem: [{ html: '<p>Das hängt ab.</p>' }],
  },
  {
    header: 'Gemini Apps',
    title: 'Prompted Draft a pit stop rule',
    time: '2026-12-09T18:00:00.000Z',
    products: ['Gemini Apps'],
    safeHtmlItem: [{ html: '<p>Rule one.</p>' }],
  },
  // A day earlier: a conversation of its own.
  {
    header: 'Gemini Apps',
    title: 'Created Gemini Canvas titled Lap timer',
    time: '2026-12-08T12:00:00.000Z',
    products: ['Gemini Apps'],
  },
  // Activity, not conversation.
  { header: 'Gemini Apps', title: 'Used Gemini Apps', time: '2026-12-08T11:00:00.000Z', products: ['Gemini Apps'] },
  // Another product.
  { header: 'Search', title: 'Searched for karts', time: '2026-12-08T10:00:00.000Z', products: ['Search'] },
];

const cell = (body: string, caption = '') =>
  `<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">` +
  `<div class="header-cell mdl-cell mdl-cell--12-col"><p class="mdl-typography--title">Gemini Apps<br></p></div>` +
  `<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">${body}</div>` +
  `<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>` +
  `<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"><b>Products:</b><br>&emsp;Gemini Apps<br>${caption}</div>` +
  `</div></div>`;

/** MyActivity.html, the default format. */
export const activityHtml =
  `<html><head><meta charset="UTF-8"><title>My Activity</title></head><body><div class="mdl-grid">` +
  cell(
    'Prompted&nbsp;And for the wet track?<br>Dec 10, 2026, 9:05:00 AM UTC<br><p>Use intermediates.</p>',
    `<b>Details:</b><br>&emsp;<a href="https://gemini.google.com/app/${CONV}">https://gemini.google.com/app/${CONV}</a><br>`,
  ) +
  cell(
    `Prompted&nbsp;Which tyres for a dry track?<br>Dec 10, 2026, 9:00:00 AM UTC<br><p>Slicks.</p><a href="track-map-0123456789abcdef.png">track-map.png</a>`,
    `<b>Details:</b><br>&emsp;<a href="https://gemini.google.com/app/${CONV}">link</a><br>`,
  ) +
  cell('Prompted&nbsp;Draft a pit stop rule<br>Dec 9, 2026, 6:00:00 PM UTC<br><p>Rule one.</p>') +
  cell('Used Gemini Apps<br>Dec 8, 2026, 11:00:00 AM UTC<br>') +
  `</div></body></html>`;

export const gemsJson = [
  { name: 'Race engineer', instructions: 'Answer like a race engineer.', description: 'Setups' },
];

/** A Takeout zip with the JSON format, an attachment, a Gem file and another product. */
export function takeoutZip(format: 'json' | 'html' = 'json'): Uint8Array {
  return zipSync({
    ...(format === 'json'
      ? { 'Takeout/My Activity/Gemini Apps/MyActivity.json': strToU8(JSON.stringify(activityJson)) }
      : { 'Takeout/My Activity/Gemini Apps/MyActivity.html': strToU8(activityHtml) }),
    'Takeout/My Activity/Gemini Apps/track-map-0123456789abcdef.png': new Uint8Array([137, 80, 78, 71]),
    'Takeout/Gemini/Gems/gems.json': strToU8(JSON.stringify(gemsJson)),
    'Takeout/My Activity/Search/MyActivity.json': strToU8(JSON.stringify([activityJson.at(-1)])),
    'Takeout/archive_browser.html': strToU8('<html>index</html>'),
  });
}
