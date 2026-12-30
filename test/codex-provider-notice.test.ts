import { afterEach, describe, expect, it } from 'vitest';
import { AcpAgent } from '../src/acp/agent.js';
import { CodexDriver } from '../src/codex/driver.js';
import type { CodexTransport, CodexTransportHandlers } from '../src/codex/transport.js';
import { JsonRpcPeer } from '../src/jsonrpc.js';
import { META_PROVIDER_NOTICE, META_TURN_FAILURE, META_UNMAPPED_FRAME } from '../src/meta.js';

type Row = Record<string, any>;
const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** An app-server that runs turn-1, turn-2, ... until it is told otherwise. */
class Server implements CodexTransport {
  readonly sent: Row[] = [];
  closes = 0;
  turns = 0;
  refusal: Row | null = null;
  constructor(readonly handlers: CodexTransportHandlers) {}
  async start() {}
  close() { this.closes += 1; }
  send(raw: unknown) {
    const frame = raw as Row; this.sent.push(frame);
    if (typeof frame.id !== 'number' || !frame.method) return;
    const answer = (result: unknown) => { this.say({ id: frame.id, result }); };
    queueMicrotask(() => {
      if (frame.method === 'initialize') answer({ userAgent: 'codex_cli_rs/0.180.0 (Linux)' });
      else if (frame.method === 'thread/start') answer({ thread: { id: 'thread-1' } });
      else if (this.refusal !== null) this.say({ id: frame.id, error: this.refusal });
      else if (frame.method === 'turn/start') { this.turns += 1; answer({ turn: { id: `turn-${this.turns}` } }); this.notify('turn/started', { turn: { id: `turn-${this.turns}` } }); }
      else if (frame.method === 'turn/interrupt') { answer({}); this.end('interrupted', frame.params.turnId); }
      else answer({});
    });
  }
  say(frame: unknown) { this.handlers.onFrame(frame); }
  notify(method: string, params: Row) { this.say({ method, params: { threadId: 'thread-1', ...params } }); }
  end(status: string, id = `turn-${this.turns}`, error: unknown = null) { this.notify('turn/completed', { turn: { id, items: [], status, error } }); }
}

/** Measured frames: codex-cli 0.180.0 while the model's server is gone, and the last one of 0.167.0, which gives up. */
const WAITING = { error: { message: 'Reconnecting... waiting for network', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: 'Connection failed: error sending request', misalignment: null }, willRetry: true };
const GIVEN_UP = { error: { message: 'Connection failed: error sending request', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } }, additionalDetails: null, misalignment: null }, willRetry: false };
const METADATA = { message: 'Model metadata for `qwen3.5:4b` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.' };
const numbered = (n: number) => ({ ...WAITING, error: { ...WAITING.error, message: `Reconnecting... ${n}/5` } });

const drivers: CodexDriver[] = [];
afterEach(() => { for (const driver of drivers.splice(0)) driver.kill(); });
async function session() {
  let server!: Server;
  const updates: Row[] = [], seen: unknown[] = [], problems: string[] = [];
  const driver = new CodexDriver({ cwd: '/owned', parentEnv: {} }, {
    onUpdate: (update) => { updates.push(update); if ((update._meta as Row)?.[META_PROVIDER_NOTICE]) seen.push((update._meta as Row)[META_PROVIDER_NOTICE]); },
    onTurnEnd: (outcome) => { seen.push(`turn ${outcome.stopReason}`); },
    onProtocolError: (problem) => { problems.push(problem); },
  }, (_options, handlers) => server = new Server(handlers));
  drivers.push(driver); driver.start(); await driver.ready;
  const turn = async () => { driver.prompt('go'); await tick(); };
  const error = (params: Row, turnId = `turn-${server.turns}`) => { server.notify('error', { ...params, turnId }); };
  return { driver, server, updates, seen, problems, turn, error };
}

