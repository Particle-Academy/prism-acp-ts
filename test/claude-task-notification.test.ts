import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClaudeDriver, type TurnOutcome } from '../src/claude/driver.js';
import { encodeLine } from '../src/ndjson.js';
import { launchProvider, prepareProcessTree } from '../src/process-tree.js';

/**
 * G-963: a `result` with `origin.kind` "task-notification" belongs to a background task, not to a prompt of the host.
 * After a resume with cut background work the CLI sends empty ones, and the first of them ended a prompt that had just
 * been written. The two empty frames are real (Claude Code 2.1.358), only their ids are made up. The CLI is played here,
 * frame by frame; the host's side is the driver's own prompt(), cancel() and events.
 */
vi.mock('../src/process-tree.js', async () => ({ ...await vi.importActual<typeof import('../src/process-tree.js')>('../src/process-tree.js'), launchProvider: vi.fn() }));

type Row = Record<string, any>;
const EMPTY = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/claude-task-notification-empty.json', import.meta.url)), 'utf8')) as [Row, Row];
const INIT = { type: 'system', subtype: 'init', session_id: EMPTY[0].session_id, tools: [], mcp_servers: [] };
/** The result of a prompt: no origin. */
const RESULT = {
  type: 'result', subtype: 'success', is_error: false, num_turns: 1, stop_reason: 'end_turn', result: 'done',
  usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: { 'claude-fixture': { contextWindow: 200000 } }, total_cost_usd: 0.01,
};
/** The result of a background task that finished later. */
const HELPER = { ...RESULT, origin: { kind: 'task-notification' } };
/** Live output, with the usage of its call: without one the mapper sends a notice in place of a usage_update. */
const output = (id: string) => ({ type: 'assistant', parent_tool_use_id: null, message: { id, role: 'assistant', content: [{ type: 'text', text: id }], usage: { input_tokens: 10, output_tokens: 5 } } });

const ended = (turnId: string) => ({ stopReason: 'end_turn', isError: false, raw: 'end_turn', turnId });
const unsolicited = { stopReason: 'end_turn', isError: false, raw: 'end_turn', unsolicited: true, unsolicitedTurnId: expect.stringMatching(/^[a-f0-9-]{36}$/) };

const drivers: ClaudeDriver[] = [];
beforeAll(async () => { await prepareProcessTree(); }, 60_000);
afterEach(() => { for (const driver of drivers.splice(0)) driver.kill(); vi.useRealTimers(); vi.mocked(launchProvider).mockReset(); });

/** `lingers`: the CLI is still there after stop() and kill(), until close(). */
function session({ lingers = false } = {}) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null });
  const close = () => { if (child.exitCode !== null) return; child.exitCode = 1; child.emit('close', 1, null); };
  const sent: Row[] = [], outcomes: TurnOutcome[] = [], errors: string[] = [], updates: Row[] = [];
  /** Each call is one write of the CLI, with all its frames. */
  const say = async (...frames: Row[]) => {
    child.stdout.write(frames.map(frame => encodeLine(frame)).join(''));
    await new Promise(resolve => setImmediate(resolve));
  };
  child.stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const frame = JSON.parse(line) as Row;
      sent.push(frame);
      if (frame.request?.subtype === 'initialize') void say({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: [], claude_code_version: '2.1.358' } } });
    }
  });
  const end = () => { if (!lingers) close(); };
  const stop = async () => { end(); return { graceful: false, treeVerified: true, treeEmpty: true, treeSurvivors: 0, mayHaveUntrackedSurvivors: true, untrackedClasses: [] }; };
  vi.mocked(launchProvider).mockReturnValue({ child, started: Promise.resolve({ providerPid: 1, supervisorPid: 2, containment: { kind: 'process-group' } }), stop, kill: end } as never);
  const driver = new ClaudeDriver({ cwd: process.cwd() }, {
    onTurnEnd: outcome => { outcomes.push(outcome); }, onProtocolError: reason => { errors.push(reason); }, onUpdate: update => { updates.push(update as never); },
  });
  drivers.push(driver);
  driver.start();
  return {
    driver, say, close, outcomes, errors,
    interrupts: () => sent.filter(frame => frame.request?.subtype === 'interrupt'),
    /** Updates made from a result: its usage, or the notice that there is none to give. */
    reports: () => updates.filter(update => update.sessionUpdate === 'usage_update' || update.notice?.message === 'turn complete').length,
  };
}

