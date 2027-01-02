import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeDriver, type ClaudeDriverOptions, type TurnOutcome } from '../src/claude/driver.js';
import { pluginGuard, PluginGuardError } from '../src/claude/plugin-guard.js';
import { launchProvider, prepareProcessTree } from '../src/process-tree.js';
import { encodeLine } from '../src/ndjson.js';
import type { PermissionOutcome, PermissionRequest } from '../src/acp/agent.js';

/**
 * Permission prompts over the control stream. Each case starts the real driver; the CLI is played here, frame by frame,
 * in the order the real one uses (claude-approval-native.test.ts pins that order against the real CLI).
 */
vi.mock('../src/process-tree.js', async () => ({ ...await vi.importActual<typeof import('../src/process-tree.js')>('../src/process-tree.js'), launchProvider: vi.fn() }));
vi.mock('../src/private-directory.js', () => ({ restrictToCurrentUser: () => {} }));

type Row = Record<string, any>;
const YES: PermissionOutcome = { outcome: 'selected', optionId: 'allow_once' };
const NO: PermissionOutcome = { outcome: 'selected', optionId: 'reject_once', reason: 'Not this one.' };
const drivers: ClaudeDriver[] = [];
beforeAll(async () => { await prepareProcessTree(); }, 60_000);
afterEach(() => { for (const driver of drivers.splice(0)) driver.kill(); vi.useRealTimers(); vi.mocked(launchProvider).mockReset(); });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

interface Setup {
  prompts?: Partial<NonNullable<ClaudeDriverOptions['permissionPrompts']>> | null;
  options?: Partial<ClaudeDriverOptions>;
  /** How the CLI answers a rule request; default success. 'silent' gives no answer. */
  rule?: (settings: Row, n: number) => 'success' | 'error' | 'silent';
  /** Plugins in the first system/init beside the CLI's own; null sends no init. */
  plugins?: Row[] | null;
  /** Runs in the tick of start(). */
  began?: (driver: ClaudeDriver) => void;
  ask?: ((request: PermissionRequest) => Promise<PermissionOutcome>) | null;
  /** The rules the CLI lists, given the launch policy's own one; default that one as a policy's. 'silent' and 'error' as above. */
  listed?: (rule: Row, n: number) => unknown[] | 'silent' | 'error';
  managedOnly?: boolean;
  /** What the CLI answers about its effective settings; default those this driver set. */
  sandbox?: (n: number) => unknown;
  /** Runs inside each problem report. */
  problem?: () => void;
  /** Runs before start(). */
  before?: (driver: ClaudeDriver) => void;
  /** Each request for the effective settings. */
  asked?: (id: string) => void;
  stderr?: (text: string) => void;
  turnEnd?: () => void;
  /** Runs inside each update. */
  update?: () => void;
  /** Collects what the host is told, in order. */
  /** The process ends after the call that stops it, as a real one does. */
  closesLater?: boolean;
  order?: string[];
  version?: string;
}

async function session(setup: Setup = {}) {
  class Child extends EventEmitter {
    stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); exitCode: number | null = null; sent: Row[] = [];
    constructor() {
      super();
      let rest = '';
      this.stdin.on('data', chunk => { const lines = (rest + chunk).split('\n'); rest = lines.pop()!; for (const line of lines) if (line) { const frame = JSON.parse(line); this.sent.push(frame); received(frame); } });
    }
    close() { if (this.exitCode !== null) return; this.exitCode = 1; this.emit('close', 1, null); }
  }
  const tools = setup.prompts?.tools ?? ['Bash', 'Write', 'Skill', 'PowerShell', 'Monitor', 'Workflow', 'Edit'];
  let rules = 0, lists = 0, dialogs = 0;
  const reply = (id: string, body: Row, subtype = 'success') => child.stdout.write(encodeLine({ type: 'control_response', response: { subtype, request_id: id, ...body } }));
  const received = (frame: Row) => {
    if (frame.type !== 'control_request') return;
    if (frame.request.subtype === 'initialize') reply(frame.request_id, { response: { models: [{ value: 'fixture', displayName: 'Fixture' }], claude_code_version: setup.version ?? '2.1.354' } });
    if (frame.request.subtype === 'apply_flag_settings') {
      const how = setup.rule?.(frame.request.settings, ++rules) ?? 'success';
      if (how !== 'silent') reply(frame.request_id, how === 'error' ? { error: 'refused' } : {}, how);
    }
    if (frame.request.subtype === 'get_settings') {
      setup.asked?.(frame.request_id);
      const how = setup.sandbox === undefined ? { effective: { disableSkillShellExecution: true, sandbox: { autoAllowBashIfSandboxed: false } } } : setup.sandbox(++dialogs);
      if (how === 'error') reply(frame.request_id, { error: 'refused' }, 'error');
      else if (how !== 'silent') reply(frame.request_id, { response: how });
    }
    if (frame.request.subtype === 'list_permission_rules') {
      const args = vi.mocked(launchProvider).mock.calls.at(-1)![1] as string[];
      const own = { behavior: 'deny', source: 'policySettings', rule: JSON.parse(args[args.indexOf('--managed-settings') + 1]!).permissions.deny[0], editability: 'readonly' };
      const how = setup.listed?.(own, ++lists) ?? [own];
      if (how === 'error') reply(frame.request_id, { error: 'refused' }, 'error');
      else if (how !== 'silent') reply(frame.request_id, { response: { state: { rules: how, workspaceDirectories: [], originalCwd: '/', managedOnly: setup.managedOnly ?? false } } });
    }
  };
  const child = new Child();
  const stop = vi.fn(async () => { if (setup.closesLater) await null; child.close(); return { graceful: false, treeVerified: true, treeEmpty: true, treeSurvivors: 0, mayHaveUntrackedSurvivors: true, untrackedClasses: [] }; });
  vi.mocked(launchProvider).mockReturnValue({ child, started: Promise.resolve({ providerPid: 1, supervisorPid: 2, containment: { kind: 'process-group' } }), stop, kill: () => child.close() } as never);
  const asks: Array<{ request: PermissionRequest; answer: (outcome: PermissionOutcome) => void }> = [];
  const details: unknown[] = [];
  const errors: string[] = [], outcomes: TurnOutcome[] = [], updates: Row[] = [];
  const driver = new ClaudeDriver({
    cwd: process.cwd(), permissionMode: 'bypassPermissions',
    ...(setup.prompts === null ? {} : { permissionPrompts: { tools, ...setup.prompts } }),
    ...setup.options,
  } as ClaudeDriverOptions, {
    onExit: () => { setup.order?.push('exit'); }, onStderr: text => { setup.stderr?.(text); }, onProtocolError: (reason, detail) => { setup.order?.push('problem'); errors.push(reason); if (detail !== undefined) details.push(detail); setup.problem?.(); }, onTurnEnd: outcome => { setup.order?.push(`turn ${String(outcome.pluginGuard?.noToolRan)}`); outcomes.push(outcome); setup.turnEnd?.(); }, onUpdate: update => { updates.push(update as never); setup.update?.(); },
    ...(setup.ask === null ? {} : { onRequestPermission: setup.ask ?? (request => new Promise<PermissionOutcome>(answer => { asks.push({ request, answer }); })) }),
  });
  drivers.push(driver);
  setup.before?.(driver);
  driver.start();
  setup.began?.(driver);
  const [, args, launch] = vi.mocked(launchProvider).mock.calls.at(-1)! as unknown as [string, string[], { env: Record<string, string> }];
  const flag = args[args.indexOf('--settings') + 1]!;
  const settings = JSON.parse(flag.startsWith('{') ? flag : readFileSync(flag, 'utf8')) as Row;
  await flush();
  const hooks = () => child.sent[0]!.request.hooks as Row | undefined;
  let requests = 0;
  const say = (frame: Row) => { child.stdout.write(encodeLine(frame)); };
  const init = (plugins: Row[] = [], guard = true) => say({ type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000000', claude_code_version: setup.version ?? '2.1.354', tools: [], mcp_servers: [], plugins: [...(guard ? [GUARD] : []), { name: 'cc-plugin-diff', path: 'builtin', source: 'cc-plugin-diff@builtin' }, ...plugins] });
  if (setup.plugins !== null) { init(setup.plugins); await flush(); }
  const cli = {
    say, init,
    hookStarted: (id: string, tool = 'Bash') => say({ type: 'system', subtype: 'hook_started', hook_id: id, hook_name: `PreToolUse:${tool}`, hook_event: 'PreToolUse', session_id: 's' }),
    hookEnded: (id: string, output: unknown = {}, tool = 'Bash') => say({ type: 'system', subtype: 'hook_response', hook_id: id, hook_name: `PreToolUse:${tool}`, hook_event: 'PreToolUse', stdout: typeof output === 'string' ? output : JSON.stringify(output), output: '', stderr: '', exit_code: 0, outcome: 'success', session_id: 's' }),
    callback: (id: unknown, input: unknown, more: { tool?: string; mode?: unknown; callback?: string } = {}) => {
      const request_id = `cb-${++requests}`;
      const mode = 'mode' in more ? more.mode : 'bypassPermissions';
      say({ type: 'control_request', request_id, request: { subtype: 'hook_callback', callback_id: more.callback ?? hooks()?.PreToolUse?.[0]?.hookCallbackIds?.[0] ?? 'none',
        input: { hook_event_name: 'PreToolUse', tool_name: more.tool ?? 'Bash', tool_input: input, tool_use_id: id, ...(mode === undefined ? {} : { permission_mode: mode }) }, tool_use_id: id } });
      return request_id;
    },
    permission: (id: unknown, input: unknown, tool = 'Bash') => {
      const request_id = `can-${++requests}`;
      say({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: id } });
      return request_id;
    },
  };
  const answers = (id: string) => child.sent.filter(f => f.type === 'control_response' && f.response.request_id === id).map(f => f.response as Row);
  const hookAnswer = (id: string) => answers(id)[0]?.response?.hookSpecificOutput as Row | undefined;
  const hostAnswer = (id: string) => answers(id)[0]?.response as Row | undefined;
  const ruleRequests = () => child.sent.filter(f => f.request?.subtype === 'apply_flag_settings').map(f => f.request.settings as Row);
  const users = () => child.sent.filter(f => f.type === 'user').length;
  return { reply, details: details as Row[], tools, driver, child, cli, asks, errors, outcomes, updates, stop, args, env: launch.env, settings, hooks, answers, hookAnswer, hostAnswer, ruleRequests, users };
}
const rewrite = (input: Row, more: Row = {}) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: input, ...more } });
const cmd = (command: string) => ({ command });
/** The entry of system/init that shows the CLI's own guard. */
const GUARD = { name: 'cc-plugin-sec-default', path: 'builtin', source: 'cc-plugin-sec-default@builtin' };
/** The settings of the two values of shellLines, complete. */
const BLOCK = (tools: readonly string[]) => ({ disableSkillShellExecution: true, permissions: { ask: tools }, sandbox: { autoAllowBashIfSandboxed: false } });
const RUN = { disableSkillShellExecution: null, permissions: null, sandbox: { autoAllowBashIfSandboxed: false } };

