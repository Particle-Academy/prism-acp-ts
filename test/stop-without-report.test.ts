import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// Needs a build: the host has to be a process of its own, because the test runner keeps its event loop alive.
const built = new URL('../dist/process-tree.js', import.meta.url).href;
const host = `
const { launchProvider } = await import(${JSON.stringify(built)});
const provider = launchProvider(process.execPath, ['-e', 'for (const n of [0, 1, 2]) require("fs").closeSync(n); setTimeout(() => {}, 6000)'], { cwd: process.cwd(), env: process.env });
const { supervisorPid } = await provider.started;
await new Promise((resolve) => setTimeout(resolve, 500));
process.kill(supervisorPid, 'SIGKILL');
await new Promise((resolve) => setTimeout(resolve, 500));
const verdict = await provider.stop({ graceMs: 0 });
console.log('settled ' + (verdict.treeVerified ?? verdict.verified));
`;

describe('stop() when the supervisor ended without a report', () => {
  it('settles with an unverified verdict in a host that has nothing else to wait for', () => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', host], { encoding: 'utf8', timeout: 25_000, windowsHide: true });
    expect({ status: run.status, stdout: run.stdout.trim() }).toEqual({ status: 0, stdout: 'settled false' });
  }, 30_000);
});
