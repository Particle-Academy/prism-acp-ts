import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { ClaudeAttributionError, ClaudeDriver, claudeArgs, type ClaudeDriverOptions } from '../src/index.js';

const base = mkdtempSync(join(tmpdir(), 'prism-attribution-'));
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const provider = fileURLToPath(new URL('./fixtures/claude-settings-provider.mjs', import.meta.url));
const options = (attribution?: unknown, more: Record<string, unknown> = {}) => ({ cwd: '.', ...(attribution === undefined ? {} : { attribution }), ...more }) as ClaudeDriverOptions;
const settingsOf = (args: readonly string[]) => {
  expect(args.filter(arg => arg === '--settings')).toHaveLength(1);
  return args[args.indexOf('--settings') + 1]!;
};

describe('attribution: the lines in commits and pull requests', () => {
  it.each([undefined, {}, { commit: undefined, pr: undefined }].map(value => ({ value })))('$value changes nothing on the command line', ({ value }) => {
    expect(claudeArgs(options(value))).toEqual(claudeArgs({ cwd: '.' }));
    expect(settingsOf(claudeArgs(options(value)))).toBe('{"disableRemoteControl":true}');
  });

  it.each([{ commit: '', pr: '' }, { commit: '' }, { pr: 'Text "q" \u20ac\nline 2' }])('%j is passed as it is, and the forced setting comes last', value => {
    const args = claudeArgs(options(value));
    const settings = JSON.parse(settingsOf(args)) as Record<string, unknown>;
    expect(settings).toEqual({ attribution: value, disableRemoteControl: true });
    expect(Object.keys(settings).at(-1)).toBe('disableRemoteControl');
    expect(args.slice(0, -1)).toEqual(claudeArgs({ cwd: '.' }).slice(0, -1));
  });

  it.each([
    [null, 'attribution must be an object'], ['', 'attribution must be an object'], [false, 'attribution must be an object'], [[], 'attribution must be an object'],
    [{ commit: null }, 'attribution.commit must be a string'], [{ commit: '', pr: 1 }, 'attribution.pr must be a string'], [{ pr: false }, 'attribution.pr must be a string'],
    [{ commit: '', PR: '' }, 'unknown key: "PR"'], [{ disableRemoteControl: false }, 'unknown key: "disableRemoteControl"'], [{ [Symbol('s')]: '' }, 'unknown key: "Symbol(s)"'],
    [JSON.parse('{"__proto__":""}'), 'unknown key: "__proto__"'], [Object.defineProperty({}, 'hidden', { value: '' }), 'unknown key: "hidden"'],
  ])('refuses %j before anything starts, and names what is wrong', (value, message) => {
    for (const build of [() => new ClaudeDriver(options(value)), () => claudeArgs(options(value))]) {
      expect(build).toThrow(ClaudeAttributionError);
      expect(build).toThrow(message);
    }
  });

  it('an unknown key is quoted and bounded in the message', () => {
    let message = '';
    try { claudeArgs(options({ [`a\u001b[31m\n${'x'.repeat(5_000)}`]: '' })); } catch (cause) { message = (cause as Error).message; }
    expect(message).toMatch(/^attribution has an unknown key: "a[^\n\u001b]*$/);
    expect(message.length).toBeLessThan(400);
  });

  it('each field is read once', () => {
    let reads = 0;
    const args = claudeArgs(options({ get commit() { reads += 1; return reads === 1 ? 'first' : { not: 'text' }; } }));
    expect(JSON.parse(settingsOf(args))).toMatchObject({ attribution: { commit: 'first' } });
    expect(reads).toBe(1);
  });

  it.each([
    ['a new session', {}], ['a resumed session', { resumeSessionId: '11111111-1111-4111-8111-111111111111' }],
    ['a session with a settings file of its own', { disabledMcpServers: ['other'] }],
  ])('%s is launched with the values of the constructor', async (_name, more) => {
    const root = mkdtempSync(join(base, 'run-')), marker = join(root, 'argv.json');
    const attribution = { commit: '', pr: 'Owned text' };
    const driver = new ClaudeDriver({
      cwd: root, binary: process.execPath, binaryArgs: [provider, marker], attribution, ...more,
      parentEnv: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root },
    });
    attribution.pr = 'changed later';
    try {
      driver.start();
      await driver.modelState();
      expect(existsSync(marker)).toBe(true);
      const { args } = JSON.parse(readFileSync(marker, 'utf8')) as { args: string[] };
      const value = settingsOf(args), inFile = 'disabledMcpServers' in more;
      expect(value.startsWith('{')).toBe(!inFile);
      const settings = JSON.parse(inFile ? readFileSync(value, 'utf8') : value) as Record<string, unknown>;
      expect(settings).toEqual({ attribution: { commit: '', pr: 'Owned text' }, ...(inFile ? { deniedMcpServers: [{ serverName: 'other' }] } : {}), disableRemoteControl: true });
      expect(Object.keys(settings).at(-1)).toBe('disableRemoteControl');
      expect(args.includes('--resume')).toBe('resumeSessionId' in more);
    } finally { await driver.stop({ graceMs: 0 }); }
  }, 20_000);
});