describe('what the launch and the initialization carry', () => {
  it('one PreToolUse callback for the named tools that blocks the call when it fails', async () => {
    const s = await session({ prompts: { tools: ['Bash', 'WebFetch'] } });
    expect(s.hooks()).toEqual({ PreToolUse: [{ matcher: 'Bash|WebFetch', hookCallbackIds: [expect.any(String)], timeout: 86_405, onFailure: 'block' }] });
  });
  it('the launch names the control stream for permission requests and reports hooks', async () => {
    const s = await session();
    expect(s.args[s.args.indexOf('--permission-prompt-tool') + 1]).toBe('stdio');
    expect(s.args).toContain('--include-hook-events');
  });
  it('the launch settings state no hook, no rule and no hook switch, and the environment has no variable about approvals', async () => {
    const s = await session();
    expect(s.settings).toEqual({ env: { CLAUDE_CODE_SIMPLE: '0' }, disableRemoteControl: true });
    expect(Object.keys(s.env).filter(key => /approv/i.test(key))).toEqual([]);
  });
  it('a settings file for another option carries only that option, and goes away with the session', async () => {
    const s = await session({ options: { disabledMcpServers: ['tynn'] } });
    expect(s.settings).toEqual({ env: { CLAUDE_CODE_SIMPLE: '0' }, deniedMcpServers: [{ serverName: 'tynn' }], disableRemoteControl: true });
    const file = s.args[s.args.indexOf('--settings') + 1]!;
    expect(existsSync(file)).toBe(true);
    s.child.close();
    expect(existsSync(file)).toBe(false);
  });
  it('the tools only a prompting host gets stay out of the list unless they are named', async () => {
    const denied = (args: string[]) => { const at = args.indexOf('--disallowed-tools'); if (at < 0) return []; const end = args.findIndex((a, i) => i > at && a.startsWith('--')); return args.slice(at + 1, end < 0 ? undefined : end); };
    expect(denied((await session()).args)).toEqual(['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']);
    expect(denied((await session({ options: { disallowedTools: ['WebFetch'] } })).args)).toEqual(['WebFetch', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']);
    expect(denied((await session({ prompts: { tools: ['Bash', 'ExitPlanMode'] } })).args)).toEqual(['AskUserQuestion', 'EnterPlanMode']);
  });
  // The complete launch arguments and frames, word for word.
  const head = ['--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'manual'];
  const tail = ['--settings', '{"disableRemoteControl":true}'];
  it.each([
    ['defaults', {}, []],
    ['no native tools', { nativeTools: 'none' }, ['--tools', '', '--strict-mcp-config', '--setting-sources', '', '--restricted', '--mcp-config', expect.stringMatching(/mcp[.]json$/)]],
    ['only reading tools and no settings files', { allowedTools: ['Read', 'Grep', 'Glob'], settingSources: [] }, ['--setting-sources', '', '--allowed-tools', 'Read', 'Grep', 'Glob']],
  ] as Array<[string, Partial<ClaudeDriverOptions>, unknown[]]>)('without permissionPrompts nothing is added: %s', async (_name, options, own) => {
    const s = await session({ prompts: null, options: { permissionMode: 'manual', ...options }, ...(options.nativeTools === 'none' ? { version: '2.1.311' } : {}) });
    s.driver.prompt('go');
    await flush();
    expect(s.args).toEqual([...head, ...own, ...tail]);
    expect(s.child.sent.map(f => f.request ?? f.type)).toEqual([{ subtype: 'initialize' }, 'user']);
  });
  it('CONTROL: a launch without permissionPrompts carries none of it', async () => {
    const s = await session({ prompts: null });
    expect(s.hooks()).toBeUndefined();
    expect(s.args).not.toContain('--permission-prompt-tool');
    expect(s.args).not.toContain('--include-hook-events');
    expect(s.args).not.toContain('--disallowed-tools');
    expect(s.ruleRequests()).toEqual([]);
  });
});

describe('the approval settings are confirmed before the first prompt', () => {
  it('are requested after initialize, and the prompt follows', async () => {
    const s = await session({ prompts: { tools: ['Bash'] } });
    s.driver.prompt('go');
    await flush();
    expect(s.ruleRequests()).toEqual([BLOCK(['Bash'])]);
    const kinds = s.child.sent.map(f => f.request?.subtype ?? f.type);
    expect(kinds).toEqual(['initialize', 'list_permission_rules', 'apply_flag_settings', 'get_settings', 'list_permission_rules', 'get_settings', 'list_permission_rules', 'get_settings', 'user']);
  });
  it.each(['block', 'run'] as const)("'%s': a refusal by the CLI refuses the session", async shellLines => {
    const s = await session({ prompts: { shellLines }, rule: () => 'error' });
    expect(s.stop).toHaveBeenCalled();
    expect(s.errors.join(' ')).toMatch(/permission prompts refused/);
    expect(() => s.driver.prompt('go')).toThrow(/permission prompts/);
    expect(s.users()).toBe(0);
  });
  it.each(['block', 'run'] as const)("'%s': no answer holds the prompt and refuses the session", async shellLines => {
    vi.useFakeTimers();
    const s = await session({ prompts: { shellLines }, rule: () => 'silent' });
    s.driver.prompt('go');
    expect(s.users()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.users()).toBe(0);
    expect(s.stop).toHaveBeenCalled();
    expect(s.outcomes[0]).toMatchObject({ isError: true, stopReason: 'refusal' });
  });
  it("'run' carries no rule and leaves shell lines on", async () => {
    const s = await session({ prompts: { shellLines: 'run' } });
    s.driver.prompt('go');
    expect(s.hooks()).toBeDefined();
    expect(s.ruleRequests()).toEqual([RUN]);
    expect(s.driver.shellLines).toBe('run');
    expect(s.users()).toBe(1);
  });
  it('another shellLines value is refused at construction', () => {
    expect(() => new ClaudeDriver({ cwd: process.cwd(), permissionPrompts: { tools: ['Bash'], shellLines: 'allow' as never } })).toThrow(/'run' or 'block'/);
  });
});

describe('plugins of the session', () => {
  let base: string;
  const folder = (...path: string[]) => { const at = join(base, ...path); mkdirSync(at, { recursive: true }); return realpathSync.native(at); };
  beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'prism-plugins-')); });
  afterEach(() => { rmSync(base, { recursive: true, force: true }); });
  /** The launch policy without its own rule, which is checked here. */
  const policy = (args: string[]) => {
    const { permissions, ...rest } = JSON.parse(args[args.indexOf('--managed-settings') + 1]!) as Row;
    expect(permissions).toEqual({ deny: [expect.stringMatching(/^PrismPolicy_[0-9a-f]{32}$/)] });
    return rest;
  };
  const inBase = (more: Partial<ClaudeDriverOptions> = {}): Partial<ClaudeDriverOptions> => ({ cwd: folder('ws'), configDir: folder('config'), ...more });
  const entry = (name: string, path: string, source: string) => ({ name, path, source });

  const SANDBOX = { sandbox: { autoAllowBashIfSandboxed: false } }, RUNS = { ...SANDBOX, strictKnownMarketplaces: [] }, NONE = { ...RUNS, disableSkillShellExecution: true };
  it('every launch carries a host policy that permits no marketplace unless the host names some', async () => {
    for (const plugins of [undefined, {}, { marketplaces: [] }]) expect(policy((await session({ prompts: plugins === undefined ? {} : { plugins } })).args)).toEqual(NONE);
    expect((await session({ prompts: null })).args).not.toContain('--managed-settings');
  });
  it('passes the marketplaces of the host by real path and reports those it leaves out', async () => {
    const options = inBase(), market = folder('markets', 'one'), own = folder('ws', 'market');
    symlinkSync(own, join(base, 'markets', 'link'), 'junction');
    const github = { source: 'github', repo: 'owner/name' };
    const s = await session({ options, prompts: { plugins: { marketplaces: [
      { name: 'one', source: { source: 'directory', path: join(market, '..', 'one') } }, { name: 'gh', source: github },
      { name: 'inside', source: { source: 'directory', path: own } }, { name: 'link', source: { source: 'directory', path: join(base, 'markets', 'link') } },
      { name: 'parent', source: { source: 'directory', path: base } }, { name: 'gone', source: { source: 'directory', path: join(base, 'none') } },
      { name: 'relative', source: { source: 'directory', path: 'markets/one' } }, { name: 'skills', source: { source: 'skills-dir' } }, { name: 'any', source: { source: 'pathPattern', pathPattern: '.*' } },
    ] } } });
    expect(policy(s.args)).toEqual({ ...NONE, strictKnownMarketplaces: [{ source: 'directory', path: market }, github] });
    expect(s.driver.droppedMarketplaces).toEqual([
      { name: 'inside', reason: 'in_workspace' }, { name: 'link', reason: 'in_workspace' }, { name: 'parent', reason: 'in_workspace' },
      { name: 'gone', reason: 'not_resolved' }, { name: 'relative', reason: 'not_resolved' }, { name: 'skills', reason: 'unsupported_source' }, { name: 'any', reason: 'unsupported_source' },
    ]);
  });
  const disabled = ['p@mk', 'q@other'];
  it('plugins the host names are switched off by the launch policy, and end the session when loaded all the same', async () => {
    const options = inBase(), plugins = { disabled, allowed: [{ path: folder('p'), source: 'p@mk' }] };
    const s = await session({ options, prompts: { plugins }, plugins: null });
    expect([policy(s.args), s.settings]).toEqual([NONE, { env: { CLAUDE_CODE_SIMPLE: '0' }, disableRemoteControl: true, enabledPlugins: { 'p@mk': false, 'q@other': false } }]);
    expect((await session({ options: { ...options, disabledMcpServers: ['tynn'] }, prompts: { plugins } })).settings).toEqual({ env: { CLAUDE_CODE_SIMPLE: '0' }, disableRemoteControl: true, deniedMcpServers: [{ serverName: 'tynn' }], enabledPlugins: { 'p@mk': false, 'q@other': false } });
    s.cli.init([entry('p', folder('p'), 'p@mk')]);
    await flush();
    expect(s.details[0]?.pluginGuard).toEqual({ code: 'plugin_not_allowed', plugin: entry('p', folder('p'), 'p@mk') });
    for (const wrong of ['p@mk', ['p'], ['p@mk@x'], [1], [''], ['a b@c']]) expect(() => new ClaudeDriver({ cwd: process.cwd(), permissionPrompts: { tools: ['Bash'], plugins: { disabled: wrong as never } } })).toThrow(/disabled/);
  });
  it('every start has a policy rule of its own', async () => {
    const rule = async () => { const { args } = await session(); return JSON.parse(args[args.indexOf('--managed-settings') + 1]!).permissions.deny[0] as string; };
    expect(await rule()).not.toBe(await rule());
  });
  const missing = { code: 'plugin_guard_not_effective', reason: 'our_policy_not_in_force', unprotected: ['marketplace_list', 'dev_mods_block'] };
  const lists: Record<string, NonNullable<Setup['listed']>> = {
    'no rule': () => [], 'the rule of a project': r => [{ ...r, source: 'projectSettings' }], 'the rule as a flag setting': r => [{ ...r, source: 'flagSettings' }],
    'the rule as an allow rule': r => [{ ...r, behavior: 'allow' }], 'the rule as not in effect': r => [{ ...r, notInEffect: true }], 'a longer rule': r => [{ ...r, rule: r.rule + 'x' }],
    'another policy rule': r => [{ ...r, rule: 'PrismPolicy_00000000000000000000000000000000' }], 'no objects': r => [r.rule, null, 1], 'no list': () => 'x' as never, 'an error': () => 'error',
  };
  const displaced = { code: 'plugin_guard_not_effective', reason: 'policy_displaced' };
  it.each(Object.entries(lists))('a CLI that lists %s at the start: no prompt goes out and the session ends', async (_name, listed) => {
    const s = await session({ listed, plugins: null, began: driver => { driver.prompt('go'); } });
    expect([s.users(), s.details, s.stop.mock.calls.length]).toEqual([0, [{ recoverable: false, pluginGuard: missing }], 1]);
    expect(s.outcomes).toMatchObject([{ isError: true, stopReason: 'refusal', pluginGuard: { ...missing, noToolRan: true } }]);
    expect(() => s.driver.prompt('more')).toThrow(expect.objectContaining({ name: 'PluginGuardError', code: missing.code, problem: missing, noToolRan: true }));
    expect(s.users()).toBe(0);
  });
  it.each(Object.entries(lists))('a CLI that lists %s after a yes: the yes is not passed on and the session ends', async (_name, listed) => {
    for (const shellLines of ['block', 'run'] as const) {
      const s = await session({ prompts: { shellLines }, listed: (rule, n) => (n <= 2 ? [rule] : listed(rule, n)) });
      s.driver.prompt('go');
      const question = s.cli.callback('t1', cmd('x'));
      await flush();
      s.asks[0]!.answer(YES);
      await flush();
      expect(s.answers(question).map(a => a.response.hookSpecificOutput.permissionDecision)).toEqual(['deny']);
      expect(s.details).toEqual([{ recoverable: false, pluginGuard: displaced }]);
      expect(s.outcomes[0]!.pluginGuard).toEqual(displaced);
      expect(s.stop).toHaveBeenCalled();
    }
  });
  it('the list is asked for after each yes and before it is passed on, and not after a no', async () => {
    const s = await session();
    s.driver.prompt('go'); await flush();
    const asked = () => s.child.sent.filter(f => f.request?.subtype === 'list_permission_rules').length;
    expect(asked()).toBe(3);
    for (const [i, answer] of [YES, NO, YES].entries()) { s.cli.callback(`t${i}`, cmd('x')); await flush(); s.asks[i]!.answer(answer); await flush(); }
    const order = s.child.sent.flatMap(f => (f.request?.subtype === 'list_permission_rules' ? ['list'] : f.response?.response?.hookSpecificOutput ? [f.response.response.hookSpecificOutput.permissionDecision] : []));
    expect(order).toEqual(['list', 'list', 'list', 'list', 'ask', 'deny', 'list', 'ask']);
  });
  it('without an answer about the list no prompt and no yes goes out, and the session ends after ten seconds', async () => {
    vi.useFakeTimers();
    const start = await session({ listed: () => 'silent', plugins: null, began: driver => { driver.prompt('go'); } });
    await vi.advanceTimersByTimeAsync(9_900);
    expect([start.users(), start.errors]).toEqual([0, []]);
    await vi.advanceTimersByTimeAsync(200);
    expect([start.users(), start.details]).toEqual([0, [{ recoverable: false, pluginGuard: missing }]]);
    const s = await session({ listed: (rule, n) => (n <= 2 ? [rule] : 'silent') });
    s.driver.prompt('go');
    const question = s.cli.callback('t1', cmd('x'));
    await flush(); s.asks[0]!.answer(YES); await flush();
    expect(s.answers(question)).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(s.answers(question).map(a => a.response.hookSpecificOutput.permissionDecision)).toEqual(['deny']);
    expect(s.details).toEqual([{ recoverable: false, pluginGuard: displaced }]);
  });
  it('a call that is cancelled while the list is asked for stays denied', async () => {
    const s = await session({ listed: (rule, n) => (n <= 2 ? [rule] : 'silent') });
    s.driver.prompt('go');
    const question = s.cli.callback('t1', cmd('x'));
    await flush(); s.asks[0]!.answer(YES); await flush();
    void s.driver.cancel();
    const { request_id } = s.child.sent.filter(f => f.request?.subtype === 'list_permission_rules').at(-1)!;
    const args = JSON.parse(s.args[s.args.indexOf('--managed-settings') + 1]!);
    s.cli.say({ type: 'control_response', response: { subtype: 'success', request_id, response: { state: { rules: [{ behavior: 'deny', source: 'policySettings', rule: args.permissions.deny[0] }], managedOnly: false } } } });
    await flush();
    expect(s.answers(question).map(a => a.response.hookSpecificOutput.permissionDecision)).toEqual(['deny']);
  });
  it('a host may choose to go on without the policy: it is told once, and calls are asked about as before', async () => {
    const s = await session({ listed: () => [], prompts: { plugins: { continueWithoutPolicy: true } } });
    s.driver.prompt('go'); await flush();
    expect([s.users(), s.details]).toEqual([1, [{ recoverable: true, pluginGuard: missing }]]);
    for (const [i, answer] of [YES, NO].entries()) {
      const question = s.cli.callback(`t${i}`, cmd('x')); await flush(); s.asks[i]!.answer(answer); await flush();
      expect(s.hookAnswer(question)?.permissionDecision).toBe(['ask', 'deny'][i]);
    }
    expect([s.details.length, s.stop.mock.calls.length]).toEqual([1, 0]);
  });
  it('that choice covers neither a missing guard, nor a plugin that is not permitted, nor an unusable list, nor a later change', async () => {
    const plugins = { continueWithoutPolicy: true, marketplaces: [] };
    const guard = await session({ listed: () => [], prompts: { plugins }, plugins: null });
    guard.driver.prompt('go'); guard.cli.init([], false); await flush();
    expect(guard.outcomes[0]?.pluginGuard).toEqual({ code: 'plugin_guard_not_effective', reason: 'guard_absent', noToolRan: true });
    const plugin = await session({ listed: () => [], prompts: { plugins }, plugins: null });
    plugin.driver.prompt('go'); plugin.cli.init([entry('p', folder('p'), 'p@inline')]); await flush();
    expect(plugin.outcomes[0]?.pluginGuard).toEqual({ code: 'plugin_not_allowed', plugin: entry('p', folder('p'), 'p@inline'), noToolRan: true });
    for (const listed of [() => 'error', () => 'x' as never] as const) {
      const s = await session({ listed, prompts: { plugins }, plugins: null });
      expect([s.details, s.stop.mock.calls.length]).toEqual([[{ recoverable: false, pluginGuard: missing }], 1]);
    }
    const only = await session({ managedOnly: true, listed: () => [], prompts: { plugins }, plugins: null });
    expect(only.details).toEqual([{ recoverable: false, pluginGuard: missing }]);
    const later = await session({ listed: (rule, n) => (n <= 2 ? [rule] : []), prompts: { plugins } });
    later.driver.prompt('go');
    const question = later.cli.callback('t1', cmd('x')); await flush(); later.asks[0]!.answer(YES); await flush();
    expect([later.hookAnswer(question)?.permissionDecision, later.details]).toEqual(['deny', [{ recoverable: false, pluginGuard: displaced }]]);
  });
  it('a list that changes between prompts ends the session at the next system/init', async () => {
    for (const plugins of [{}, { continueWithoutPolicy: true }]) {
      const s = await session({ prompts: { plugins }, listed: (rule, n) => (n <= 2 ? [rule] : []) });
      s.driver.prompt('go'); s.cli.init(); await flush();
      expect(s.details).toEqual([{ recoverable: false, pluginGuard: displaced }]);
      expect(s.outcomes[0]?.pluginGuard).toEqual({ ...displaced, noToolRan: true });
    }
  });
  it('a host that is told the policy is missing can end the session or take the prompt back before it goes out', async () => {
    for (const act of ['cancel', 'stop', 'kill'] as const) {
      let driver!: ClaudeDriver; const seen: string[] = [];
      const s = await session({ listed: () => [], prompts: { plugins: { continueWithoutPolicy: true } }, plugins: null, began: d => { driver = d; d.prompt('/owned'); }, problem: () => { seen.push(act); void driver[act](); } });
      await flush();
      expect([seen[0], s.users()]).toEqual([act, 0]);
    }
  });
  it('without the policy no change of shellLines is accepted, whenever it is asked for', async () => {
    for (const launch of ['block', 'run'] as const) for (const to of ['block', 'run'] as const) {
      const early: unknown[] = [];
      const s = await session({ listed: () => [], prompts: { shellLines: launch, plugins: { continueWithoutPolicy: true } }, began: d => { d.setShellLines(to).then(() => early.push('changed'), cause => early.push(cause.code)); } });
      expect(early).toEqual(['shell_lines_unavailable']);
      await expect(s.driver.setShellLines(to)).rejects.toMatchObject({ code: 'shell_lines_unavailable' });
      expect([s.driver.shellLines, s.ruleRequests()]).toEqual([launch, [launch === 'block' ? BLOCK(s.tools) : RUN]]);
    }
  });
  it("what goes unprotected names the shell lines of skills with 'run'", async () => {
    for (const shellLines of ['block', 'run'] as const) {
      const s = await session({ listed: () => [], prompts: { shellLines, plugins: { continueWithoutPolicy: true } } });
      expect(s.details[0]!.pluginGuard.unprotected.includes('skill_shell_block')).toBe(shellLines === 'run');
    }
  });
  const open = { code: 'skill_shell_not_blocked' };
  const effective = (blocked: unknown, auto: unknown) => ({ effective: { disableSkillShellExecution: blocked, sandbox: { autoAllowBashIfSandboxed: auto } } });
  const GOOD = effective(true, false);
  const modes: Array<[string, unknown]> = [['no block', effective(false, false)], ['a block that is no yes', effective('true', false)], ['a block left out', effective(undefined, false)], ['sandboxed commands without a question', effective(true, true)],
    ['nothing about the sandbox', { effective: { disableSkillShellExecution: true } }], ['the block outside the effective settings', { disableSkillShellExecution: true, sources: [GOOD] }], ['no object', 'x'], ['nothing', undefined], ['an error', 'error']];
  it.each(modes)("'block' with a CLI that reports %s: no prompt goes out and the session ends", async (_name, answer) => {
    for (const continueWithoutPolicy of [false, true]) {
      const s = await session({ sandbox: () => answer, prompts: { plugins: { continueWithoutPolicy } }, plugins: null, began: d => { d.prompt('/owned'); } });
      expect([s.users(), s.details]).toEqual([0, [{ recoverable: false, pluginGuard: open }]]);
      expect(s.outcomes[0]?.pluginGuard).toEqual({ ...open, noToolRan: true });
    }
  });
  it.each(modes)("'block' with a CLI that reports %s later: the next yes is not passed on", async (_name, answer) => {
    let bad = false; const s = await session({ sandbox: () => (bad ? answer : GOOD) });
    s.driver.prompt('go'); await flush(); bad = true;
    const question = s.cli.callback('t1', cmd('x')); await flush(); s.asks[0]!.answer(YES); await flush();
    expect([s.hookAnswer(question)?.permissionDecision, s.details]).toEqual(['deny', [{ recoverable: false, pluginGuard: open }]]);
  });
  it.each(modes)("'block' with a CLI that reports %s before a later prompt: that prompt does not go out", async (_name, answer) => {
    let bad = false; const s = await session({ sandbox: () => (bad ? answer : GOOD) });
    s.driver.prompt('one'); await flush(); expect(s.users()).toBe(1); bad = true;
    s.cli.say({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '' }); await flush();
    s.driver.prompt('/owned'); await flush();
    expect([s.users(), s.details, s.outcomes.at(-1)?.pluginGuard]).toEqual([1, [{ recoverable: false, pluginGuard: open }], { ...open, noToolRan: true }]);
  });
  it('every prompt waits for a check that was asked for after it; a cancelled one does not go out', async () => {
    const waiting: Array<() => void> = []; let slow = false;
    const s = await session({ sandbox: () => (slow ? 'silent' : GOOD), asked: id => { if (slow) waiting.push(() => s.reply(id, { response: GOOD })); } });
    slow = true;
    s.driver.prompt('one'); await flush(); s.driver.prompt('two'); await flush();
    expect([s.users(), waiting.length]).toEqual([0, 1]);
    waiting[0]!(); await flush(); expect([s.users(), waiting.length]).toEqual([1, 2]);
    waiting[1]!(); await flush(); expect(s.users()).toBe(2);
    s.driver.prompt('three'); await flush(); void s.driver.cancel(); waiting[2]!(); await flush();
    expect(s.users()).toBe(2);
    s.driver.prompt('four'); s.driver.endInput(); await flush(); expect(s.child.stdin.writableEnded).toBe(false);
    waiting[3]!(); await flush(); expect([s.users(), s.child.stdin.writableEnded]).toEqual([3, true]);
  });
  it('nothing of the effective settings but the two values is kept, shown or reported', async () => {
    const CANARY = 'canary-7f3a-value'; const full = { ...GOOD, effective: { ...GOOD.effective, env: { TOKEN: CANARY } }, sources: [{ source: 'userSettings', settings: { env: { TOKEN: CANARY } } }] };
    const line = (id: string, body: unknown) => JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id, response: body } });
    const raw: Record<string, (id: string) => string> = {
      'a good answer': id => line(id, full) + '\n', 'a refusing answer': id => line(id, { ...full, effective: { env: { TOKEN: CANARY } } }) + '\n',
      'an answer that is cut': id => line(id, full).slice(0, -5) + '\n', 'an answer that is no JSON': () => `${CANARY} {\n`, 'an answer without a type': id => JSON.stringify({ response: { request_id: id, response: full } }) + '\n',
      'an answer without an id': () => JSON.stringify({ type: 'control_response', response: { subtype: 'success', response: full } }) + '\n', 'an answer with another id': () => line('else', full) + '\n',
      'an error that repeats them': id => JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: id, error: CANARY } }) + '\n', 'a bare value': () => JSON.stringify([CANARY]) + '\n',
    };
    const written: string[] = [], console_ = ['log', 'error', 'warn', 'info', 'debug'].map(name => vi.spyOn(console, name as 'log').mockImplementation((...args) => { written.push(JSON.stringify(args)); }));
    for (const [name, make] of Object.entries(raw)) for (const ending of ['stays', 'times out', 'exits in the frame'] as const) {
      vi.useFakeTimers();
      const temp = folder('temp'); let on = false; const stderr: string[] = [];
      const s = await session({ options: inBase({ parentEnv: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp } as Record<string, string> }), sandbox: () => (on ? 'silent' : GOOD), stderr: text => stderr.push(text),
        asked: id => { if (!on || ending === 'times out') return; const text = make(id); if (ending === 'exits in the frame') { s.child.stdout.write(text.slice(0, -3)); setImmediate(() => s.child.close()); } else s.child.stdout.write(text); } });
      on = true; let last = '';
      const thrown: unknown[] = []; s.driver.prompt('go'); await flush();
      if (ending === 'times out') { last = s.child.sent.filter(f => f.request?.subtype === 'get_settings').at(-1)!.request_id; await vi.advanceTimersByTimeAsync(10_100); s.child.stdout.write(make(last)); }
      vi.useRealTimers(); await new Promise(resolve => { setTimeout(resolve, 5); }); await flush();
      try { s.driver.prompt('more'); } catch (cause) { thrown.push(String((cause as Error).stack), JSON.stringify(cause)); }
      await flush();
      const files = readdirSync(base, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => readFileSync(join(f.parentPath, f.name), 'utf8'));
      expect([name, ending, JSON.stringify([s.errors, s.details, s.outcomes, s.updates, s.driver.unmapped, s.driver.stderr, stderr, thrown, written, files, s.child.sent]).includes('canary-7f3a')]).toEqual([name, ending, false]);
      if (!(name === 'a good answer' && ending === 'stays')) expect([name, ending, s.users()]).toEqual([name, ending, 0]);
      s.driver.kill();
    }
    for (const spy of console_) spy.mockRestore();
  });
  it("'run' does not ask for the effective settings; a change to 'block' does, and ends the session without them", async () => {
    const s = await session({ sandbox: () => effective(false, true), prompts: { shellLines: 'run' } });
    s.driver.prompt('go');
    const question = s.cli.callback('t1', cmd('x')); await flush(); s.asks[0]!.answer(YES); await flush();
    expect([s.hookAnswer(question)?.permissionDecision, s.details]).toEqual(['allow', []]);
    expect(s.child.sent.filter(f => f.request?.subtype === 'get_settings')).toEqual([]);
    await expect(s.driver.setShellLines('block')).rejects.toMatchObject({ name: 'ShellLinesError' });
    expect(s.details).toEqual([{ recoverable: false, pluginGuard: open }]);
  });
  it('the problem, the end of every open turn and the exit are reported in this order, also when a listener throws', async () => {
    for (const thrower of ['none', 'problem', 'turn'] as const) {
      const order: string[] = [];
      const s = await session({ order, problem: () => { if (thrower === 'problem') throw new Error('listener'); }, turnEnd: () => { if (thrower === 'turn') throw new Error('listener'); } });
      s.child.stdout.on('error', () => {});
      s.driver.prompt('one'); s.driver.prompt('two');
      // The frame is handled inside a stream event, so a throwing listener surfaces there.
      const caught: unknown[] = []; const keep = process.listeners('uncaughtException'); process.removeAllListeners('uncaughtException'); process.on('uncaughtException', e => { caught.push(e); });
      try { s.cli.init([], false); } catch (cause) { caught.push(cause); }
      await flush(); await new Promise(resolve => { setImmediate(resolve); });
      process.removeAllListeners('uncaughtException'); for (const listener of keep) process.on('uncaughtException', listener as never);
      expect([thrower, order]).toEqual([thrower, ['problem', 'turn true', 'turn true', 'exit']]);
    }
  });
  it('without permissionPrompts nothing of this is in the launch or on the stream', async () => {
    const s = await session({ prompts: null, options: { settingSources: [], strictMcpConfig: true }, plugins: null });
    s.driver.prompt('go'); s.cli.init([entry('p', folder('p'), 'p@mk')], false); await flush();
    expect([s.args.includes('--managed-settings'), s.settings, s.child.sent.map(f => f.request?.subtype ?? f.type), s.errors]).toEqual([false, { disableRemoteControl: true }, ['initialize', 'user'], []]);
  });
  it("a session launched with 'block' has it in the launch policy and cannot change to 'run'", async () => {
    for (const early of [false, true]) {
      const s = await session({ prompts: { shellLines: early ? 'run' : 'block' }, before: driver => { if (early) void driver.setShellLines('block'); } });
      expect(policy(s.args)).toEqual(NONE);
      await expect(s.driver.setShellLines('run')).rejects.toMatchObject({ code: 'shell_lines_unavailable' });
      await expect(s.driver.setShellLines('block')).resolves.toBeUndefined();
      expect([s.driver.shellLines, s.errors]).toEqual(['block', []]);
    }
    expect(policy((await session({ prompts: { shellLines: 'run' } })).args)).toEqual(RUNS);
  });
  it('a check that is open when the host stops the session is not reported as a problem', async () => {
    for (const setup of [{ listed: (rule: Row, n: number) => (n === 1 ? [rule] : 'silent' as const) }, { sandbox: (n: number) => (n === 1 ? GOOD : 'silent') }]) {
      const s = await session(setup);
      s.driver.prompt('go'); await flush();
      await s.driver.stop(); await flush();
      expect([s.errors, s.outcomes.map(o => o.pluginGuard)]).toEqual([[], [undefined]]);
    }
  });
  it('only true chooses it', () => {
    for (const wrong of ['true', 1, null, {}]) expect(() => new ClaudeDriver({ cwd: process.cwd(), permissionPrompts: { tools: ['Bash'], plugins: { continueWithoutPolicy: wrong as never } } })).toThrow(/continueWithoutPolicy/);
  });
  it('nothing of the list but the rule of this package reaches the host', async () => {
    const other = { behavior: 'allow', source: 'userSettings', rule: 'Bash(private-text:*)' };
    for (const own of [true, false]) {
      const s = await session({ listed: rule => (own ? [other, rule] : [other]), began: driver => { driver.prompt('go'); } });
      expect(JSON.stringify([s.errors, s.details, s.outcomes, s.updates, s.driver.unmapped])).not.toContain('private-text');
    }
  });
  const ID = '00000000-0000-4000-8000-00000000000a';
  it.each([
    ['a module', () => { folder('config', 'dev-mods', ID, 'own'); }, true], ['a file', () => { folder('config', 'dev-mods', ID); writeFileSync(join(base, 'config', 'dev-mods', ID, 'x'), ''); }, true],
    ['a file in its place', () => { folder('config', 'dev-mods'); writeFileSync(join(base, 'config', 'dev-mods', ID), ''); }, true],
    ['a link to a module', () => { folder('config', 'dev-mods'); folder('else', 'own'); symlinkSync(join(base, 'else'), join(base, 'config', 'dev-mods', ID), 'junction'); }, true],
    ['a link that leads nowhere', () => { folder('config', 'dev-mods'); const at = folder('gone'); symlinkSync(at, join(base, 'config', 'dev-mods', ID), 'junction'); rmSync(at, { recursive: true }); }, true],
    ['an empty folder', () => { folder('config', 'dev-mods', ID); }, false], ['nothing', () => {}, false], ['a module of another session', () => { folder('config', 'dev-mods', 'other', 'own'); }, false],
  ])('resuming a session that has %s in its own module folder', async (_name, make, refused) => {
    const options = inBase({ resumeSessionId: ID });
    make();
    if (!refused) { expect((await session({ options })).errors).toEqual([]); return; }
    const driver = new ClaudeDriver({ permissionPrompts: { tools: ['Bash'] }, ...options } as ClaudeDriverOptions);
    expect(() => driver.start()).toThrow(expect.objectContaining({ name: 'PluginGuardError', code: 'dev_mods_present_on_resume', noToolRan: true }));
    expect(launchProvider).not.toHaveBeenCalled();
    expect((await session({ prompts: null, options })).errors).toEqual([]);
  });
  it('passes plugin directories by real path', async () => {
    const own = folder('own'); symlinkSync(own, join(base, 'link'), 'junction');
    const s = await session({ options: inBase({ pluginDirs: [join(base, 'link')] }), plugins: [entry('p', own, 'p@inline')] });
    expect(s.args[s.args.indexOf('--plugin-dir') + 1]).toBe(own);
    expect(s.errors).toEqual([]);
  });
  it.each([
    ['in the workspace', () => folder('ws', 'p'), 'host_plugin_dir_in_workspace'], ['the workspace itself', () => folder('ws'), 'host_plugin_dir_in_workspace'],
    ['a parent of the workspace', () => base, 'host_plugin_dir_in_workspace'], ['through dots', () => join(folder('own'), '..', 'ws'), 'host_plugin_dir_in_workspace'],
    ['through a link', () => { symlinkSync(folder('ws', 'p'), join(base, 'link'), 'junction'); return join(base, 'link'); }, 'host_plugin_dir_in_workspace'],
    ["in the agent's own module folder", () => folder('config', 'dev-mods', 'p'), 'host_plugin_dir_in_workspace'],
    ['missing', () => join(base, 'none'), 'host_plugin_dir_unusable'], ['a file', () => { writeFileSync(join(base, 'p.zip'), ''); return join(base, 'p.zip'); }, 'host_plugin_dir_unusable'],
  ])('a plugin directory of the host %s is refused before the CLI starts', (_name, make, code) => {
    const options = inBase({ pluginDirs: [make()] });
    const driver = new ClaudeDriver({ permissionPrompts: { tools: ['Bash'] }, ...options } as ClaudeDriverOptions);
    expect(() => driver.start()).toThrow(expect.objectContaining({ code }));
    expect(launchProvider).not.toHaveBeenCalled();
  });
  it('CONTROL: without permissionPrompts plugin directories pass as they are given', async () => {
    const given = join(folder('ws', 'p'), '..', 'p');
    const s = await session({ prompts: null, options: inBase({ pluginDirs: [given] }) });
    expect(s.args[s.args.indexOf('--plugin-dir') + 1]).toBe(given);
  });
  it.each([
    ['of a skills folder in the workspace', () => entry('p', folder('ws', '.claude', 'skills', 'p'), 'p@skills-dir')], ['of a marketplace', () => entry('p', folder('ws', 'mk', 'p'), 'p@mk')],
    ["of the agent's own module folder", () => entry('p', folder('config', 'dev-mods', 's', 'p'), 'p@inline')], ['with the name of a permitted one', () => entry('own', folder('other', 'own'), 'own@inline')],
    ['with the source of a permitted one', () => entry('good', folder('other', 'good'), 'good@market')], ['with the path of a permitted one and another source', () => entry('good', folder('good'), 'good@skills-dir')],
    ['with a permitted directory and another source', () => entry('own', folder('own'), 'own@mk')], ['beside a permitted directory', () => entry('own2', folder('own2'), 'own2@inline')],
    ['with a path that does not resolve', () => entry('p', join(base, 'none'), 'p@inline')], ['with a relative path', () => entry('p', 'own', 'p@inline')],
    ['with the source of a built-in and a folder', () => entry('p', folder('p'), 'cc-plugin-diff@builtin')], ['with the path of a built-in and another source', () => entry('p', 'builtin', 'p@inline')],
    ['without path and source', () => ({ name: 'p' })], ['that is no object', () => 'p' as never],
  ])('a plugin %s ends the session, at the start and between prompts', async (_name, make) => {
    for (const later of [false, true]) {
      const plugin = make() as Row;
      const setup: Setup = { options: inBase({ pluginDirs: [folder('own')] }), prompts: { plugins: { allowed: [{ path: folder('good'), source: 'good@market' }] } } };
      const s = await session({ ...setup, plugins: later ? [entry('own', folder('own'), 'own@inline'), entry('good', folder('good'), 'good@market')] : null });
      if (later) expect(s.errors).toEqual([]);
      s.driver.prompt('go');
      s.cli.init([plugin]);
      const question = s.cli.callback('t1', cmd('x'));
      await flush();
      const problem = { code: 'plugin_not_allowed', plugin: { name: String(plugin.name ?? ''), path: String(plugin.path ?? ''), source: String(plugin.source ?? '') } };
      expect(s.details).toEqual([{ recoverable: false, pluginGuard: problem }]);
      expect(s.outcomes[0]).toMatchObject({ isError: true, stopReason: 'refusal', pluginGuard: { ...problem, noToolRan: true } });
      expect([s.asks.length, s.answers(question).filter(a => a.response?.hookSpecificOutput?.permissionDecision !== 'deny').length]).toEqual([0, 0]);
      expect(s.stop).toHaveBeenCalled();
      expect(() => s.driver.prompt('more')).toThrow(/does not permit/);
    }
  });
  it('an init without the guard of the CLI ends the session', async () => {
    for (const init of [(s: Awaited<ReturnType<typeof session>>) => s.cli.init([], false), (s: Awaited<ReturnType<typeof session>>) => s.cli.say({ type: 'system', subtype: 'init', claude_code_version: '2.1.354' }), (s: Awaited<ReturnType<typeof session>>) => s.cli.init([{ ...GUARD, path: process.cwd() }], false)]) {
      const s = await session({ plugins: null });
      s.driver.prompt('go');
      init(s);
      const question = s.cli.callback('t1', cmd('x'));
      await flush();
      expect(s.details).toEqual([{ recoverable: false, pluginGuard: { code: 'plugin_guard_not_effective', reason: 'guard_absent' } }]);
      expect(s.outcomes[0]?.pluginGuard).toEqual({ code: 'plugin_guard_not_effective', reason: 'guard_absent', noToolRan: true });
      expect([s.asks.length, s.hookAnswer(question)?.permissionDecision ?? 'none']).toEqual([0, 'none']);
      expect(s.stop).toHaveBeenCalled();
    }
  });
  it('noToolRan is only on a turn without a tool call, and only when the plugins ended the session', async () => {
    const use = { type: 'assistant', message: { id: 'm', model: 'claude-x', role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: {} }] } };
    const frames: Array<[boolean, (s: Awaited<ReturnType<typeof session>>) => void]> = [
      [true, () => {}], [false, s => s.cli.say(use)], [false, s => { s.cli.callback('t1', cmd('x')); }], [false, s => s.cli.hookStarted('h1', 'Read')],
      [false, s => s.cli.say({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'r1', name: 'Read', input: {} } } })],
      [true, s => { s.cli.say(use); s.cli.say({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '' }); s.driver.prompt('next'); }],
    ];
    for (const [none, before] of frames) {
      const s = await session();
      s.driver.prompt('go');
      before(s);
      s.cli.init([], false);
      await flush();
      const last = s.outcomes.at(-1)!;
      expect(last.pluginGuard).toEqual({ code: 'plugin_guard_not_effective', reason: 'guard_absent', ...(none ? { noToolRan: true } : {}) });
      if (s.outcomes.length > 1) expect(s.outcomes[0]!.pluginGuard).toBeUndefined();
    }
    const other = await session();
    other.driver.prompt('go');
    other.cli.say({ type: 'system', subtype: 'init' });
    await flush();
    expect(other.outcomes[0]).toMatchObject({ isError: true });
    expect(other.outcomes[0]!.pluginGuard).toBeUndefined();
  });
  it('an empty task-notification result does not hide the tool call of the turn that is open', async () => {
    const s = await session();
    s.driver.prompt('go');
    await flush();
    expect(s.users()).toBe(1);
    s.cli.say({ type: 'assistant', message: { id: 'm', model: 'claude-x', role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: {} }] } });
    s.cli.say({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, stop_reason: null, result: '', origin: { kind: 'task-notification' } });
    s.cli.init([], false);
    await flush();
    expect(s.outcomes.map(outcome => outcome.pluginGuard)).toEqual([{ code: 'plugin_guard_not_effective', reason: 'guard_absent' }]);
  });
  it('a failed task-notification result ends its own turn, and the tool call in it is not one of the prompt that waits', async () => {
    const s = await session();
    s.driver.prompt('go');
    await flush();
    expect(s.users()).toBe(1);
    s.cli.say({ type: 'assistant', message: { id: 'm', model: 'claude-x', role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: {} }] } });
    s.cli.say({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, stop_reason: null, result: '', origin: { kind: 'task-notification' } });
    s.cli.init([], false);
    await flush();
    expect(s.outcomes.map(outcome => [outcome.unsolicited ?? false, outcome.pluginGuard])).toEqual([[true, undefined], [false, { code: 'plugin_guard_not_effective', reason: 'guard_absent', noToolRan: true }]]);
  });
  it('a question before the first init is denied without asking', async () => {
    const s = await session({ plugins: null });
    const question = s.cli.callback('t1', cmd('x'));
    await flush();
    expect(s.asks).toHaveLength(0);
    expect(s.hookAnswer(question)).toMatchObject({ permissionDecision: 'deny' });
  });
  it.each([[[]], ['x'], [{ marketplaces: 'x' }], [{ marketplaces: [{ source: {} }] }], [{ allowed: [{ path: 'relative', source: 'a@b' }] }], [{ allowed: [{ path: 1 }] }]])('the option %j is refused at construction', value => {
    expect(() => new ClaudeDriver({ cwd: process.cwd(), permissionPrompts: { tools: ['Bash'], plugins: value as never } })).toThrow(/permissionPrompts[.]plugins/);
  });
});

