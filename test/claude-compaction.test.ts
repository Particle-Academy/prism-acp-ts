import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClaudeDriver } from '../src/claude/driver.js';
import { ClaudeToAcp } from '../src/claude/to-acp.js';
import { META_COMPACTION, META_COMPACTION_TRIGGER } from '../src/meta.js';
import { encodeLine } from '../src/ndjson.js';
import { launchProvider, prepareProcessTree } from '../src/process-tree.js';
import { sessionUpdateProblems } from './acp-schema.js';

/**
 * A client sees when Claude STARTS to compact its context, not only that it has. Each start gets exactly one end.
 *
 * CAPTURED (claude-compact-turn.json, Claude Code 2.1.301): `compacting`, then `null` with `compact_result: 'success'`,
 * then `compact_boundary`. The other status frames here are written after the code of 2.1.310 and the types of the Agent
 * SDK 0.3.357; they were not captured.
 */
vi.mock('../src/process-tree.js', async () => ({ ...await vi.importActual<typeof import('../src/process-tree.js')>('../src/process-tree.js'), launchProvider: vi.fn() }));

type Row = Record<string, any>;
const CAPTURE = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/claude-compact-turn.json', import.meta.url)), 'utf8')) as Row[];
const status = (value: string | null, more: Row = {}): Row => ({ type: 'system', subtype: 'status', status: value, session_id: 's', uuid: 'u', ...more });
const COMPACTING = status('compacting'), WORKED = status(null, { compact_result: 'success' });
const boundary = (trigger = 'auto', more: Row = {}): Row => ({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger, pre_tokens: 1000, post_tokens: 100 }, ...more });
const RESULT = { type: 'result', subtype: 'success', is_error: false, num_turns: 1, stop_reason: 'end_turn', result: 'done', usage: {}, modelUsage: {} };
const ABORTED = { ...RESULT, subtype: 'error_during_execution', is_error: true, stop_reason: null, terminal_reason: 'aborted_streaming' };

const update = (id: number, state: string, more: Row = {}) => ({ sessionUpdate: 'compaction_update', compactionId: `#${id}`, status: state, ...more });
const start = (id = 1) => update(id, 'in_progress');
const done = (trigger: string, id = 1) => update(id, 'completed', { _meta: { [META_COMPACTION_TRIGGER]: trigger } });
const notice = (trigger: string) => ({
  sessionUpdate: 'notice', notice: { level: 'info', message: 'Compacted the context from 1,000 to 100 tokens.' },
  _meta: { [META_COMPACTION]: { trigger, preTokens: 1000, postTokens: 100, raw: { trigger, pre_tokens: 1000, post_tokens: 100 } } },
});
const ofCompaction = (u: Row) => u.sessionUpdate === 'compaction_update' || u._meta?.[META_COMPACTION] !== undefined;
/**
 * What a client is told about compactions: the updates, and the notice that one has finished. Each update is checked
 * against ACP's published schema, and its id is replaced by its number, in the order in which the ids appear.
 */
function about(updates: readonly unknown[], ids: string[] = []): Row[] {
  return (updates as Row[]).filter(ofCompaction).map(u => {
    if (u.sessionUpdate !== 'compaction_update') return u;
    expect(sessionUpdateProblems(u), JSON.stringify(u)).toEqual([]);
    expect(u.compactionId).toMatch(/^prism_compaction_[0-9a-f-]{36}$/);
    if (!ids.includes(u.compactionId)) ids.push(u.compactionId);
    return { ...u, compactionId: `#${ids.indexOf(u.compactionId) + 1}` };
  });
}
const mapped = (...frames: Row[]) => { const mapper = new ClaudeToAcp(); return { mapper, updates: about(frames.flatMap(frame => mapper.frame(frame))) }; };

