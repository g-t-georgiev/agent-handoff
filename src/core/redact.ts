/** A secret pattern and the label that replaces its matches. */
interface RedactionRule {
  label: string;
  pattern: RegExp;
}

// Ordered from most to least specific, so a generic rule never eats a match a
// specific rule would have labelled better.
const RULES: RedactionRule[] = [
  { label: 'PRIVATE_KEY', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { label: 'ANTHROPIC_KEY', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { label: 'OPENAI_KEY', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { label: 'GITHUB_TOKEN', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { label: 'AWS_ACCESS_KEY', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { label: 'GOOGLE_API_KEY', pattern: /\bAIza[A-Za-z0-9_-]{35}\b/g },
  { label: 'SLACK_TOKEN', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { label: 'JWT', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { label: 'BEARER_TOKEN', pattern: /(?<=\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/g },
  {
    label: 'SECRET',
    pattern:
      /(?<=\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*["']?)[^\s"']{8,}/gi,
  },
];

/** Outcome of {@link redact}. */
export interface RedactionResult {
  text: string;
  /** Number of replacements per label. */
  counts: Record<string, number>;
}

/**
 * Replaces likely secrets with `[REDACTED:<LABEL>]`. Pattern matching cannot
 * catch everything, so exports still say they should be reviewed before sharing.
 */
export function redact(input: string): RedactionResult {
  const counts: Record<string, number> = {};
  let text = input;
  for (const rule of RULES) {
    text = text.replace(rule.pattern, () => {
      counts[rule.label] = (counts[rule.label] ?? 0) + 1;
      return `[REDACTED:${rule.label}]`;
    });
  }
  return { text, counts };
}