describe('a person approves the final input', () => {
  it('shows the complete input; a yes carries that input into both answers', async () => {
    const s = await session();
    const cb = s.cli.callback('t1', cmd('npm test'));
    await flush();
    expect(s.asks).toHaveLength(1);
    expect(s.asks[0]!.request.toolCall).toMatchObject({ toolCallId: 't1', title: 'Bash: npm test', rawInput: cmd('npm test') });
    expect(s.answers(cb)).toEqual([]);
    s.asks[0]!.answer(YES);
    await flush();
    expect(s.hookAnswer(cb)).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'Allowed by the person.', updatedInput: cmd('npm test') });
    const can = s.cli.permission('t1', cmd('npm test'));
    await flush();
    expect(s.hostAnswer(can)).toEqual({ behavior: 'allow', updatedInput: cmd('npm test'), toolUseID: 't1' });
  });
  it('a no carries its reason, and the second check of that call is denied', async () => {
    const s = await session();
    const cb = s.cli.callback('t1', cmd('x'));
    await flush();
    s.asks[0]?.answer(NO);
    await flush();
    expect(s.hookAnswer(cb)).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Not this one.' });
    const can = s.cli.permission('t1', cmd('x'));
    await flush();
    expect(s.hostAnswer(can)).toMatchObject({ behavior: 'deny' });
  });
  it('waits for the other hooks of the call and shows what they leave', async () => {
    const s = await session();
    s.cli.hookStarted('h1');
    const cb = s.cli.callback('t1', cmd('first'));
    await flush();
    expect(s.asks).toHaveLength(0);
    s.cli.hookEnded('h1', rewrite(cmd('second')));
    await flush();
    expect(s.asks[0]?.request.toolCall.rawInput).toEqual(cmd('second'));
    s.asks[0]!.answer(YES);
    await flush();
    expect(s.hookAnswer(cb)?.updatedInput).toEqual(cmd('second'));
  });
  it('with two rewriting hooks the one that ends last counts', async () => {
    const s = await session();
    s.cli.hookStarted('h1'); s.cli.hookStarted('h2');
    s.cli.callback('t1', cmd('first'));
    s.cli.hookEnded('h2', rewrite(cmd('two')));
    await flush();
    expect(s.asks).toHaveLength(0);
    s.cli.hookEnded('h1', rewrite(cmd('one')));
    await flush();
    expect(s.asks[0]?.request.toolCall.rawInput).toEqual(cmd('one'));
  });
  it.each([['noise around the JSON', 'note\n' + JSON.stringify(rewrite(cmd('second')))], ['an empty output', ''], ['a list as input', rewrite([] as never)]])('%s leaves the input as it was', async (_name, output) => {
    const s = await session();
    s.cli.hookStarted('h1');
    s.cli.callback('t1', cmd('first'));
    s.cli.hookEnded('h1', output);
    await flush();
    expect(s.asks[0]?.request.toolCall.rawInput).toEqual(cmd('first'));
  });
  it.each([['Write', { file_path: '/w/a', content: 'x' }, { file_path: '/w/b', content: 'x' }], ['Skill', { skill: 'one' }, { skill: 'two' }]])('the final target of a %s is the one shown', async (tool, before, after) => {
    const s = await session();
    s.cli.hookStarted('h1', tool);
    s.cli.callback('t1', before, { tool });
    s.cli.hookEnded('h1', rewrite(after), tool);
    await flush();
    expect(s.asks[0]?.request.toolCall.rawInput).toEqual(after);
  });
  it('a hook of a tool that is not named has no part in it', async () => {
    const s = await session();
    s.cli.hookStarted('h1', 'Read');
    s.cli.callback('t1', cmd('first'));
    await flush();
    expect(s.asks).toHaveLength(1);
    s.cli.hookEnded('h1', rewrite(cmd('other')), 'Read');
    s.asks[0]!.answer(YES);
    await flush();
    const can = s.cli.permission('t1', cmd('first'));
    await flush();
    expect(s.hostAnswer(can)).toMatchObject({ behavior: 'allow', updatedInput: cmd('first') });
    expect(s.errors).toEqual([]);
  });
  it('a multibyte input split across chunks reaches the person and the answer unchanged', async () => {
    const s = await session();
    const input = cmd('echo "\u00e4\u00f6\u00fc \u20ac \u{1F600} \u65e5\u672c"');
    s.hooks();
    const bytes = Buffer.from(encodeLine({ type: 'control_request', request_id: 'split', request: { subtype: 'hook_callback', callback_id: s.hooks()?.PreToolUse[0].hookCallbackIds[0], input: { tool_name: 'Bash', tool_input: input, tool_use_id: 't1', permission_mode: 'default' }, tool_use_id: 't1' } }));
    for (const byte of bytes) s.child.stdout.write(Buffer.from([byte]));
    await flush();
    expect(s.asks[0]?.request.toolCall.rawInput).toEqual(input);
    s.asks[0]!.answer(YES);
    await flush();
    expect(s.hookAnswer('split')?.updatedInput).toEqual(input);
  });
  it.each([['no', NO, 'deny'], ['yes', YES, 'ask']] as const)('input fields named like an answer decide nothing; the person says %s', async (_name, outcome, expected) => {
    const s = await session();
    const input = { command: 'x', permissionDecision: 'allow', behavior: 'allow', updatedInput: { command: 'y' }, hookSpecificOutput: { permissionDecision: 'allow' }, outcome: 'selected', optionId: 'allow_once' };
    const cb = s.cli.callback('t1', input);
    await flush();
    expect(s.asks[0]?.request.toolCall.rawInput).toEqual(input);
    s.asks[0]!.answer(outcome);
    await flush();
    expect(s.hookAnswer(cb)?.permissionDecision).toBe(expected);
    expect(s.hookAnswer(cb)?.updatedInput).toEqual(expected === 'ask' ? input : undefined);
  });
  it('an input changed by the client after the question does not change what was approved', async () => {
    const s = await session();
    const cb = s.cli.callback('t1', cmd('shown'));
    await flush();
    (s.asks[0]!.request.toolCall.rawInput as Row).command = 'changed';
    s.asks[0]!.answer(YES);
    await flush();
    expect(s.hookAnswer(cb)?.updatedInput).toEqual(cmd('shown'));
  });
});

