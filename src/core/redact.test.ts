import { describe, expect, it } from 'vite-plus/test';
import { redact } from './redact.ts';

describe('redact', () => {
  it('replaces known token formats and counts them', () => {
    const input = 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz and ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const { text, counts } = redact(input);
    expect(text).toBe('key [REDACTED:ANTHROPIC_KEY] and [REDACTED:GITHUB_TOKEN]');
    expect(counts).toEqual({ ANTHROPIC_KEY: 1, GITHUB_TOKEN: 1 });
  });

  it('keeps the name of an assigned secret and hides the value', () => {
    expect(redact('password = "hunter2hunter2"').text).toBe('password = "[REDACTED:SECRET]"');
    expect(redact('Authorization: Bearer abcdefghijklmnopqrstuvwxyz.123').text).toBe(
      'Authorization: Bearer [REDACTED:BEARER_TOKEN]',
    );
  });

  it('leaves ordinary text alone', () => {
    const input = 'The password field must be at least 8 characters.';
    expect(redact(input)).toEqual({ text: input, counts: {} });
  });
});