describe('a compaction of Claude, frame by frame', () => {
  it('as captured: the start, one end with the trigger, and the notice exactly as before', () => {
    const { mapper, updates } = mapped(...CAPTURE);
    expect(updates.slice(0, 2)).toEqual([start(), done('manual')]);
    expect(updates).toHaveLength(3);
    expect(JSON.stringify(updates[2])).toBe('{"sessionUpdate":"notice","notice":{"level":"info","message":"Compacted the context from 40,341 to 3,942 tokens."},'
      + `"_meta":{"${META_COMPACTION}":{"trigger":"manual","preTokens":40341,"postTokens":3942,"droppedTokens":36399,"durationMs":7660,`
      + '"raw":{"trigger":"manual","pre_tokens":40341,"post_tokens":3942,"cumulative_dropped_tokens":36399,"duration_ms":7660}}}}');
    expect(mapper.unmapped.filter(f => (f as Row).subtype === 'status')).toEqual([]);
  });

  it('two in one turn: each has its own id, start and end', () => {
    const one = [COMPACTING, WORKED, boundary()];
    expect(mapped(...one, ...one, RESULT).updates).toEqual([start(), done('auto'), notice('auto'), start(2), done('auto', 2), notice('auto')]);
  });

  it.each([
    ['nothing more was said: it ends as failed', [], 'failed'],
    ['the CLI said it had worked: it ends as completed, with no trigger', [WORKED], 'completed'],
    ['the CLI said it had worked and then that it had failed: the last word counts', [WORKED, status(null, { compact_result: 'failed' })], 'failed'],
  ])('no boundary before the turn ends, and %s', (_name, said, end) => {
    const mapper = new ClaudeToAcp(), ids: string[] = [];
    expect(about(mapper.frame(COMPACTING), ids)).toEqual([start()]);
    const updates = [...said, RESULT].flatMap(frame => mapper.frame(frame));
    expect(about(updates, ids)).toEqual([update(1, end)]);
    expect((updates[0] as Row).sessionUpdate).toBe('compaction_update'); // Before the usage of the turn.
    expect(about(mapper.frame(RESULT))).toEqual([]);
  });

  it('no boundary before the next one starts: the first ends by what the CLI said', () => {
    expect(mapped(COMPACTING, WORKED, COMPACTING, WORKED, boundary()).updates).toEqual([start(), update(1, 'completed'), start(2), done('auto', 2), notice('auto')]);
  });

  it('a boundary without a start, as from an older CLI: the notice alone; a later start counts', () => {
    expect(mapped(boundary('manual'), COMPACTING, boundary()).updates).toEqual([notice('manual'), start(), done('auto'), notice('auto')]);
  });

  it('a boundary that names no trigger: none is made up', () => {
    const { updates } = mapped(COMPACTING, { type: 'system', subtype: 'compact_boundary' });
    expect(updates[1]).toEqual(update(1, 'completed'));
  });

  it('the status again and again while it runs: one start', () => {
    expect(mapped(COMPACTING, COMPACTING, status('requesting'), COMPACTING, WORKED, boundary()).updates).toEqual([start(), done('auto'), notice('auto')]);
  });

  it.each([['failed', { compact_result: 'failed', compact_error: 'no room' }], ['skipped', {}]])('the CLI says it was %s: it ends as failed at once, and the frame stays recorded', (_name, more) => {
    const end = status(null, more);
    const { mapper, updates } = mapped(COMPACTING, end, RESULT);
    expect(updates).toEqual([start(), update(1, 'failed')]); // Without `error`: the reason is the CLI's own text.
    expect(mapper.unmapped).toContain(end);
  });

  it('a changed permission mode in between is not its end', () => {
    expect(mapped(COMPACTING, status(null, { permissionMode: 'plan' }), WORKED, boundary()).updates).toEqual([start(), done('auto'), notice('auto')]);
  });

  it('frames of a subagent neither start nor end one', () => {
    const sub = { parent_tool_use_id: 'toolu_1' };
    expect(mapped(status('compacting', sub), COMPACTING, status(null, { ...sub, compact_result: 'failed' }), boundary('auto', sub), boundary('manual')).updates)
      .toEqual([start(), notice('auto'), done('manual'), notice('manual')]);
  });

  it('a replayed status opens nothing, and a replayed boundary ends nothing', () => {
    const replay = { isReplay: true };
    expect(mapped(status('compacting', replay), RESULT, COMPACTING, boundary('auto', replay), boundary('manual')).updates)
      .toEqual([start(), notice('auto'), done('manual'), notice('manual')]);
  });
});

const drivers: ClaudeDriver[] = [];
beforeAll(async () => { await prepareProcessTree(); }, 60_000);
afterEach(() => { for (const driver of drivers.splice(0)) driver.kill(); vi.mocked(launchProvider).mockReset(); });

/** The driver with a CLI played by the test. `seen` holds what the host was told, in order; `ids` the compactions' ids. */
function session(options: Row = {}, ids: string[] = []) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null });
  const close = () => { if (child.exitCode !== null) return; child.exitCode = 1; child.emit('close', 1, null); };
  const sent: Row[] = [], seen: unknown[] = [];
  const say = async (...frames: Row[]) => { child.stdout.write(frames.map(frame => encodeLine(frame)).join('')); await new Promise(resolve => setImmediate(resolve)); };
  const reply = (id: string, response: Row, subtype = 'success') => say({ type: 'control_response', response: { subtype, request_id: id, response } });
  child.stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const frame = JSON.parse(line) as Row;
      sent.push(frame);
      if (frame.request?.subtype === 'initialize') void reply(frame.request_id, { models: [], claude_code_version: '2.1.358' });
    }
  });
  const stop = async () => { close(); return { graceful: false, treeVerified: true, treeEmpty: true, treeSurvivors: 0, mayHaveUntrackedSurvivors: true, untrackedClasses: [] }; };
  vi.mocked(launchProvider).mockReturnValue({ child, started: Promise.resolve({ providerPid: 1, supervisorPid: 2, containment: { kind: 'process-group' } }), stop, kill: close } as never);
  const driver = new ClaudeDriver({ cwd: process.cwd(), ...options }, {
    onUpdate: update => { seen.push(...about([update], ids)); }, onTurnEnd: outcome => { seen.push(`turn ${outcome.stopReason} ${outcome.raw}`); }, onExit: () => { seen.push('exit'); },
  });
  drivers.push(driver);
  driver.start();
  /** Cancel, and give the CLI's answer to it. */
  const cancel = async (subtype = 'success') => {
    await driver.cancel();
    await new Promise(resolve => setImmediate(resolve));
    await reply(sent.find(frame => frame.request?.subtype === 'interrupt')!.request_id, { cancelled: [], still_queued: [] }, subtype);
  };
  return { driver, say, close, seen, cancel };
}