describe('empty task-notification results (G-963)', () => {
  it.each([['without a prompt id', false], ['with its prompt id', true]])('two in a row, each behind its own system/init, leave the prompt open for its own result %s, which ends it once', async (_name, named) => {
    const s = session();
    const prompt = s.driver.prompt('go');
    await s.say(INIT, EMPTY[0]);
    await s.say(INIT, EMPTY[1]);
    expect(s.outcomes).toEqual([]);
    const real = named ? { ...RESULT, user_message_uuid: prompt, user_message_uuids: [prompt] } : RESULT;
    await s.say(INIT, output('answer'), real);
    expect(s.outcomes).toEqual([ended(prompt)]);
    await s.say(real);
    expect(s.outcomes).toEqual([ended(prompt)]);
    // No update was made from the empty ones either.
    expect(s.reports()).toBe(1);
    expect(s.errors).toEqual([]);
  });

  it('are dropped without a report when no prompt is written', async () => {
    const s = session();
    await s.say(INIT, EMPTY[0], INIT, EMPTY[1]);
    expect(s.outcomes).toEqual([]);
    expect(s.reports()).toBe(0);
    expect(s.errors).toEqual([]);
  });

  it.each([['no prompt written', false], ['a prompt written', true]])('move lastFrameAt all the same, with %s', async (_name, written) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = session();
    if (written) s.driver.prompt('go');
    for (const [frame, at] of [[EMPTY[0], 1_800_000_000_000], [EMPTY[1], 1_800_000_005_000]] as const) {
      vi.setSystemTime(at - 1_000);
      await s.say(INIT);
      expect(s.driver.lastFrameAt).toBe(at - 1_000);
      vi.setSystemTime(at);
      await s.say(frame);
      expect(s.driver.lastFrameAt).toBe(at);
    }
    expect(s.outcomes).toEqual([]);
  });

  it('do not keep a cancel of the prompt from the CLI', async () => {
    const s = session();
    const prompt = s.driver.prompt('go');
    await s.say(INIT, EMPTY[0]);
    await s.driver.cancel();
    expect(s.interrupts()).toHaveLength(1);
    await s.say(INIT, EMPTY[1]);
    await s.say(
      { type: 'control_response', response: { subtype: 'success', request_id: s.interrupts()[0]!.request_id, response: { cancelled: [], still_queued: [] } } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1, stop_reason: null, terminal_reason: 'aborted_streaming', result: null },
    );
    expect(s.outcomes).toEqual([{ stopReason: 'cancelled', isError: false, raw: 'aborted_streaming', turnId: prompt }]);
    expect(s.errors).toEqual([]);
  });

  it('with output before them, and no prompt written, end the turn that output belongs to', async () => {
    const s = session();
    await s.say(output('background'), EMPTY[0]);
    expect(s.outcomes).toEqual([{ ...unsolicited, raw: null }]);
  });
});