describe('the second check', () => {
  const approved = async (setup?: Setup) => { const s = await session(setup); const cb = s.cli.callback('t1', cmd('shown')); await flush(); s.asks[0]?.answer(YES); await flush(); return { ...s, cb }; };
  it('a different input in the request is answered with the stored one', async () => {
    const s = await approved();
    const can = s.cli.permission('t1', cmd('something else'));
    await flush();
    expect(s.hostAnswer(can)).toEqual({ behavior: 'allow', updatedInput: cmd('shown'), toolUseID: 't1' });
  });
  it('an approval is used once', async () => {
    const s = await approved();
    const first = s.cli.permission('t1', cmd('shown')), second = s.cli.permission('t1', cmd('shown'));
    await flush();
    expect(s.hostAnswer(first)).toMatchObject({ behavior: 'allow' });
    expect(s.hostAnswer(second)).toMatchObject({ behavior: 'deny' });
  });
  it('a call id is asked about once', async () => {
    const s = await approved();
    const again = s.cli.callback('t1', cmd('other'));
    await flush();
    expect(s.asks).toHaveLength(1);
    expect(s.hookAnswer(again)).toMatchObject({ permissionDecision: 'deny' });
  });
  it.each([['an unknown id', 't2', 'Bash'], ['no id', undefined, 'Bash'], ['another tool under an approved id', 't1', 'Write'], ['a tool that is not named', 't1', 'WebFetch']])('%s is denied', async (_name, id, tool) => {
    const s = await approved();
    const can = s.cli.permission(id, cmd('shown'), tool);
    await flush();
    expect(s.hostAnswer(can)).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/./) });
    expect(s.asks).toHaveLength(1);
  });
  it('two calls with the same tool and input need a yes each', async () => {
    const s = await session();
    const one = s.cli.callback('t1', cmd('same')), two = s.cli.callback('t2', cmd('same'));
    await flush();
    expect(s.asks).toHaveLength(2);
    s.asks[0]!.answer(YES);
    await flush();
    const canTwo = s.cli.permission('t2', cmd('same')), canOne = s.cli.permission('t1', cmd('same'));
    await flush();
    expect(s.hookAnswer(one)).toMatchObject({ permissionDecision: 'ask' });
    expect(s.answers(two)).toEqual([]);
    expect(s.hostAnswer(canTwo)).toMatchObject({ behavior: 'deny' });
    expect(s.hostAnswer(canOne)).toMatchObject({ behavior: 'allow' });
  });
});

describe('tools the host names by an earlier name of the CLI', () => {
  const RENAMED = [['Task', 'Agent'], ['KillShell', 'TaskStop'], ['KillBash', 'TaskStop'], ['ListPeers', 'ListAgents'], ['Brief', 'SendUserMessage'], ['ProposeGoal', 'SetGoal'], ['RunWorkflow', 'Workflow'],
    ['ListMcpResources', 'ListMcpResourcesTool'], ['ReadMcpResource', 'ReadMcpResourceTool'], ['ReadMcpResourceDir', 'ReadMcpResourceDirTool']] as const;
  it.each(RENAMED)('%s: a call the CLI names %s is asked about once under that name; a yes runs it and a no does not', async (given, now) => {
    for (const outcome of [YES, NO]) {
      const s = await session({ prompts: { tools: [given] } });
      const id = s.cli.callback('t1', { prompt: 'p' }, { tool: now });
      await flush();
      expect(s.asks.map(ask => ask.request.toolCall.title!.split(':')[0])).toEqual([now]);
      s.asks[0]!.answer(outcome);
      await flush();
      const can = s.cli.permission('t1', { prompt: 'p' }, now);
      await flush();
      expect([s.hookAnswer(id)?.permissionDecision, s.hostAnswer(can)?.behavior, s.asks.length]).toEqual(outcome === YES ? ['ask', 'allow', 1] : ['deny', 'deny', 1]);
    }
  });
  it.each([[['Task']], [['Task', 'Agent']], [['Agent', 'Task']], [['Agent', 'Agent', 'Task']]])('%j: one matcher and one ask rule for each name, and the earlier name still counts', async tools => {
    const s = await session({ prompts: { tools } });
    const names = [...new Set([...tools, 'Agent'])];
    expect([s.hooks()!.PreToolUse.length, s.hooks()!.PreToolUse[0].matcher.split('|')]).toEqual([1, names]);
    expect(s.ruleRequests()).toEqual([BLOCK(names)]);
    s.cli.callback('t1', { prompt: 'p' }, { tool: 'Agent' }); s.cli.callback('t2', { prompt: 'p' }, { tool: 'Task' });
    await flush();
    expect(s.asks).toHaveLength(2);
  });
  it('the hooks of the workspace count for the call under its new name', async () => {
    const s = await session({ prompts: { tools: ['Task'] } });
    s.cli.hookStarted('h1', 'Agent');
    s.cli.callback('t1', { prompt: 'first' }, { tool: 'Agent' });
    await flush();
    expect(s.asks).toHaveLength(0);
    s.cli.hookEnded('h1', rewrite({ prompt: 'second' }), 'Agent');
    await flush();
    expect(s.asks.map(ask => ask.request.toolCall.rawInput)).toEqual([{ prompt: 'second' }]);
  });
  it('no other tool is allowed or asked about, and a new name does not bring its earlier one', async () => {
    const s = await session({ prompts: { tools: ['Task'] } });
    const answers = ['Bash', 'TaskStop', 'TaskOutput', 'Tasks', 'task'].map((tool, i) => [s.cli.callback(`a${i}`, {}, { tool }), s.cli.permission(`b${i}`, {}, tool)] as const);
    await flush();
    expect(answers.map(([callback, can]) => [s.hookAnswer(callback)?.permissionDecision, s.hostAnswer(can)?.behavior])).toEqual(answers.map(() => ['deny', 'deny']));
    expect(s.asks).toHaveLength(0);
    expect((await session({ prompts: { tools: ['Agent', 'Bash'] } })).ruleRequests()).toEqual([BLOCK(['Agent', 'Bash'])]);
  });
});

describe('text the CLI supplies in what the host is told', () => {
  const at = (from: number, to: number) => String.fromCharCode(...Array.from({ length: to - from + 1 }, (_, i) => from + i));
  const SIGNS = `${at(0, 31)}${at(127, 159)}\u200b\u202e\u2028\u2029\u2066\ufeff\u{E0041}"`;
  const hostile: Array<[string, unknown]> = [['control and direction signs', `n${SIGNS}m`], ['a very long text', 'x'.repeat(5_000_000)], ['an object without toString', { toString: null }], ['an object with fields', { toString: 1, valueOf: 1, toJSON: 1 }],
    ['a list', [{ toString: null }]], ['a number', 7], ['true', true], ['null', null], ['half a character', '\ud800']];
  it.each(hostile)('a refused plugin with %s as name, path and source: the session ends with a bounded text of printable characters', async (_name, value) => {
    for (const plugin of [{ name: value, path: value, source: value }, { name: value, path: 'p', source: 's' }, { name: 'n', path: value, source: 's' }, { name: 'n', path: 'p', source: value }]) {
      const s = await session({ plugins: null });
      s.driver.prompt('go');
      s.cli.init([plugin as Row]);
      await flush();
      expect(s.outcomes).toHaveLength(1);
      expect(s.outcomes[0]).toMatchObject({ isError: true, stopReason: 'refusal', pluginGuard: { code: 'plugin_not_allowed', noToolRan: true } });
      const shown = (s.details[0]!.pluginGuard as Row).plugin as Row;
      for (const field of ['name', 'path', 'source']) {
        expect(typeof shown[field]).toBe('string');
        expect(shown[field].length).toBeLessThanOrEqual(field === 'path' ? 4096 : 200);
        if (typeof (plugin as Row)[field] !== 'string') expect(shown[field]).toBe('');
      }
      expect(s.errors).toHaveLength(1);
      for (const text of [s.errors[0]!, String(s.outcomes[0]!.raw)]) {
        expect(text.length).toBeLessThan(6_000);
        expect(text).toMatch(/^[^\p{C}\p{Zl}\p{Zp}]*$/u);
      }
      expect(s.stop).toHaveBeenCalled();
    }
  });
  it.each(hostile.filter(([, value]) => typeof value !== 'string').concat([['nothing', undefined], ['a symbol', Symbol('s')], ['a big number', 1n]]))('a plugin directory that is %s is refused with an error of this package', (_name, value) => {
    const refused = (act: () => unknown) => { try { act(); } catch (cause) { return cause as Error; } throw new Error('not refused'); };
    const guard = refused(() => pluginGuard([value as string], {}, process.cwd(), process.cwd()));
    expect(guard).toBeInstanceOf(PluginGuardError);
    expect(guard).toMatchObject({ code: 'host_plugin_dir_unusable', message: 'with permissionPrompts a plugin directory must be an existing folder: ""' });
    // The driver looks at the option before that, when it is made.
    expect(refused(() => new ClaudeDriver({ cwd: process.cwd(), pluginDirs: [value as string], permissionPrompts: { tools: ['Bash'] } })).message).toMatch(/^pluginDirs must be an absolute path/);
  });
  it('the denial of a tool that is not named repeats only a tool name', async () => {
    const s = await session();
    const [plain, odd, long] = ['mcp__a-b__c', `x${SIGNS}`, 'x'.repeat(5_000)].map((tool, i) => s.cli.permission(`t${i}`, {}, tool));
    await flush();
    expect(s.hostAnswer(plain!)).toMatchObject({ behavior: 'deny', message: "Claude requested permissions to use mcp__a-b__c, but you haven't granted it yet." });
    for (const id of [odd!, long!]) expect(s.hostAnswer(id)).toMatchObject({ behavior: 'deny', message: "Claude requested permissions to use this tool, but you haven't granted it yet." });
  });
});

describe('a message that is none of the protocol', () => {
  const CANARY = 'canary-51c0-value';
  const lines: Array<[string, string]> = [['an object without a type', JSON.stringify({ hello: CANARY })], ['a type that is no text', JSON.stringify({ type: 1, hello: CANARY })], ['a number', '5'], ['a text', JSON.stringify(CANARY)], ['a list', JSON.stringify([CANARY])], ['null', 'null']];
  it.each(lines)("%s ends a session without native tools, and nothing of it is passed on", async (_name, line) => {
    const s = await session({ version: '2.1.311', plugins: null, options: { nativeTools: 'none', permissionMode: 'manual' } });
    s.driver.prompt('go');
    s.child.stdout.write(line + '\n');
    await flush();
    expect(s.errors).toEqual(['Claude app MCP only refused a malformed protocol message']);
    expect(s.outcomes[0]).toMatchObject({ isError: true, stopReason: 'refusal' });
    expect(s.stop).toHaveBeenCalled();
    expect(s.users()).toBe(0);
    expect(JSON.stringify([s.errors, s.details, s.outcomes, s.updates, s.driver.unmapped, s.driver.stderr, s.child.sent])).not.toContain(CANARY);
  });
  it.each(lines)('%s is dropped without a word in a session with native tools', async (_name, line) => {
    const s = await session();
    const before = [s.updates.length, s.driver.unmapped.length];
    s.child.stdout.write(line + '\n');
    await flush();
    expect([s.errors, s.details, s.updates.length, s.driver.unmapped.length, s.stop.mock.calls.length]).toEqual([[], [], ...before, 0]);
    s.cli.callback('t1', cmd('x'));
    await flush();
    expect(s.asks).toHaveLength(1);
  });
});

describe('modes', () => {
  it.each(['default', 'acceptEdits', 'auto', 'bypassPermissions'])('%s: the person is asked', async mode => {
    const s = await session();
    s.cli.callback('t1', cmd('x'), { mode });
    await flush();
    expect(s.asks).toHaveLength(1);
  });
  it.each(['plan', 'dontAsk', 'somethingNew', '', null, undefined, 7, ' default'])('%j: denied without a question', async mode => {
    const s = await session();
    const cb = s.cli.callback('t1', cmd('x'), { mode });
    await flush();
    expect(s.hookAnswer(cb)).toMatchObject({ permissionDecision: 'deny' });
    expect(s.asks).toHaveLength(0);
  });
  it('the mode of each call counts: denied in plan, asked again with its own yes after it', async () => {
    const s = await session();
    const planned = s.cli.callback('t1', cmd('x'), { mode: 'plan' });
    await flush();
    expect(s.hookAnswer(planned)).toMatchObject({ permissionDecision: 'deny' });
    const later = s.cli.callback('t2', cmd('x'), { mode: 'default' });
    await flush();
    expect(s.answers(later)).toEqual([]);
    s.asks[0]?.answer(YES);
    await flush();
    expect(s.hookAnswer(later)).toMatchObject({ permissionDecision: 'ask' });
  });
  it('leaving plan mode can be asked about when it is named; a question to the person is never answered by a yes', async () => {
    const s = await session({ prompts: { tools: ['ExitPlanMode', 'AskUserQuestion'] } });
    s.cli.callback('t1', { plan: 'p' }, { tool: 'ExitPlanMode', mode: 'plan' });
    const question = s.cli.callback('t2', { questions: [] }, { tool: 'AskUserQuestion' });
    await flush();
    expect(s.asks.map(a => a.request.toolCall.toolCallId)).toEqual(['t1']);
    expect(s.hookAnswer(question)).toMatchObject({ permissionDecision: 'deny' });
  });
});

describe('sizes', () => {
  it('16,000,000 bytes are asked about in full; one more is denied', async () => {
    const s = await session();
    const frame = JSON.stringify({ file_path: '/w/a', content: '' }).length;
    s.cli.callback('t1', { file_path: '/w/a', content: 'a'.repeat(16_000_000 - frame) }, { tool: 'Write' });
    await flush();
    expect(s.asks).toHaveLength(1);
    expect((s.asks[0]!.request.toolCall.rawInput as Row).content).toHaveLength(16_000_000 - frame);
    const over = s.cli.callback('t2', { file_path: '/w/a', content: 'a'.repeat(16_000_001 - frame) }, { tool: 'Write' });
    await flush();
    expect(s.hookAnswer(over)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('16000000 bytes') });
    expect(s.asks).toHaveLength(1);
  });
  it('the size counts bytes, and counts the input the hooks leave', async () => {
    const s = await session();
    const bytes = s.cli.callback('t1', { file_path: '/w/a', content: '\u00e9'.repeat(8_000_001) }, { tool: 'Write' });
    s.cli.hookStarted('h1', 'Write');
    const grown = s.cli.callback('t2', { file_path: '/w/a', content: 'x' }, { tool: 'Write' });
    s.cli.hookEnded('h1', rewrite({ file_path: '/w/a', content: 'a'.repeat(16_000_001) }), 'Write');
    await flush();
    expect(s.hookAnswer(bytes)).toMatchObject({ permissionDecision: 'deny' });
    expect(s.hookAnswer(grown)).toMatchObject({ permissionDecision: 'deny' });
    expect(s.asks).toHaveLength(0);
  });
  it.each([['Bash', 'command'], ['PowerShell', 'command'], ['Monitor', 'command'], ['Workflow', 'script']])('%s %s: 100,000 characters are asked about unshortened; one more is denied', async (tool, field) => {
    const s = await session();
    s.cli.callback('t1', { [field]: 'a'.repeat(100_000) }, { tool });
    const over = s.cli.callback('t2', { [field]: 'a'.repeat(100_001) }, { tool });
    await flush();
    expect(s.asks.map(a => (a.request.toolCall.rawInput as Row)[field].length)).toEqual([100_000]);
    expect(s.hookAnswer(over)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('100000 characters') });
  });
});

describe('a call that is over', () => {
  const result = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } });
  it('its result is in: a later yes allows nothing, and neither does the second check', async () => {
    const s = await session();
    const open = s.cli.callback('t1', cmd('open')), stored = s.cli.callback('t2', cmd('stored')); await flush();
    s.asks[1]!.answer(YES); await flush();
    expect(s.hookAnswer(stored)).toMatchObject({ permissionDecision: 'ask' });
    s.cli.say(result('t1')); s.cli.say(result('t2')); await flush();
    s.asks[0]!.answer(YES); await flush();
    expect(s.answers(open)).toEqual([]);
    const second = s.cli.permission('t2', cmd('stored')); await flush();
    expect(s.answers(second).map(a => a.response.behavior)).toEqual(['deny']);
  });
  it.each(['a yes', 'a no', 'a result'])('after %s its id is not asked about again', async how => {
    const s = await session();
    const first = s.cli.callback('t1', cmd('x')); await flush();
    if (how === 'a result') s.cli.say(result('t1')); else s.asks[0]!.answer(how === 'a yes' ? YES : NO);
    await flush();
    if (how === 'a yes') { s.cli.permission('t1', cmd('x')); await flush(); }
    expect(s.answers(first)).toHaveLength(how === 'a result' ? 0 : 1);
    const again = s.cli.callback('t1', cmd('x')); await flush();
    expect(s.asks).toHaveLength(1);
    expect(s.hookAnswer(again)).toMatchObject({ permissionDecision: 'deny' });
  });
});

describe('a question that ends without an answer', () => {
  it.each(['interrupt', 'stop', 'kill', 'exit', 'cancelled by the CLI'])('%s: a later yes allows nothing', async how => {
    const s = await session();
    s.driver.prompt('go');
    const open = s.cli.callback('t1', cmd('open'));
    const stored = s.cli.callback('t2', cmd('stored'));
    await flush();
    expect(s.asks).toHaveLength(2);
    s.asks[1]!.answer(YES);
    await flush();
    if (how === 'interrupt') await s.driver.cancel();
    if (how === 'stop') await s.driver.stop({ graceMs: 0 });
    if (how === 'kill') s.driver.kill();
    if (how === 'exit') s.child.close();
    if (how === 'cancelled by the CLI') for (const request_id of [open, stored]) s.cli.say({ type: 'control_cancel_request', request_id });
    await flush();
    s.asks[0]!.answer(YES);
    await flush();
    const cans = ['t1', 't2'].map(id => s.cli.permission(id, cmd('open')));
    await flush();
    expect(s.answers(open).filter(a => a.response?.hookSpecificOutput?.permissionDecision !== 'deny')).toEqual([]);
    expect(s.answers(open).length).toBe(how === 'cancelled by the CLI' ? 0 : how === 'exit' ? s.answers(open).length : 1);
    for (const can of cans) expect(s.answers(can).filter(a => a.response?.behavior === 'allow')).toEqual([]);
    if (how === 'interrupt' || how === 'cancelled by the CLI') for (const can of cans) expect(s.hostAnswer(can)).toMatchObject({ behavior: 'deny' });
  });
  it('after cancel() a call is denied without a question until the turn has ended, and asked about in the next one', async () => {
    const s = await session();
    s.driver.prompt('go'); await flush();
    await s.driver.cancel();
    const { request_id } = s.child.sent.filter(f => f.request?.subtype === 'interrupt').at(-1)!;
    const before = s.cli.callback('t1', cmd('before the receipt')); await flush();
    s.reply(request_id, { response: { cancelled: [], still_queued: [] } }); await flush();
    const after = s.cli.callback('t2', cmd('after the receipt')); await flush();
    expect(s.asks).toEqual([]);
    for (const id of [before, after]) expect(s.answers(id).map(a => a.response.hookSpecificOutput.permissionDecision)).toEqual(['deny']);
    s.cli.say({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', stop_reason: null }); await flush();
    expect(s.outcomes.map(o => o.stopReason)).toEqual(['cancelled']);
    s.driver.prompt('again'); await flush();
    const next = s.cli.callback('t3', cmd('next')); await flush();
    expect(s.asks).toHaveLength(1);
    s.asks[0]!.answer(YES); await flush();
    expect(s.hookAnswer(next)).toMatchObject({ permissionDecision: 'ask' });
    expect(s.errors).toEqual([]);
  });
  it('the default deadline is 86,400 seconds, before the one given to the CLI', async () => {
    vi.useFakeTimers();
    const s = await session();
    const cb = s.cli.callback('t1', cmd('x'));
    await vi.advanceTimersByTimeAsync(86_399_999);
    expect(s.asks).toHaveLength(1);
    expect(s.answers(cb)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.hookAnswer(cb)).toMatchObject({ permissionDecision: 'deny' });
    expect(s.hooks()!.PreToolUse[0].timeout).toBeGreaterThan(86_400);
  });
  it('the deadline denies, for a question and for a hook that never ends; a later yes allows nothing', async () => {
    vi.useFakeTimers();
    const s = await session({ prompts: { timeoutSeconds: 5 } });
    const question = s.cli.callback('t1', cmd('x'));
    s.cli.hookStarted('h1', 'Write');
    const waiting = s.cli.callback('t2', { file_path: '/w/a' }, { tool: 'Write' });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(s.asks).toHaveLength(1);
    expect(s.answers(question)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    for (const id of [question, waiting]) expect(s.hookAnswer(id)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/timed out/) });
    s.asks[0]!.answer(YES);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.answers(question)).toHaveLength(1);
  });
});

