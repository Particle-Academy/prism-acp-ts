import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builtModule } from './fixtures/built.js';

/**
 * Calls with a deadline whose timer does not keep the host alive by itself: the provider process does, until the
 * deadline has ended it. Each row runs in a host of its own that waits for nothing else, with a CLI that never answers.
 */
const base = mkdtempSync(join(tmpdir(), 'prism-deadlines-'));
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

const CLI = {
  'says nothing': 'setTimeout(() => {}, 20000)',
  'closes its pipes and runs on': "for (const n of [0, 1, 2]) require('fs').closeSync(n); setTimeout(() => {}, 20000)",
};
const CALLS: Array<[string, string, string]> = [
  ['the account status', 'await claudeAccounts.describe(dir, { ...cli, cwd: dir, timeoutMs: 1000 })', 'rejected: claude auth status did not answer within 1000 ms'],
  ['the account limits', '(await readClaudeRateLimits(dir, { ...cli, cwd: dir, timeoutMs: 1000, maxAgeMs: 0 })).reason', 'resolved'],
  ['the model list', "await listModels('claude', { ...cli, timeoutMs: 1000 })", 'rejected: claude did not answer the model list within 1000 ms'],
  ['a sign-in', "await claudeAccounts.login(join(dir, 'account'), { ...cli, timeoutMs: 1000, onUrl() {} })", 'rejected: sign-in did not finish within 1000 ms'],
  ['a ping', "await (async () => { driver = new ClaudeDriver({ cwd: dir, ...cli }); driver.start(); return driver.ping({ timeoutMs: 1000 }); })()", 'resolved: false'],
];

function host(cli: string, call: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const code = `
    const { join } = await import('node:path');
    const { claudeAccounts, ClaudeDriver, listModels, readClaudeRateLimits } = await import(process.argv[1]);
    const dir = process.argv[2], parentEnv = { ...process.env, HOME: dir, USERPROFILE: dir };
    const cli = { binary: process.execPath, binaryArgs: ['-e', process.argv[3], '--'], parentEnv };
    let driver, said;
    try { const value = ${call}; said = 'resolved: ' + String(value); } catch (cause) { said = 'rejected: ' + cause.message; }
    await driver?.stop({ graceMs: 0 });
    process.stdout.write(said);
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, builtModule('index.js'), mkdtempSync(join(base, 'run-')), cli], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '';
    const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('exit', code => { clearTimeout(deadline); resolve({ code, stdout, stderr }); });
  });
}

describe('a deadline is kept in a host that has nothing else to wait for', () => {
  for (const [what, cli] of Object.entries(CLI)) it.each(CALLS)(`the CLI ${what}: %s`, async (_name, call, said) => {
    const ran = await host(cli, call);
    expect({ code: ran.code, stderr: ran.stderr }).toEqual({ code: 0, stderr: '' });
    // A CLI without its pipes may be noticed before the deadline.
    if (what === 'says nothing') expect(ran.stdout).toContain(said);
    else expect(ran.stdout).toMatch(/^(resolved|rejected): /);
  }, 40_000);
});
