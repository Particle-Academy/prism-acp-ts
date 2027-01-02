import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { StdioCodexTransport } from '../src/codex/transport.js';
import { launchProvider, prepareProcessTree } from '../src/process-tree.js';

vi.mock('../src/process-tree.js', async () => { const real = await vi.importActual<typeof import('../src/process-tree.js')>('../src/process-tree.js'); return { ...real, launchProvider: vi.fn(real.launchProvider) }; });
beforeAll(async () => { await prepareProcessTree(); }, 60_000);
const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const FAILURE = { recoverable: false, startFailure: { code: 'spawn_failed', noToolRan: true, reportedVersion: null } };
function transport(binary: string, cwd: string) {
  const problems: unknown[][] = [];
  const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'PATHEXT'].flatMap(key => (process.env[key] === undefined ? [] : [[key, process.env[key]!]])));
  return { problems, it: new StdioCodexTransport({ cwd, env, binary }, { onFrame: () => {}, onStderr: () => {}, onProblem: (...problem) => { problems.push(problem); }, onExit: () => {} }) };
}

it('a file the system cannot run: the report says that Codex never started, once', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'prism-codex-start-')); folders.push(folder);
  const file = join(folder, 'codex.exe'); writeFileSync(file, 'text', { mode: 0o644 });
  const t = transport(file, folder);
  await expect(t.it.start()).rejects.toThrow('spawn failed');
  expect(t.problems).toEqual([[expect.stringMatching(/^failed to spawn Codex/), FAILURE]]);
}, 30_000);

it.each([
  ['the system refused to start it', Object.assign(new Error('x'), { syscall: 'spawn codex' }), [FAILURE]],
  ['an error of a process that may have run', Object.assign(new Error('x'), { syscall: 'kill' }), []],
])('%s', async (_what, cause, detail) => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
  vi.mocked(launchProvider).mockReturnValueOnce({ child, started: new Promise(() => {}), stop: async () => ({}), kill: () => {} } as never);
  const t = transport('codex', process.cwd()), started = t.it.start();
  child.emit('error', cause);
  await expect(started).rejects.toThrow('spawn failed');
  expect(t.problems).toEqual([['failed to spawn Codex (Error)', ...detail]]);
});