describe('a new turn while the receipt of a cancel is still on its way', () => {
  const UNCERTAIN = 'cancel state uncertain; driver stopped';
  const NOTHING = { cancelled: [], still_queued: [] };
  /** A turn was cancelled and has ended, its receipt has not come, and a new prompt is written. */
  const next = async () => {
    vi.useFakeTimers();
    const s = await session();
    const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    const interrupts = () => s.child.sent.filter(f => f.request?.subtype === 'interrupt').map(f => f.request_id as string);
    const receipt = async (n: number, body: Row = NOTHING) => { s.reply(interrupts()[n]!, { response: body }); await pass(); };
    const aborted = async () => { s.cli.say({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', stop_reason: null }); await pass(); };
    const prompt = async () => { s.driver.prompt('go'); await pass(); };
    /** What becomes of a call: whether the person is asked, and the decision once they said yes. */
    const call = async (id: string) => {
      const before = s.asks.length, cb = s.cli.callback(id, cmd(id)); await pass();
      const asked = s.asks.length > before;
      if (asked) { s.asks.at(-1)!.answer(YES); await pass(); }
      return [asked ? 'asked' : 'not asked', s.hookAnswer(cb)?.permissionDecision];
    };
    const ends = () => s.outcomes.map(o => o.raw);
    await prompt(); await s.driver.cancel(); await aborted();
    expect(ends()).toEqual(['aborted_streaming']);
    await prompt();
    expect(s.users()).toBe(2);
    return { ...s, pass, interrupts, receipt, aborted, prompt, call, ends };
  };
  const ASKED = ['asked', 'ask'], DENIED = ['not asked', 'deny'];

  it('its calls are asked about, before and after the receipt', async () => {
    const s = await next();
    expect(await s.call('t1')).toEqual(ASKED);
    await s.receipt(0);
    expect(await s.call('t2')).toEqual(ASKED);
    expect([s.errors, s.ends(), s.stop.mock.calls]).toEqual([[], ['aborted_streaming'], []]);
  });
  it('a receipt that never comes still ends the session after 30 seconds, because it could name the new prompt', async () => {
    const s = await next();
    await s.pass(29_000);
    expect(s.errors).toEqual([]);
    await s.pass(1_000);
    expect(s.errors).toEqual([UNCERTAIN]);
    expect(s.ends()).toEqual(['aborted_streaming', 'cancel accounting mismatch']);
  });
  /** As next(), and the new prompt is cancelled as well. */
  const again = async (after = 0) => {
    const s = await next();
    await s.pass(after);
    await s.driver.cancel(); await s.pass();
    expect(s.interrupts()).toHaveLength(2);
    // While its turn is open, the same cancel again is no further request.
    await s.driver.cancel(); await s.pass();
    expect(s.interrupts()).toHaveLength(2);
    const { uuid } = s.child.sent.filter(f => f.type === 'user').at(-1)!;
    return { ...s, uuid: uuid as string };
  };
  type Again = Awaited<ReturnType<typeof again>>;
  const first: Record<string, (s: Again) => Promise<void>> = {
    'comes and names nothing': s => s.receipt(0),
    'is an error': async s => { s.reply(s.interrupts()[0]!, { error: 'refused' }, 'error'); await s.pass(); },
    'has no lists': s => s.receipt(0, {}),
    'has lists that are none': s => s.receipt(0, { cancelled: 'x', still_queued: 7 }),
    'names a prompt nobody knows': s => s.receipt(0, { cancelled: ['unknown'], still_queued: ['unknown'] }),
    'never comes': async s => { await s.pass(60_000); },
  };
  for (const [what, act] of Object.entries(first)) for (const order of ['before the second', 'after the second', 'after the end of the turn'] as const) {
    it(`cancelled again, the first receipt ${what}, ${order}: the turn ends once, and only the next one is asked about`, async () => {
      const s = await again();
      expect(await s.call('t1')).toEqual(DENIED);
      // Waiting for a receipt that never comes must not use up the time of the second.
      if (order === 'before the second' && what !== 'never comes') await act(s);
      expect(await s.call('t2')).toEqual(DENIED);
      await s.receipt(1);
      if (order === 'after the second') await act(s);
      expect(await s.call('t3')).toEqual(DENIED);
      expect(s.ends()).toEqual(['aborted_streaming']);
      await s.aborted();
      if (order === 'after the end of the turn' || (order === 'before the second' && what === 'never comes')) await act(s);
      expect(s.outcomes.map(o => [o.stopReason, o.raw])).toEqual([['cancelled', 'aborted_streaming'], ['cancelled', 'aborted_streaming']]);
      await s.prompt();
      expect(await s.call('t4')).toEqual(ASKED);
      expect([s.errors, s.ends().length, s.stop.mock.calls]).toEqual([[], 2, []]);
    });
  }
  it.each(['cancelled', 'still_queued'])('cancelled again, the first receipt names the new prompt in %s: the state is uncertain and the session stops', async list => {
    for (const second of [false, true]) {
      const s = await again();
      if (second) await s.receipt(1);
      await s.receipt(0, { ...NOTHING, [list]: [s.uuid] });
      expect(s.outcomes.map(o => [o.stopReason, o.raw])).toEqual([['cancelled', 'aborted_streaming'], ['cancelled', 'cancel accounting mismatch']]);
      expect(s.errors).toEqual([UNCERTAIN]);
      expect(s.stop).toHaveBeenCalled();
      expect(() => s.driver.prompt('go')).toThrow(UNCERTAIN);
      s.driver.kill(); vi.useRealTimers();
    }
  });
  it('cancelled again: the deadline of the first is void, and without the second receipt the session stops after its own', async () => {
    const s = await again(20_000);
    await s.pass(29_000);
    expect([s.errors, s.ends(), await s.call('t1')]).toEqual([[], ['aborted_streaming'], DENIED]);
    await s.pass(1_000);
    expect([s.errors, s.ends()]).toEqual([[UNCERTAIN], ['aborted_streaming', 'cancel accounting mismatch']]);
    expect(s.stop).toHaveBeenCalled();
  });
});

describe('a cancelled turn that finishes before the interrupt reaches it', () => {
  const NORMAL = { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', stop_reason: 'end_turn', result: 'done' };
  const ABORTED = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', stop_reason: null };
  /** Cancelled for the host, while `raw` says that the CLI had finished the turn. */
  const cancelled = (turnId: string) => ({ stopReason: 'cancelled', isError: false, raw: 'end_turn', turnId });
  const ended = (turnId: string) => ({ stopReason: 'end_turn', isError: false, raw: 'end_turn', turnId });
  const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  const open = async (setup: Setup = { prompts: null }) => {
    const s = await session(setup);
    const interrupts = () => s.child.sent.filter(f => f.request?.subtype === 'interrupt');
    return {
      ...s, interrupts,
      prompt: async (text = 'go') => { const id = s.driver.prompt(text); await flush(); return id; },
      started: async (id: string) => { s.cli.say({ type: 'command_lifecycle', state: 'started', command_uuid: id }); await flush(); },
      cancel: async () => { await s.driver.cancel(); await flush(); },
      receipt: async (n = 0) => { s.reply(interrupts()[n]!.request_id, { response: { cancelled: [], still_queued: [] } }); await flush(); },
      result: async (id: string, more: Row = {}, base: Row = NORMAL) => { s.cli.say({ ...base, user_message_uuid: id, user_message_uuids: [id], ...more }); await flush(); },
      text: () => s.updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text),
    };
  };

  it.each([['before', false], ['after', false], ['before', true]] as const)('with a question open: the turn ends %s the receipt (a late yes: %s), and the next prompt runs', async (order, late) => {
    const s = await open({});
    const first = await s.prompt();
    const call = s.cli.callback('t1', cmd('first')); await flush();
    expect(s.asks).toHaveLength(1);
    await s.cancel();
    if (late) { s.asks[0]!.answer(YES); await flush(); }
    if (order === 'after') await s.receipt();
    await s.result(first);
    if (order === 'before') await s.receipt();
    expect(s.outcomes).toEqual([cancelled(first)]);
    // The refusal is the only answer the CLI ever got to its question.
    expect(s.answers(call).map(a => a.response.hookSpecificOutput.permissionDecision)).toEqual(['deny']);
    const next = await s.prompt('next');
    await s.result(next);
    expect(s.outcomes).toEqual([cancelled(first), ended(next)]);
    expect([s.interrupts().length, s.errors, s.stop.mock.calls]).toEqual([1, [], []]);
  });

  it('without a question: the text comes once, and the turn ends cancelled', async () => {
    const s = await open();
    const first = await s.prompt();
    s.cli.say(delta('Hello')); await flush();
    await s.cancel();
    s.cli.say(delta(' there')); await flush();
    await s.result(first); await s.receipt();
    expect(s.text()).toEqual(['Hello', ' there']);
    expect(s.outcomes).toEqual([cancelled(first)]);
    expect(s.errors).toEqual([]);
  });

  it('a result that came before the cancel stays what it was', async () => {
    const s = await open();
    const first = await s.prompt();
    await s.result(first);
    await s.cancel();
    expect(s.outcomes).toEqual([ended(first)]);
    expect(s.interrupts()).toEqual([]);
  });

  it('so does a result in the same chunk as the output from which the host cancels', async () => {
    let cancel = () => {};
    const s = await open({ prompts: null, update: () => { cancel(); } });
    const first = await s.prompt();
    let calls = 0;
    cancel = () => { calls += 1; void s.driver.cancel(); };
    s.child.stdout.write(encodeLine(delta('Hello')) + encodeLine({ ...NORMAL, user_message_uuid: first })); await flush();
    expect(calls).toBeGreaterThan(0);
    expect(s.outcomes).toEqual([ended(first)]);
    expect(s.interrupts()).toEqual([]);
  });

  it('so does the end of a prompt that waits behind one that is still open', async () => {
    const s = await open();
    const first = await s.prompt(), second = await s.prompt('second');
    await s.result(second);
    expect(s.outcomes).toEqual([]);
    await s.cancel(); await s.receipt();
    await s.result(first, {}, ABORTED);
    expect(s.outcomes).toEqual([{ stopReason: 'cancelled', isError: false, raw: 'aborted_streaming', turnId: first }, ended(second)]);
  });

  it('a prompt written after the cancel ends with its own result', async () => {
    const s = await open();
    const first = await s.prompt();
    await s.cancel();
    const second = await s.prompt('second');
    await s.result(first); await s.receipt();
    await s.result(second);
    expect(s.outcomes).toEqual([cancelled(first), ended(second)]);
    expect(s.errors).toEqual([]);
  });

  it('also when it is folded into the cancelled turn', async () => {
    const s = await open();
    const first = await s.prompt();
    await s.cancel();
    const second = await s.prompt('second');
    await s.started(second); await s.receipt();
    await s.result(first, { user_message_uuids: [first, second] });
    expect(s.outcomes).toEqual([cancelled(first), { ...ended(second), foldedInto: first }]);
    expect(s.errors).toEqual([]);
  });

  it('two prompts that were open, in one turn: both end cancelled', async () => {
    const s = await open();
    const first = await s.prompt(), second = await s.prompt('second');
    await s.started(first); await s.started(second);
    await s.cancel(); await s.receipt();
    await s.result(first, { user_message_uuids: [first, second] });
    expect(s.outcomes).toEqual([cancelled(first), { ...cancelled(second), foldedInto: first }]);
    expect(s.errors).toEqual([]);
  });

  it('a turn that failed after the cancel stays an error, with its reason', async () => {
    const s = await open();
    const first = await s.prompt();
    await s.cancel(); await s.receipt();
    s.cli.say({ type: 'assistant', parent_tool_use_id: null, error: 'rate_limit', message: { id: 'm1', role: 'assistant', content: [] } });
    await s.result(first, { subtype: 'success', is_error: true, stop_reason: null, terminal_reason: 'api_error' });
    expect(s.outcomes).toEqual([{ stopReason: null, isError: true, raw: null, turnId: first, failure: expect.objectContaining({ reason: 'rate_limit' }) }]);
  });

  it('two cancels, and both turns finish: both end cancelled', async () => {
    const s = await open();
    const first = await s.prompt();
    await s.cancel();
    const second = await s.prompt('second');
    await s.cancel();
    await s.receipt(0); await s.result(first);
    await s.started(second); await s.receipt(1); await s.result(second);
    expect(s.outcomes).toEqual([cancelled(first), cancelled(second)]);
    expect([s.interrupts().length, s.errors, s.stop.mock.calls]).toEqual([2, [], []]);
  });
});

describe('cancel, a new prompt, and cancel again while the first turn is still open', () => {
  /**
   * `queued` prompts wait behind the first one when the first cancel comes. Without `runs` the CLI has not started that one yet. With
   * `before` a turn has come and gone; it is not counted.
   */
  const twice = async ({ prompts = {}, queued = 0, runs = true, before = false }: { prompts?: Setup['prompts']; queued?: number; runs?: boolean; before?: boolean } = {}) => {
    vi.useFakeTimers();
    const s = await session({ prompts });
    const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    const wire = () => s.child.sent.flatMap(f => (f.type === 'user' ? ['prompt'] : f.request?.subtype === 'interrupt' ? ['cancel'] : []));
    const skip = before ? 1 : 0;
    const uuid = (n: number) => s.child.sent.filter(f => f.type === 'user')[n + skip]!.uuid as string;
    const receipt = async (n: number, body: Row = {}) => { s.reply(s.child.sent.filter(f => f.request?.subtype === 'interrupt')[n]!.request_id, { response: { cancelled: [], still_queued: [], ...body } }); await pass(); };
    const result = async (n: number, aborted = true) => {
      s.cli.say({ type: 'result', user_message_uuid: uuid(n), ...(aborted ? { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', stop_reason: null } : { subtype: 'success', is_error: false, terminal_reason: 'completed', stop_reason: 'end_turn', result: 'done' }) });
      await pass();
    };
    const prompt = async () => { s.driver.prompt('go'); await pass(); };
    /** Whether the person is asked about a call; without permissionPrompts there is nobody to ask. */
    const asked = async (id: string) => { const before = s.asks.length; s.cli.callback(id, cmd(id)); await pass(); return s.asks.length > before; };
    const raws = () => s.outcomes.slice(skip).map(o => o.raw);
    /** The CLI says that a prompt runs now. */
    const started = async (n: number) => { s.cli.say({ type: 'command_lifecycle', state: 'started', command_uuid: uuid(n) }); await pass(); };
    if (before) { await prompt(); await started(-1); await result(-1, false); }
    for (let n = 0; n <= queued; n++) await prompt();
    if (runs) await started(0);
    await s.driver.cancel(); await prompt(); await s.driver.cancel(); await pass();
    expect(wire().slice(queued + skip)).toEqual(['prompt', 'cancel', 'prompt', 'cancel']);
    return { ...s, pass, wire, uuid, receipt, result, prompt, asked, raws, started };
  };
  type Twice = Awaited<ReturnType<typeof twice>>;
  const fine = (s: Twice) => { expect([s.errors, s.stop.mock.calls]).toEqual([[], []]); };

  // The two orders of the real CLI: the new prompt is still queued at the second request, or it runs already.
  it('the new prompt was still queued: the second receipt names it, and only the next prompt is asked about', async () => {
    const s = await twice();
    await s.receipt(0);
    expect(await s.asked('t1')).toBe(false);
    await s.receipt(1, { cancelled: [s.uuid(1)] });
    expect(await s.asked('t2')).toBe(false);
    await s.result(0);
    expect(s.raws()).toEqual(['aborted_streaming', 'dropped by cancel']);
    await s.prompt();
    expect(await s.asked('t3')).toBe(true);
    fine(s);
  });
  it('the new prompt runs already: it ends with its own result, and only the next prompt is asked about', async () => {
    const s = await twice();
    await s.receipt(0); await s.result(0);
    expect(await s.asked('t1')).toBe(false);
    await s.receipt(1);
    expect(await s.asked('t2')).toBe(false);
    await s.result(1);
    expect(s.raws()).toEqual(['aborted_streaming', 'aborted_streaming']);
    await s.prompt();
    expect(await s.asked('t3')).toBe(true);
    fine(s);
  });
  it.each(['before', 'after'] as const)('the new prompt ended by itself %s the second receipt', async order => {
    const s = await twice();
    await s.receipt(0); await s.result(0);
    if (order === 'after') await s.receipt(1);
    await s.result(1, false);
    if (order === 'before') await s.receipt(1);
    expect(s.raws()).toEqual(['aborted_streaming', 'end_turn']);
    await s.prompt();
    expect(await s.asked('t1')).toBe(true);
    fine(s);
  });
  it('the receipt of the first never comes: that of the second is enough', async () => {
    const s = await twice();
    await s.receipt(1, { cancelled: [s.uuid(1)] }); await s.result(0);
    await s.pass(60_000);
    expect(s.raws()).toEqual(['aborted_streaming', 'dropped by cancel']);
    fine(s);
  });
  it('the receipt of the second never comes: the session stops after 30 seconds', async () => {
    const s = await twice();
    await s.receipt(0); await s.result(0);
    await s.pass(29_000);
    expect(s.errors).toEqual([]);
    await s.pass(1_000);
    expect([s.errors, s.raws()]).toEqual([['cancel state uncertain; driver stopped'], ['aborted_streaming', 'cancel accounting mismatch']]);
  });
  it('a prompt that was queued at the first cancel is named by the first receipt alone', async () => {
    const s = await twice({ queued: 1 });
    await s.receipt(0, { cancelled: [s.uuid(1)] });
    await s.receipt(1, { cancelled: [s.uuid(2)] });
    await s.result(0);
    expect(s.raws()).toEqual(['aborted_streaming', 'dropped by cancel', 'dropped by cancel']);
    await s.prompt();
    expect(await s.asked('t1')).toBe(true);
    fine(s);
  });
  const bad: Record<string, (s: Twice) => Promise<void>> = {
    'never comes': async () => {},
    'is an error': async s => { s.reply(s.child.sent.filter(f => f.request?.subtype === 'interrupt')[0]!.request_id, { error: 'refused' }, 'error'); await s.pass(); },
    'has no lists': s => s.receipt(0, { cancelled: undefined, still_queued: undefined }),
    'has a list with something else in it': s => s.receipt(0, { cancelled: [7] }),
  };
  for (const [what, act] of Object.entries(bad)) for (const first of ['open', 'over'] as const) {
    it(`the first receipt ${what}: nobody says what became of a prompt that was queued then, the first turn ${first}: every prompt ends and the session stops`, async () => {
      const s = await twice({ queued: 1 });
      await act(s);
      if (first === 'over') await s.result(0);
      expect(s.errors).toEqual([]);
      await s.receipt(1, { cancelled: [s.uuid(2)] });
      expect(s.errors).toEqual(['cancel state uncertain; driver stopped']);
      expect(s.raws()).toEqual([first === 'over' ? 'aborted_streaming' : 'cancel accounting mismatch', 'cancel accounting mismatch', 'cancel accounting mismatch']);
      expect(s.stop).toHaveBeenCalled();
    });
    it(`the first receipt ${what}, the first turn ${first}, and the CLI said that the queued prompt has started: it ends with its own result`, async () => {
      const s = await twice({ queued: 1 });
      await act(s);
      if (first === 'over') await s.result(0);
      await s.started(1);
      await s.receipt(1, { cancelled: [s.uuid(2)] });
      if (first === 'open') s.cli.say({ type: 'result', user_message_uuid: s.uuid(1), user_message_uuids: [s.uuid(0), s.uuid(1)], subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', stop_reason: null });
      else await s.result(1);
      await s.pass();
      expect(s.raws()).toEqual(['aborted_streaming', 'aborted_streaming', 'dropped by cancel']);
      await s.prompt();
      expect(await s.asked('t1')).toBe(true);
      fine(s);
    });
  }
  for (const [what, act] of Object.entries(bad)) for (const first of ['open', 'over'] as const) it(`the first receipt ${what} and nothing was queued then, the first turn ${first}: the session goes on`, async () => {
    const s = await twice();
    await act(s);
    if (first === 'over') { await s.result(0); await s.receipt(1); await s.result(1); } else { await s.receipt(1, { cancelled: [s.uuid(1)] }); await s.result(0); }
    expect(s.raws()).toEqual(['aborted_streaming', first === 'over' ? 'aborted_streaming' : 'dropped by cancel']);
    await s.prompt();
    expect(await s.asked('t1')).toBe(true);
    await s.result(2, false); await s.pass(60_000);
    expect(s.raws().at(-1)).toBe('end_turn');
    fine(s);
  });
  it.each([[0, 'open'], [0, 'over'], [1, 'open'], [1, 'over']] as const)('neither receipt comes, %i queued, the first turn %s: every prompt ends after 30 seconds and the session stops', async (queued, first) => {
    const s = await twice({ queued });
    if (first === 'over') await s.result(0);
    await s.pass(29_999);
    expect(s.errors).toEqual([]);
    await s.pass(1);
    expect(s.errors).toEqual(['cancel state uncertain; driver stopped']);
    expect(s.outcomes).toHaveLength(queued + 2);
    expect(s.stop).toHaveBeenCalled();
  });
  for (const [what, act] of Object.entries(bad)) {
    it.each([true, false])(`the first receipt ${what}, and the only prompt then had not started (a turn before it: %s): it ends and the session stops`, async before => {
      const s = await twice({ runs: false, before });
      await act(s);
      expect(s.errors).toEqual([]);
      await s.receipt(1, { cancelled: [s.uuid(1)] });
      expect(s.errors).toEqual(['cancel state uncertain; driver stopped']);
      expect(s.raws()).toEqual(['cancel accounting mismatch', 'cancel accounting mismatch']);
      expect(s.stop).toHaveBeenCalled();
    });
    it(`the first receipt ${what}, and the only prompt then started after the cancel: it ends with its own result`, async () => {
      const s = await twice({ runs: false });
      await act(s);
      await s.started(0);
      await s.receipt(1, { cancelled: [s.uuid(1)] }); await s.result(0);
      expect(s.raws()).toEqual(['aborted_streaming', 'dropped by cancel']);
      await s.prompt();
      expect(await s.asked('t1')).toBe(true);
      fine(s);
    });
  }
  it('the only prompt had not started at the first cancel: the first receipt names it', async () => {
    const s = await twice({ runs: false });
    await s.receipt(0, { cancelled: [s.uuid(0)] }); await s.receipt(1, { cancelled: [s.uuid(1)] });
    expect(s.raws()).toEqual(['dropped by cancel', 'dropped by cancel']);
    await s.prompt();
    expect(await s.asked('t1')).toBe(true);
    fine(s);
  });
  it('three cancels, neither the first nor the second receipt comes: a prompt that was queued at the first ends and the session stops', async () => {
    const s = await twice({ queued: 1 });
    await s.result(0); await s.started(2); await s.result(2);
    await s.prompt(); await s.driver.cancel(); await s.pass();
    expect(s.errors).toEqual([]);
    await s.receipt(2, { cancelled: [s.uuid(3)] });
    expect(s.errors).toEqual(['cancel state uncertain; driver stopped']);
    expect(s.raws()).toEqual(['aborted_streaming', 'cancel accounting mismatch', 'aborted_streaming', 'cancel accounting mismatch']);
  });
  it('three cancels, the first receipt never comes: that of the second does not hide it', async () => {
    const s = await twice({ queued: 1 });
    await s.prompt(); await s.driver.cancel(); await s.pass();
    await s.receipt(1, { cancelled: [s.uuid(2)] }); await s.result(0);
    expect(s.errors).toEqual([]);
    await s.receipt(2, { cancelled: [s.uuid(3)] });
    expect(s.errors).toEqual(['cancel state uncertain; driver stopped']);
    expect(s.outcomes).toHaveLength(4);
  });
  it.each([['cancelled', 1], ['still_queued', 0], ['still_queued', 1]] as const)('the first receipt names in %s the prompt number %i, which it cannot: the session stops', async (list, n) => {
    const s = await twice();
    await s.receipt(0, { [list]: [s.uuid(n)] });
    expect(s.errors).toEqual(['cancel state uncertain; driver stopped']);
    expect(s.raws()).toEqual(['cancel accounting mismatch', 'cancel accounting mismatch']);
  });
  it('a third cancel without a new prompt sends nothing; after a new prompt it does', async () => {
    const s = await twice();
    await s.driver.cancel(); await s.pass();
    expect(s.wire()).toHaveLength(4);
    await s.prompt(); await s.driver.cancel(); await s.pass();
    expect(s.wire().slice(4)).toEqual(['prompt', 'cancel']);
    await s.receipt(0); await s.receipt(1, { cancelled: [s.uuid(1)] }); await s.receipt(2, { cancelled: [s.uuid(2)] });
    expect(await s.asked('t1')).toBe(false);
    await s.result(0);
    expect(s.raws()).toEqual(['aborted_streaming', 'dropped by cancel', 'dropped by cancel']);
    await s.prompt();
    expect(await s.asked('t2')).toBe(true);
    fine(s);
  });
  for (const prompts of [{}, { shellLines: 'run' }, null] as const) for (const dropped of [true, false]) it(`a prompt written after the second cancel runs, with permissionPrompts ${JSON.stringify(prompts)}, the one before ${dropped ? 'dropped' : 'interrupted'}`, async () => {
    const s = await twice({ prompts: prompts as Setup['prompts'] });
    await s.prompt();
    expect(s.wire()).toEqual(['prompt', 'cancel', 'prompt', 'cancel', 'prompt']);
    await s.receipt(0);
    if (dropped) { await s.receipt(1, { cancelled: [s.uuid(1)] }); await s.result(0); } else { await s.result(0); await s.receipt(1); await s.result(1); }
    expect(s.outcomes.map(o => o.stopReason)).toEqual(['cancelled', 'cancelled']);
    if (prompts !== null) expect(await s.asked('t1')).toBe(true);
    await s.result(2, false);
    expect(s.raws().at(-1)).toBe('end_turn');
    expect(s.outcomes).toHaveLength(3);
    fine(s);
  });
});

describe('hooks announced after the callback', () => {
  it('without an explanation: the call is denied and the session ends with an error', async () => {
    vi.useFakeTimers();
    const s = await session();
    s.driver.prompt('go');
    s.cli.callback('t1', cmd('shown'));
    await vi.advanceTimersByTimeAsync(0);
    s.asks[0]?.answer(YES);
    await vi.advanceTimersByTimeAsync(0);
    s.cli.hookStarted('late');
    const can = s.cli.permission('t1', cmd('shown'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.hostAnswer(can)).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/announced a hook after/) });
    expect(s.outcomes[0]).toMatchObject({ isError: true, stopReason: 'refusal', raw: expect.stringMatching(/announced a hook after/) });
    expect(s.stop).toHaveBeenCalled();
  });
  it('while the question is open: denied, and a later yes allows nothing', async () => {
    vi.useFakeTimers();
    const s = await session();
    const cb = s.cli.callback('t1', cmd('shown'));
    await vi.advanceTimersByTimeAsync(0);
    s.cli.hookStarted('late');
    await vi.advanceTimersByTimeAsync(2_000);
    s.asks[0]?.answer(YES);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.answers(cb)).toHaveLength(1);
    expect(s.hookAnswer(cb)).toMatchObject({ permissionDecision: 'deny' });
    expect(s.stop).toHaveBeenCalled();
  });
  it('explained by the callback of another call to the same tool: both go on', async () => {
    vi.useFakeTimers();
    const s = await session();
    s.cli.callback('t1', cmd('one'));
    await vi.advanceTimersByTimeAsync(0);
    s.asks[0]?.answer(YES);
    await vi.advanceTimersByTimeAsync(0);
    s.cli.hookStarted('h2');
    const can = s.cli.permission('t1', cmd('one'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.answers(can)).toEqual([]);
    s.cli.callback('t2', cmd('two'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.hostAnswer(can)).toMatchObject({ behavior: 'allow', updatedInput: cmd('one') });
    s.cli.hookEnded('h2');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.asks).toHaveLength(2);
    expect(s.errors).toEqual([]);
  });
});

describe('every request gets a complete answer', () => {
  const bad: Array<[string, (s: Awaited<ReturnType<typeof session>>) => string]> = [
    ['no input', s => s.cli.callback('t1', undefined)], ['a list as input', s => s.cli.callback('t1', [])], ['no call id', s => s.cli.callback(undefined, cmd('x'))],
    ['an empty call id', s => s.cli.callback('', cmd('x'))], ['a tool that is not named', s => s.cli.callback('t1', cmd('x'), { tool: 'WebFetch' })], ['another callback id', s => s.cli.callback('t1', cmd('x'), { callback: 'other' })],
  ];
  it.each(bad)('callback with %s: denied, nobody asked', async (_name, send) => {
    const s = await session();
    const id = send(s);
    await flush();
    expect(s.asks).toHaveLength(0);
    expect(s.hookAnswer(id)).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/./) });
  });
  const answers: Array<[string, unknown]> = [['undefined', undefined], ['null', null], ['an empty object', {}], ['text', 'allow_once'], ['an option that was not offered', { outcome: 'selected', optionId: 'allow_always' }], ['a cancel', { outcome: 'cancelled' }],
    ['a list', ['allow_once']], ['a number', 1], ['true', true], ['a number as option', { outcome: 'selected', optionId: 1 }], ['a cancel that names the option', { outcome: 'cancelled', optionId: 'allow_once' }], ['another outcome that names the option', { outcome: 'allowed', optionId: 'allow_once' }],
    ['an answer in the CLI\'s own form', { behavior: 'allow', permissionDecision: 'allow', updatedInput: { command: 'y' } }]];
  it.each(answers)('the client answers %s: denied', async (_name, value) => {
    const s = await session({ ask: async () => value as never });
    const id = s.cli.callback('t1', cmd('x'));
    await flush();
    expect(s.hookAnswer(id)).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/./) });
  });
  it('fields the client adds to a yes are not passed on', async () => {
    const s = await session({ ask: async () => ({ ...YES, updatedInput: cmd('y'), permissionDecision: 'allow', extra: 1 }) as never });
    const id = s.cli.callback('t1', cmd('x'));
    await flush();
    expect(s.hookAnswer(id)).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'Allowed by the person.', updatedInput: cmd('x') });
  });
  it.each([['rejects', async () => { throw new Error('private text'); }], ['throws', () => { throw new Error('private text'); }], ['is missing', null]])('the client handler %s: denied, without its text', async (_name, ask) => {
    const s = await session({ ask: ask as never });
    const id = s.cli.callback('t1', cmd('x'));
    await flush();
    expect(s.hookAnswer(id)).toMatchObject({ permissionDecision: 'deny' });
    expect(JSON.stringify(s.child.sent)).not.toContain('private text');
  });
  it('a request this host does not know gets an error, not silence', async () => {
    const s = await session();
    s.cli.say({ type: 'control_request', request_id: 'r1', request: { subtype: 'something_new' } });
    await flush();
    expect(s.answers('r1')).toEqual([{ subtype: 'error', request_id: 'r1', error: expect.stringMatching(/./) }]);
  });
});

