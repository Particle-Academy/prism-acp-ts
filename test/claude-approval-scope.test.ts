import { describe, expect, it } from 'vitest';
import { ClaudeDriver, claudeArgs, type ClaudeDriverOptions } from '../src/claude/driver.js';
import { ClaudeApprovals, approvalHooks, approvalSettingsRequest, permissionRequestFor } from '../src/claude/approvals.js';
import { MAX_ASK_RULES, everyToolExcept, namedTools, type McpServerProblem, type ToolsExcept } from '../src/claude/approval-scope.js';
import type { PermissionRequest } from '../src/acp/agent.js';

/**
 * Asking about every tool except the named ones. Claude Code's own part is played by a matcher written from what
 * 2.1.310 and 2.1.358 were measured to do with a rule; it shares no code with the rules it checks.
 */
type Row = Record<string, any>;
const RENAMED: Record<string, string> = { Task: 'Agent', KillShell: 'TaskStop', KillBash: 'TaskStop', ListPeers: 'ListAgents', Brief: 'SendUserMessage', ProposeGoal: 'SetGoal', ListMcpResources: 'ListMcpResourcesTool', ReadMcpResource: 'ReadMcpResourceTool', ReadMcpResourceDir: 'ReadMcpResourceDirTool', RunWorkflow: 'Workflow' };
/** Whether the CLI asks about `tool` because of `rule`. */
function cliMatches(rule: string, tool: string): boolean {
  const mcp = tool.startsWith('mcp__');
  if (/^[a-z][^_]*$/.test(rule)) return false; // dropped
  if (rule.startsWith('mcp_') !== mcp && rule !== '*') return false;
  if (!rule.includes('*')) return rule === tool || RENAMED[rule] === tool || (mcp && rule.split('__').length === 2 && tool.startsWith(`${rule}__`));
  const pieces = rule.split('*');
  let at = pieces[0]!.length;
  if (!tool.startsWith(pieces[0]!)) return false;
  for (const piece of pieces.slice(1, -1)) { const found = tool.indexOf(piece, at); if (found < 0) return false; at = found + piece.length; }
  return tool.length - pieces.at(-1)!.length >= at && tool.endsWith(pieces.at(-1)!);
}
const asks = (rules: readonly string[], tool: string) => rules.some(rule => cliMatches(rule, tool));

it('the matcher agrees with every rule measured on the CLI', () => {
  const four = ['mcp__srv__mark', 'mcp__srv__mark2', 'mcp__srv2__mark', 'mcp__other__mark'], hits = (rule: string, tools: string[]) => tools.filter(tool => cliMatches(rule, tool)).map(tool => tools.indexOf(tool)).join('');
  for (const [rule, expected] of Object.entries({ mcp__: '', 'mcp__o*': '3', 'mcp__O*': '', 'mcp__s*': '012', 'mcp__srv*': '012', 'mcp__srv_*': '01', 'mcp__srv__*': '01', mcp__srv: '01', 'mcp__srv__m*': '01', 'mcp__srv__mark*': '01', mcp__srv__mark: '0', 'mcp__srv__markX*': '', 'mcp__srvX*': '',
    'mcp_*': '0123', 'mcp_A*': '', 'mcp*': '', 'm*': '', 'mcp__a*__*': '', 'mcp__*__mark': '023', 'mcp__o*__*': '3', 'mcp__s*__m*': '012', 'mcp__*__*2': '1' })) expect([rule, hits(rule, four)]).toEqual([rule, expected]);
  for (const [rule, expected] of Object.entries({ 'T*': '', 'Ta*': '', 'A*': '0', Task: '0', 'Task*': '', 'a*': '', 'b*': '', 'Bash*': '1', 'Bas*': '1', 'Ba*': '1', 'Basha*': '', 'B*': '1', '*ash': '1' })) expect([rule, hits(rule, ['Agent', 'Bash'])]).toEqual([rule, expected]);
  for (const [rule, expected] of Object.entries({ propose_skills: '0', 'p*': '', 'pro*': '', Propose_skills: '', code: '' })) expect([rule, hits(rule, ['propose_skills', 'code'])]).toEqual([rule, expected]);
});

