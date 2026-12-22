import { describe, expect, it } from 'vite-plus/test';
import { uiCacheControl } from './ui-cache.ts';

describe('uiCacheControl', () => {
  it('keeps hashed assets, and has the browser ask for everything else', () => {
    expect(uiCacheControl('/assets/index-p6jXc1u-.js')).toContain('immutable');
    expect(uiCacheControl('/assets/index-BwLOR_ae.css')).toContain('immutable');
    for (const file of ['/index.html', '/favicon.svg', '/assets/logo.svg'])
      expect(uiCacheControl(file)).toBe('no-cache');
  });
});
