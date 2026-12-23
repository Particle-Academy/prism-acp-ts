import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeDriver, type ClaudeDriverOptions } from '../src/claude/driver.js';
import { prepareProcessTree } from '../src/process-tree.js';

/**
 * What the launch settings written for `permissionPrompts` contain. Each case starts the real driver with a stand-in CLI
 * that copies out the settings file it was launched with.
 */
const root = mkdtempSync(join(tmpdir(), 'prism-hook-switch-'));
const cli = join(root, 'cli.mjs');
beforeAll(async () => {
  await prepareProcessTree();
  writeFileSync(cli, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    'const args = process.argv.slice(3);',
    "const values = args.flatMap((arg, i) => (arg === '--settings' ? [args[i + 1]] : []));",
    "const text = values[0].startsWith('{') ? values[0] : readFileSync(values[0], 'utf8');",
    'writeFileSync(process.argv[2], JSON.stringify({ count: values.length, settings: JSON.parse(text) }));',
  ].join('\n'));
}, 60_000);
afterAll(() => { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

let sequence = 0;
async function launched(options: Partial<ClaudeDriverOptions>): Promise<{ count: number; settings: Record<string, unknown> }> {
  const out = join(root, `launch-${++sequence}.json`);
  let ended!: () => void;
  const exit = new Promise<void>((resolve) => { ended = resolve; });
  const driver = new ClaudeDriver({ cwd: root, binary: process.execPath, binaryArgs: [cli, out], ...options }, { onExit: () => ended() });
  try {
    driver.start();
    await exit;
    return JSON.parse(readFileSync(out, 'utf8')) as { count: number; settings: Record<string, unknown> };
  } finally { await driver.stop({ graceMs: 0 }); }
}

const prompts = { permissionPrompts: { tools: ['Bash'] } };
const PATHS: Array<[string, Partial<ClaudeDriverOptions>]> = [
  ['alone', prompts],
  ['with an MCP deny', { ...prompts, disabledMcpServers: ['tynn'] }],
  ['with supplied MCP servers', { ...prompts, mcpServers: [{ type: 'http', name: 'supplied', url: 'https://example.test/mcp', headers: [] }] }],
  ['with every file-based source', { ...prompts, settingSources: ['user', 'project', 'local'] }],
  ['with no file-based source', { ...prompts, settingSources: [] }],
  ['with permission checks bypassed', { ...prompts, permissionMode: 'bypassPermissions' }],
  ['with tool rules', { ...prompts, allowedTools: ['Bash'], disallowedTools: ['WebFetch'] }],
  ['restricted', { ...prompts, nativeTools: 'none' }],
  ['resumed', { ...prompts, resumeSessionId: '11111111-1111-4111-8111-111111111111' }],
  ['with feature flags off', { ...prompts, disableFeatureFlags: true }],
];

describe('the launch settings written for permissionPrompts', () => {
  it.each(PATHS)('state disableAllHooks: false: %s', async (_name, options) => {
    const { count, settings } = await launched(options);
    expect(count).toBe(1);
    expect(settings.disableAllHooks).toBe(false);
    expect((settings.hooks as { PreToolUse: unknown[] }).PreToolUse).toHaveLength(1);
    expect(settings.disableRemoteControl).toBe(true);
  }, 30_000);

  // Every approval hook entry blocks the call when the hook fails.
  it.each(PATHS)('onFailure is block on every approval hook entry: %s', async (_name, options) => {
    const { settings } = await launched(options);
    const entries = Object.values(settings.hooks as Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>).flat().flatMap((matcher) => matcher.hooks);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry.onFailure).toBe('block');
  }, 30_000);

  it('a launch without permissionPrompts does not state it', async () => {
    expect((await launched({ disabledMcpServers: ['tynn'] })).settings).not.toHaveProperty('disableAllHooks');
    expect((await launched({})).settings).not.toHaveProperty('disableAllHooks');
  }, 30_000);

  it('is merged in last, no other option replaces it', async () => {
    const stray = { permissionPrompts: { tools: ['Bash'], disableAllHooks: true }, disabledMcpServers: ['tynn'], disableAllHooks: true } as Partial<ClaudeDriverOptions>;
    const { settings } = await launched(stray);
    expect(settings.disableAllHooks).toBe(false);
    expect(Object.keys(settings)).toEqual(['hooks', 'deniedMcpServers', 'disableAllHooks', 'disableRemoteControl']);
  }, 30_000);
});