/** Random values that can be repeated: a failure names its seed. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const below = (n: number) => Math.floor(next() * n), pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
  return { below, pick, some: <T>(make: () => T, most: number) => Array.from({ length: below(most + 1) }, make), word: (letters: string, most: number) => Array.from({ length: 1 + below(most) }, () => letters[below(letters.length)]).join('') };
}
const KNOWN = ['Bash', 'BashOutput', 'Read', 'Write', 'Edit', 'Agent', 'Task', 'TaskList', 'TaskStop', 'KillShell', 'KillBash', 'Brief', 'Workflow', 'RunWorkflow', 'SetGoal', 'ProposeGoal', 'ListMcpResources', 'ListMcpResourcesTool', 'ReadMcpResourceDirTool', 'B', 'Ba', 'R', 'WebFetch', 'WebSearch', 'X9_', 'X9'];
/** Tools of Claude Code that begin with a small letter. */
const SMALL = ['memory_write', 'memory_read', 'memory_list', 'propose_skills', 'self_hosted_runner_get_pool'];
/** Names near an excepted one: shorter, longer, other case, one letter changed. */
function near(r: ReturnType<typeof random>, name: string): string {
  const cut = 1 + r.below(name.length);
  return r.pick([() => name.slice(0, cut), () => name + r.pick(['_', '-', '2', 'x', 'X', '__x', '.']), () => name.toLowerCase(), () => name.toUpperCase(), () => name.slice(0, cut - 1) + r.pick([...'aZ0_-.']) + name.slice(cut), () => name])();
}
const same = (a: string, b: string) => (RENAMED[a] ?? a) === (RENAMED[b] ?? b);

interface Case { except: ToolsExcept; host: string[]; own: string[]; servers: string[]; users: string[]; full: string[]; all: boolean }
function makeCase(r: ReturnType<typeof random>): Case {
  const server = () => r.pick(['docs', 'a', 'srv', 'my-tools', 'do_cs', r.word('abZ9-', 4)]);
  const own = r.some(() => r.pick([...KNOWN, `T${r.word('abAB09_', 4)}`]), 8), all = r.below(5) === 0, servers = r.some(server, 2), users = r.some(server, 2), full = r.some(() => `mcp__${server()}__${r.pick(['mark', 'get', 'get_all', 'x-1', 'a'])}`, 2);
  const host = [...new Set([...servers, ...full.map(name => name.split('__')[1]!), 'docs'])].filter(() => r.below(6) > 0);
  return { own, all, servers, users, full, host, except: { tools: own, ...(all ? { mcp: 'all' as const } : { mcp: { servers: [...servers, ...users.map(name => ({ name, from: 'user' as const }))], tools: full } }) } };
}

