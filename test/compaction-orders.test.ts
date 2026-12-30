import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AcpAgent, type AgentDriver, type DriverEvents } from '../src/acp/agent.js';
import { ClaudeDriver } from '../src/claude/driver.js';
import { CodexDriver } from '../src/codex/driver.js';
import type { CodexTransport, CodexTransportHandlers } from '../src/codex/transport.js';
import { JsonRpcPeer } from '../src/jsonrpc.js';
import { launchProvider, prepareProcessTree } from '../src/process-tree.js';
import { sessionUpdateProblems } from './acp-schema.js';

/**
 * Compactions in random orders, for both drivers, served to a client that can go away at any point. The seeds are fixed;
 * a failure names its seed and every step of it. The checks read only what the host and the client were told, which
 * interrupts really went out and whether the process was ended, not how the drivers work.
 */
vi.mock('../src/process-tree.js', async () => ({ ...await vi.importActual<typeof import('../src/process-tree.js')>('../src/process-tree.js'), launchProvider: vi.fn() }));

type Row = Record<string, any>;
const FIRST_SEED = 1, SEEDS = 300, STEPS = 40;
/** Part of every free error text here. It may not reach the host in any update. */
const SECRET = 'SECRET-IN-ERROR-TEXT';
const tick = () => new Promise(resolve => setImmediate(resolve));

/** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
const numbers = (seed: number) => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Watches one session. `ids` holds the ids of every session that shares one id space. */
function watcher(ids: Set<string>) {
  const wrong: string[] = [], steps: string[] = [], ends: string[] = [];
  let open: string | null = null, interrupted = false, turnOpen = false, exited = false;
  const events: DriverEvents = {
    onUpdate: update => {
      const u = update as Row, text = JSON.stringify(u);
      if (text.includes(SECRET)) wrong.push(`error text in ${text}`);
      if (u.sessionUpdate !== 'compaction_update') return;
      wrong.push(...sessionUpdateProblems(u));
      if (exited) wrong.push(`${u.status} after the exit`);
      if (u.status === 'in_progress') {
        if (open !== null) wrong.push(`${u.compactionId} started inside ${open}`);
        if (ids.has(u.compactionId)) wrong.push(`${u.compactionId} was used before`);
        ids.add(u.compactionId);
        open = u.compactionId;
        return;
      }
      if (!['completed', 'failed', 'cancelled'].includes(u.status)) wrong.push(`unknown status ${u.status}`);
      if (u.compactionId !== open) wrong.push(`${u.status} for ${u.compactionId}, but open is ${open}`);
      if (u.status === 'cancelled' && !interrupted) wrong.push(`${u.compactionId} cancelled without an interrupt of ours`);
      open = null;
      ends.push(u.status);
    },
    onTurnEnd: () => { turnOpen = false; interrupted = false; },
    onExit: () => {
      if (open !== null) wrong.push(`${open} still open at the exit`);
      if (exited) wrong.push('a second exit');
      exited = true;
    },
  };
  return {
    wrong, steps, ends, events,
    get open() { return open; }, get turnOpen() { return turnOpen; }, get exited() { return exited; },
    prompted: () => { turnOpen = true; }, interrupt: (stands: boolean) => { interrupted = stands; },
  };
}
type Watcher = ReturnType<typeof watcher>;

/** Serves the driver to a client that shows compactions. Whatever the agent throws into the driver is noted. */
async function served(w: Watcher, make: (events: DriverEvents) => AgentDriver) {
  const toClient: string[] = [];
  const peer = new JsonRpcPeer({ send: message => {
    const frame = message as Row;
    if (frame.method !== 'session/update') return;
    if (peer.failed) w.wrong.push('an update was sent after the client had gone');
    if (frame.params.update.sessionUpdate === 'compaction_update') toClient.push(frame.params.update.status);
  } });
  const told: string[] = [];
  const both = <K extends 'onUpdate' | 'onTurnEnd' | 'onExit'>(name: K, given: DriverEvents) => (...args: any[]) => {
    (w.events[name] as (...of: any[]) => void)(...args);
    if (name === 'onUpdate' && args[0].sessionUpdate === 'compaction_update' && !peer.failed) told.push(args[0].status);
    try { (given[name] as (...of: any[]) => void)(...args); } catch (cause) { w.wrong.push(`${name} threw into the driver: ${String(cause)}`); throw cause; }
  };
  const agent = new AcpAgent(peer, { driverFactory: (_options, given) => make({ ...given, onUpdate: both('onUpdate', given), onTurnEnd: both('onTurnEnd', given), onExit: both('onExit', given) }) });
  await peer.receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { session: { compaction: {} } } } });
  await peer.receive({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: process.cwd(), mcpServers: [] } });
  return {
    agent,
    /** The client goes away; the agent is not closed yet, as if a host did this first. */
    leave: () => { w.steps.push('the client goes away'); peer.fail(new Error('client disconnected')); },
    check: () => { if (toClient.join() !== told.join()) w.wrong.push(`the client got ${toClient.join()}, the host ${told.join()}`); },
  };
}
/** What was wrong in a session, and then how to play it again. */
const verdict = (seed: number, w: Watcher) => (w.wrong.length === 0 ? [] : [`seed ${seed}`, ...w.wrong, ...w.steps]);

