import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchProvider } from '../src/process-tree.js';

const PRLIMIT = '/usr/bin/prlimit';
/** Named in every verdict, also when the process was found. */
const UNTRACKED = { mayHaveUntrackedSurvivors: true, untrackedClasses: ['started_by_another_service', 'environment_cleared'] };

/** Processes of the tree that cleared their environment. Every one ends by itself after 60 seconds. */
describe.runIf(process.platform === 'linux' && existsSync(PRLIMIT))('Linux: a stop finds a process whose environment was cleared', () => {
  let root: string;
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'prism-tree-mark-')); });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });
  const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
  const alive = (pid: number) => { try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
  const limit = (pid: number | 'self') => readFileSync(`/proc/${pid}/limits`, 'utf8').split('\n').find(line => line.startsWith('Max realtime timeout'))!.split(/ +/)[3]!;
  let runs = 0;
  async function launch(form: string) {
    const file = join(root, `pid-${++runs}`);
    const own = `sh -c 'echo $$ > ${file}.new; mv ${file}.new ${file}; exec sleep 60'`;
    const provider = launchProvider('/bin/bash', ['-c', `${form.replace('CMD', () => own)}\nexec sleep 60`], { cwd: root, env: process.env });
    provider.child.stdout!.resume(); provider.child.stderr!.resume();
    await provider.started;
    for (let i = 0; i < 200 && !existsSync(file); i++) await wait(25);
    const pid = Number(readFileSync(file, 'utf8'));
    await wait(200);
    return { provider, pid };
  }
  const forms = {
    'in the background': 'env -i CMD &', 'in a session of its own': 'env -i setsid CMD &', 'orphaned in a session of its own': '(env -i setsid CMD &)',
    'as the child of such a process': '(env -i setsid sh -c "$(cat <<\'END\'\nCMD & wait\nEND\n)" &)',
  };
  const ways = { 'stop()': { graceMs: 200 }, 'stop without a grace': { graceMs: 0 } };
  for (const [name, form] of Object.entries(forms)) for (const [way, options] of Object.entries(ways)) it(`${name}, ${way}`, async () => {
    const { provider, pid } = await launch(form);
    expect(alive(pid)).toBe(true);
    expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).not.toContain('PRISM_ACP_TREE_ID');
    const verdict = await provider.stop(options);
    expect(alive(pid)).toBe(false);
    expect(verdict).toEqual({ graceful: false, treeEmpty: true, treeSurvivors: 0, treeVerified: true, ...UNTRACKED });
  });
  it('kill()', async () => {
    const { provider, pid } = await launch(forms['orphaned in a session of its own']);
    const closed = new Promise<void>(resolve => { provider.child.once('close', () => resolve()); });
    provider.kill(); await closed;
    expect(alive(pid)).toBe(false);
  });
  it('two trees have marks of their own, and a process of neither is not touched', async () => {
    const other = spawn('sleep', ['60'], { stdio: 'ignore' });
    const one = await launch(forms['orphaned in a session of its own']), two = await launch(forms['orphaned in a session of its own']);
    expect(new Set([limit(one.pid), limit(two.pid), limit('self')]).size).toBe(3);
    await one.provider.stop({ graceMs: 0 });
    expect([alive(one.pid), alive(two.pid), alive(other.pid!)]).toEqual([false, true, true]);
    await two.provider.stop({ graceMs: 0 });
    expect([alive(two.pid), alive(other.pid!)]).toEqual([false, true]);
    other.kill('SIGKILL');
  });
  // Last: the limit of this process cannot be taken back.
  it('a session that cannot set the mark still starts and stops, and the verdict names what is not held', async () => {
    execFileSync(PRLIMIT, ['--pid', String(process.pid), '--rttime=1152921504606846976:1152921504606846976']);
    const { provider, pid } = await launch(forms['orphaned in a session of its own']);
    let closed = false; const close = new Promise<void>(resolve => { provider.child.once('close', () => { closed = true; resolve(); }); });
    const from = performance.now(), verdict = await provider.stop({ graceMs: 0 }), took = performance.now() - from;
    // It holds the output pipe. The verdict does not wait for that, only the end of the output does.
    expect([alive(pid), closed]).toEqual([true, false]); expect(took).toBeLessThan(5_000);
    process.kill(pid, 'SIGKILL'); await close;
    expect(verdict).toMatchObject({ treeVerified: true, ...UNTRACKED });
  }, 30_000);
});