describe("Codex's own errors and warnings", () => {
  it('waiting for network: one notice with its words, that it tries again, the thread and the turn', async () => {
    const s = await session(); await s.turn();
    for (let i = 0; i < 16; i += 1) s.error(WAITING);
    const notices = s.updates.filter((update) => update._meta?.[META_PROVIDER_NOTICE]);
    expect(notices).toEqual([{
      sessionUpdate: 'notice', notice: { level: 'warning', message: 'Reconnecting... waiting for network' },
      _meta: { [META_PROVIDER_NOTICE]: { type: 'error', message: 'Reconnecting... waiting for network', details: 'Connection failed: error sending request', reason: 'responseStreamDisconnected', willRetry: true, threadId: 'thread-1', turnId: 'turn-1' } },
    }]);
    expect(s.updates.some((update) => String(update._meta?.[META_UNMAPPED_FRAME]?.reason).includes('error'))).toBe(false);
  });

  it('after 0.167.0 gave up: every step once, then level error, then the end of the turn', async () => {
    const s = await session(); await s.turn();
    for (const n of [1, 2, 3, 4, 5]) s.error(numbered(n));
    s.error(GIVEN_UP); s.server.end('failed', 'turn-1', GIVEN_UP.error);
    expect(s.seen.map((one) => (typeof one === 'string' ? one : (one as Row).message))).toEqual([...[1, 2, 3, 4, 5].map((n) => `Reconnecting... ${n}/5`), GIVEN_UP.error.message, 'turn null']);
    expect(s.seen.at(-2)).toEqual({ type: 'error', message: GIVEN_UP.error.message, reason: 'httpConnectionFailed', willRetry: false, threadId: 'thread-1', turnId: 'turn-1' });
    expect(s.updates.filter((update) => update.notice?.level === 'error')).toHaveLength(1);
  });

  it('the same words again after the turn went on, or in the next turn, are news', async () => {
    const s = await session(); await s.turn();
    s.error(WAITING); s.error(WAITING);
    s.server.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'm', delta: 'x' });
    s.error(WAITING); s.error(WAITING);
    s.server.end('completed'); await s.turn(); s.error(WAITING);
    expect(s.seen.map((one) => (typeof one === 'string' ? one : (one as Row).turnId))).toEqual(['turn-1', 'turn-1', 'turn end_turn', 'turn-2']);
  });

  it('fifty retries in a turn at the most, but giving up is always told', async () => {
    const s = await session(); await s.turn();
    for (let n = 0; n < 500; n += 1) s.error(numbered(n));
    expect(s.seen).toHaveLength(50);
    for (let n = 0; n < 3; n += 1) s.error(GIVEN_UP);
    expect(s.seen.slice(50).map((one) => (one as Row).willRetry)).toEqual([false, false, false]);
    s.server.end('failed'); await s.turn(); s.error(WAITING);
    expect(s.seen).toHaveLength(55);
  });

  it('a warning: once in a session, with no turn and no word about trying again', async () => {
    const s = await session();
    for (let n = 0; n < 3; n += 1) { await s.turn(); s.server.notify('warning', METADATA); s.server.end('completed'); }
    s.server.say({ method: 'warning', params: { message: 'for nobody in particular', threadId: null } });
    expect(s.seen.filter((one) => typeof one !== 'string')).toEqual([{ type: 'warning', message: METADATA.message, threadId: 'thread-1' }, { type: 'warning', message: 'for nobody in particular' }]);
    expect(s.updates.filter((update) => update._meta?.[META_PROVIDER_NOTICE]).map((update) => update.notice)).toEqual([{ level: 'warning', message: METADATA.message }, { level: 'warning', message: 'for nobody in particular' }]);
    for (let n = 0; n < 500; n += 1) s.server.notify('warning', { message: `warning ${n}` });
    expect(s.seen.filter((one) => typeof one !== 'string')).toHaveLength(50);
  });

  it('between two turns: no turn is named, not even the one Codex still names', async () => {
    const s = await session(); await s.turn(); s.server.end('completed');
    s.error(GIVEN_UP, 'turn-1'); s.server.notify('error', WAITING);
    s.error(GIVEN_UP, 'turn-never-seen');
    await s.turn(); s.error(GIVEN_UP, 'turn-1');
    const told = s.seen.filter((one) => typeof one !== 'string') as Row[];
    expect(told).toHaveLength(4);
    expect(told.every((one) => !Object.hasOwn(one, 'turnId'))).toBe(true);
  });

  it('only what Codex gave: a missing or odd field is left out, and the message is always there to read', async () => {
    const s = await session(); await s.turn();
    for (const params of [{}, { error: null }, { error: 'x', willRetry: 'yes' }, { error: { message: 7, codexErrorInfo: [], additionalDetails: {} } }, { error: { message: 'only this', codexErrorInfo: 'not a code!' }, willRetry: false }]) s.error(params, '../odd');
    s.server.notify('warning', {});
    expect(s.seen).toEqual([{ type: 'error', threadId: 'thread-1' }, { type: 'error', message: 'only this', willRetry: false, threadId: 'thread-1' }, { type: 'warning', threadId: 'thread-1' }]);
    const words = s.updates.filter((update) => update._meta?.[META_PROVIDER_NOTICE]).map((update) => update.notice.message);
    expect(words).toEqual(['Codex reported an error without a message.', 'only this', 'Codex reported a warning without a message.']);
  });

  it('another thread is not this session: nothing of its text', async () => {
    const s = await session(); await s.turn();
    s.server.say({ method: 'error', params: { ...GIVEN_UP, error: { ...GIVEN_UP.error, message: 'OTHER' }, threadId: 'thread-9', turnId: 'turn-9' } });
    expect(s.seen).toEqual([]);
    expect(JSON.stringify(s.updates)).not.toContain('OTHER');
  });

  it('over ACP: giving up is sent before the answer to the prompt, both without the secret of the text', async () => {
    const sent: Row[] = []; let server!: Server;
    const peer = new JsonRpcPeer({ send: (frame) => { sent.push(frame as Row); } });
    new AcpAgent(peer, { newSessionId: () => 'one', driverFactory: (_options, events) => {
      const driver = new CodexDriver({ cwd: '/owned', parentEnv: {} }, events, (_config, handlers) => server = new Server(handlers)); drivers.push(driver); return driver;
    } });
    await peer.receive({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: process.cwd(), mcpServers: [] } });
    const answered = peer.receive({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'one', prompt: [{ type: 'text', text: 'go' }] } });
    await tick(); await tick();
    const error = { ...GIVEN_UP.error, message: 'no answer from HTTPS://USER:PASS@host.example/v1?key=SECRET' };
    // In one read, as Codex sends them.
    server.notify('error', { ...GIVEN_UP, error, turnId: 'turn-1' }); server.end('failed', 'turn-1', error);
    await answered;
    const notice = sent.findIndex((frame) => frame.params?.update?._meta?.[META_PROVIDER_NOTICE]?.willRetry === false), answer = sent.findIndex((frame) => frame.id === 2);
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(answer);
    const words = 'no answer from HTTPS://[redacted]@host.example/v1?[redacted]';
    expect(sent[notice]!.params.update.notice.message).toBe(words);
    expect(sent[answer]!.error.data[META_TURN_FAILURE]).toMatchObject({ reason: 'httpConnectionFailed', kind: 'other', providerMessage: words });
    expect(JSON.stringify(sent)).not.toMatch(/PASS|SECRET/);
  });

  it('an error in a frame that is passed on unmapped is cleaned as well', async () => {
    const s = await session(); await s.turn();
    s.server.notify('turn/completed', { turn: { id: 'turn-9', status: 'failed', error: { message: 'jane.doe@example.com', additionalDetails: 'Bearer abcdefgh1234' } } });
    const frame = s.updates.at(-1)!._meta[META_UNMAPPED_FRAME].frame;
    expect(frame.params.turn).toEqual({ id: 'turn-9', status: 'failed', error: { message: '[redacted]', additionalDetails: 'Bearer [redacted]' } });
  });

  it('a refused turn is reported with its words, and without the secret in them', async () => {
    const s = await session(); s.server.refusal = { code: -32600, message: 'no key: sk-Ab12Cd34Ef56Gh78' };
    await s.turn();
    expect(s.problems).toEqual(['Codex turn/start failed (RPC code -32600: no key: [redacted])']);
  });

  it.each(['prompt', '/compact'])('stop while Codex waits for the network (%s): the turn ends, and the next one works', async (what) => {
    const s = await session();
    s.driver.prompt(what === 'prompt' ? 'go' : what); await tick();
    if (what === '/compact') { s.server.turns = 1; s.server.notify('turn/started', { turn: { id: 'turn-1' } }); }
    s.error(WAITING);
    await s.driver.cancel();
    expect(s.server.sent.filter((frame) => frame.method === 'turn/interrupt').map((frame) => frame.params)).toEqual([{ threadId: 'thread-1', turnId: 'turn-1' }]);
    expect(s.seen.at(-1)).toBe('turn cancelled');
    await s.turn(); s.server.end('completed');
    expect(s.seen.at(-1)).toBe('turn end_turn');
    expect(s.server.closes).toBe(0);
  });
});