async function claude(seed: number, ids: Set<string>): Promise<Watcher> {
  const random = numbers(seed), pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
  const w = watcher(ids);
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null });
  const close = (code: number | null = 1, signal: string | null = null) => { if (child.exitCode === null) { child.exitCode = code ?? 1; child.emit('close', code, signal); } };
  const say = async (...frames: Row[]) => { child.stdout.write(frames.map(frame => `${JSON.stringify(frame)}\n`).join('')); await tick(); };
  const receipts: string[] = [];
  child.stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const frame = JSON.parse(line) as Row;
      if (frame.request?.subtype === 'initialize') void say({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: [] } } });
      if (frame.request?.subtype === 'interrupt') { w.interrupt(true); receipts.push(frame.request_id); }
    }
  });
  const stop = async () => { close(); return { graceful: false, treeVerified: true, treeEmpty: true, treeSurvivors: 0, mayHaveUntrackedSurvivors: true, untrackedClasses: [] }; };
  vi.mocked(launchProvider).mockReturnValue({ child, started: Promise.resolve({ providerPid: 1, supervisorPid: 2, containment: { kind: 'process-group' } }), stop, kill: close } as never);
  let driver!: ClaudeDriver;
  const client = await served(w, events => (driver = new ClaudeDriver({ cwd: process.cwd() }, events)));
  const leaves = random() < 0.5 ? Math.floor(random() * STEPS) : -1;

  const status = (value: string | null, more: Row = {}) => ({ type: 'system', subtype: 'status', status: value, ...more });
  const failed = (compact_error?: string) => status(null, { compact_result: 'failed', compact_error });
  const result = { type: 'result', subtype: 'success', is_error: false, num_turns: 1, stop_reason: 'end_turn', result: 'done', usage: {}, modelUsage: {} };
  const frames: Record<string, () => Row> = {
    compacting: () => status('compacting'), again: () => status('compacting', { compact_output_chars: 7 }), success: () => status(null, { compact_result: 'success' }),
    code: () => failed(pick(['aborted', 'too_few_groups'])), text: () => failed(`API Error: aborted ${SECRET}`), bare: () => status(null), mode: () => status(null, { permissionMode: 'plan' }),
    boundary: () => ({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: pick(['auto', 'manual']), pre_tokens: 10, post_tokens: 1 } }),
    result: () => result, aborted: () => ({ ...result, subtype: 'error_during_execution', is_error: true, stop_reason: null, terminal_reason: 'aborted_streaming' }),
  };
  // A frame that starts a compaction is as likely as all that can end it.
  /** The CLI may have said that the open one worked. A new start is then a new compaction. */
  let succeeded = false;
  const names = [...Object.keys(frames), 'compacting', 'compacting', 'compacting', 'again', 'success', 'boundary'];
  for (let step = 0; step < STEPS && !w.exited; step += 1) {
    if (step === leaves) client.leave();
    const roll = random();
    if (!w.turnOpen && roll < 0.5) { w.steps.push('prompt'); w.prompted(); try { driver.prompt('go'); } catch { w.steps.push('refused'); break; } await tick(); }
    else if (roll < 0.62) { w.steps.push('cancel'); await driver.cancel().catch(() => {}); await tick(); }
    else if (roll < 0.72 && receipts.length > 0) {
      const subtype = random() < 0.9 ? 'success' : 'error';
      w.steps.push(`receipt ${subtype}`);
      await say({ type: 'control_response', response: { subtype, request_id: receipts.shift(), response: { cancelled: [], still_queued: [] } } });
    } else if (roll > 0.99) { w.steps.push('exit'); close(pick([0, 1])); }
    else {
      // One to four frames in one write: the driver maps them only after it has read them all.
      const some = Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(names));
      w.steps.push(some.join(' + '));
      const before = w.open;
      await say(...some.map(name => frames[name]!()));
      // The status that comes again while a compaction runs neither ends it nor starts another one.
      if (before !== null && !succeeded && some.every(name => ['compacting', 'again', 'mode'].includes(name)) && w.open !== before) w.wrong.push(`${before} did not go on`);
      succeeded = some.includes('success') || (succeeded && w.open === before);
    }
  }
  const end = pick(['exit', 'signal', 'kill', 'stop', 'closeAll']);
  w.steps.push(end);
  if (end === 'exit') close(0); else if (end === 'signal') close(null, 'SIGTERM'); else if (end === 'kill') driver.kill(); else if (end === 'stop') await driver.stop(); else client.agent.closeAll();
  // Nothing is sent after this: a process has no output any more when its exit is reported.
  if (child.exitCode === null) w.wrong.push('the process was not ended');
  if (!w.exited) w.wrong.push('no exit');
  client.check();
  return w;
}

