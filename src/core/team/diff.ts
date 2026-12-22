// What changes between two team configurations, key by key: what `team apply`
// previews and `team diff` shows. A member, tier or rule list added or removed
// as a whole is one change; lists are compared whole.

export interface ConfigChange {
  /** Dotted path, e.g. members.Frontend.tiers. */
  path: string;
  change: 'added' | 'removed' | 'changed';
  from?: unknown;
  to?: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The changes that turn `from` into `to` (undefined `from`: everything is added). Ignores `$schema`. */
export function diffConfig(from: unknown, to: unknown, prefix = ''): ConfigChange[] {
  if (from === undefined) {
    return isObject(to)
      ? Object.entries(to)
          .filter(([k]) => k !== '$schema')
          .map(([k, v]) => ({ path: prefix + k, change: 'added' as const, to: v }))
      : [];
  }
  if (!isObject(from) || !isObject(to)) {
    return same(from, to) ? [] : [{ path: prefix.replace(/\.$/, ''), change: 'changed', from, to }];
  }
  const changes: ConfigChange[] = [];
  const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])].filter(
    (k) => !(prefix === '' && k === '$schema'),
  );
  for (const key of keys) {
    const path = prefix + key;
    if (!(key in to)) changes.push({ path, change: 'removed', from: from[key] });
    else if (!(key in from)) changes.push({ path, change: 'added', to: to[key] });
    else if (isObject(from[key]) && isObject(to[key])) changes.push(...diffConfig(from[key], to[key], `${path}.`));
    else if (!same(from[key], to[key])) changes.push({ path, change: 'changed', from: from[key], to: to[key] });
  }
  return changes;
}