describe('a cancel while a background turn runs', () => {
  type Session = ReturnType<typeof session>;
  const ABORTED = { ...HELPER, subtype: 'error_during_execution', is_error: true, stop_reason: null, terminal_reason: 'aborted_streaming', result: null };
  const aborted = { ...unsolicited, stopReason: 'cancelled', raw: 'aborted_streaming' };
  const uncertain = (turnId: string) => ({ stopReason: 'cancelled', isError: false, raw: 'cancel accounting mismatch', turnId });
  const receipt = (s: Session, cancelled: string[] = []) => ({ type: 'control_response', response: { subtype: 'success', request_id: s.interrupts().at(-1)!.request_id, response: { cancelled, still_queued: [] } } });
  /** A background turn runs, the CLI starts the prompt inside it, and the host cancels. */
  const folded = async (setup?: { lingers: boolean }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = session(setup);
    await s.say(INIT, output('background'));
    const prompt = s.driver.prompt('go');
    await s.say({ type: 'command_lifecycle', command_uuid: prompt, state: 'started' });
    await s.driver.cancel();
    expect(s.interrupts()).toHaveLength(1);
    return { s, prompt };
  };
  const orders: [string, (s: Session) => Row[]][] = [
    ['after the receipt', s => [receipt(s), ABORTED]],
    ['before the receipt', s => [ABORTED, receipt(s)]],
  ];

  it.each(orders)('stops the uncertain session after 30 seconds, with the aborted result %s', async (_name, frames) => {
    const { s, prompt } = await folded();
    await s.say(...frames(s));
    vi.advanceTimersByTime(29_999);
    expect(s.outcomes).toEqual([aborted]);
    expect(s.errors).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(s.outcomes).toEqual([aborted, uncertain(prompt)]);
    expect(s.errors).toEqual(['cancel state uncertain; driver stopped']);
    expect(() => s.driver.prompt('more')).toThrow(expect.objectContaining({ code: 'claude_cancel_state_uncertain' }));
  });

  it.each(orders)('takes the result of the prompt itself inside that time and goes on, with the aborted result %s', async (_name, frames) => {
    const { s, prompt } = await folded();
    await s.say(...frames(s));
    vi.advanceTimersByTime(29_999);
    await s.say({ ...ABORTED, origin: undefined, user_message_uuid: prompt, user_message_uuids: [prompt] });
    const own = { stopReason: 'cancelled', isError: false, raw: 'aborted_streaming', turnId: prompt };
    expect(s.outcomes).toEqual([aborted, own]);
    vi.advanceTimersByTime(60_000);
    const next = s.driver.prompt('next');
    await s.say(RESULT);
    expect(s.outcomes).toEqual([aborted, own, ended(next)]);
    expect(s.errors).toEqual([]);
  });

  it('does the same when the background turn still ends normally after the receipt', async () => {
    const { s, prompt } = await folded();
    await s.say(receipt(s), HELPER);
    expect(s.outcomes).toEqual([unsolicited]);
    vi.advanceTimersByTime(30_000);
    expect(s.outcomes).toEqual([unsolicited, uncertain(prompt)]);
  });

  it('is not put off by a second aborted background turn', async () => {
    const { s, prompt } = await folded();
    await s.say(receipt(s), ABORTED);
    vi.advanceTimersByTime(20_000);
    await s.say(ABORTED);
    vi.advanceTimersByTime(10_000);
    expect(s.outcomes).toEqual([aborted, aborted, uncertain(prompt)]);
  });

  it('is not put off by a further cancel for a new prompt', async () => {
    const { s, prompt } = await folded();
    await s.say(receipt(s), ABORTED);
    vi.advanceTimersByTime(20_000);
    const next = s.driver.prompt('next');
    await s.driver.cancel();
    expect(s.interrupts()).toHaveLength(2);
    await s.say(receipt(s, [next]));
    vi.advanceTimersByTime(10_000);
    // Ends come in the order of the prompts, so the dropped one waited.
    expect(s.outcomes).toEqual([aborted, uncertain(prompt), { stopReason: 'cancelled', isError: false, raw: 'dropped by cancel', turnId: next }]);
  });

  it('lets a new prompt end with its own result meanwhile', async () => {
    const { s, prompt } = await folded();
    await s.say(receipt(s), ABORTED);
    const next = s.driver.prompt('next');
    await s.say(output('answer'), { ...RESULT, user_message_uuid: next, user_message_uuids: [next] });
    expect(s.outcomes).toEqual([aborted]);
    vi.advanceTimersByTime(30_000);
    expect(s.outcomes).toEqual([aborted, uncertain(prompt), ended(next)]);
  });

  /** The background turn had finished before the interrupt reached it. */
  const finished = (turnId: string) => ({ stopReason: 'cancelled', isError: false, raw: 'end_turn', turnId });

  it('ends the prompt cancelled when the turn took it in as its own and finished', async () => {
    const { s, prompt } = await folded();
    await s.say(receipt(s), { ...HELPER, user_message_uuid: prompt, user_message_uuids: [prompt] });
    vi.advanceTimersByTime(60_000);
    expect(s.outcomes).toEqual([finished(prompt)]);
    expect(s.errors).toEqual([]);
  });

  it('ends only the prompt cancelled when the finished turn just lists it', async () => {
    const { s, prompt } = await folded();
    await s.say(receipt(s), { ...HELPER, user_message_uuid: 'cli-own', user_message_uuids: ['cli-own', prompt] });
    vi.advanceTimersByTime(60_000);
    expect(s.outcomes).toEqual([unsolicited, { ...finished(prompt), foldedInto: s.outcomes[0]?.unsolicitedTurnId }]);
    expect(s.errors).toEqual([]);
  });

  it('ends only the prompt cancelled when both turns finish, one after the other', async () => {
    const { s, prompt } = await folded();
    await s.say(receipt(s), HELPER, { ...RESULT, user_message_uuid: prompt, user_message_uuids: [prompt] });
    vi.advanceTimersByTime(60_000);
    expect(s.outcomes).toEqual([unsolicited, finished(prompt)]);
    expect(s.errors).toEqual([]);
  });

  it.each(['stop', 'kill'] as const)('says nothing more once the host has called %s(), and the exit ends the prompt', async how => {
    const { s, prompt } = await folded({ lingers: true });
    await s.say(receipt(s), ABORTED);
    void s.driver[how]();
    vi.advanceTimersByTime(60_000);
    expect(s.outcomes).toEqual([aborted]);
    s.close();
    expect(s.outcomes).toEqual([aborted, { stopReason: null, isError: true, raw: 'Claude exited before prompt completion', turnId: prompt }]);
    expect(s.errors).toEqual([]);
  });
});