async function codex(seed: number): Promise<Watcher> {
  const random = numbers(seed), pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
  // The ids are Codex's own, so they are unique in one session only.
  const w = watcher(new Set());
  let ended = false, handlers!: CodexTransportHandlers, turns = 0, turn = '', items = 0;
  /** The compaction that runs in Codex. */
  let running: string | null = null;
  /** What Codex does with the next interrupt. */
  let interrupt: 'accept' | 'refuse' | 'silence' = 'accept';
  const transport: CodexTransport = {
    start: async () => {}, close: () => { ended = true; },
    send: raw => {
      const frame = raw as Row;
      if (typeof frame.id !== 'number' || typeof frame.method !== 'string') return;
      let answer: Row = { result: {} };
      if (frame.method === 'thread/start') answer = { result: { thread: { id: 'thread' } } };
      if (frame.method === 'turn/start') { turn = `turn-${++turns}`; answer = { result: { turn: { id: turn } } }; }
      if (frame.method === 'turn/interrupt') {
        const how = interrupt;
        if (how !== 'refuse') w.interrupt(true);
        if (how === 'silence') return;
        if (how === 'refuse') answer = { error: { code: -32600, message: 'no' } };
      }
      queueMicrotask(() => { handlers.onFrame({ jsonrpc: '2.0', id: frame.id, ...answer }); });
    },
  };
  let driver!: CodexDriver;
  const client = await served(w, events => (driver = new CodexDriver({ cwd: process.cwd(), parentEnv: {} }, events, (_options, given) => { handlers = given; return transport; })));
  await driver.ready;
  const leaves = random() < 0.5 ? Math.floor(random() * STEPS) : -1;
  const item = (name: string, id: string) => handlers.onFrame({ method: `item/${name}`, params: { item: { id, type: 'contextCompaction' } } });

  for (let step = 0; step < STEPS && !w.exited; step += 1) {
    if (step === leaves) client.leave();
    const roll = random();
    if (!w.turnOpen && roll < 0.5) { w.steps.push('prompt'); w.prompted(); driver.prompt('go'); if (random() < 0.8) await tick(); }
    else if (roll < 0.2) {
      interrupt = pick(['accept', 'accept', 'refuse', 'silence']);
      w.steps.push(`cancel, Codex: ${interrupt}`);
      void driver.cancel().catch(() => {});
      await tick();
    } else if (roll < 0.5) {
      // One compaction at a time, as Codex runs them. The one that runs, or an old one, is sometimes announced again.
      const id: string = running ?? (items > 0 && random() < 0.1 ? `c${items}` : `c${++items}`);
      running = id;
      w.steps.push(`started ${id}`); item('started', id);
    } else if (roll < 0.75) {
      // Mostly the one that runs, else an old one, or one that never started.
      const id: string = random() < 0.7 && running !== null ? running : random() < 0.5 ? `c${Math.max(1, items - 1)}` : `never-${step}`;
      if (id === running) running = null;
      w.steps.push(`completed ${id}`); item('completed', id);
    } else if (roll < 0.99) {
      const how = pick(['completed', 'interrupted', 'failed', 'stray']);
      const wasOpen = w.turnOpen;
      w.steps.push(`turn ${how}`);
      if (how === 'stray') handlers.onFrame({ method: pick(['contextCompacted', 'thread/compaction/started', 'thread/compacted']), params: { threadId: 'thread', turnId: turn } });
      else if (turn !== '') handlers.onFrame({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: turn, status: how, ...(how === 'failed' ? { error: { message: 'no' } } : {}) } } });
      if (wasOpen && !w.turnOpen) running = null;
    } else { w.steps.push('exit'); ended = true; handlers.onExit(0, null); }
  }
  const end = pick(['exit', 'signal', 'kill', 'stop', 'closeAll']);
  w.steps.push(end);
  if (end === 'exit' || end === 'signal') ended = true;
  if (end === 'exit') handlers.onExit(0, null); else if (end === 'signal') handlers.onExit(null, 'SIGTERM'); else if (end === 'kill') driver.kill(); else if (end === 'stop') await driver.stop(); else client.agent.closeAll();
  if (!ended) w.wrong.push('the process was not ended');
  if (!w.exited) w.wrong.push('no exit');
  client.check();
  item('started', 'late'); item('completed', 'late');
  return w;
}

beforeAll(async () => { await prepareProcessTree(); }, 60_000);
afterEach(() => { vi.mocked(launchProvider).mockReset(); });

describe('compactions in random orders', () => {
  it.each([['Claude', claude], ['Codex', codex]] as const)('%s: one start and one end for each, and no `cancelled` without our interrupt', async (_name, play) => {
    const ids = new Set<string>(), ends: string[] = [];
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) {
      const w = await play(seed, ids);
      expect(verdict(seed, w)).toEqual([]);
      ends.push(...w.ends);
    }
    // The orders have to reach every end often, or the checks above say little.
    for (const status of ['completed', 'failed', 'cancelled']) expect(ends.filter(end => end === status).length, status).toBeGreaterThan(100);
  }, 60_000);
});
