// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { fillInput, findInput, lastReply, SITES, siteFor, type SiteId } from './adapters.ts';

const fixture = (name: string) => {
  document.documentElement.innerHTML = fs.readFileSync(
    path.join(import.meta.dirname, '../../tests/fixtures/extension', `${name}.html`),
    'utf8',
  );
  return document;
};
const site = (id: SiteId) => SITES.find((s) => s.id === id)!;

describe('site adapters', () => {
  it('knows the three chat sites by origin and nothing else', () => {
    expect(siteFor('https://chatgpt.com/c/123')?.id).toBe('chatgpt');
    expect(siteFor('https://claude.ai/chat/abc')?.id).toBe('claude');
    expect(siteFor('https://gemini.google.com/app/x')?.id).toBe('gemini');
    expect(siteFor('https://chatgpt.com.example.org/')).toBeUndefined();
    expect(siteFor('not a url')).toBeUndefined();
  });

  it('reads the last ChatGPT reply with its line breaks and code indentation, without buttons', () => {
    const doc = fixture('chatgpt');
    expect(lastReply(doc, site('chatgpt'))).toEqual({
      text: 'Season plan\nSix races over the summer.\n- Race 1: Sofia\n- Race 2: Plovdiv\n\ndef laps():\n    return 12',
    });
  });

  it('fills the brief into each chat box without sending', () => {
    for (const id of ['chatgpt', 'claude', 'gemini'] as const) {
      const doc = fixture(id);
      let sent = false;
      doc.querySelector('button')?.addEventListener('click', () => (sent = true));
      const input = findInput(doc, site(id))!;
      expect(input, id).toBeDefined();
      let typed = '';
      input.addEventListener('input', () => (typed = input.textContent ?? ''));
      expect(fillInput(input, '# Brief\n\nDo the task.')).toBe(true);
      expect(typed).toContain('Do the task.');
      expect(input.querySelectorAll('p')).toHaveLength(3);
      expect(sent).toBe(false);
    }
  });

  it('fills a plain text box the way typing does', () => {
    document.body.innerHTML = '<form><textarea></textarea></form>';
    const input = findInput(document, site('chatgpt')) as HTMLTextAreaElement;
    let events = 0;
    input.addEventListener('input', () => events++);
    expect(fillInput(input, 'hello')).toBe(true);
    expect(input.value).toBe('hello');
    expect(events).toBe(1);
  });

  it('reads Claude and Gemini replies, and waits while one is being written', () => {
    expect(lastReply(fixture('claude'), site('claude'))).toEqual({
      text: 'Here is the plan.\n- Six races\n- One page',
    });
    expect(lastReply(fixture('claude-streaming'), site('claude'))).toEqual({ error: 'streaming' });
    expect(lastReply(fixture('gemini'), site('gemini'))).toEqual({
      text: 'The season has six races.\nEach race is one day.',
    });
    document.body.innerHTML = '<p>No chat here</p>';
    expect(lastReply(document, site('gemini'))).toEqual({ error: 'none' });
    expect(findInput(document, site('gemini'))).toBeUndefined();
  });

  it('records the terms read for every site', () => {
    for (const s of SITES) {
      expect(s.terms.url).toMatch(/^https:\/\//);
      expect(s.terms.summary).toContain('Unclear');
    }
  });
});
