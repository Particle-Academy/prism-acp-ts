import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeDriver, type TurnOutcome } from '../src/claude/driver.js';
import { ProcessTreeError, launchProvider, prepareProcessTree } from '../src/process-tree.js';

// Real launches, nothing mocked. No CLI runs: there is none that could.
const FAILURE = { code: 'spawn_failed', noToolRan: true, reportedVersion: null };
const folders: string[] = [];
beforeAll(async () => { await prepareProcessTree(); }, 60_000);
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

function session(binary: (folder: string) => string, prompts: boolean) {
  const folder = mkdtempSync(join(tmpdir(), 'prism-start-')); folders.push(folder);
  mkdirSync(join(folder, 'home'));
  const details: unknown[] = [], outcomes: TurnOutcome[] = [];
  let exited = () => {}; const exit = new Promise<void>(resolve => { exited = resolve; });
  const parentEnv: Record<string, string> = { HOME: join(folder, 'home'), USERPROFILE: join(folder, 'home') };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'PATHEXT']) if (process.env[key] !== undefined) parentEnv[key] = process.env[key]!;
  const driver = new ClaudeDriver({ cwd: folder, binary: binary(folder), parentEnv, ...(prompts ? { permissionPrompts: { tools: ['Bash'] } } : {}) },
    { onProtocolError: (_reason, detail) => details.push(detail), onTurnEnd: outcome => outcomes.push(outcome), onExit: () => exited() });
  return { driver, details, outcomes, exit };
}
const thrown = (run: () => void): unknown => { try { run(); } catch (cause) { return cause; } return undefined; };

describe.each([true, false])('a CLI that cannot be started (permission prompts: %s)', prompts => {
  it.runIf(process.platform === 'win32').each([
    ['a name that is not on PATH', () => 'prism-acp-no-such-cli'],
    ['a path without a file', (folder: string) => join(folder, 'none.exe')],
  ])('%s: start() throws an error with the code', (_name, binary) => {
    const s = session(binary, prompts), error = thrown(() => s.driver.start());
    expect(error).toBeInstanceOf(ProcessTreeError);
    expect((error as ProcessTreeError).startFailure).toEqual(FAILURE);
    expect([s.details, s.outcomes]).toEqual([[], []]);
  });
  it.each([
    ['a file the system cannot run', (folder: string) => { const file = join(folder, 'claude.exe'); writeFileSync(file, 'text', { mode: 0o644 }); return file; }],
    ...(process.platform === 'win32' ? [] : [['a path without a file', (folder: string) => join(folder, 'none')] as [string, (folder: string) => string]]),
  ])('%s: the report and the turn have the code, once', async (_name, binary) => {
    const s = session(binary, prompts);
    s.driver.start(); s.driver.prompt('one'); await s.exit;
    expect(s.details).toEqual([{ recoverable: false, startFailure: FAILURE }]);
    expect(s.outcomes).toHaveLength(1); expect(s.outcomes[0]).toMatchObject({ isError: true, startFailure: FAILURE });
  }, 30_000);
});

it('a stop resolves after the last output was read', async () => {
  const provider = launchProvider(process.execPath, ['-e', "process.stdin.resume().on('end', () => { process.stdout.write('x'.repeat(300000) + 'last', () => process.exit(0)); })"], { cwd: tmpdir(), env: process.env });
  let text = '', closed = false;
  provider.child.stdout!.on('data', chunk => { text += String(chunk); }); provider.child.stderr!.resume(); provider.child.once('close', () => { closed = true; });
  await provider.started;
  const verdict = await provider.stop({ graceMs: 20_000 });
  expect([closed, text.length, text.slice(-4)]).toEqual([true, 300_004, 'last']);
  expect(verdict).toMatchObject({ graceful: true, treeEmpty: true, treeVerified: true });
}, 30_000);