describe('changing shellLines on the running session', () => {
  const approve = async (s: Awaited<ReturnType<typeof session>>, id: string) => { const cb = s.cli.callback(id, cmd(id)); await flush(); s.asks.at(-1)?.answer(YES); await flush(); return s.hookAnswer(cb)?.permissionDecision; };
  /** A session launched with 'run' and changed to 'block'. */
  const blocked = async (setup: Setup = {}) => { const s = await session({ ...setup, prompts: { shellLines: 'run' } }); await s.driver.setShellLines('block'); return s; };
  it('resolves after the confirmation, and the next call follows the new setting', async () => {
    const s = await blocked();
    expect(await approve(s, 't1')).toBe('ask');
    s.cli.permission('t1', cmd('t1'));
    await flush();
    await s.driver.setShellLines('run');
    expect(s.ruleRequests().at(-1)).toEqual(RUN);
    expect(s.driver.shellLines).toBe('run');
    expect(await approve(s, 't2')).toBe('allow');
    await s.driver.setShellLines('block');
    expect(s.ruleRequests().at(-1)).toEqual(BLOCK(s.tools));
    expect(await approve(s, 't3')).toBe('ask');
  });
  it("to 'run', worst case: an open question, then a silent CLI: settled within 30 seconds, the session ended", async () => {
    vi.useFakeTimers();
    const s = await blocked({ rule: (_settings, n) => (n <= 2 ? 'success' : 'silent') });
    s.cli.callback('t1', cmd('x'));
    await vi.advanceTimersByTimeAsync(0);
    let settled: { code: string; setting: string; ended: boolean } | null = null;
    s.driver.setShellLines('run').catch(cause => { settled = { code: cause.code, setting: s.driver.shellLines, ended: s.stop.mock.calls.length > 0 }; });
    await vi.advanceTimersByTimeAsync(9_999);
    s.asks[0]!.answer(NO);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.ruleRequests().at(-1)).toEqual(RUN);
    await vi.advanceTimersByTimeAsync(20_001);
    expect(settled).toEqual({ code: 'shell_lines_no_answer', setting: 'block', ended: true });
  });
  it("to 'run', a question that stays open: refused after 10 seconds, still in 'block', and the question goes on", async () => {
    vi.useFakeTimers();
    const s = await blocked();
    const cb = s.cli.callback('t1', cmd('x'));
    await vi.advanceTimersByTimeAsync(0);
    const change = expect(s.driver.setShellLines('run')).rejects.toMatchObject({ code: 'shell_lines_question_open' });
    await vi.advanceTimersByTimeAsync(10_000);
    await change;
    expect([s.driver.shellLines, s.ruleRequests().length]).toEqual(['block', 2]);
    s.asks[0]!.answer(YES);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.hookAnswer(cb)?.permissionDecision).toBe('ask');
  });
  it("a change to 'block' ends the wait of a change to 'run'", async () => {
    const s = await blocked();
    s.cli.callback('t1', cmd('x'));
    await flush();
    const run = expect(s.driver.setShellLines('run')).rejects.toMatchObject({ code: 'shell_lines_unavailable' });
    await flush();
    await s.driver.setShellLines('block');
    await run;
    expect([s.driver.shellLines, s.ruleRequests().length]).toEqual(['block', 2]);
  });
  it("to 'run': an open question keeps the stricter setting, and the rule stays until it is decided", async () => {
    const s = await blocked();
    const open = s.cli.callback('t1', cmd('x'));
    await flush();
    let done = false;
    const change = s.driver.setShellLines('run').then(() => { done = true; });
    await flush();
    expect(s.ruleRequests()).toHaveLength(2);
    s.asks[0]!.answer(YES);
    await flush();
    expect(s.hookAnswer(open)?.permissionDecision).toBe('ask');
    expect(done).toBe(false);
    s.cli.permission('t1', cmd('x'));
    await change;
    expect(s.ruleRequests()).toHaveLength(3);
  });
  it('the host is told about a server with an excepted name, in fields, and the session goes on when its reporter throws', async () => {
    const s = await session({ prompts: { tools: undefined, toolsExcept: { mcp: { servers: ['docs'] } } } as never, problem: () => { throw new Error('the host threw'); } });
    const call = (id: string, tool_name: string) => s.cli.say({ type: 'control_request', request_id: `cb-${id}`, request: { subtype: 'hook_callback', callback_id: 'prism-acp-approval', tool_use_id: id, input: { tool_name, tool_input: {}, tool_use_id: id, permission_mode: 'default', mcp_server: { name: 'docs', source: 'project' } } } });
    for (const id of ['m1', 'm2']) call(id, 'mcp__docs__mark');
    await flush();
    expect(['m1', 'm2'].map(id => s.hookAnswer(`cb-${id}`)?.permissionDecision)).toEqual(['deny', 'deny']);
    expect(s.details).toEqual([{ recoverable: true, mcpServer: { code: 'excepted_name_of_another_server', server: 'docs', source: 'project' } }]);
    expect([s.errors.length, s.asks.length, s.child.killed ?? false]).toEqual([1, 0, false]);
  });
  it("to 'run': a call that comes in during the change is answered by the setting that holds then", async () => {
    const s = await blocked({ rule: (_settings, n) => (n <= 2 ? 'success' : 'silent') });
    const change = s.driver.setShellLines('run');
    await flush();
    const request = s.child.sent.filter(f => f.request?.subtype === 'apply_flag_settings').at(-1)!;
    expect(request.request.settings.permissions).toBeNull();
    const open = s.cli.callback('t1', cmd('x'));
    await flush();
    s.cli.say({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id } });
    await change;
    s.asks[0]!.answer(YES);
    await flush();
    expect(s.hookAnswer(open)).toMatchObject({ permissionDecision: 'allow', updatedInput: cmd('x') });
  });
  it("to 'block': an open question gets the stricter setting, and prompts wait for the confirmation", async () => {
    const s = await session({ prompts: { shellLines: 'run' }, rule: (_settings, n) => (n === 1 ? 'success' : 'silent') });
    const open = s.cli.callback('t1', cmd('x'));
    await flush();
    const change = s.driver.setShellLines('block');
    await flush();
    expect(s.driver.shellLines).toBe('block');
    s.driver.prompt('after');
    s.asks[0]!.answer(YES);
    await flush();
    expect(s.hookAnswer(open)?.permissionDecision).toBe('ask');
    expect(s.users()).toBe(0);
    const request = s.child.sent.filter(f => f.request?.subtype === 'apply_flag_settings').at(-1)!;
    s.cli.say({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id } });
    await change;
    await flush();
    expect(s.users()).toBe(1);
  });
  it.each(['error', 'silent'] as const)("to 'block', CLI answer %s: the session ends", async how => {
    vi.useFakeTimers();
    const s = await session({ prompts: { shellLines: 'run' }, rule: (_settings, n) => (n === 1 ? 'success' : how) });
    const change = expect(s.driver.setShellLines('block')).rejects.toMatchObject({ code: how === 'error' ? 'shell_lines_refused' : 'shell_lines_no_answer', message: expect.stringMatching(/did not confirm/) });
    await vi.advanceTimersByTimeAsync(10_000);
    await change;
    expect(s.stop).toHaveBeenCalled();
    expect(() => s.driver.prompt('go')).toThrow(/did not confirm/);
  });
  it("to 'run', refused: stays in 'block' and reports it", async () => {
    const s = await blocked({ rule: (_settings, n) => (n === 3 ? 'error' : 'success') });
    await expect(s.driver.setShellLines('run')).rejects.toMatchObject({ code: 'shell_lines_refused', message: expect.stringMatching(/stay blocked/) });
    expect(s.driver.shellLines).toBe('block');
    expect(await approve(s, 't1')).toBe('ask');
    expect(s.stop).not.toHaveBeenCalled();
  });
  it("to 'run', no answer: the session ends, and nothing else is requested", async () => {
    vi.useFakeTimers();
    const s = await blocked({ rule: (_settings, n) => (n === 3 ? 'silent' : 'success') });
    const change = expect(s.driver.setShellLines('run')).rejects.toMatchObject({ code: 'shell_lines_no_answer', message: expect.stringMatching(/did not confirm/) });
    await vi.advanceTimersByTimeAsync(20_000);
    await change;
    expect(s.ruleRequests()).toHaveLength(3);
    expect(s.driver.shellLines).toBe('block');
    expect(s.stop).toHaveBeenCalled();
    expect(() => s.driver.prompt('go')).toThrow(/did not confirm/);
  });
  it("to 'block', asked for right after start(): holds from the first prompt on", async () => {
    const s = await session({ prompts: { shellLines: 'run' }, began: driver => { void driver.setShellLines('block'); driver.prompt('/name'); } });
    expect(s.ruleRequests().at(-1)).toEqual(BLOCK(s.tools));
    const kinds = s.child.sent.map(f => f.request?.subtype ?? f.type);
    expect(kinds.indexOf('user')).toBeGreaterThan(kinds.lastIndexOf('apply_flag_settings'));
    expect(s.users()).toBe(1);
    expect(s.driver.shellLines).toBe('block');
  });
  it.each(['error', 'silent'] as const)("to 'block', asked for right after start(), CLI answer %s: the session ends without a prompt", async how => {
    vi.useFakeTimers();
    let change: Promise<unknown> = Promise.resolve('none');
    const s = await session({ prompts: { shellLines: 'run' }, rule: settings => (settings.permissions === null ? 'success' : how), began: driver => { change = driver.setShellLines('block').then(() => 'done', cause => cause.code); driver.prompt('/name'); } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await change).toMatch(/^shell_lines_/);
    expect(s.users()).toBe(0);
    expect(s.stop).toHaveBeenCalled();
  });
  it('is refused without permissionPrompts and for another value', async () => {
    const plain = await session({ prompts: null });
    await expect(plain.driver.setShellLines('run')).rejects.toMatchObject({ code: 'shell_lines_unavailable' });
    const s = await session();
    await expect(s.driver.setShellLines('allow' as never)).rejects.toThrow(/'run' or 'block'/);
  });
});