describe('a compaction of Claude that is cut off', () => {
  const open = async (...more: Row[]) => {
    const s = session();
    s.driver.prompt('/compact');
    await s.say(COMPACTING, ...more);
    return s;
  };

  it('by a cancel: it ends as cancelled once, before the turn, and the next one starts anew', async () => {
    const s = await open();
    await s.cancel();
    expect(s.seen).toEqual([start()]);
    await s.say(ABORTED);
    expect(s.seen).toEqual([start(), update(1, 'cancelled'), 'turn cancelled aborted_streaming']);
    s.driver.prompt('/compact');
    await s.say(COMPACTING, WORKED, boundary('manual'), RESULT);
    expect(s.seen.slice(3)).toEqual([start(2), done('manual', 2), notice('manual'), 'turn end_turn end_turn']);
  });

  it('by a cancel after which the turn still ends in the usual way: cancelled, as the turn', async () => {
    const s = await open();
    await s.cancel();
    await s.say(RESULT);
    expect(s.seen).toEqual([start(), update(1, 'cancelled'), 'turn cancelled end_turn']);
  });

  it('by a cancel of a turn that Claude Code started itself: cancelled, before that turn', async () => {
    const s = session();
    await s.say({ type: 'stream_event', event: {}, parent_tool_use_id: null }, COMPACTING);
    s.driver.prompt('go');
    await s.cancel();
    await s.say({ ...ABORTED, origin: { kind: 'task-notification' } });
    expect(s.seen).toEqual([start(), update(1, 'cancelled'), 'turn cancelled aborted_streaming']);
  });

  it('by a cancel, but the CLI had said it had worked: completed', async () => {
    const s = await open(WORKED);
    await s.cancel();
    await s.say(ABORTED);
    expect(s.seen).toEqual([start(), update(1, 'completed'), 'turn cancelled aborted_streaming']);
  });

  it('by an abort that nobody asked for, or by an error after a cancel: failed, as the turn', async () => {
    const s = await open();
    await s.say(ABORTED);
    expect(s.seen.slice(0, 2)).toEqual([start(), update(1, 'failed')]);
    const other = await open();
    await other.cancel();
    await other.say({ ...ABORTED, terminal_reason: 'model_error' });
    expect(other.seen.slice(0, 2)).toEqual([start(), update(1, 'failed')]);
    expect(other.seen[2]).toMatch(/^turn null /);
  });

  it('by a cancel that the CLI refuses, so that the session stops: cancelled, before the turn as well', async () => {
    const s = await open();
    await s.cancel('error');
    expect(s.seen).toEqual([start(), update(1, 'cancelled'), 'turn cancelled cancel accounting mismatch', 'exit']);
  });

  it.each([['the CLI exits', (s: ReturnType<typeof session>) => { s.close(); }], ['the host kills it', (s: ReturnType<typeof session>) => { s.driver.kill(); }]])('because %s: failed, before the turn and the exit', async (_name, end) => {
    const s = await open();
    end(s);
    expect(s.seen).toEqual([start(), update(1, 'failed'), 'turn null Claude exited before prompt completion', 'exit']);
  });

  it('with no prompt open, as when the CLI compacts an idle session: before the exit', async () => {
    const s = session();
    await s.say(COMPACTING);
    s.close();
    expect(s.seen).toEqual([start(), update(1, 'failed'), 'exit']);
  });

  it('and the session is resumed: nothing is open there until a new one starts, with an id of its own', async () => {
    const ids: string[] = [], first = session({}, ids);
    await first.say(COMPACTING);
    first.close();
    const s = session({ resumeSessionId: '00000000-0000-4000-8000-000000000000' }, ids);
    s.driver.prompt('go');
    await s.say(RESULT);
    expect(s.seen).toEqual(['turn end_turn end_turn']);
    await s.say(COMPACTING, boundary());
    expect(s.seen.slice(1)).toEqual([start(2), done('auto', 2), notice('auto')]);
  });
});
