import { expect, test } from 'vite-plus/test';
import { leftOut } from './left-out.ts';

const form = {
  tiers: { light: { claude: 'haiku' }, standard: { claude: '' }, heavy: {} },
  perTask: { light: '1000', standard: '5000' },
  review: { light: { by: 'Boss', tier: 'heavy' }, standard: { by: 'Boss', tier: 'light' } },
  members: [
    { name: 'Boss', tiers: [] },
    { name: 'Builder', tiers: ['light', 'heavy'] },
    { name: '', tiers: ['heavy'] },
  ],
};

test('names each tier without a model and what is left out with it', () => {
  expect(leftOut(form)).toEqual([
    'Tier standard has no model, so it is left out of team.json. Left out with it: its review by Boss, its budget per task. Choose a model in Tiers and budget to keep it.',
    "Tier heavy has no model, so it is left out of team.json. Left out with it: the choice to review light tasks on it, Builder's use of it. Choose a model in Tiers and budget to keep it.",
  ]);
});

test('says nothing when every tier has a model, or there are none', () => {
  expect(leftOut({ ...form, tiers: { light: { claude: 'haiku' } } })).toEqual([]);
  expect(leftOut({ ...form, tiers: {} })).toEqual([]);
});