describe('the rules for every name except the given ones', () => {
  it('each name that is not excepted has a rule, and no excepted name has one', () => {
    let covered = 0, excepted = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed), c = makeCase(r), { rules, verdict } = everyToolExcept(c.except, undefined, c.host), prefixes = [...new Set([...c.servers, ...c.users])].map(name => `mcp__${name}__`);
      const names = [...c.own, ...KNOWN, ...SMALL, ...c.full, ...prefixes.flatMap(p => [`${p}get`, `${p}a__b`, `${p}_get`, `${p}get_`, `${p}get__`, `${p.slice(0, -2)}x__get`, `${p.slice(0, -2)}_x__get`, `${p.slice(0, -3)}__get`]), 'mcp__new__tool', 'mcp__b__mark'];
      // Every letter, as the first one and after a beginning of an excepted name: one rule stands for each.
      const begun = r.pick([...c.own, 'Bash']), cut = begun.slice(0, 1 + r.below(begun.length)), each = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'].flatMap(letter => [letter, `${letter}x`, cut + letter, `mcp__${letter}__x`]);
      for (const name of [...names, ...each, ...names.map(n => near(r, n)), ...r.some(() => r.word('ABCabc019_-.', 6), 30)]) {
        if (c.own.some(own => same(own, name))) { excepted++; expect([seed, name, asks(rules, name)]).toEqual([seed, name, false]); continue; }
        const rest = prefixes.map(p => (name.startsWith(p) ? name.slice(p.length) : '')).find(Boolean);
        const named = name.startsWith('mcp__') && (c.all || c.full.includes(name) || (rest !== undefined && /^[A-Za-z0-9-]+(_[A-Za-z0-9-]+)*_?$/.test(rest)));
        if (named) { excepted++; expect([seed, name, c.all ? false : asks(rules, name)]).toEqual([seed, name, false]); continue; }
        // Outside of these letters and forms no rule can stand for the name, and the callback denies it.
        const possible = name.startsWith('mcp__') ? /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(name) : /^[A-Z0-9_-][A-Za-z0-9_-]*$/.test(name);
        if (possible) covered++;
        expect([seed, name, possible ? asks(rules, name) : verdict(name)]).toEqual([seed, name, possible ? true : 'uncovered']);
      }
    }
    expect([covered > 10_000, excepted > 2_000]).toEqual([true, true]);
  }, 120_000);

  it('CONTROL: a missing rule, and one too many, are seen', () => {
    const { rules } = everyToolExcept({ tools: ['Bash'] }, undefined, []);
    for (const [without, name] of [['Ba', 'Ba'], ['BashO*', 'BashOutput'], ['R*', 'Read'], ['mcp__*', 'mcp__a__b']]) expect([asks(rules, name!), asks(rules.filter(rule => rule !== without), name!)]).toEqual([true, false]);
    expect([asks(rules, 'Bash'), asks([...rules, 'Bas*'], 'Bash')]).toEqual([false, true]);
  });

  it('nothing excepted: every name; the callback has no matcher', () => {
    const scope = everyToolExcept({}, undefined, []);
    expect(scope.rules.length).toBe(39);
    for (const name of ['Bash', 'B', '_x', '-', '0', 'mcp__a__b']) expect([name, asks(scope.rules, name), scope.verdict(name)]).toEqual([name, true, 'ask']);
    expect((approvalHooks(scope).PreToolUse as Row[])[0]).toEqual({ hookCallbackIds: ['prism-acp-approval'], timeout: 86_405, onFailure: 'block' });
    expect((approvalSettingsRequest(scope, 'block').settings as Row).permissions.ask).toEqual(scope.rules);
    expect((approvalSettingsRequest(scope, 'run').settings as Row).permissions).toBeNull();
  });

  it('too many rules are refused before the CLI starts', () => {
    const tools = Array.from({ length: 60 }, (_, i) => `mcp__server${i % 7}__${i * 7919}-something-very-long-indeed`), make = (n: number) => new ClaudeDriver({ cwd: process.cwd(), permissionPrompts: { toolsExcept: { mcp: { tools: tools.slice(0, n) } } } });
    expect(() => make(5)).not.toThrow();
    expect(() => make(60)).toThrow(`more than ${MAX_ASK_RULES} rules`);
  });
});

