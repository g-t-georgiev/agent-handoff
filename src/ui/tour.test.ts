import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { placeCard, TOUR_STEPS } from './tour.ts';

const viewport = { width: 1200, height: 800 };
const card = { width: 380, height: 200 };

describe('placeCard', () => {
  it('puts the card in the middle when there is nothing to point at', () => {
    expect(placeCard(undefined, card, viewport)).toEqual({ top: 300, left: 410, side: 'center' });
  });

  it('puts it below the target when it fits, centred on it', () => {
    const p = placeCard({ top: 50, left: 500, width: 200, height: 40 }, card, viewport);
    expect(p).toEqual({ top: 102, left: 410, side: 'below' });
  });

  it('puts it above a target near the bottom', () => {
    const p = placeCard({ top: 700, left: 500, width: 200, height: 40 }, card, viewport);
    expect(p.side).toBe('above');
    expect(p.top).toBe(700 - 12 - 200);
  });

  it('keeps it inside the window next to an edge', () => {
    expect(placeCard({ top: 10, left: 1150, width: 40, height: 30 }, card, viewport).left).toBe(1200 - 380 - 8);
    expect(placeCard({ top: 10, left: 0, width: 20, height: 30 }, card, viewport).left).toBe(8);
  });

  it('lays it over a target taller than the window', () => {
    const p = placeCard({ top: 60, left: 0, width: 1200, height: 900 }, card, viewport);
    expect(p.side).toBe('center');
    expect(p.top + card.height).toBeLessThanOrEqual(viewport.height);
  });

  it('copes with a window smaller than the card', () => {
    const p = placeCard(undefined, card, { width: 300, height: 150 });
    expect(p).toEqual({ top: 8, left: 8, side: 'center' });
  });
});

describe('the tour steps', () => {
  it('each point at an element the app marks with data-tour', async () => {
    const dir = path.join('src', 'ui');
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.tsx'));
    const markup = (await Promise.all(files.map((f) => fs.readFile(path.join(dir, f), 'utf8')))).join('\n');
    const marked = new Set([...markup.matchAll(/data-tour="([a-z-]+)"/g)].map((m) => m[1]));
    const missing = TOUR_STEPS.filter((s) => s.target && !marked.has(s.target)).map((s) => s.target);
    expect(missing).toEqual([]);
  });

  it('start with a welcome and end on the button that starts them again', () => {
    expect(TOUR_STEPS[0]!.target).toBeUndefined();
    expect(TOUR_STEPS.at(-1)!.target).toBe('tour-button');
  });
});