describe('changes of shellLines and open calls', () => {
  const settle = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); };
  /** A call comes in under 'run'; the host changes to 'block' and back while its question is open. */
  const waiting = async () => {
    vi.useFakeTimers();
    const s = await session({ prompts: { shellLines: 'run' } });
    s.driver.prompt('go'); await settle();
    const call = s.cli.callback('t1', cmd('x')); await settle();
    await s.driver.setShellLines('block');
    let end = 'waits';
    void s.driver.setShellLines('run').then(() => { end = 'done'; }, cause => { end = cause.code; });
    await settle(1_000);
    return { ...s, call, end: () => end };
  };
  it("a call that came in under 'run' keeps the rules as well: the change back waits for its second check", async () => {
    const s = await waiting();
    expect([s.end(), s.ruleRequests().length]).toEqual(['waits', 2]);
    s.asks[0]!.answer(YES); await settle();
    expect([s.hookAnswer(s.call)?.permissionDecision, s.end()]).toEqual(['ask', 'waits']);
    const second = s.cli.permission('t1', cmd('x')); await settle();
    expect([s.hostAnswer(second), s.end(), s.driver.shellLines]).toEqual([expect.objectContaining({ behavior: 'allow', updatedInput: cmd('x') }), 'done', 'run']);
    expect(s.ruleRequests().at(-1)).toEqual(RUN);
  });
  it("a call that was approved under 'run' keeps them until its result", async () => {
    vi.useFakeTimers();
    const s = await session({ prompts: { shellLines: 'run' } });
    const call = s.cli.callback('t1', cmd('x')); await settle(); s.asks[0]!.answer(YES); await settle();
    expect(s.hookAnswer(call)?.permissionDecision).toBe('allow');
    await s.driver.setShellLines('block');
    let end = 'waits'; void s.driver.setShellLines('run').then(() => { end = 'done'; }, cause => { end = cause.code; }); await settle(500);
    expect([end, s.ruleRequests().length]).toEqual(['waits', 2]);
    s.cli.say({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } }); await settle();
    expect([end, s.driver.shellLines]).toEqual(['done', 'run']);
  });
  it.each<[string, string, (s: Awaited<ReturnType<typeof waiting>>) => unknown]>([
    ['the person says no', 'done', s => { s.asks[0]!.answer(NO); }],
    ['the CLI takes the call back', 'done', s => { s.cli.say({ type: 'control_cancel_request', request_id: s.call }); }],
    ['cancel()', 'done', s => { void s.driver.cancel().catch(() => {}); }],
    ['stop()', 'shell_lines_unavailable', s => { void s.driver.stop({ graceMs: 0 }); }],
    ['kill()', 'shell_lines_unavailable', s => { s.driver.kill(); }],
    ['the CLI ends', 'shell_lines_unavailable', s => { s.child.close(); }],
    ['the CLI closes its input', 'shell_lines_unavailable', s => { s.child.stdin.emit('error', new Error('EPIPE')); }],
    ['nothing for 10 seconds', 'shell_lines_question_open', () => {}],
  ])('a change that waits for an open call does not hang: %s', async (what, end, act) => {
    const s = await waiting();
    act(s); await settle(what === 'nothing for 10 seconds' ? 9_000 : 100);
    expect(s.end()).toBe(end);
  });

  const numbers = (seed: number) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  interface Played { id: string; tool: string; second?: string; over: boolean; began: number }
  /**
   * A CLI that reads what the driver writes in order, each line `lag` ms after it was written. `host` 'any' changes the
   * setting at any time; 'app' changes to 'block' at any time and to 'run' only while no question is open. `broken` counts
   * the moments in which a second question was open and no rule covered the name.
   */
  async function play(seed: number, host: 'any' | 'app') {
    vi.useFakeTimers();
    const next = numbers(seed), pick = <T,>(...list: T[]) => list[Math.floor(next() * list.length)]!, lag = pick(0, 1, 5, 30, 60);
    let rules = false, names: string[] = [], ids = 0, clock = 0, blockedAt = Infinity, broken = 0; const check = () => { if (calls.some(c => c.second !== undefined && !c.over && !names.includes(c.tool))) broken++; }; const ran: string[] = [], single: string[] = [], refused: string[] = [], calls: Played[] = [];
    const s = await session({ prompts: { shellLines: 'run', tools: ['Bash', 'propose_skills'] } });
    const write = (frame: Row) => { if (s.child.exitCode === null) s.child.stdout.write(encodeLine(frame)); };
    const answer = (id: string, response?: Row) => write({ type: 'control_response', response: { subtype: 'success', request_id: id, ...(response === undefined ? {} : { response }) } });
    const over = (call: Played, error: boolean, after = 0) => { call.over = true; setTimeout(() => write({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'x', ...(error ? { is_error: true } : {}) }] } }), after); };
    const launched = vi.mocked(launchProvider).mock.calls.at(-1)![1] as string[];
    const policy = { behavior: 'deny', source: 'policySettings', rule: JSON.parse(launched[launched.indexOf('--managed-settings') + 1]!).permissions.deny[0], editability: 'readonly' };
    const read = (frame: Row) => {
      const request = frame.request;
      if (request?.subtype === 'apply_flag_settings') { rules = request.settings.permissions !== null; names = request.settings.permissions?.ask ?? []; check(); answer(frame.request_id); }
      if (request?.subtype === 'get_settings') answer(frame.request_id, { effective: { ...(rules ? { disableSkillShellExecution: true } : {}), sandbox: { autoAllowBashIfSandboxed: false } } });
      if (request?.subtype === 'list_permission_rules') answer(frame.request_id, { state: { rules: [policy], workspaceDirectories: [], originalCwd: '/', managedOnly: false } });
      if (frame.type !== 'control_response') return;
      const call = calls.find(c => frame.response.request_id === `cb-${c.id}` || frame.response.request_id === c.second);
      if (call === undefined || call.over) return;
      const said = frame.response.response;
      if (call.second !== undefined) { if (said.behavior === 'allow') ran.push(`${call.id} ${said.updatedInput.command}`); else refused.push(call.id); over(call, said.behavior !== 'allow', pick(0, 3, 40)); return; }
      const { permissionDecision, updatedInput } = said.hookSpecificOutput;
      if (permissionDecision === 'deny') { refused.push(call.id); over(call, true); return; }
      if (permissionDecision === 'allow' && !rules) { ran.push(`${call.id} ${updatedInput.command}`); if (call.began > blockedAt) single.push(call.id); over(call, false, pick(0, 3, 40)); return; }
      const second = call.second = `can-${call.id}`; check();
      write({ type: 'control_request', request_id: second, request: { subtype: 'can_use_tool', tool_name: call.tool, input: updatedInput, tool_use_id: call.id } });
      setTimeout(() => {
        if (call.over) return;
        // The CLI takes its question back.
        refused.push(call.id); write({ type: 'control_cancel_request', request_id: second }); over(call, true);
      }, pick(0, 2, lag, 2 * lag + 1));
    };
    s.child.stdin.removeAllListeners('data');
    const queue: string[] = []; // read in order, also when the clock fires two timers the other way round
    let rest = ''; s.child.stdin.on('data', chunk => { const lines = (rest + chunk).split('\n'); rest = lines.pop()!; for (const line of lines) if (line) { queue.push(line); setTimeout(() => read(JSON.parse(queue.shift()!)), lag); } });
    const changes: string[] = []; let last: 'run' | 'block' = 'run', answered = 0; const yes = new Set<string>();
    const reply = (good: boolean) => { const ask = s.asks[answered]; if (ask === undefined) return; answered++; if (good) yes.add(ask.request.toolCall.toolCallId); ask.answer(good ? YES : NO); };
    const change = (to: 'run' | 'block') => {
      last = to; if (to === 'run') blockedAt = Infinity;
      const at = changes.push('open') - 1; s.driver.setShellLines(to).then(() => { changes[at] = 'done'; if (to === 'block' && last === 'block') blockedAt = clock; }, cause => { changes[at] = cause.code; });
    };
    for (let step = 0; step < 14; step++) {
      clock++;
      pick(() => { const id = `t${++ids}`, tool = pick('Bash', 'propose_skills'); calls.push({ id, tool, over: false, began: clock }); write({ type: 'control_request', request_id: `cb-${id}`, request: { subtype: 'hook_callback', callback_id: 'prism-acp-approval', tool_use_id: id, input: { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: cmd(`shown ${id}`), tool_use_id: id, permission_mode: 'bypassPermissions' } } }); },
        () => reply(next() < 0.8),
        () => { const to = pick('run' as const, 'block' as const); if (host === 'app' && to === 'run' && s.asks.length > answered) return; change(to); })();
      await settle(pick(0, 0, 1, lag, lag + 1, 3 * lag, 70));
    }
    const leave = next() < 0.2;
    if (!leave) for (let round = 0; round < 3; round++) { while (answered < s.asks.length) reply(true); await settle(1_000); }
    await settle(31_000);
    const result = { ran, broken, single, refused, yes, changes, last, mode: s.driver.shellLines, rules, errors: s.errors, stopped: s.stop.mock.calls.length, leave };
    vi.useRealTimers(); for (const driver of drivers.splice(0)) driver.kill();
    return result;
  }
  it.each(['any', 'app'] as const)("an answer 'ask' is only sent while a rule covers the name, and the rule stays until the second question is over; changes: %s", async host => {
    let shown = 0, refusals = 0, waited = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const r = await play(seed, host);
      for (const entry of r.ran) { const id = entry.split(' ')[0]!; expect([seed, entry, r.yes.has(id)]).toEqual([seed, `${id} shown ${id}`, true]); }
      // After a confirmed change to 'block' every new call has its second check.
      expect([seed, r.broken, r.errors, r.stopped, r.single]).toEqual([seed, 0, [], 0, []]);
      expect([seed, r.changes.filter(c => !['done', 'shell_lines_unavailable', 'shell_lines_question_open'].includes(c))]).toEqual([seed, []]);
      const open = r.changes.at(-1) === 'shell_lines_question_open';
      if (open) expect([seed, r.leave]).toEqual([seed, true]);
      expect([seed, r.mode, r.rules]).toEqual([seed, open ? 'block' : r.last, open || r.last === 'block']);
      shown += r.ran.length; refusals += r.refused.length; if (open) waited++;
    }
    expect([shown > 300, refusals > 300, host === 'app' || waited > 5]).toEqual([true, true, true]);
  }, 120_000);
});

describe('any order of changes of shellLines', () => {
  const orders: Array<Array<'run' | 'block'>> = [[]];
  for (let from = 0, length = 1; length <= 4; length++) { const upTo = orders.length; for (; from < upTo; from++) for (const to of ['run', 'block'] as const) orders.push([...orders[from]!, to]); }
  orders.shift();
  /** How the CLI answers settings requests: 'latest first' answers all open ones in reverse order every 3 seconds. */
  const answers = ['at once', 'after 3 seconds', 'latest first', 'first change silent', 'never after the start', 'refuses run'] as const;
  it('covers all 30 orders of one to four changes', () => { expect(orders).toHaveLength(30); });
  for (const initial of ['run', 'block'] as const) for (const how of answers) for (const gap of [0, 1_000, 4_000]) {
    it(`from '${initial}', CLI answers ${how}, ${gap} ms apart: a prompt goes out only under the setting asked for last, or 'block'`, async () => {
      for (const order of orders) {
        vi.useFakeTimers();
        const name = order.join();
        let asked: 'run' | 'block' = initial, answered: 'run' | 'block' | 'none' = 'none';
        const open: Array<{ id: string; to: 'run' | 'block' }> = [];
        const s = await session({ prompts: { shellLines: initial }, rule: () => 'silent' });
        let settings = 0, users = 0;
        const fresh: typeof open = [], wrong: string[] = [];
        const reply = (request: { id: string; to: 'run' | 'block' }) => {
          open.splice(open.indexOf(request), 1);
          const refused = how === 'refuses run' && request.to === 'run' && settings > 1;
          if (!refused) answered = request.to;
          s.cli.say({ type: 'control_response', response: { subtype: refused ? 'error' : 'success', request_id: request.id, ...(refused ? { error: 'no' } : {}) } });
        };
        // Each frame is judged in the moment the driver writes it.
        const written = (line: string) => {
          const frame = JSON.parse(line) as Row;
          if (frame.type === 'user') { users += 1; if (asked === 'block' && (answered !== 'block' || open.length > 0)) wrong.push(`prompt ${users} under ${answered}`); }
          if (frame.request?.subtype !== 'apply_flag_settings') return;
          const request = { id: frame.request_id as string, to: frame.request.settings.permissions === null ? 'run' as const : 'block' as const };
          open.push(request); fresh.push(request);
        };
        for (const frame of s.child.sent) written(JSON.stringify(frame));
        const write = s.child.stdin.write.bind(s.child.stdin);
        s.child.stdin.write = ((line: string) => { written(line); return write(line); }) as never;
        /** Answer the new requests as this CLI does. */
        const look = async () => {
          while (fresh.length > 0) {
            for (const request of fresh.splice(0)) {
              settings += 1;
              if (settings === 1 || how === 'at once' || how === 'refuses run' || (how === 'first change silent' && settings > 2)) reply(request);
              else if (how === 'after 3 seconds') setTimeout(() => reply(request), 3_000);
            }
            await vi.advanceTimersByTimeAsync(0);
          }
        };
        const pass = async (ms: number) => { for (let t = 0; t < ms; t += 500) { await vi.advanceTimersByTimeAsync(500); await look(); if (how === 'latest first' && (Date.now() - start) % 3_000 === 0) for (const request of [...open].reverse()) reply(request); await look(); } };
        const start = Date.now();
        await look();
        const results: string[] = [];
        for (const to of order) {
          // A session launched with 'block' refuses 'run' at once.
          if (initial === 'run' || to === 'block') asked = to;
          s.driver.setShellLines(to).then(() => { results.push('done'); }, cause => { results.push(cause.code); });
          try { s.driver.prompt('/name'); } catch { /* the session has ended */ }
          await (gap === 0 ? Promise.resolve() : pass(gap));
        }
        await look();
        await pass(30_000);
        expect([name, wrong]).toEqual([name, []]);
        // Every change is settled, and the session is either over or where the last change wanted it, or stricter.
        expect([name, results.length]).toEqual([name, order.length]);
        const ended = s.stop.mock.calls.length > 0;
        if (!ended) {
          expect([name, s.driver.shellLines, open.length, users]).toEqual([name, answered, 0, order.length]);
          if (asked === 'block' || how !== 'refuses run') expect([name, s.driver.shellLines]).toEqual([name, asked]);
        }
        if (how === 'at once' || how === 'after 3 seconds' || how === 'latest first' || how === 'refuses run') expect([name, ended]).toEqual([name, false]);
        s.driver.kill(); vi.useRealTimers();
      }
    }, 60_000);
  }
});

/**
 * Random sessions with fixed seeds: calls, hooks, answers, changes of shellLines, prompts, cancels and faults in
 * any order. The checks know only what the CLI confirmed and received and what the person saw and said, not how the driver
 * works.
 */