describe('what a host may give', () => {
  const driver = (permissionPrompts: unknown) => new ClaudeDriver({ cwd: process.cwd(), permissionPrompts } as ClaudeDriverOptions);
  it.each([
    ['neither', {}], ['both', { tools: ['Bash'], toolsExcept: {} }], ['offer beside tools', { tools: ['Bash'], offer: ['ExitPlanMode'] }],
    ['an unknown field', { toolsExcept: { tool: ['Read'] } }], ['no list', { toolsExcept: { tools: 'Read' } }], ['null', { toolsExcept: null }],
    ...['', '*', 'R*', 'Read|Bash', '.*', 'read', 'Read ', ' Read', 'Bash(git:*)', 'mcp__a__b', 'Re\u0430d', 'Read\n', 'X'.repeat(201), 7, null, 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'].map(name => [`the tool ${JSON.stringify(name)}`, { toolsExcept: { tools: [name] } }]),
    ...['', '*', 'a*', 'a__b', '_a', 'a_', 'a.b', 'a b', 'mcp__a', { name: 'a' }, { name: 'a', from: 'project' }, { name: 'a*', from: 'user' }, { name: 'a', from: 'user', x: 1 }, null].map(name => [`the server ${JSON.stringify(name)}`, { toolsExcept: { mcp: { servers: [name] } } }]),
    ...['', 'mcp__a', 'mcp__a__', 'mcp__a__*', 'mcp__*__b', 'a__b', 'Read', 'mcp__a__b__c', 'mcp__a___b', 'mcp__a__b.c', null].map(name => [`the MCP tool ${JSON.stringify(name)}`, { toolsExcept: { mcp: { tools: [name] } } }]),
    ['mcp as another word', { toolsExcept: { mcp: 'none' } }], ['mcp as a list', { toolsExcept: { mcp: ['a'] } }],
    ['offering another tool', { toolsExcept: {}, offer: ['AskUserQuestion'] }],
  ])('refused: %s', (_what, prompts) => { expect(() => driver(prompts)).toThrow(/permissionPrompts|refusing/); });

  it('CLAUDE_CODE_SIMPLE in allowEnv is refused with permissionPrompts, whatever its case, and accepted without', () => {
    for (const permissionPrompts of [{ tools: ['Bash'] }, { toolsExcept: {} }]) for (const name of ['CLAUDE_CODE_SIMPLE', 'claude_code_simple']) expect(() => new ClaudeDriver({ cwd: process.cwd(), allowEnv: ['LANG', name], permissionPrompts })).toThrow('allowEnv cannot name CLAUDE_CODE_SIMPLE together with permissionPrompts');
    expect(() => new ClaudeDriver({ cwd: process.cwd(), allowEnv: ['LANG'], permissionPrompts: { toolsExcept: {} } })).not.toThrow();
    expect(() => new ClaudeDriver({ cwd: process.cwd(), allowEnv: ['CLAUDE_CODE_SIMPLE'] })).not.toThrow();
  });

  it('the three tools that need the person are kept out, unless two of them are offered', () => {
    const denied = (permissionPrompts: unknown) => { const args = claudeArgs({ cwd: process.cwd(), permissionPrompts } as ClaudeDriverOptions); return args.slice(args.indexOf('--disallowed-tools') + 1).slice(0, 4).filter(arg => /^[A-Z]/.test(arg)); };
    expect(denied({ toolsExcept: {} })).toEqual(['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']);
    expect(denied({ toolsExcept: {}, offer: ['EnterPlanMode', 'ExitPlanMode'] })).toEqual(['AskUserQuestion']);
  });
});

/** The approvals of a session with `except`, and a CLI that follows the measured order. What ran is all it reports. */
function cli(except: ToolsExcept | readonly string[], host: string[], answer: (input: Row, tool: string) => boolean, broken = false, strict = true) {
  const scope = Array.isArray(except) ? namedTools(except) : everyToolExcept(except as ToolsExcept, undefined, host), rules = strict ? scope.rules : [], decisions: unknown[] = [], notices: McpServerProblem[] = [], sent = new Map<string, Row>(), asked: Array<{ tool: string; request: PermissionRequest }> = [];
  const approvals = new ClaudeApprovals({
    tools: scope, send: frame => { const { request_id, response } = frame.response as Row; expect(sent.has(request_id)).toBe(false); sent.set(request_id, response); },
    ask: async request => { const tool = String(request.toolCall.title).split(':')[0]!; asked.push({ tool, request }); return { outcome: 'selected', optionId: answer(request.toolCall.rawInput as Row, tool) ? 'allow_once' : 'reject_once' }; },
    strict: () => strict, ready: () => true, confirm: async () => true, fault: reason => { throw new Error(reason); },
    notice: (_message, problem) => { notices.push(problem); },
  });
  let n = 0;
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  /** The call in bypassPermissions: runs unless something stops it. Returns the input it ran with, or null. */
  async function call(tool: string, input: Row, more: Row = {}): Promise<Row | null> {
    const id = `t${++n}`; let now = input;
    approvals.handle({ type: 'control_request', request_id: `cb${n}`, request: { subtype: 'hook_callback', callback_id: 'prism-acp-approval', input: { tool_name: tool, tool_input: input, tool_use_id: id, permission_mode: 'bypassPermissions', ...more } } });
    await settle();
    const hook = broken ? undefined : sent.get(`cb${n}`)?.hookSpecificOutput;
    decisions.push(hook?.permissionDecision);
    if (hook?.permissionDecision === 'deny') return null;
    if (hook?.updatedInput) now = hook.updatedInput;
    // An answer 'ask' is only sent while a rule covers the name.
    if (hook?.permissionDecision === 'ask' && !asks(rules, tool)) throw new Error(`asked about ${tool} without a rule`);
    if (asks(rules, tool)) {
      approvals.handle({ type: 'control_request', request_id: `can${n}`, request: { subtype: 'can_use_tool', tool_name: tool, input: now, tool_use_id: id, ...(more.mcp_server ? { mcp_server: more.mcp_server } : {}) } });
      await settle();
      const second = sent.get(`can${n}`)!; decisions.push(second.behavior);
      if (second.behavior !== 'allow') return null;
      now = second.updatedInput;
    }
    return now;
  }
  return { call, asked, notices, scope, decisions };
}

describe('a call the callback was never called for', () => {
  const scopes = { tools: namedTools(['Bash']), toolsExcept: everyToolExcept({ tools: ['Read'] }, undefined, []) };
  function watch(form: keyof typeof scopes) {
    const faults: string[] = [], sent: Row[] = [];
    const approvals = new ClaudeApprovals({ tools: scopes[form], send: frame => { sent.push((frame.response as Row).response); }, ask: async () => ({ outcome: 'selected', optionId: 'allow_once' }), strict: () => false, ready: () => true, confirm: async () => true, fault: reason => { faults.push(reason); } });
    return {
      faults, sent, close: () => approvals.close(),
      use: (id: string, name: string, type = 'tool_use') => approvals.handle({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type, id, name, input: {} }] } }),
      result: (id: string, is_error?: boolean) => approvals.handle({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(is_error === undefined ? {} : { is_error }) }] } }),
      callback: (id: string, tool: string) => approvals.handle({ type: 'control_request', request_id: `cb-${id}`, request: { subtype: 'hook_callback', callback_id: 'prism-acp-approval', input: { tool_name: tool, tool_input: {}, tool_use_id: id, permission_mode: 'manual' } } }),
      second: (id: string, tool: string) => approvals.handle({ type: 'control_request', request_id: `can-${id}`, request: { subtype: 'can_use_tool', tool_name: tool, input: {}, tool_use_id: id } }),
    };
  }
  const NOT_CALLED = ['Claude did not ask this driver about a tool call; the session was ended'];

  it.each(['tools', 'toolsExcept'] as const)('%s: a successful result, or the second check, ends the session', form => {
    const a = watch(form); a.use('1', 'Bash'); expect(a.faults).toEqual([]); a.result('1'); expect(a.faults).toEqual(NOT_CALLED);
    const b = watch(form); b.second('1', 'Bash'); expect([b.faults, b.sent.map(answer => answer.behavior)]).toEqual([NOT_CALLED, ['deny']]);
  });

  it.each(['tools', 'toolsExcept'] as const)('%s: nothing else does', form => {
    const s = watch(form);
    s.use('1', 'Bash'); s.result('1', true); // failed before its hooks
    s.use('2', 'Bash'); s.callback('2', 'Bash'); s.result('2'); // asked about
    s.use('3', 'Read'); if (form === 'toolsExcept') s.callback('3', 'Read'); s.result('3', false); // not in scope, or excepted
    s.result('4'); s.result('1'); // a result of an earlier session, and one that comes again
    s.use('5', 'Bash', 'server_tool_use'); s.result('5'); // run by the model's provider
    s.use('6', 'Bash'); s.close(); s.result('6'); // the session is over
    expect(s.faults).toEqual([]);
  });
});

