import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { ClaudeDriver, type TurnOutcome } from '../src/claude/driver.js';
import { StdioCodexTransport } from '../src/codex/transport.js';
import { prepareProcessTree } from '../src/process-tree.js';

/** A provider that dies while 12,000,000 characters are written to it: the session ends, the host goes on. Real processes. */
const fixture = fileURLToPath(new URL('./fixtures/provider-closes-input.mjs', import.meta.url));
const env = Object.fromEntries(['SystemRoot', 'windir', 'PATH', 'Path', 'TEMP', 'TMP', 'TMPDIR'].flatMap(key => (process.env[key] === undefined ? [] : [[key, process.env[key]!]])));
const thrown: unknown[] = [];
const caught = (cause: unknown) => { thrown.push(cause); };
beforeAll(async () => { await prepareProcessTree(); }, 60_000);
beforeEach(() => { thrown.length = 0; process.on('uncaughtException', caught); });
afterEach(() => { process.off('uncaughtException', caught); });
const until = async (ready: () => boolean) => { for (const end = Date.now() + 20_000; !ready();) { if (Date.now() > end) throw new Error('did not happen in time'); await new Promise(resolve => setTimeout(resolve, 20)); } };
const later = () => new Promise(resolve => setTimeout(resolve, 300));

it('Claude, during the answer to a question about a large call', async () => {
  const errors: string[] = [], outcomes: TurnOutcome[] = []; let exited = false, asked = 0;
  const driver = new ClaudeDriver({ cwd: process.cwd(), binary: process.execPath, binaryArgs: [fixture, 'claude'], parentEnv: env, permissionPrompts: { tools: ['Write'] } }, {
    onProtocolError: reason => { errors.push(reason); }, onTurnEnd: outcome => { outcomes.push(outcome); }, onExit: () => { exited = true; },
    onRequestPermission: async () => { asked += 1; return { outcome: 'selected', optionId: 'allow_once' }; },
  });
  driver.start();
  driver.prompt('go');
  try { await until(() => exited); } finally { await driver.stop({ graceMs: 0 }); }
  await later();
  expect([asked, thrown]).toEqual([1, []]);
  expect(outcomes).toHaveLength(1);
  expect(outcomes[0]!.isError).toBe(true);
  expect(errors.filter(reason => !/closed its input/.test(reason))).toEqual([]);
  expect(() => driver.prompt('more')).toThrow();
}, 60_000);

it('Codex, during a large message', async () => {
  const problems: string[] = []; let exited = false;
  const transport = new StdioCodexTransport({ cwd: process.cwd(), env, binary: process.execPath, binaryArgs: [fixture, 'codex'] }, {
    onFrame: () => {}, onStderr: () => {}, onProblem: problem => { problems.push(problem); }, onExit: () => { exited = true; },
  });
  await transport.start();
  transport.send({ method: 'thread/inject', params: { text: 'x'.repeat(12_000_000) } });
  try { await until(() => exited); } finally { await transport.stop({ graceMs: 0 }); }
  await later();
  expect(thrown).toEqual([]);
  expect(problems.filter(problem => !/closed its input/.test(problem))).toEqual([]);
  expect(() => transport.send({ method: 'x' })).toThrow(/not open/);
}, 60_000);