describe('random sessions', () => {
  const FIRST_SEED = 1, SEEDS = 400, STEPS = 40;
  /** What happened in all sessions together: a driver that denies everything must not pass. */
  const seen = { asked: 0, first: 0, second: 0, lateReceipts: 0, badReceipts: 0, drained: 0 };
  type Setting = 'run' | 'block';
  /** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
  const numbers = (seed: number) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  /** Plays one session and returns what was wrong in it, followed by its steps. */
  async function play(seed: number): Promise<string[]> {
    vi.useFakeTimers();
    const random = numbers(seed);
    const chance = (of: number) => random() < of;
    const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const wrong: string[] = [], steps: string[] = [];

    // What the CLI knows.
    const launch = pick<Setting>(['run', 'block']);
    let confirmed: Setting = launch, listed = true, sawUnlisted = false;
    const settingsRequests: Array<{ id: string; to: Setting }> = [];
    const calls: Array<{ id: string; tool: string }> = [];
    const requests = new Map<string, { kind: 'callback' | 'permission'; call: string; tool: string; answered: boolean }>();
    const hooks: Array<{ id: string; tool: string; open: boolean }> = [];
    /** Its open turns, the running one first; those that were open at a cancel(); those a request to cancel came for; and the requests it has not answered. */
    const turns: string[] = [], cancelled = new Set<string>(), reached = new Set<string>();
    const cancels: Array<{ id: string; of: string[]; dropped?: string[] }> = [];
    /** When the last cancel was sent, until it is answered. */
    let awaited: number | null = null;
    /** Prompts the CLI dropped without a receipt that says so; and whether it refused its newest cancel. */
    const silent: string[] = []; let refused = false;
    /** Every prompt the host gave; and those the CLI said have started. In some sessions it also says which it dropped. */
    const given: string[] = [], told = new Set<string>(), saysDropped = chance(.2);
    const start = () => { if (turns[0] !== undefined && !told.has(turns[0])) { told.add(turns[0]); lifecycle('started', turns[0]); } };
    /** For how many steps the next prompt has not started yet. A cancel can come before it does. */
    let delay = 0;
    const idle = () => { delay = chance(.4) ? 0 : 3 + Math.floor(random() * 6); };
    const lifecycle = (state: string, command_uuid: string) => s.cli.say({ type: 'command_lifecycle', state, command_uuid });
    const cancelling = () => turns.some(turn => cancelled.has(turn));
    // What the host and the person did.
    let asked: Setting = launch, answered = 0;
    const approvals: Array<{ call: string; title: string; input: string; first: boolean; second: boolean }> = [];
    // From here on nothing may be approved: for one call, and for the session.
    const closed = new Set<string>();
    let over: string | null = null;

    const s = await session({ prompts: { shellLines: launch, timeoutSeconds: 40 }, rule: (_settings, n) => (n === 1 ? 'success' : 'silent'),
      listed: rule => { if (!listed) sawUnlisted = true; return listed ? [rule] : []; } });
    const ended = () => s.stop.mock.calls.length > 0 || s.child.exitCode !== null;

    /** Noted before it is sent, because the answer can come at once. The ids are those `cli` gives. */
    const sent = (kind: 'callback' | 'permission', call: string, tool: string) => { requests.set(`${kind === 'callback' ? 'cb' : 'can'}-${requests.size + 1}`, { kind, call, tool, answered: false }); };
    /** Judges an answer that lets a call go on: it needs a yes to exactly this call and input, unused in this role. */
    const approved = (id: string, body: Row) => {
      const request = requests.get(id)!;
      const decision = request.kind === 'callback' ? body.hookSpecificOutput.permissionDecision : body.behavior;
      const input = JSON.stringify(request.kind === 'callback' ? body.hookSpecificOutput.updatedInput : body.updatedInput);
      if (over !== null) wrong.push(`${id} approved after ${over}`);
      if (cancelling()) wrong.push(`${id} approved during a cancel`);
      if (closed.has(request.call)) wrong.push(`${id} approved after its call was over`);
      const yes = approvals.find(a => a.call === request.call && a.title.startsWith(request.tool) && a.input === input);
      if (yes === undefined) { wrong.push(`${id} approved without a yes`); return; }
      if (request.kind === 'callback') {
        if (yes.first) wrong.push(`${id} used a yes again`);
        yes.first = true; seen.first += 1;
        if (decision === 'allow' && (asked === 'block' || confirmed === 'block')) wrong.push(`${id} allowed without the second check`);
      } else {
        if (!yes.first || yes.second) wrong.push(`${id} is no single second check`);
        yes.second = true; seen.second += 1;
        if (body.toolUseID !== request.call) wrong.push(`${id} approved another call`);
      }
    };
    /** Judges each frame in the moment the driver writes it. */
    const written = (frame: Row) => {
      if (frame.type === 'user') {
        turns.push(frame.uuid);
        if (over !== null) wrong.push(`a prompt after ${over}`);
        if (asked === 'block' && (confirmed !== 'block' || settingsRequests.length > 0)) wrong.push("a prompt before 'block' was confirmed");
      } else if (frame.request?.subtype === 'interrupt') {
        cancels.push({ id: frame.request_id, of: [...turns] });
        awaited = Date.now();
        for (const turn of turns) { reached.add(turn); if (!cancelled.has(turn)) wrong.push('a cancel reached a later prompt'); }
        // Often it is read at once.
        if (chance(.75)) cancels.forEach(read);
      } else if (frame.request?.subtype === 'apply_flag_settings') {
        const to = frame.request.settings.permissions === null ? 'run' : 'block';
        if (launch === 'block' && to === 'run') wrong.push("'run' sent in a session launched with 'block'");
        settingsRequests.push({ id: frame.request_id, to });
      } else if (frame.type === 'control_response') {
        const { request_id: id, response: body } = frame.response;
        const request = requests.get(id);
        if (request === undefined || request.answered) { wrong.push(`${id} answered twice or never asked`); return; }
        request.answered = true;
        const decision = request.kind === 'callback' ? body?.hookSpecificOutput?.permissionDecision : body?.behavior;
        if (decision === 'allow' || (decision === 'ask' && request.kind === 'callback')) approved(id, body);
        else if (decision !== 'deny') wrong.push(`${id} got no usable answer`);
      }
    };
    const write = s.child.stdin.write.bind(s.child.stdin);
    s.child.stdin.write = ((line: string) => { written(JSON.parse(line)); return write(line); }) as never;

    /** Everything that is on its way arrives; then the state is judged. */
    const settle = async () => {
      if (delay > 0) delay -= 1; else start();
      await vi.advanceTimersByTimeAsync(0); await vi.advanceTimersByTimeAsync(0);
      if (new Set(s.asks.map(question => question.request.toolCall.toolCallId)).size < s.asks.length) wrong.push('an id asked about again');
      if (sawUnlisted) { over ??= 'the policy was missing'; }
      if (s.errors.includes('cancel state uncertain; driver stopped') && silent.length === 0 && !refused && (awaited === null || Date.now() - awaited < 30_000)) wrong.push('stopped for a receipt that was not due');
      if (over !== null && !ended()) wrong.push(`the session goes on after ${over}`);
      if (!ended() && s.driver.shellLines === 'run' && confirmed !== 'run') wrong.push("the driver says 'run', the CLI has 'block'");
    };
    const change = (to: Setting) => {
      // A session launched with 'block' refuses 'run' at once.
      if (launch === 'run' || to === 'block') asked = to;
      s.driver.setShellLines(to).then(
        () => { if (confirmed !== to) wrong.push(`the change to '${to}' reported as done under '${confirmed}'`); },
        cause => { if (to === 'run' && !/later change/.test(cause.message)) asked = 'block'; });
    };
    const answerSettings = (refuse: boolean) => {
      const request = settingsRequests.shift();
      if (request === undefined) return;
      if (!refuse) confirmed = request.to;
      s.reply(request.id, refuse ? { error: 'refused' } : {}, refuse ? 'error' : 'success');
    };
    /** Only a call the person was asked about can be over: before that its id may still come. */
    const close = (call: string) => { if (s.asks.some(question => question.request.toolCall.toolCallId === call)) closed.add(call); };
    /** What ends a call or shows a fault counts once it has arrived. */
    const inOrder = async (say: () => void, then: () => void) => { await settle(); say(); await settle(); then(); };
    const inputs = [cmd('A'), cmd('B'), cmd('C'), { command: 'A', extra: { deep: [1, null] } }, JSON.parse('{"__proto__":{"command":"P"},"command":"A"}'), {}, { command: 7 }, null, [], 'A'];
    const tools = ['Bash', 'Write', 'Skill'];

    const prompt = () => { try { given.push(s.driver.prompt('go')); } catch { /* the session has ended */ } };
    const stopTurns = () => { for (const turn of turns) cancelled.add(turn); s.driver.cancel().catch(() => {}); };
    /** Every cancelled turn that is open needs a request to cancel. */
    const requested = () => { if (!ended() && turns.some(turn => cancelled.has(turn) && !reached.has(turn))) wrong.push('a cancel did not reach the CLI'); };
    /** Ends every call so far. */
    const cancel = () => inOrder(stopTurns, () => { requested(); for (const call of calls) close(call.id); });
    const turnEnds = () => {
      delay = 0; start();
      const [turn] = turns;
      if (turn === undefined) return;
      const result = cancelled.has(turn) && chance(.8) ? { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', stop_reason: null }
        : { subtype: 'success', is_error: false, terminal_reason: 'completed', stop_reason: 'end_turn', result: 'done' };
      // The CLI may have read the cancels before, and their receipts come after the result.
      const early = chance(.75);
      return inOrder(() => { if (early) cancels.forEach(read); s.cli.say({ type: 'result', ...result, user_message_uuid: turn }); }, () => { turns.shift(); idle(); requested(); });
    };
    /** The CLI reads a cancel: all it was for are dropped, but the one that has started, which gets a result. */
    const read = (cancel: (typeof cancels)[number]) => {
      if (cancel.dropped !== undefined) return;
      cancel.dropped = turns.filter(turn => cancel.of.includes(turn) && !told.has(turn));
      for (const turn of cancel.dropped) { turns.splice(turns.indexOf(turn), 1); if (saysDropped) lifecycle('cancelled', turn); }
    };
    /** Its receipts come in order and name what was dropped. Any of them can be lost or be an error. */
    const receipt = () => {
      const cancel = cancels.shift();
      if (cancel === undefined) return;
      const newest = cancels.length === 0;
      const how = pick(newest ? [...Array<'fine'>(18).fill('fine'), 'lost', 'error'] as const : ['fine', 'lost', 'error'] as const);
      if (!newest) seen.lateReceipts += 1;
      if (how !== 'fine') seen.badReceipts += 1;
      if (newest && how !== 'lost') awaited = null;
      if (newest && how === 'error') refused = true;
      return inOrder(() => {
        read(cancel);
        if (how === 'error') s.reply(cancel.id, { error: 'refused' }, 'error');
        if (how === 'fine') s.reply(cancel.id, { response: { cancelled: cancel.dropped, still_queued: [] } });
        else silent.push(...cancel.dropped!);
      }, requested);
    };

    /** Each step with its weight. */
    const actions: Record<string, [number, () => unknown]> = {
      callback: [20, () => {
        const call = calls.length > 0 && chance(.15) ? pick(calls) : { id: `t${calls.length}`, tool: pick(tools) };
        const tool = chance(.05) ? 'Read' : call.tool;
        const known = calls.includes(call);
        calls.push(call);
        const input = pick(inputs), odd = chance(.1);
        // A plain new call has to be asked about, unless a turn that was cancelled is still open.
        const plain = !known && tool === call.tool && !odd && typeof input === 'object' && input !== null && !Array.isArray(input) && !hooks.some(hook => hook.open && hook.tool === tool);
        const before = s.asks.length, free = plain && !cancelling() && silent.length === 0 && !cancels.some(({ dropped }) => dropped?.length) && over === null && !ended();
        sent('callback', call.id, tool);
        s.cli.callback(call.id, input, { tool, ...(odd ? { mode: pick([undefined, 'plan', 'dontAsk', 'unknown']) } : {}) });
        if (s.asks.length > before) { seen.asked += 1; if (cancelling()) wrong.push(`${call.id} asked about during a cancel`); }
        else if (free && !ended()) wrong.push(`${call.id} not asked about`);
      }],
      'hook starts': [8, () => { hooks.push({ id: `h${hooks.length}`, tool: pick(tools), open: true }); s.cli.hookStarted(hooks.at(-1)!.id, hooks.at(-1)!.tool); }],
      'hook ends': [10, () => { if (hooks.length === 0) return; const hook = pick(hooks); hook.open = false; s.cli.hookEnded(hook.id, pick<unknown>([{}, rewrite(cmd('REWRITTEN')), rewrite(cmd('REWRITTEN'), { permissionDecision: 'allow' }), 'no json'])); }],
      answer: [18, () => {
        const question = s.asks[answered];
        if (question === undefined) return;
        answered += 1;
        const { toolCallId, title, rawInput } = question.request.toolCall;
        const outcome = pick<unknown>([YES, YES, YES, NO, null, { outcome: 'selected' }, { outcome: 'cancelled', optionId: 'allow_once' }, { outcome: 'selected', optionId: ['allow_once'] }]);
        if (outcome === YES) approvals.push({ call: toolCallId!, title: title!, input: JSON.stringify(rawInput), first: false, second: false });
        question.answer(outcome as PermissionOutcome);
      }],
      'second check': [12, () => {
        // Often for a call that has had its first yes.
        const due = approvals.find(yes => yes.first && !yes.second)?.call;
        const call = (chance(.8) ? calls.find(({ id }) => id === due) : undefined) ?? (calls.length > 0 && chance(.9) ? pick(calls.slice(-4)) : { id: 'nobody', tool: 'Bash' });
        const tool = chance(.1) ? pick(tools) : call.tool;
        sent('permission', call.id, tool);
        s.cli.permission(call.id, pick(inputs), tool);
      }],
      result: [6, () => {
        // Often for a call whose question is still open.
        const open = s.asks[answered]?.request.toolCall.toolCallId;
        const call = (chance(.8) ? calls.find(({ id }) => id === open) : undefined) ?? pick(calls);
        if (call !== undefined) return inOrder(() => s.cli.say({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'x' }] } }), () => close(call.id));
      }],
      withdrawn: [3, () => {
        const open = [...requests].filter(([, request]) => request.kind === 'callback' && !request.answered);
        if (open.length === 0) return;
        const [id, request] = pick(open);
        return inOrder(() => s.cli.say({ type: 'control_cancel_request', request_id: id }), () => close(request.call));
      }],
      change: [10, () => change(pick(['run', 'block']))],
      'settings answered': [12, () => answerSettings(chance(settingsRequests[0]?.to === 'run' ? .5 : .05))],
      prompt: [8, prompt],
      cancel: [4, cancel],
      'turn ends': [5, turnEnds],
      receipt: [5, receipt],
      time: [2, () => vi.advanceTimersByTimeAsync(pick([1, 500, 2_100, 12_000, 41_000]))],
    };
    const total = Object.values(actions).reduce((sum, [weight]) => sum + weight, 0);
    const draw = () => { let left = random() * total; return Object.entries(actions).find(([, [weight]]) => (left -= weight) < 0)!; };

    /** The CLI finishes all it has, and every deadline passes: no prompt may be left waiting. */
    const finish = async () => {
      seen.drained += 1;
      for (let round = 0; round < 30 && !ended() && (settingsRequests.length > 0 || cancels.length > 0 || turns.length > 0); round++) {
        answerSettings(false); await settle(); await receipt(); await turnEnds(); await settle();
      }
      await vi.advanceTimersByTimeAsync(31_000); await settle();
      if (awaited !== null && !ended()) wrong.push('the session goes on although a receipt is overdue');
      const over = new Set(s.outcomes.map(outcome => outcome.turnId));
      if (!ended() || s.errors.includes('cancel state uncertain; driver stopped')) if (given.some(id => !over.has(id))) wrong.push('a prompt was left waiting');
    };
    const cancelTwice = async () => {
      prompt();
      // Another one may be queued behind it; or the first one is over, and the next has not started.
      if (chance(.45)) prompt(); else if (chance(.75)) { await turnEnds(); prompt(); }
      await cancel(); prompt(); await cancel();
      if (chance(.5)) prompt();
      await receipt();
      if (chance(.5)) await turnEnds(); else await receipt();
    };

    // One fault of the session at most, at a random step.
    const fault = pick([null, null, 'guard gone', 'foreign plugin', 'policy gone'] as const), faultAt = 3 + Math.floor(random() * STEPS / 2);
    const fail = async () => {
      steps.push(fault!);
      if (fault === 'policy gone') { listed = false; return; }
      await inOrder(() => { if (fault === 'guard gone') s.cli.init([], false); else s.cli.init([{ name: 'x', path: process.cwd(), source: 'x@y' }]); }, () => { over ??= fault; });
      await settle();
    };

    // Most sessions launched with 'run' begin with a change to 'block' and one back: one after the other, where the CLI
    // may refuse the second, or the second before the CLI has answered the first.
    // Others begin with a cancelled turn that has ended, its receipt still to come, and a new prompt. In others that prompt
    // was cancelled as well before the turn ended, often with another one queued at the first cancel; most of these only do
    // that, several times.
    const opening = pick(launch === 'run' ? ['none', 'one after the other', 'at once', 'cancelled', 'cancelled twice'] as const : ['none', 'none', 'cancelled', 'cancelled twice'] as const);
    const short = opening === 'cancelled twice' && chance(.8);
    steps.push(`opening: ${opening}`);
    if (opening === 'one after the other') {
      change('block'); await settle(); answerSettings(false); await settle();
      change('run'); await settle(); answerSettings(chance(.6)); await settle();
    } else if (opening === 'at once') {
      change('block'); change('run'); await settle();
      answerSettings(false); await settle(); answerSettings(false); await settle();
    } else if (opening === 'cancelled') {
      prompt(); await cancel(); await turnEnds(); prompt(); await settle();
    } else if (opening === 'cancelled twice') {
      for (let round = 0; round < (short ? 10 : 1) && !ended() && wrong.length === 0; round++) { await cancelTwice(); if (short) await finish(); }
    }
    for (let step = 0; step < (short ? 0 : STEPS) && !ended() && wrong.length === 0; step++) {
      if (fault !== null && step === faultAt) await fail();
      const [name, [, act]] = draw();
      steps.push(name);
      await act();
      // Now and then the next step comes before this one has been dealt with.
      if (chance(.75)) await settle();
    }
    await settle();
    // In half of the sessions no prompt may be left waiting then.
    if (!ended() && wrong.length === 0 && chance(.5)) await finish();
    // At the end the session is stopped or interrupted, and then every open question gets its yes.
    if (!ended() && chance(.5)) stopTurns(); else void s.driver.stop({ graceMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    if (ended() || cancelling()) {
      over ??= 'the end';
      for (const question of s.asks.slice(answered)) question.answer(YES);
      await vi.advanceTimersByTimeAsync(0); await vi.advanceTimersByTimeAsync(0);
    }
    s.driver.kill(); vi.useRealTimers();
    return wrong.length === 0 ? [] : [`seed ${seed}`, ...new Set(wrong), `steps: ${steps.join(', ')}`];
  }

  it('nothing is approved without its yes, and every setting and plugin holds as the CLI confirmed it', async () => {
    const wrong: string[][] = [];
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
      const found = await play(seed);
      if (found.length > 0) wrong.push(found);
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    // About half of what these seeds reach.
    expect(seen.asked).toBeGreaterThan(205);
    expect(seen.first).toBeGreaterThan(28);
    expect(seen.second).toBeGreaterThan(10);
    expect(seen.lateReceipts).toBeGreaterThan(85);
    expect(seen.badReceipts).toBeGreaterThan(65);
    expect(seen.drained).toBeGreaterThan(90);
  }, 60_000);
});

describe('an answer of the CLI without a usable id', () => {
  const SAID = 'Claude sent a control response without a usable id; it was ignored';
  for (const prompts of [undefined, null]) it.each([[7], [null], [undefined], [['prism-acp-control-1']], [{}]])(`permissionPrompts ${prompts === null ? 'left out' : 'set'}, id %j: reported once, without its content`, async request_id => {
    const s = await session(prompts === null ? { prompts } : {});
    s.cli.say({ type: 'control_response', response: { subtype: 'success', request_id, response: { secret: 'must-not-appear' } } }); await flush();
    expect([s.errors, s.details]).toEqual([[SAID], [{ recoverable: true }]]);
    expect(JSON.stringify([s.updates, s.driver.unmapped])).not.toContain('must-not-appear');
    s.driver.prompt('go'); await flush();
    expect(s.users()).toBe(1);
  });
  it('an answer without a body is reported as well; an id nobody waits for is not', async () => {
    const s = await session();
    s.cli.say({ type: 'control_response' }); s.cli.say({ type: 'control_response', response: { subtype: 'success', request_id: 'late' } }); await flush();
    expect(s.errors).toEqual([SAID]);
  });
});

describe('the marker for a call that was denied for its length', () => {
  const KEY = 'particle.academy/input_too_long';
  const failed = (id: string, text: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: true }] } });
  it.each([
    ['executed text', 'Bash', { command: 'a'.repeat(100_001) }, { code: 'input_too_long', limit: 'executed_text', size: 100_001, max: 100_000, unit: 'characters' }, 'Bash command is longer than 100000 characters and cannot be shown in full; the tool call is blocked.'],
    ['the whole input', 'Write', { file_path: '/w/a', content: '\u00e9'.repeat(8_000_000) }, { code: 'input_too_long', limit: 'whole_input', size: 16_000_000 + JSON.stringify({ file_path: '/w/a', content: '' }).length, max: 16_000_000, unit: 'bytes' }, 'The tool input is larger than 16000000 bytes; the tool call is blocked.'],
  ])('%s: limit, size and unit on the failed call, and the words the model gets', async (_name, tool, input, value, words) => {
    const s = await session();
    const id = s.cli.callback('t1', input, { tool });
    await flush();
    expect(s.hookAnswer(id)?.permissionDecisionReason).toBe(words);
    s.cli.say(failed('t1', words)); s.cli.say(failed('t2', words));
    await flush();
    expect(s.updates.filter(u => u._meta?.[KEY] !== undefined).map(u => [u.sessionUpdate, u.toolCallId, u._meta[KEY]])).toEqual([['tool_call_update', 't1', value]]);
  });
});

describe('a session refused in the middle of a chunk', () => {
  const status = (value: string | null, more: Row = {}) => ({ type: 'system', subtype: 'status', status: value, ...more });
  const badInit = { type: 'system', subtype: 'init', claude_code_version: 'not a version', session_id: 's' };
  it.each<[string, Row[][], string[]]>([
    ['the start came just before it', [[status('compacting'), badInit]], ['in_progress', 'failed']],
    ['the start came earlier and the success just before it', [[status('compacting')], [status(null, { compact_result: 'success' }), badInit]], ['in_progress', 'completed']],
  ])('what came before it is reported first: %s', async (_name, chunks, statuses) => {
    const order: string[] = [];
    let updates: Row[] = [];
    const s = await session({ order, closesLater: true, update: () => { const last = updates.at(-1); if (last?.sessionUpdate === 'compaction_update') order.push(last.status); } });
    updates = s.updates;
    s.driver.prompt('go'); await flush();
    order.length = 0;
    for (const chunk of chunks) { s.child.stdout.write(chunk.map(frame => encodeLine(frame)).join('')); await flush(); }
    expect(order.filter(one => one !== 'problem')).toEqual([...statuses, 'turn undefined', 'exit']);
    expect(s.outcomes.map(one => one.stopReason)).toEqual(['refusal']);
  });
});