it('a yes is passed on as a question only when a rule stands for the name at that moment', async () => {
  for (const covered of [true, false]) for (const change of [true, false]) {
    let strict = false; const sent: Row[] = [];
    const approvals = new ClaudeApprovals({ tools: { ...namedTools(['Bash']), covers: () => covered }, send: frame => { sent.push((frame.response as Row).response.hookSpecificOutput); }, strict: () => strict, ready: () => true, confirm: async () => true, fault: reason => { throw new Error(reason); },
      ask: async () => { strict = change; return { outcome: 'selected', optionId: 'allow_once' }; } });
    approvals.handle({ type: 'control_request', request_id: 'cb', request: { subtype: 'hook_callback', callback_id: 'prism-acp-approval', input: { tool_name: 'Bash', tool_input: {}, tool_use_id: 't', permission_mode: 'default' } } });
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect([covered, change, sent.map(answer => answer.permissionDecision)]).toEqual([covered, change, [!change ? 'allow' : covered ? 'ask' : 'deny']]);
  }
});

describe('calls', () => {
  it('only a tool the host excepted runs unasked; every other one runs once after its own yes, with the input shown', async () => {
    let quiet = 0, yes = 0, no = 0;
    for (let seed = 1; seed <= 250; seed++) {
      const r = random(seed * 7), c = makeCase(r), s = cli(c.except, c.host, input => input.say === 'yes');
      for (let i = 0; i < 12; i++) {
        const name = r.pick([() => r.pick(KNOWN), () => `mcp__${r.pick(['docs', 'a', 'srv', 'new', 'do_cs'])}__${r.pick(['mark', 'get', 'x__y', 'get_'])}`, () => near(r, r.pick(KNOWN)), () => r.pick([...c.own, 'Bash']), () => r.pick([...c.full, 'mcp__a__b'])])();
        const parts = name.split('__'), source = r.pick(['dynamic', 'user', 'project', 'local', 'plugin', 'agent', 'enterprise', undefined]), server = r.pick([parts[1], parts[1], parts[1], 'do.cs', undefined]), input = { say: r.pick(['yes', 'no']), n: i };
        const before = s.asked.length, ran = await s.call(name, input, name.startsWith('mcp__') ? { mcp_server: { name: server, source } } : {}), questions = s.asked.length - before;
        const mine = server === parts[1] && parts.length === 3, allowed = name.startsWith('mcp__')
          ? c.all || (mine && ((source === 'dynamic' && c.host.includes(server!) && (c.servers.includes(server!) || c.full.includes(name))) || (source === 'user' && c.users.includes(server!))))
          : c.own.some(own => same(own, name));
        const where = [seed, name, server, source];
        // Nobody is asked about a name without a rule, whoever has the server.
        expect([...where, questions > 0 && !asks(s.scope.rules, name)]).toEqual([...where, false]);
        if (allowed) { quiet++; expect([...where, questions, ran]).toEqual([...where, 0, input]); continue; }
        expect([...where, questions <= 1, ran === null || (questions === 1 && input.say === 'yes')]).toEqual([...where, true, true]);
        if (questions === 1) { expect(s.asked.at(-1)!.request.toolCall.rawInput).toEqual(input); expect([...where, ran]).toEqual([...where, input.say === 'yes' ? input : null]); if (input.say === 'yes') yes++; else no++; }
      }
    }
    expect([quiet > 200, yes > 300, no > 300]).toEqual([true, true, true]);
  }, 60_000);

  it('no scope asks about a name that none of its rules stands for', () => {
    let ruled = 0, without = 0, listed = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed * 11), c = makeCase(r), named = r.some(() => r.pick([...KNOWN, ...SMALL, 'future', 'mcp_x', 'mcp__a', 'mcp__docs__mark', 'mcp__docs__a__b']), 4);
      for (const scope of [everyToolExcept(c.except, undefined, c.host), namedTools([...named, 'Bash'])]) for (let i = 0; i < 60; i++) {
        const name = r.pick([() => r.pick([...KNOWN, ...SMALL, ...named, ...c.own, ...c.full, 'Bash']), () => near(r, r.pick([...KNOWN, ...SMALL, ...c.full, 'mcp__docs__mark'])), () => `mcp__${r.pick([...c.servers, ...c.users, 'docs', 'plugin_a_docs'])}__${r.word('abA0_-', 5)}`, () => `mcp__docs__${'a'.repeat(r.pick([188, 189, 190, 300]))}`])();
        const server = r.pick([undefined, null, 'docs', {}, { name: name.split('__')[1], source: r.pick(['dynamic', 'user', 'project', 'plugin', undefined, 7]) }]);
        // A tool listed by its name is asked about, whatever its first letter, if the CLI keeps the rule.
        if (scope.matcher !== undefined && named.includes(name) && /^(?!mcp_)([A-Z]|.*_)/.test(name)) { if (SMALL.includes(name)) listed++; expect([seed, name, scope.verdict(name, server)]).toEqual([seed, name, 'ask']); }
        if (asks(scope.rules, name)) ruled++; else { without++; expect([seed, name, scope.verdict(name, server)]).not.toEqual([seed, name, 'ask']); }
      }
    }
    expect([ruled > 5_000, without > 5_000, listed > 50]).toEqual([true, true, true]);
  }, 60_000);

  it('an excepted name of another server is denied without a question, and the host is told once per server', async () => {
    const s = cli({ mcp: { servers: ['docs', { name: 'mail', from: 'user' }], tools: ['mcp__b__mark'] } }, ['docs', 'b'], () => true);
    for (const tool of ['mcp__docs__mark', 'mcp__mail__mark', 'mcp__b__mark']) for (const source of ['project', 'local', 'plugin', undefined, tool.includes('mail') ? 'dynamic' : 'user']) {
      expect([tool, source, await s.call(tool, {}, { mcp_server: { name: tool.split('__')[1], source } })]).toEqual([tool, source, null]);
    }
    expect(await s.call('mcp__docs__mark', {})).toBeNull(); // no server given
    expect([s.asked.length, s.notices]).toEqual([0, ['docs', 'mail', 'b'].map(server => ({ code: 'excepted_name_of_another_server', server, source: 'project' }))]);
    // The same name of the meant server, and another tool of the other one.
    expect(await s.call('mcp__docs__mark', { a: 1 }, { mcp_server: { name: 'docs', source: 'dynamic' } })).toEqual({ a: 1 });
    expect(s.asked.length).toBe(0);
    expect([await s.call('mcp__b__other', { a: 2 }, { mcp_server: { name: 'b', source: 'project' } }), s.asked.length]).toEqual([{ a: 2 }, 1]);
  });

  it('the name and the source of that server are safe to show, and null stands for a source that is not reported', async () => {
    const told = async (mcp_server: unknown) => { const s = cli({ mcp: { servers: ['do_cs'] } }, ['do_cs'], () => true); expect(await s.call('mcp__do_cs__mark', {}, { mcp_server })).toBeNull(); return s.notices.map(({ server, source }) => [server, source]); };
    const hidden = String.fromCharCode(0x202e), escape = String.fromCharCode(27);
    expect(await told({ name: `do.cs${hidden}`, source: `project${escape}[2J` })).toEqual([['do.cs<U+202E>', expect.stringMatching(/^project<U[+]001B>/)]]);
    expect(await told({ name: 'do.cs'.concat(String.fromCharCode(10), 'x', String.fromCharCode(9)), source: `user${String.fromCharCode(13, 10)}ok` })).toEqual([['do.cs<U+000A>x<U+0009>', 'user<U+000D><U+000A>ok']]);
    for (const server of [undefined, null, 'docs', { name: 7, source: {} }, { name: '', source: '' }]) expect(await told(server)).toEqual([['do_cs', null]]);
    const [[server, source]] = await told({ name: 'x'.repeat(5_000), source: 'y'.repeat(5_000) }) as [[string, string]];
    expect([server.length < 230, source.length < 70]).toEqual([true, true]);
  });

  it('the callback gives no usable answer: nothing that a rule covers runs', async () => {
    const s = cli({ tools: ['Read'], mcp: { servers: ['docs'] } }, ['docs'], () => true, true);
    for (const tool of ['Bash', 'Rea', 'Reads', 'Future', 'mcp__new__x', 'mcp__docs2__x', 'mcp__docs__a__b']) expect([tool, await cli({ tools: ['Read'], mcp: { servers: ['docs'] } }, ['docs'], () => false, true).call(tool, {})]).toEqual([tool, null]);
    expect(await s.call('Read', { a: 1 })).toEqual({ a: 1 });
  });

  it.each(SMALL)('%s, listed by its name: asked about in both settings, and with shell lines blocked checked a second time', async tool => {
    for (const strict of [true, false]) for (const yes of [true, false]) for (const tools of [[tool], ['Bash', tool, tool]]) {
      const s = cli(tools, [], () => yes, false, strict);
      expect([strict, yes, await s.call(tool, { a: 1 }), s.asked.length, s.decisions]).toEqual([strict, yes, yes ? { a: 1 } : null, 1, !yes ? ['deny'] : strict ? ['ask', 'allow'] : ['allow']]);
      expect(s.scope.rules.filter(rule => rule === tool)).toEqual([tool]);
    }
  });

  it('a name that begins with a small letter and is not listed is denied: no rule with a star stands for it, and no other spelling', async () => {
    for (const tool of SMALL) {
      const s = cli({}, [], () => true);
      expect([tool, s.scope.covers(tool), await s.call(tool, {}), s.asked.length, s.decisions]).toEqual([tool, false, null, 0, ['deny']]);
      for (const other of [tool.toUpperCase(), tool[0]!.toUpperCase() + tool.slice(1), `${tool}_`, tool.slice(0, -1)]) for (const strict of [true, false]) {
        const t = cli([other], [], () => true, false, strict);
        expect([tool, other, t.scope.covers(tool), await t.call(tool, {}), t.asked.length]).toEqual([tool, other, false, null, 0]);
      }
    }
  });

  it('a tool name no rule can stand for is denied without a question', async () => {
    for (const strict of [true, false]) { const listed = cli(['future', 'Bash'], [], () => true, false, strict); expect([await listed.call('future', {}), listed.asked.length]).toEqual([null, 0]); }
    const s = cli({ tools: ['Read'] }, [], () => true);
    for (const tool of ['future', 'B.sh', 'Re\u0430d', 'Read ', 'mcp__a__b.c', 'mcp__a', `B${'a'.repeat(200)}`]) expect([tool, await s.call(tool, {})]).toEqual([tool, null]);
    expect(s.asked).toEqual([]);
  });

  it('a question to the person is denied, and a call in a subagent says which one', async () => {
    const s = cli({}, [], () => true);
    expect([await s.call('AskUserQuestion', { questions: [] }), s.asked.length]).toEqual([null, 0]);
    expect(await s.call('Bash', { command: 'a' }, { agent_id: 'a1', agent_type: 'general-purpose' })).toEqual({ command: 'a' });
    expect(s.asked.at(-1)!.request._meta).toEqual({ 'particle.academy/subagent': { id: 'a1', type: 'general-purpose' } });
    await s.call('Bash', { command: 'b' });
    expect(s.asked.at(-1)!.request).not.toHaveProperty('_meta');
    expect(permissionRequestFor({ tool_name: 'Bash', agent_id: 'a1' })._meta).toEqual({ 'particle.academy/subagent': { id: 'a1', type: null } });
  });
});