/**
 * The results of Claude Code 2.1.310 and 2.1.358 on Linux, both the same; only the run id and the text are made up. The
 * prompt is written while a background turn runs.
 */
describe('a prompt written while a background turn runs, with the measured results', () => {
  const MEASURED = { type: 'result', subtype: 'success', is_error: false, num_turns: 1, stop_reason: 'end_turn', terminal_reason: 'completed', queued_turn_count: 0, result_index: 1, result: 'text' };
  const origin = { kind: 'task-notification', producer: 'session-task', runId: 'run-1' };
  const moments: [string, boolean][] = [['at its first output', true], ['before any output', false]];
  const written = async (late: boolean) => {
    const s = session();
    await s.say(INIT, ...(late ? [output('background')] : []));
    const prompt = s.driver.prompt('go');
    if (!late) await s.say(output('background'));
    return { s, prompt, own: { user_message_uuid: prompt, user_message_uuids: [prompt] } };
  };

  it.each(moments)('ends once, as an ordinary turn, when the background turn takes it in: written %s', async (_name, late) => {
    const { s, prompt, own } = await written(late);
    await s.say(output('both'), { ...MEASURED, num_turns: 2, origin, ...own });
    expect(s.outcomes).toEqual([ended(prompt)]);
    expect(s.outcomes[0]).not.toHaveProperty('foldedInto');
    // Nothing is left over for the next prompt.
    const next = s.driver.prompt('next');
    await s.say(output('answer'), { ...MEASURED, result_index: 2, user_message_uuid: next, user_message_uuids: [next] });
    expect(s.outcomes).toEqual([ended(prompt), ended(next)]);
    expect(s.errors).toEqual([]);
  });

  it.each(moments)('ends once, with its own result after the unsolicited end, when it does not: written %s', async (_name, late) => {
    const { s, prompt, own } = await written(late);
    await s.say({ ...MEASURED, origin });
    expect(s.outcomes).toEqual([unsolicited]);
    await s.say(output('answer'), { ...MEASURED, ...own, result_index: 2 });
    expect(s.outcomes).toEqual([unsolicited, ended(prompt)]);
    expect(s.errors).toEqual([]);
  });
});

it('a background turn whose result names the prompt as its own ends as an ordinary turn of that prompt', async () => {
  const s = session();
  await s.say(INIT, output('background'));
  const prompt = s.driver.prompt('go');
  await s.say({ type: 'command_lifecycle', command_uuid: prompt, state: 'started' }, { ...HELPER, user_message_uuid: prompt, user_message_uuids: [prompt] });
  expect(s.outcomes).toEqual([ended(prompt)]);
  expect(s.outcomes[0]).not.toHaveProperty('foldedInto');
});

