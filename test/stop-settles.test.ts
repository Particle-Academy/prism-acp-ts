import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { builtModule } from './fixtures/built.js';

// Every row runs the package in a host process of its own that has nothing else to wait for: the test runner would keep
// the event loop alive and hide a stop() that nothing keeps alive.
interface Told { readonly verdict?: Record<string, unknown>; readonly took?: number; readonly timers?: number; readonly alive?: boolean; readonly unread?: number }
interface Ran { readonly code: number | null; readonly told: Told | null; readonly after: number; readonly stderr: string }

const PROVIDER = {
  /** Runs for a while and holds none of the pipes. */
  'output closed': "for (const n of [0, 1, 2]) require('fs').closeSync(n); setTimeout(() => {}, 15000)",
  /** The same for longer than every limit of a stop together. */
  'output closed, runs on': "for (const n of [0, 1, 2]) require('fs').closeSync(n); setTimeout(() => {}, 40000)",
  /** Ends when its input ends. */
  'ends by itself': "process.stdin.resume().on('end', () => process.exit(0))",
  /** Ends a little after its input. */
  'ends soon': "process.stdin.resume().on('end', () => setTimeout(() => process.exit(0), 150))",
  /** Writes a last word when its input ends, then ends. */
  'last word': "process.stdin.resume().on('end', () => process.stdout.write('last', () => process.exit(0)))",
  /** Does not care that its input ends. */
  'does not end by itself': 'setTimeout(() => {}, 15000)',
  /** Has written more than anybody has read. */
  'output unread': "process.stdout.write('x'.repeat(300000)); setTimeout(() => {}, 15000)",
};

