/** The parts of the New team form that decide which tiers reach the team.json. */
interface TierForm {
  tiers: Record<string, Record<string, string>>;
  perTask: Record<string, string>;
  review: Record<string, { by: string; tier: string }>;
  members: Array<{ name: string; tiers: string[] }>;
}

/** Says which tiers the team.json leaves out because they have no model, and what goes with them. */
export function leftOut(form: TierForm): string[] {
  return Object.entries(form.tiers)
    .filter(([, byVendor]) => !Object.values(byVendor).some(Boolean))
    .map(([tier]) => {
      const also = [
        ...(form.review[tier]?.by ? [`its review by ${form.review[tier].by}`] : []),
        ...Object.entries(form.review)
          .filter(([other, r]) => other !== tier && r.by && r.tier === tier)
          .map(([other]) => `the choice to review ${other} tasks on it`),
        ...(form.perTask[tier]?.trim() ? ['its budget per task'] : []),
        ...form.members.filter((m) => m.name.trim() && m.tiers.includes(tier)).map((m) => `${m.name}'s use of it`),
      ];
      const lost = also.length ? ` Left out with it: ${also.join(', ')}.` : '';
      return `Tier ${tier} has no model, so it is left out of team.json.${lost} Choose a model in Tiers and budget to keep it.`;
    });
}