describe('task-notification results that report an error (G-963)', () => {
  const failed = { ...unsolicited, stopReason: null, isError: true, raw: null };
  it.each([
    ['is_error and an error subtype', { is_error: true, subtype: 'error_during_execution' }, failed],
    ['is_error alone', { is_error: true }, failed],
    // The outcome of any result with this pair: not finished cleanly, and not flagged by the CLI.
    ['an error subtype alone', { subtype: 'error_during_execution' }, { ...failed, isError: false }],
  ])('are reported with %s, also with num_turns 0 and no output seen', async (_name, error, end) => {
    const s = session();
    await s.say(INIT, { ...EMPTY[0], ...error });
    expect(s.outcomes).toEqual([end]);
    const prompt = s.driver.prompt('go');
    await s.say(INIT, { ...EMPTY[1], ...error });
    expect(s.outcomes).toEqual([end, end]);
    await s.say(INIT, output('answer'), RESULT);
    expect(s.outcomes).toEqual([end, end, ended(prompt)]);
    expect(s.errors).toEqual([]);
  });

  it('give their reason to the unsolicited end, and none to the prompt after it', async () => {
    const s = session();
    const prompt = s.driver.prompt('go');
    await s.say(INIT, { ...output('background'), error: 'overloaded' }, { ...EMPTY[0], is_error: true });
    expect(s.outcomes).toEqual([{ ...failed, failure: expect.objectContaining({ reason: 'overloaded' }) }]);
    await s.say(INIT, { ...RESULT, is_error: true, stop_reason: null });
    expect(s.outcomes.slice(1)).toEqual([{ stopReason: null, isError: true, raw: null, turnId: prompt }]);
  });
});

describe('task-notification results of a turn that ran (G-963)', () => {
  it.each([
    ['a prompt written before its first output', async (s: ReturnType<typeof session>) => { const id = s.driver.prompt('go'); await s.say(INIT, output('background')); return id; }],
    ['a prompt written after its first output', async (s: ReturnType<typeof session>) => { await s.say(INIT, output('background')); return s.driver.prompt('go'); }],
    ['a prompt written and no output seen', async (s: ReturnType<typeof session>) => s.driver.prompt('go')],
  ])('are unsolicited with %s, and the prompt ends with its own result', async (_name, begin) => {
    const s = session();
    const prompt = await begin(s);
    await s.say(HELPER);
    expect(s.outcomes).toEqual([unsolicited]);
    await s.say(INIT, output('answer'), RESULT);
    expect(s.outcomes).toEqual([unsolicited, ended(prompt)]);
    expect(s.reports()).toBe(2);
    expect(s.errors).toEqual([]);
  });

  it('are unsolicited with no prompt written and no output seen', async () => {
    const s = session();
    await s.say(INIT, HELPER);
    expect(s.outcomes).toEqual([unsolicited]);
  });

  it('end the prompt they name as their own, and no other', async () => {
    const s = session();
    const first = s.driver.prompt('first'), second = s.driver.prompt('second');
    await s.say({ ...HELPER, user_message_uuid: second, user_message_uuids: [second] });
    // Ends are delivered in the order of the prompts, so the second one waits for the first.
    expect(s.outcomes).toEqual([]);
    await s.say(RESULT);
    expect(s.outcomes).toEqual([ended(first), ended(second)]);
  });

  it.each([1, 0])('settle a prompt their list names as folded into them, with num_turns %i', async turns => {
    const s = session();
    const prompt = s.driver.prompt('go');
    await s.say(output('background'), { ...HELPER, num_turns: turns, user_message_uuid: 'cli-own', user_message_uuids: ['cli-own', prompt] });
    expect(s.outcomes).toEqual([unsolicited, { ...ended(prompt), foldedInto: s.outcomes[0]?.unsolicitedTurnId }]);
    expect(s.errors).toEqual([]);
  });
});

it('a result with another origin still ends the prompt, as one without an origin does', async () => {
  const s = session();
  const prompt = s.driver.prompt('go');
  await s.say({ ...RESULT, origin: { kind: 'human' } });
  expect(s.outcomes).toEqual([ended(prompt)]);
});