function host(provider: keyof typeof PROVIDER, body: string, options = ''): Promise<Ran> {
  const code = `
    const { launchProvider } = await import(process.argv[1]);
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const provider = launchProvider(process.execPath, ['-e', process.argv[2]], { cwd: process.cwd(), env: process.env, ${options} });
    const io = provider.io ?? provider.child;
    io.stdout.on('data', () => {}); io.stderr.on('data', () => {});
    ${provider === 'output unread' ? 'io.stdout.pause();' : ''}
    const { supervisorPid, providerPid } = await provider.started;
    const killSupervisor = () => process.kill(supervisorPid, 'SIGKILL');
    const alive = () => { try { process.kill(providerPid, 0); return true; } catch { return false; } };
    let from = 0;
    const stop = (graceMs) => { from = performance.now(); return provider.stop({ graceMs }); };
    await wait(400);
    const verdict = await (async () => { ${body} })();
    const told = { verdict, took: performance.now() - from, timers: process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length, alive: alive(), unread: io.stdout.readableLength };
    if (told.alive) process.kill(providerPid, 'SIGKILL');
    process.stdout.write(JSON.stringify(told) + '\\n');
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, builtModule('process-tree.js'), PROVIDER[provider]], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '', at = 0;
    const deadline = setTimeout(() => child.kill('SIGKILL'), 40_000);
    child.stdout.on('data', chunk => { if (at === 0) at = performance.now(); stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('exit', code => { clearTimeout(deadline); resolve({ code, told: stdout === '' ? null : JSON.parse(stdout) as Told, after: at === 0 ? -1 : performance.now() - at, stderr }); });
  });
}

const UNVERIFIED = { treeVerified: false, treeSurvivors: null, mayHaveUntrackedSurvivors: true };
const VERIFIED = { treeVerified: true, treeSurvivors: 0, treeEmpty: true };
/** stop() has settled, holds no timer any more, and the host ends at once, whatever the limits of its waits were. */
function settled(ran: Ran, verdict: Record<string, unknown>, longest: number) {
  expect([ran.code, ran.stderr], 'the host ended before stop() had settled').toEqual([0, '']);
  expect(ran.told!.verdict).toMatchObject(verdict);
  expect(ran.told!.timers).toBe(0);
  expect(ran.told!.took).toBeLessThan(longest);
  expect(ran.after).toBeLessThan(2_500);
}

describe('stop() settles in a host that has nothing else to wait for', () => {
  for (const graceMs of [0, 5_000]) {
    it(`the supervisor had ended before stop(), grace ${graceMs}`, async () => {
      settled(await host('output closed', `killSupervisor(); await wait(400); return stop(${graceMs});`), { ...UNVERIFIED, treeEmpty: process.platform === 'win32' }, 4_000);
    }, 45_000);
  }
  it('the supervisor ends during stop(), within the grace', async () => {
    settled(await host('output closed', 'const stopping = stop(20000); await wait(300); killSupervisor(); return stopping;'), UNVERIFIED, 5_000);
  }, 45_000);
  it('the supervisor ends during stop(), without a grace', async () => {
    // Its report may or may not have got out before.
    const ran = await host('output closed', 'const stopping = stop(0); killSupervisor(); return stopping;');
    settled(ran, ran.told?.verdict?.treeVerified === true ? VERIFIED : UNVERIFIED, 5_000);
  }, 45_000);
  it.runIf(process.platform === 'win32')('a supervisor that neither answers nor ends: the tree is not called empty', async () => {
    // The host's request and its last resort both have no effect.
    const ran = await host('output closed, runs on', `
      const { Socket } = await import('node:net');
      const write = Socket.prototype.write;
      Socket.prototype.write = function (data, ...rest) { return String(data).trim() === 'kill' ? true : write.call(this, data, ...rest); };
      provider.child.kill = () => true;
      return stop(0);`);
    settled(ran, { ...UNVERIFIED, treeEmpty: false }, 30_000);
    expect(ran.told!.alive).toBe(true);
  }, 60_000);
  it.runIf(process.platform !== 'win32')('the provider is still alive: the verdict says that nothing was verified', async () => {
    const ran = await host('output closed', 'killSupervisor(); await wait(400); return stop(0);');
    settled(ran, { ...UNVERIFIED, treeEmpty: false }, 4_000);
    expect(ran.told!.alive).toBe(true);
  }, 45_000);
  it('a provider that ends by itself: nothing of a long grace is left', async () => {
    settled(await host('ends by itself', 'return stop(30000);'), { ...VERIFIED, graceful: true }, 10_000);
  }, 45_000);
  it('a provider that has to be ended', async () => {
    settled(await host('does not end by itself', 'return stop(0);'), { ...VERIFIED, graceful: false }, 10_000);
  }, 45_000);
  it('a report that is read only after the supervisor has ended still counts', async () => {
    // The host does nothing at all while the supervisor ends the tree, reports and exits.
    settled(await host('does not end by itself', 'const stopping = stop(0); await wait(20); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000); return stopping;'), VERIFIED, 10_000);
  }, 45_000);
  // The host is busy until after the grace; the provider ends and the supervisor reports in that time.
  const busy = (graceMs: number, first: string, ms: number) => `const stopping = stop(${graceMs}); await ${first}; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); return stopping;`;
  it('a report that arrived while the host was busy is read before the tree is ended', async () => {
    settled(await host('ends by itself', busy(20, 'new Promise(setImmediate)', 500)), { ...VERIFIED, graceful: true }, 10_000);
  }, 45_000);
  it.runIf(process.platform === 'win32')('local pipes: a report that arrived while the host was busy is read before the tree is ended', async () => {
    // A guard, with no fix behind it: local pipes read such a report before this package looked for it in stop() as well.
    // The end of the input reaches the provider about 50 ms after the call.
    settled(await host('ends soon', busy(300, 'wait(120)', 800), "windowsStdio: 'local-pipes'"), { ...VERIFIED, graceful: true }, 10_000);
  }, 45_000);
  it.runIf(process.platform === 'win32')('local pipes, nobody calls stop() and the output is paused: `closed` settles after its limit', async () => {
    settled(await host('last word', 'from = performance.now(); io.stdout.pause(); io.stdin.end(); await provider.closed; return {};', "windowsStdio: 'local-pipes'"), {}, 7_000);
  }, 45_000);
  it('output that nobody reads', async () => {
    settled(await host('output unread', 'return stop(0);'), VERIFIED, 9_000);
  }, 45_000);
  it.runIf(process.platform === 'win32')('local pipes, output that nobody reads', async () => {
    settled(await host('output unread', 'return stop(0);', "windowsStdio: 'local-pipes'"), VERIFIED, 9_000);
  }, 45_000);
  it.runIf(process.platform === 'win32').each([0, 5_000])('local pipes, output that nobody reads: the supervisor had ended before stop(), grace %s', async graceMs => {
    const ran = await host('output unread', `killSupervisor(); await wait(400); return stop(${graceMs});`, "windowsStdio: 'local-pipes'");
    settled(ran, UNVERIFIED, 9_000);
  }, 45_000);
  it.runIf(process.platform === 'win32')('local pipes: a normal stop', async () => {
    settled(await host('ends by itself', 'return stop(30000);', "windowsStdio: 'local-pipes'"), { ...VERIFIED, graceful: true }, 10_000);
  }, 45_000);
});
