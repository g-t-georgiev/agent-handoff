import { describe, expect, it } from 'vite-plus/test';
import { activityHtml, activityJson, CONV } from '../../../tests/gemini-takeout.ts';
import { groupConversations, htmlToText, parseActivityHtml, parseActivityJson, parseGems } from './takeout.ts';

describe('parseActivityJson', () => {
  it('keeps Gemini prompts, responses and attachments, and leaves out activity and other products', () => {
    const entries = parseActivityJson(activityJson);
    expect(entries.map((e) => e.prompt)).toEqual([
      'And for the wet track?',
      'Which tyres for a dry track?',
      'Wie schnell ist zu schnell?',
      'Draft a pit stop rule',
      'Created Gemini Canvas titled Lap timer',
    ]);
    expect(entries[0]).toMatchObject({ conversationId: CONV, response: 'Use intermediate tyres.\n\n- Softer setup' });
    expect(entries[1]).toMatchObject({ conversationId: CONV, attachments: ['track-map-0123456789abcdef.png'] });
    expect(entries[4]?.kind).toBe('canvas');
    expect(parseActivityJson({ not: 'a list' })).toEqual([]);
  });
});

describe('parseActivityHtml', () => {
  it('reads prompt, time, response, link and attachment from the cells', () => {
    const entries = parseActivityHtml(activityHtml);
    expect(entries).toEqual([
      {
        time: '2026-12-10T09:05:00.000Z',
        prompt: 'And for the wet track?',
        response: 'Use intermediates.',
        conversationId: CONV,
        attachments: [],
        kind: 'prompt',
      },
      {
        time: '2026-12-10T09:00:00.000Z',
        prompt: 'Which tyres for a dry track?',
        response: 'Slicks.',
        conversationId: CONV,
        attachments: ['track-map-0123456789abcdef.png'],
        kind: 'prompt',
      },
      {
        time: '2026-12-09T18:00:00.000Z',
        prompt: 'Draft a pit stop rule',
        response: 'Rule one.',
        attachments: [],
        kind: 'prompt',
      },
    ]);
  });
});

describe('groupConversations', () => {
  it('groups by Gemini link, else by time gaps, oldest first', () => {
    const conversations = groupConversations(parseActivityJson(activityJson));
    expect(conversations.map((c) => [c.groupedBy, c.title, c.entries.length])).toEqual([
      ['time', 'Created Gemini Canvas titled Lap timer', 1],
      ['time', 'Draft a pit stop rule', 2],
      ['link', 'Which tyres for a dry track?', 2],
    ]);
    expect(conversations[2]?.id).toBe(CONV);
    expect(conversations[1]?.id).toBe('t20261209180000');
    // A shorter gap splits the time-grouped one.
    expect(groupConversations(parseActivityJson(activityJson), 5)).toHaveLength(4);
  });
});

describe('helpers', () => {
  it('turns HTML into text and reads Gem definitions under any key', () => {
    expect(htmlToText('<p>a &lt;b&gt;</p><p>c&#33;</p>')).toBe('a <b>\nc!');
    expect(parseGems({ gems: [{ title: 'Coach', systemInstruction: 'Be brief.' }, { name: 'no text' }] })).toEqual([
      { name: 'Coach', instructions: 'Be brief.' },
    ]);
  });
});
