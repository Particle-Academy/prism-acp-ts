import { quoted } from './plugin-guard.js';

/**
 * What Claude Code is told to add to a commit message and to a pull request description: its own `attribution` setting
 * (https://code.claude.com/docs/en/settings-reference#attribution). An empty string asks for no line. A field
 * that is left out stays with the person's `attribution` setting, else the CLI's default. With either field given, Claude
 * Code no longer looks at the older `includeCoAuthoredBy`, so a host that wants neither line gives both fields.
 */
export interface ClaudeAttribution {
  readonly commit?: string;
  readonly pr?: string;
}

export class ClaudeAttributionError extends Error {
  override readonly name = 'ClaudeAttributionError';
  readonly code = 'invalid_claude_attribution' as const;
}

const FIELDS = ['commit', 'pr'] as const;

/** A checked copy of its own, with the fields that were given; undefined when there are none. Each field is read once. */
export function claudeAttribution(value: unknown): ClaudeAttribution | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ClaudeAttributionError('attribution must be an object with commit and pr');
  for (const key of Reflect.ownKeys(value)) {
    if (!(FIELDS as readonly unknown[]).includes(key)) throw new ClaudeAttributionError(`attribution has an unknown key: ${quoted(String(key))}`);
  }
  const given: { commit?: string; pr?: string } = {};
  for (const field of FIELDS) {
    const text = (value as Record<string, unknown>)[field];
    if (text === undefined) continue;
    if (typeof text !== 'string') throw new ClaudeAttributionError(`attribution.${field} must be a string`);
    given[field] = text;
  }
  return Object.keys(given).length === 0 ? undefined : Object.freeze(given);
}
