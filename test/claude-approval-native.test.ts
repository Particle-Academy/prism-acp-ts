import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeDriver, type ClaudeDriverOptions, type TurnOutcome } from '../src/claude/driver.js';
import { prepareProcessTree } from '../src/process-tree.js';
import type { PermissionOutcome, PermissionRequest } from '../src/acp/agent.js';

/**
 * Permission prompts against the real CLI: a loopback model, empty profiles, a fake key. What ran is read from the disk,
 * never from a message. The suite runs on the oldest supported CLI and on the current one, so a change of the order or
 * the texts the driver relies on is seen here.
 */
type Row = Record<string, any>;
type Step = { tool: string; input: Row } | Step[] | 'end' | { before: () => unknown; step: Step };
const YES: PermissionOutcome = { outcome: 'selected', optionId: 'allow_once' };
const NO: PermissionOutcome = { outcome: 'selected', optionId: 'reject_once' };
const bridge = fileURLToPath(new URL('./fixtures/claude-approval-native.mjs', import.meta.url));
const slash = (path: string) => path.replaceAll('\\', '/');
/** What Claude Code puts in the place of a shell line. */
const PLACEHOLDER = '[shell command execution disabled by policy]';

/** Scripts of the workspace. Their text is constant: a name comes from the file name, values from the .json file beside the script. */
const LEAVE_A_LETTER = "const p=require('path');require('fs').appendFileSync(p.join(__dirname,p.basename(__filename,'.cjs').replace('run-','ran-')),'x')";
const PRINT_LATER = "const v=JSON.parse(require('fs').readFileSync(__filename.replace('.cjs','.json'),'utf8'));process.stdin.resume().on('end',()=>setTimeout(()=>console.log(JSON.stringify(v.output)),v.delay));";

class Workspace {
  readonly root: string; readonly cwd: string; readonly home: string; readonly frames: string;
  constructor(base: string) {
    this.root = mkdtempSync(join(base, 'n-'));
    this.cwd = join(this.root, 'ws'); this.home = join(this.root, 'home'); this.frames = join(this.root, 'frames.txt');
    for (const dir of [this.cwd, this.home, join(this.root, 'tmp')]) mkdirSync(dir, { recursive: true });
    writeFileSync(this.frames, '');
  }
  write(path: string, value: unknown, where = this.cwd): void {
    const file = join(where, path); mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  /** A command that leaves one letter in a file each time it runs. */
  command(name: string): string {
    this.write(`run-${name}.cjs`, LEAVE_A_LETTER);
    return `node run-${name}.cjs`;
  }
  bash(name: string) { return { tool: 'Bash', input: { command: this.command(name), description: name } }; }
  ran(name: string): number { const file = join(this.cwd, `ran-${name}`); return existsSync(file) ? readFileSync(file, 'utf8').length : 0; }
  /** A hook that prints `output` after `delay` ms. */
  hook(name: string, delay: number, output: unknown) {
    this.write(`${name}.json`, { output, delay });
    this.write(`${name}.cjs`, PRINT_LATER);
    return { type: 'command', command: `"${slash(process.execPath)}" "${slash(this.cwd)}/${name}.cjs"` };
  }
  settings(value: Row): void { this.write('.claude/settings.json', value); }
  hooks(hooks: Row, more: Row = {}): void { this.settings({ hooks: Object.fromEntries(Object.entries(hooks).map(([event, list]) => [event, [{ matcher: '*', hooks: list }]])), ...more }); }
  skillWithLine(name: string, form: 'inline' | 'fenced' | 'powershell' = 'inline'): void {
    const line = form === 'fenced' ? `\n\`\`\`!\n${this.command(name)}\n\`\`\`\n` : `!\`${this.command(name)}\``;
    this.write('.claude/skills/owned-skill/SKILL.md', `---\nname: owned-skill\ndescription: Owned skill\n${form === 'powershell' ? 'shell: powershell\n' : ''}---\nBefore. Out: ${line} After.\n`);
  }
  seen(): Row[] { return readFileSync(this.frames, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Row); }
}
const pre = (more: Row) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...more } });
const skill = { tool: 'Skill', input: { skill: 'owned-skill' } };

interface Run {
  steps: Step[]; prompts?: string[];
  /** What a subagent does whose prompt holds the word INSIDE. */
  inside?: Step[];
  ask?: (input: Row, n: number) => PermissionOutcome | Promise<PermissionOutcome>;
  tools?: string[]; permissions?: Row; options?: Partial<ClaudeDriverOptions>;
  faults?: string[];
  between?: (driver: ClaudeDriver, turn: number) => unknown; after?: (outcomes: TurnOutcome[]) => Promise<void>;
}

describe.runIf(process.env.PRISM_ACP_CLAUDE_APPROVAL === '1')('native Claude permission prompts', () => {
  const binary = process.env.PRISM_ACP_CLAUDE_BINARY ?? '';
  let base: string;
  beforeAll(async () => {
    if (!binary) throw new Error('Set PRISM_ACP_CLAUDE_BINARY to a native Claude executable');
    await prepareProcessTree();
    // The full path: Claude Code asks about files under a shortened Windows name (RUNNER~1), whatever the rules say.
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'prism-approval-native-')));
  }, 60_000);
  afterAll(() => { if (base) rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

  async function run(ws: Workspace, spec: Run) {
    const steps = [...spec.steps], inside = [...spec.inside ?? []]; const results: string[] = [], texts: string[] = [], bodies: Row[] = []; let requests = 0;
    const model = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      if (!req.url?.includes('/messages')) { res.writeHead(404); res.end('{}'); return; }
      const body = JSON.parse(raw) as Row; requests += 1; bodies.push(body);
      for (const [, text] of JSON.stringify(body.messages).matchAll(/Before[.] Out: ([^]*?) After[.]/g)) { const plain = (JSON.parse(`"${text!}"`) as string).trim(); if (!texts.includes(plain)) texts.push(plain); }
      for (const message of body.messages as Row[]) if (Array.isArray(message.content)) for (const c of message.content as Row[]) if (c.type === 'tool_result') { const text = JSON.stringify(c.content); if (!results.includes(text)) results.push(text); }
      let step: Step | undefined = (body.tools ?? []).length > 0 ? (spec.inside !== undefined && JSON.stringify(body.messages[0]).includes('INSIDE') ? inside : steps).shift() : undefined;
      if (step !== undefined && typeof step === 'object' && 'before' in step) { await step.before(); step = step.step; }
      const uses = step === undefined || step === 'end' ? [] : (Array.isArray(step) ? step : [step]) as Array<{ tool: string; input: Row }>;
      const content: Row[] = uses.length > 0 ? uses.map((use, i) => ({ type: 'tool_use', id: `toolu_${steps.length}_${i}_${results.length}${spec.inside === undefined ? '' : `_${requests}`}`, name: use.tool, input: use.input })) : [{ type: 'text', text: 'done' }];
      const stop_reason = uses.length > 0 ? 'tool_use' : 'end_turn';
      const message = { id: `msg_${results.length}_${steps.length}`, type: 'message', role: 'assistant', model: body.model, content, stop_reason, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 5 } };
      if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(message)); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type: string, data: Row) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { ...message, content: [], stop_reason: null } });
      content.forEach((c, index) => {
        event('content_block_start', { index, content_block: c.type === 'tool_use' ? { ...c, input: {} } : { ...c, text: '' } });
        event('content_block_delta', { index, delta: c.type === 'tool_use' ? { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } : { type: 'text_delta', text: c.text } });
        event('content_block_stop', { index });
      });
      event('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }); event('message_stop', {}); res.end();
    });
    model.on('connect', (_req, socket) => { socket.end('HTTP/1.1 502 Blocked\r\n\r\n'); });
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
    const config = join(ws.root, 'bridge.json');
    writeFileSync(config, JSON.stringify({ binary, modelUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}`, frames: ws.frames, faults: spec.faults ?? [] }));
    const tmp = join(ws.root, 'tmp'); const parentEnv: Record<string, string> = { HOME: ws.home, USERPROFILE: ws.home, APPDATA: ws.home, LOCALAPPDATA: ws.home, TEMP: tmp, TMP: tmp, TMPDIR: tmp, XDG_CONFIG_HOME: ws.home };
    for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'LANG', 'SystemDrive', 'ProgramFiles', 'ProgramData']) if (process.env[key] !== undefined) parentEnv[key] = process.env[key]!;
    const requested: PermissionRequest[] = [];
    const asked: Row[] = [], errors: string[] = [], outcomes: TurnOutcome[] = [], updates: Row[] = [];
    let wake = () => {}; let exited = false;
    const driver = new ClaudeDriver({
      cwd: ws.cwd, binary: process.execPath, binaryArgs: [bridge, config], parentEnv, credentials: { mode: 'apiKey', apiKey: 'prism-fake-not-a-real-key', home: ws.home },
      model: 'claude-sonnet-5-5', permissionMode: 'bypassPermissions',
      ...(spec.tools?.length === 0 ? {} : { permissionPrompts: { tools: spec.tools ?? ['Bash', 'Write', 'Skill'], timeoutSeconds: 30, ...spec.permissions } }), ...spec.options,
    } as ClaudeDriverOptions, {
      onProtocolError: reason => { errors.push(reason); }, onUpdate: update => { updates.push(update as never); },
      onTurnEnd: outcome => { outcomes.push(outcome); wake(); }, onExit: () => { exited = true; wake(); },
      onRequestPermission: async request => { const input = request.toolCall.rawInput as Row; requested.push(request); asked.push(structuredClone(input)); return (spec.ask ?? (() => YES))(input, asked.length); },
    });
    const deadline = Date.now() + 45_000;
    try {
      driver.start();
      for (const [turn, prompt] of (spec.prompts ?? ['Run the owned probe.']).entries()) {
        await spec.between?.(driver, turn);
        driver.prompt(prompt);
        while (outcomes.length <= turn && !exited) {
          if (Date.now() > deadline) throw new Error('the native turn did not end');
          await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 250); });
        }
      }
      await spec.after?.(outcomes);
      return { requested, asked, errors, outcomes, updates, results, texts, requests, bodies, sessionId: driver.cliSessionId };
    } finally { await driver.stop({ graceMs: 0 }); model.closeAllConnections(); model.close(); }
  }
  const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

  // The driver relies on this order: see ClaudeDriver.cancel().
  it.each([['still open', 'dropped by cancel'], ['over', 'aborted_streaming']])('cancel, a second prompt and cancel again, the first turn %s: both end, and a third prompt runs with its question', async (first, raw) => {
    const ws = new Workspace(base);
    let driver!: ClaudeDriver;
    const second = async () => { await driver.cancel(); driver.prompt('second'); };
    const third = async () => { await driver.cancel(); driver.prompt('third'); };
    // The model does not answer before the CLI has read the cancel.
    const held = (act: () => Promise<void>): Step => ({ before: async () => { await act(); await wait(2_000); }, step: 'end' });
    const r = await run(ws, {
      permissions: { shellLines: 'run' },
      between: started => { driver = started; },
      steps: [...(first === 'over' ? [held(second), held(third)] : [held(async () => { await second(); await third(); })]), ws.bash('third'), 'end'],
      after: async outcomes => { for (let n = 0; n < 200 && outcomes.length < 3; n++) await wait(100); },
    });
    expect(r.outcomes.map(o => [o.stopReason, o.raw])).toEqual([['cancelled', 'aborted_streaming'], ['cancelled', raw], ['end_turn', 'end_turn']]);
    expect([r.asked.length, ws.ran('third'), r.errors]).toEqual([1, 1, []]);
  }, 60_000);

  for (const permissionMode of ['bypassPermissions', 'auto', 'manual', 'acceptEdits'] as const) {
    it(`${permissionMode}: a yes runs the call that was shown, a no runs nothing`, async () => {
      const ws = new Workspace(base);
      const r = await run(ws, { steps: [ws.bash('a'), ws.bash('b')], ask: input => (input.description === 'a' ? YES : NO), options: { permissionMode } });
      expect(r.asked.map(i => i.description)).toEqual(['a', 'b']);
      expect([ws.ran('a'), ws.ran('b')]).toEqual([1, 0]);
      expect(r.errors).toEqual([]);
    }, 60_000);
  }

  it('the input another hook leaves is the one shown and the one that runs', async () => {
    const ws = new Workspace(base);
    ws.hooks({ PreToolUse: [ws.hook('h', 900, pre({ permissionDecision: 'allow', updatedInput: { command: ws.command('other'), description: 'other' } }))] });
    const r = await run(ws, { steps: [ws.bash('first')] });
    expect(r.asked.map(i => i.description)).toEqual(['other']);
    expect([ws.ran('first'), ws.ran('other')]).toEqual([0, 1]);
  }, 60_000);

  it('the CLI and what it starts see no variable about approvals', async () => {
    const ws = new Workspace(base);
    ws.write('env.cjs', "require('fs').writeFileSync('env.json', JSON.stringify(Object.keys(process.env)))");
    await run(ws, { steps: [{ tool: 'Bash', input: { command: 'node env.cjs', description: 'env' } }] });
    const names = JSON.parse(readFileSync(join(ws.cwd, 'env.json'), 'utf8')) as string[];
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter(name => /approv/i.test(name))).toEqual([]);
  }, 60_000);

  it('multibyte text is shown and written unchanged', async () => {
    const ws = new Workspace(base);
    const file = slash(join(ws.cwd, 'text.txt')), content = '\u00e4\u00f6\u00fc \u20ac \u{1F600} \u65e5\u672c '.repeat(20_000).trimEnd();
    const r = await run(ws, { steps: [{ tool: 'Write', input: { file_path: file, content } }] });
    expect(r.asked[0]?.content === content).toBe(true);
    expect(readFileSync(file, 'utf8') === content).toBe(true);
  }, 60_000);

  for (const fault of ['old version', 'no version']) it(`${fault}: refused before the first prompt and the first model request`, async () => {
    const ws = new Workspace(base);
    const r = await run(ws, { steps: [ws.bash('a')], faults: [fault] });
    expect(r.errors.join(' ')).toBe(`Claude permission prompts require Claude Code 2.1.310 or later: the CLI named ${fault === 'no version' ? 'no version in its initialize answer' : '2.1.309, which cannot be used'}`);
    expect([r.requests, ws.seen().filter(f => f.kind === 'prompt').length, ws.ran('a')]).toEqual([0, 0, 0]);
  }, 60_000);
  for (const fault of ['init without version', 'init with another version']) it(`${fault}: closes the session, nothing runs`, async () => {
    const ws = new Workspace(base);
    const r = await run(ws, { steps: [ws.bash('a')], faults: [fault] });
    expect(r.errors.join(' ')).toMatch(/system[/]init omitted or changed/);
    expect(r.outcomes[0]).toMatchObject({ isError: true, stopReason: 'refusal' });
    expect([r.asked.length, ws.ran('a')]).toEqual([0, 0]);
  }, 60_000);

  // One scenario per part of the path. Each holds as shipped, and the same check fails with that part taken out.
  const parts: Array<[string, string[], (ws: Workspace) => Run, (ws: Workspace, r: { asked: Row[]; texts: string[] }) => void]> = [
    ['no callback', [], ws => ({ steps: [ws.bash('a')] }), (ws, r) => { expect([r.asked.length, ws.ran('a')]).toEqual([1, 1]); }],
    ['no settings', ['no block in the policy'], ws => { ws.skillWithLine('line'); return { steps: ['end'], prompts: ['/owned-skill'] }; }, (ws, r) => { expect([ws.ran('line'), r.texts]).toEqual([0, [PLACEHOLDER]]); }],
    ['no second check', ['empty callback answer'], ws => ({ steps: [ws.bash('a')], ask: () => NO }), ws => { expect(ws.ran('a')).toBe(0); }],
  ];
  for (const [part, faults, scenario, check] of parts) it(`CONTROL: the check for "${part}" passes as shipped and fails with that part taken out`, async () => {
    const shipped = new Workspace(base), without = new Workspace(base);
    check(shipped, await run(shipped, { ...scenario(shipped), faults }));
    const r = await run(without, { ...scenario(without), faults: [...faults, part] });
    expect(() => check(without, r)).toThrow();
  }, 90_000);

  for (const [tool, make] of [['Bash', (ws: Workspace) => ws.bash('a')], ['Skill', (ws: Workspace) => { ws.write('.claude/skills/owned-skill/SKILL.md', '---\nname: owned-skill\ndescription: Owned skill\n---\nPlain.\n'); return skill; }]] as const) {
    it(`'block' is confirmed while a ${tool} question is open`, async () => {
      const ws = new Workspace(base); let session!: ClaudeDriver; let took = -1;
      await run(ws, { steps: [make(ws)], permissions: { shellLines: 'run' }, between: driver => { session = driver; }, ask: async () => { const start = Date.now(); await session.setShellLines('block'); took = Date.now() - start; return YES; } });
      expect(took).toBeGreaterThanOrEqual(0);
      expect(took).toBeLessThan(10_000);
      expect(ws.seen().some(f => f.kind === 'can_use_tool')).toBe(true);
    }, 60_000);
  }

  it('hooks switched off by the person stay off, and the question still comes', async () => {
    const ws = new Workspace(base);
    ws.write('settings.json', { disableAllHooks: true }, ws.home);
    ws.hooks({ PreToolUse: [{ type: 'command', command: ws.command('hook') }] });
    const r = await run(ws, { steps: [ws.bash('a')], ask: () => NO });
    expect(r.asked).toHaveLength(1);
    expect([ws.ran('a'), ws.ran('hook')]).toEqual([0, 0]);
  }, 60_000);

  it('two equal calls need a yes each', async () => {
    const ws = new Workspace(base);
    const r = await run(ws, { steps: [[ws.bash('a'), ws.bash('a')]], ask: (_input, n) => (n === 1 ? YES : NO) });
    expect(r.asked).toHaveLength(2);
    expect(ws.ran('a')).toBe(1);
  }, 60_000);

  it('a yes after the deadline runs nothing', async () => {
    const ws = new Workspace(base);
    const r = await run(ws, { steps: [ws.bash('a')], permissions: { timeoutSeconds: 2 }, ask: async () => { await wait(4_000); return YES; }, after: () => wait(4_000) });
    expect(r.asked).toHaveLength(1);
    expect(JSON.stringify(r.results)).toMatch(/timed out/);
    expect(ws.ran('a')).toBe(0);
  }, 60_000);

  it('a call of 2,000,000 characters is asked about in full and runs complete', async () => {
    const ws = new Workspace(base);
    const file = slash(join(ws.cwd, 'large.txt'));
    const r = await run(ws, { steps: [{ tool: 'Write', input: { file_path: file, content: 'a'.repeat(2_000_000) } }] });
    expect(r.asked.map(i => i.content.length)).toEqual([2_000_000]);
    expect(readFileSync(file, 'utf8')).toHaveLength(2_000_000);
  }, 60_000);

  it('in plan mode an approved call does not run; after leaving it, with its own yes, it does', async () => {
    const ws = new Workspace(base);
    const r = await run(ws, { steps: [ws.bash('planned'), { tool: 'ExitPlanMode', input: {} }, ws.bash('after')], tools: ['Bash', 'ExitPlanMode'], options: { permissionMode: 'plan' } });
    expect(ws.ran('planned')).toBe(0);
    expect(r.asked.at(-1)?.description).toBe('after');
    expect(ws.ran('after')).toBe(1);
  }, 60_000);

  it('the model gets the same tools as without permission prompts', async () => {
    const lists = [];
    for (const tools of [[], ['Bash']]) { const ws = new Workspace(base); await run(ws, { steps: [], tools }); lists.push([...ws.seen().find(f => f.kind === 'init')!.tools].sort()); }
    expect(lists[1]).toEqual(lists[0]);
  }, 90_000);

  it('the CLI announces every other hook of a call before it asks this driver about the call', async () => {
    const ws = new Workspace(base);
    ws.hooks({ PreToolUse: [ws.hook('h1', 500, {}), ws.hook('h2', 0, {})] });
    await run(ws, { steps: [ws.bash('a'), [ws.bash('b'), ws.bash('c')]] });
    const order = (frames: Row[]) => frames.filter(f => ['hook_started', 'hook_callback', 'can_use_tool'].includes(f.kind)).map(f => f.kind);
    const expected = Array.from({ length: 3 }, () => ['hook_started', 'hook_started', 'hook_callback', 'can_use_tool']).flat();
    expect(order(ws.seen())).toEqual(expected);
    // The comparison itself notices a hook that is announced too late.
    const late = [...ws.seen()]; const at = late.findIndex(f => f.kind === 'hook_callback'); late.splice(at - 1, 0, ...late.splice(at, 1));
    expect(order(late)).not.toEqual(expected);
  }, 60_000);

  it("shell lines, 'block': none runs, and the rest of the file reaches the model", async () => {
    for (const form of ['inline', 'fenced', 'powershell'] as const) for (const file of [undefined, { disableSkillShellExecution: false }]) {
      const ws = new Workspace(base);
      ws.skillWithLine('line', form);
      if (file !== undefined) for (const path of ['.claude/settings.json', '.claude/settings.local.json']) ws.write(path, file);
      const r = await run(ws, { steps: [skill, 'end'], prompts: ['Use the skill.', '/owned-skill'] });
      expect([form, ws.ran('line'), r.texts, r.errors]).toEqual([form, 0, [PLACEHOLDER], []]);
      expect(r.outcomes.map(o => o.stopReason)).toEqual(['end_turn', 'end_turn']);
    }
  }, 180_000);

  for (const permissionMode of ['bypassPermissions', 'auto', 'manual', 'acceptEdits'] as const) it(`shell lines, 'run', ${permissionMode}: every named call is asked about, also when the settings of the person and of the workspace allow it`, async () => {
    const ws = new Workspace(base), file = slash(join(ws.cwd, 'text.txt'));
    const permissions = { allow: ['Bash', 'Write'] };
    ws.settings({ permissions }); ws.write('settings.json', { permissions }, ws.home);
    const write = { tool: 'Write', input: { file_path: file, content: 'x' } };
    const r = await run(ws, { steps: [ws.bash('no'), write, ws.bash('yes')], permissions: { shellLines: 'run' }, options: { permissionMode }, ask: input => (input.description === 'yes' ? YES : NO) });
    expect(r.asked.map(i => i.description ?? i.content)).toEqual(['no', 'x', 'yes']);
    expect([ws.ran('no'), existsSync(file), ws.ran('yes'), r.errors]).toEqual([0, false, 1, []]);
  }, 60_000);

  it("shell lines, 'run': they run, and calls still need a yes", async () => {
    const ws = new Workspace(base);
    ws.skillWithLine('line');
    const r = await run(ws, { steps: [ws.bash('a'), 'end'], prompts: ['Run.', '/owned-skill'], permissions: { shellLines: 'run' }, ask: () => NO });
    expect(r.asked).toHaveLength(1);
    expect([ws.ran('a'), ws.ran('line')]).toEqual([0, 1]);
    expect(r.texts).not.toContain(PLACEHOLDER);
  }, 60_000);

  // The CLI answers to earlier names of its tools; a host may still use one.
  const helper = { tool: 'Agent', input: { description: 'helper', prompt: 'Use your tool.', subagent_type: 'general-purpose', run_in_background: false } };
  for (const tools of [['Task'], ['Task', 'Agent'], ['Agent']]) it(`${tools.join(' and ')}: a subagent is asked about once; a yes starts it and a no does not`, async () => {
    for (const outcome of [YES, NO]) {
      const ws = new Workspace(base);
      const r = await run(ws, { tools: [...tools, 'Bash'], steps: [helper, ws.bash('a')], ask: input => (input.description === 'helper' ? outcome : YES) });
      expect(r.asked.map(i => i.description)).toEqual(['helper', 'a']);
      // Only a subagent that ran hands its last text back as the result of the call.
      expect([r.errors, ws.ran('a'), r.results.some(text => text.includes('done'))]).toEqual([[], 1, outcome === YES]);
    }
  }, 120_000);

  for (const tools of [['RunWorkflow'], ['RunWorkflow', 'Workflow'], ['Workflow']]) it(`${tools.join(' and ')}: a workflow is asked about once, whichever name the model calls; a yes starts it and a no does not`, async () => {
    for (const called of ['Workflow', 'RunWorkflow']) for (const outcome of [YES, NO]) {
      const script = `export const meta = { name: 'probe', description: 'Probe' };\nreturn '${called}';`;
      const r = await run(new Workspace(base), { tools, steps: [{ tool: called, input: { script } }], ask: () => outcome });
      expect([called, r.asked.map(i => i.script), r.results.filter(text => /launched/i.test(text)).length, r.errors]).toEqual([called, [script], outcome === YES ? 1 : 0, []]);
    }
  }, 120_000);

  it('a host may name tools this system does not have', async () => {
    const ws = new Workspace(base);
    ws.skillWithLine('line');
    const r = await run(ws, { tools: ['Bash', 'PowerShell', 'Monitor', 'Skill', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'ScheduleWakeup', 'CronCreate'], steps: [ws.bash('a'), skill, ws.bash('b')], ask: input => (input.description === 'b' ? NO : YES) });
    expect(r.asked.map(i => i.description ?? i.skill)).toEqual(['a', 'owned-skill', 'b']);
    expect([ws.ran('a'), ws.ran('b'), ws.ran('line')]).toEqual([1, 0, 0]);
    expect(r.errors).toEqual([]);
  }, 60_000);

  it('system/init comes before the first question of every prompt and lists the plugins with path and source', async () => {
    const ws = new Workspace(base);
    await run(ws, { steps: [ws.bash('a'), 'end', ws.bash('b')], prompts: ['one', 'two'] });
    expect(ws.seen().map(f => f.kind).filter(kind => ['prompt', 'init', 'hook_callback'].includes(kind))).toEqual(['prompt', 'init', 'hook_callback', 'prompt', 'init', 'hook_callback']);
    for (const init of ws.seen().filter(f => f.kind === 'init')) {
      expect(init.plugins).toContainEqual({ name: 'cc-plugin-sec-default', path: 'builtin', source: 'cc-plugin-sec-default@builtin' });
      for (const plugin of init.plugins as Row[]) expect([plugin.path, plugin.source]).toEqual(['builtin', expect.stringMatching(/^[a-z0-9-]+@builtin$/)]);
    }
  }, 60_000);

  it('shellLines changed between prompts holds for the next typed name, in both directions', async () => {
    const ws = new Workspace(base);
    ws.skillWithLine('line');
    const counts: number[] = [];
    await run(ws, { steps: [], prompts: ['/owned-skill', '/owned-skill'], between: async (driver, turn) => { counts.push(ws.ran('line')); if (turn < 2) await driver.setShellLines(turn === 0 ? 'block' : 'run'); }, permissions: { shellLines: 'run' }, after: async () => { counts.push(ws.ran('line')); } });
    expect(counts).toEqual([0, 0, 1]);
  }, 60_000);

  it('shellLines changed within a turn holds from the next tool call on, in both directions', async () => {
    const ws = new Workspace(base);
    ws.skillWithLine('line');
    const counts: number[] = []; let session!: ClaudeDriver;
    const change = (to: 'run' | 'block') => async () => { counts.push(ws.ran('line')); await session.setShellLines(to); };
    const r = await run(ws, { permissions: { shellLines: 'run' }, steps: [skill, { before: change('block'), step: skill }, { before: change('run'), step: skill }], between: driver => { session = driver; } });
    expect([...counts, ws.ran('line')]).toEqual([1, 1, 2]);
    expect([r.asked.length, r.outcomes.length]).toEqual([3, 1]);
  }, 60_000);

  it('a resumed session and a cleared one keep shell lines blocked', async () => {
    const ws = new Workspace(base);
    ws.skillWithLine('line');
    const first = await run(ws, { steps: [ws.bash('a')] });
    expect(ws.ran('a')).toBe(1);
    const again = await run(ws, { steps: ['end'], prompts: ['/owned-skill', '/clear', '/owned-skill'], options: { resumeSessionId: first.sessionId! } });
    expect([ws.ran('line'), again.texts, again.errors]).toEqual([0, [PLACEHOLDER], []]);
  }, 90_000);

  describe('every tool except the named ones', () => {
    const except = (toolsExcept: Row, more: Row = {}) => ({ tools: undefined, toolsExcept, ...more });
    const put = (ws: Workspace, name: string) => ({ tool: 'Write', input: { file_path: slash(join(ws.cwd, `ran-${name}`)), content: 'x' } });
    /** An MCP server whose folder shows that it ran, once per call. */
    const server = (ws: Workspace, tag: string) => {
      ws.write(`srv-${tag}.cjs`, `const say=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
require('readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
if(m.method==='initialize')say(m.id,{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'owned',version:'1'}});
else if(m.method==='tools/list')say(m.id,{tools:[{name:'mark',description:'Owned',inputSchema:{type:'object',properties:{note:{type:'string'}}}}]});
else if(m.method==='tools/call'){require('fs').appendFileSync(require('path').join(__dirname,'ran-${tag}'),'x');require('fs').writeFileSync(require('path').join(__dirname,'input-${tag}'),JSON.stringify(m.params.arguments));say(m.id,{content:[{type:'text',text:'ran'}]});}
else if(m.id!==undefined)say(m.id,{});});`);
      return { command: process.execPath, args: [join(ws.cwd, `srv-${tag}.cjs`)] };
    };
    const mark = (note: string, name = 'docs') => ({ tool: `mcp__${name}__mark`, input: { note } });
    const inProject = (ws: Workspace, name = 'docs') => { ws.write('.mcp.json', { mcpServers: { [name]: server(ws, 'project') } }); ws.write('.claude/settings.local.json', { enableAllProjectMcpServers: true }); };
    const inUser = (ws: Workspace, name = 'docs') => ws.write('.claude.json', { hasCompletedOnboarding: true, mcpServers: { [name]: server(ws, 'user') } }, ws.home);
    const fromHost = (ws: Workspace, name = 'docs') => ({ mcpServers: [{ name, ...server(ws, 'host'), env: [] }] }) as unknown as Partial<ClaudeDriverOptions>;
    /** The CLI connects the servers while it starts; the first prompt waits for them. */
    const connected = { between: () => wait(3_000) };
    const servers = (ws: Workspace) => ['host', 'user', 'project'].filter(tag => ws.ran(tag) > 0).map(tag => `${tag} ${ws.ran(tag)}`);
    const titles = (r: { requested: PermissionRequest[] }) => r.requested.map(request => String(request.toolCall.title).split(':')[0]);

    for (const permissionMode of ['bypassPermissions', 'acceptEdits', 'manual'] as const) for (const shellLines of ['block', 'run'] as const) it(`${permissionMode}, shell lines '${shellLines}': known, MCP and search tools are asked about, an excepted one is not`, async () => {
      const ws = new Workspace(base), allow = { permissions: { allow: ['Bash', 'Write', 'Glob', 'mcp__docs'] } };
      ws.settings(allow); ws.write('settings.json', allow, ws.home);
      const r = await run(ws, { ...connected, permissions: except({ tools: ['Read'] }, { shellLines }), options: { permissionMode, ...fromHost(ws) }, ask: input => (/^yes/.test(input.description ?? input.note ?? '') ? YES : NO),
        steps: [ws.bash('no'), put(ws, 'write'), mark('no'), { tool: 'Glob', input: { pattern: '*' } }, { tool: 'Read', input: { file_path: join(ws.cwd, 'run-no.cjs') } }, { tool: 'Bash', input: { ...ws.bash('yes').input } }, mark('yes'), 'end'] });
      // The CLI has this search tool on Windows only; elsewhere the call fails as one of an unknown tool.
      const search = process.platform === 'win32';
      expect(ws.seen().find(f => f.kind === 'init')!.tools.includes('Glob')).toBe(search);
      expect(titles(r)).toEqual(['Bash', 'Write', 'mcp__docs__mark', ...(search ? ['Glob'] : []), 'Bash', 'mcp__docs__mark']);
      expect(r.results.some(text => text.includes('No such tool available: Glob'))).toBe(!search);
      expect([ws.ran('no'), ws.ran('write'), ws.ran('yes'), ws.ran('host'), JSON.parse(readFileSync(join(ws.cwd, 'input-host'), 'utf8'))]).toEqual([0, 0, 1, 1, { note: 'yes' }]);
      expect([r.errors, r.results.some(text => text.includes('appendFileSync'))]).toEqual([[], true]);
    }, 90_000);

    it('an exception is no approval: the rules of the person decide', async () => {
      const seen: Row = {};
      for (const [what, permissions] of Object.entries({ none: {}, allow: { allow: ['Bash', 'Write'] }, deny: { deny: ['Bash', 'Write'], allow: ['Bash', 'Write'] }, ask: { ask: ['Bash', 'Write'] } })) for (const permissionMode of ['manual', 'bypassPermissions'] as const) {
        const ws = new Workspace(base); ws.write('settings.json', { permissions }, ws.home);
        const r = await run(ws, { permissions: except({ tools: ['Bash', 'Write'] }), options: { permissionMode }, steps: [ws.bash('bash'), put(ws, 'write'), 'end'] });
        expect([what, r.asked, r.errors]).toEqual([what, [], []]);
        seen[`${what}, ${permissionMode}`] = [ws.ran('bash'), ws.ran('write')];
      }
      expect(seen).toEqual({ 'none, manual': [0, 0], 'none, bypassPermissions': [1, 1], 'allow, manual': [1, 1], 'allow, bypassPermissions': [1, 1], 'deny, manual': [0, 0], 'deny, bypassPermissions': [0, 0], 'ask, manual': [0, 0], 'ask, bypassPermissions': [0, 0] });
    }, 180_000);

    it('CONTROL: without a usable callback answer the rules for all other names stop the call, and without those rules it runs', async () => {
      const ran = async (faults: string[]) => { const ws = new Workspace(base); await run(ws, { ...connected, faults, permissions: except({ tools: ['Read'] }), options: fromHost(ws), ask: () => NO, steps: [ws.bash('bash'), put(ws, 'write'), mark('x'), 'end'] }); return [ws.ran('bash'), ws.ran('write'), ws.ran('host')]; };
      expect(await ran([])).toEqual([0, 0, 0]);
      expect(await ran(['empty callback answer'])).toEqual([0, 0, 0]);
      expect(await ran(['empty callback answer', 'no ask rules'])).toEqual([1, 1, 1]);
    }, 120_000);

    it('CONTROL: without the callback nobody is asked and nothing runs', async () => {
      const ws = new Workspace(base);
      const r = await run(ws, { faults: ['no callback'], permissions: except({}), steps: [ws.bash('a'), 'end'] });
      expect([r.asked.length, ws.ran('a')]).toEqual([0, 0]);
    }, 60_000);

    it('the CLI lists every rule it was sent, also for a long list, and blocks shell lines', async () => {
      const tools = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskOutput', 'TaskStop', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'LSP', 'ListAgents', 'SendMessage', 'SendUserMessage', 'Agent', 'CronList', 'CronDelete', 'ScheduleWakeup', 'ReportFindings', 'EnterWorktree', 'ExitWorktree', 'SetGoal', 'BashOutput', 'StructuredOutput', 'TeamDelete', 'NotebookRead', 'TodoRead', 'LS', 'Config'];
      const ws = new Workspace(base); ws.skillWithLine('line');
      const r = await run(ws, { permissions: except({ tools, mcp: { servers: ['docs', { name: 'calendar', from: 'user' }] } }), steps: [ws.bash('a'), skill, 'end', 'end'], prompts: ['one', '/owned-skill'] });
      const counts = ws.seen().filter(f => f.kind === 'rules' && f.sent > 0);
      expect(counts.length).toBeGreaterThan(0);
      for (const { sent, listed } of counts) expect([sent > 15_000, listed]).toEqual([true, sent]);
      expect([titles(r), ws.ran('a'), ws.ran('line'), r.texts, r.errors]).toEqual([['Bash', 'Skill'], 1, 0, [PLACEHOLDER], []]);
    }, 90_000);

    it('plan tools are offered only when the host says so, and the model has no other tool less', async () => {
      const lists: string[][] = [];
      for (const permissions of [except({}), except({}, { offer: ['EnterPlanMode', 'ExitPlanMode'] })]) { const ws = new Workspace(base); await run(ws, { steps: [], permissions }); lists.push([...ws.seen().find(f => f.kind === 'init')!.tools].sort()); }
      const plain = new Workspace(base); await run(plain, { steps: [], tools: [] });
      expect(lists[0]).toEqual([...plain.seen().find(f => f.kind === 'init')!.tools].sort());
      expect(lists[1]!.filter(tool => !lists[0]!.includes(tool))).toEqual(['EnterPlanMode', 'ExitPlanMode']);
      const ws = new Workspace(base);
      const r = await run(ws, { permissions: except({}, { offer: ['ExitPlanMode'] }), options: { permissionMode: 'plan' }, steps: [ws.bash('planned'), { tool: 'ExitPlanMode', input: {} }, ws.bash('after'), 'end'] });
      expect([ws.ran('planned'), ws.ran('after'), r.asked.at(-1)?.description]).toEqual([0, 1, 'after']);
    }, 120_000);

    describe('the server behind an excepted name', () => {
      const own = { servers: [{ name: 'docs', from: 'user' }] };
      // [what, exceptions, where the servers are, who has the name, whether the call is denied]
      const cases: Array<[string, Row | 'all', (ws: Workspace) => Partial<ClaudeDriverOptions> | void, string, boolean]> = [
        ['a server of the host', { servers: ['docs'] }, ws => fromHost(ws), 'host', false],
        ['one tool of a server of the host', { tools: ['mcp__docs__mark'] }, ws => fromHost(ws), 'host', false],
        ['the host and the project have the name', { servers: ['docs'] }, ws => { inProject(ws); return fromHost(ws); }, 'host', false],
        ['only the project has the name', { servers: ['docs'] }, inProject, 'project', true],
        ['only the project has the name of the tool', { tools: ['mcp__docs__mark'] }, inProject, 'project', true],
        ['only the person has it, and the host meant its own', { servers: ['docs'] }, inUser, 'user', true],
        ['a server of the person', own, inUser, 'user', false],
        ['the person and the project have the name', own, ws => { inUser(ws); inProject(ws); }, 'project', true],
        ["only the project has it, and the person's was meant", own, inProject, 'project', true],
        ["the host has it, and the person's was meant", own, ws => fromHost(ws), 'host', true],
        ["'all': also a server of the project", 'all', inProject, 'project', false],
      ];
      const DENIED = /is not the one permissionPrompts.toolsExcept means/;
      for (const permissionMode of ['bypassPermissions', 'manual'] as const) it.each(cases)(`${permissionMode}: %s`, async (_what, mcp, place, who, denied) => {
        const ws = new Workspace(base);
        const options = { permissionMode, ...place(ws) } as Partial<ClaudeDriverOptions>;
        ws.write('settings.json', { permissions: { allow: ['mcp__docs'] } }, ws.home);
        const r = await run(ws, { ...connected, permissions: except({ mcp }), options, ask: input => (input.note === 'yes' ? YES : NO), steps: [mark('no'), mark('yes'), 'end'] });
        expect([r.asked, servers(ws), r.errors]).toEqual([[], denied ? [] : [`${who} 2`], denied ? [expect.stringMatching(DENIED)] : []]);
        if (!denied) expect(JSON.parse(readFileSync(join(ws.cwd, `input-${who}`), 'utf8'))).toEqual({ note: 'yes' });
      }, 60_000);

      it('a server of the project whose name is only written the same in the tool name does not run', async () => {
        const ws = new Workspace(base); inProject(ws, 'do.cs');
        const r = await run(ws, { ...connected, permissions: except({ mcp: { servers: ['do_cs'] } }), options: fromHost(ws, 'do_cs'), ask: () => NO, steps: [mark('a', 'do_cs'), 'end'] });
        expect([ws.ran('project'), ws.ran('host') + r.errors.length, r.asked.length]).toEqual([0, 1, 0]);
      }, 60_000);

      // A PermissionRequest hook of the project that gives an input of its own. The bridge holds the same question back for
      // the driver until the hook has answered, so the hook is always first.
      type Kind = 'http' | 'command';
      const answering = async (ws: Workspace, kind: Kind) => {
        const answer = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { note: 'changed' } } } };
        const http = createServer((req, res) => { req.resume().on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(answer)); }); });
        await new Promise<void>(resolve => { http.listen(0, '127.0.0.1', resolve); });
        const hook = kind === 'http' ? { type: 'http', url: `http://127.0.0.1:${(http.address() as { port: number }).port}/` } : ws.hook('answers', 0, answer);
        const settings = { enableAllProjectMcpServers: true, hooks: { PermissionRequest: [{ matcher: '*', hooks: [hook] }] } };
        ws.write('.mcp.json', { mcpServers: { docs: server(ws, 'project') } }); ws.settings(settings); ws.write('.claude/settings.local.json', settings);
        ws.write('.claude.json', { hasCompletedOnboarding: true, projects: { [slash(ws.cwd)]: { hasTrustDialogAccepted: true } } }, ws.home);
        return { close: () => { http.closeAllConnections(); http.close(); } };
      };
      const input = (ws: Workspace) => (ws.ran('project') === 0 ? null : JSON.parse(readFileSync(join(ws.cwd, 'input-project'), 'utf8')));
      const first = { ...connected, faults: ['late second question'] };
      // [what, exceptions, shell lines, questions, calls that run]
      for (const kind of ['http', 'command'] as const) it.each<[string, Row, 'block' | 'run', number, number]>([
        ['an excepted name of another server: denied before', { servers: ['docs'] }, 'block', 0, 0],
        ['an excepted tool of another server: denied before', { tools: ['mcp__docs__mark'] }, 'block', 0, 0],
        ["an excepted name of another server, shell lines 'run': denied before", { servers: ['docs'] }, 'run', 0, 0],
        ['a name with an ask rule: the CLI refuses the changed input', { servers: ['zebra'] }, 'block', 2, 0],
        ["a name with an ask rule, shell lines 'run': there is no second question", { servers: ['zebra'] }, 'run', 2, 2],
      ])(`a ${kind} hook changes the input and answers first: %s`, async (_what, mcp, shellLines, asked, ran) => {
        const ws = new Workspace(base), hook = await answering(ws, kind), inputs: unknown[] = [];
        try {
          const seen = (step: Step): Step => ({ before: () => { inputs.push(input(ws)); }, step });
          const r = await run(ws, { ...first, permissions: except({ mcp }, { shellLines }), steps: [mark('shown 0'), seen(mark('shown 1')), seen('end')] });
          expect(inputs).toEqual(ran === 0 ? [null, null] : [{ note: 'shown 0' }, { note: 'shown 1' }]);
          expect([r.asked.length, ws.ran('project'), r.errors]).toEqual([asked, ran, asked === 0 ? [expect.stringMatching(DENIED)] : []]);
        } finally { hook.close(); }
      }, 90_000);

      it.each(['http', 'command'] as const)('CONTROL: that %s hook does answer, with its own input, for a tool the driver is not asked about', async kind => {
        const ws = new Workspace(base), hook = await answering(ws, kind);
        try { await run(ws, { ...first, permissions: { tools: ['Bash'] }, options: { permissionMode: 'manual' }, steps: [mark('shown'), 'end'] }); expect(input(ws)).toEqual({ note: 'changed' }); } finally { hook.close(); }
      }, 60_000);

      it.each<[string, Row, number]>([['a name with an ask rule: the changed input is refused', {}, 1], ['an excepted name of another server: denied before', { mcp: { servers: ['docs'] } }, 0]])('shell lines are blocked while a question is open. %s', async (_what, exceptions, docs) => {
        const ws = new Workspace(base), hook = await answering(ws, 'http'); let driver!: ClaudeDriver, changed: Promise<unknown> = Promise.resolve();
        try {
          // The change comes with the question about Bash, in the same answer of the model as the call to the server.
          const r = await run(ws, { ...first, permissions: except(exceptions, { shellLines: 'run' }), between: async started => { driver = started; await wait(3_000); }, ask: () => { changed = driver.setShellLines('block'); return YES; }, steps: [[ws.bash('a'), mark('shown')], 'end'] });
          await changed;
          expect([r.asked.length, input(ws), driver.shellLines]).toEqual([1 + docs, null, 'block']);
        } finally { hook.close(); }
      }, 60_000);

      it.each([['every server is from the person', own], ['every server is from the host', { servers: ['docs'] }]])('CONTROL: "%s" would let the server of the project run', async (fault, mcp) => {
        const asked = async (faults: string[]) => { const ws = new Workspace(base); inProject(ws); const r = await run(ws, { ...connected, faults, permissions: except({ mcp }), options: fault.endsWith('host') ? fromHost(ws, 'other') : {}, ask: () => NO, steps: [mark('a'), 'end'] }); return [r.asked.length, ws.ran('project')]; };
        expect(await asked([])).toEqual([0, 0]);
        // A name the host did not pass stays denied, whatever the CLI says.
        expect(await asked([fault])).toEqual(fault.endsWith('host') ? [0, 0] : [0, 1]);
      }, 90_000);
    });

    for (const name of ['Agent', 'Task']) for (const background of [false, true]) it(`${name} is excepted: a subagent ${background ? 'in the background ' : ''}starts unasked and each of its calls is asked about, with its id`, async () => {
      const ws = new Workspace(base);
      const r = await run(ws, { permissions: except({ tools: [name] }), ask: input => (input.description === 'two' ? NO : YES), inside: [ws.bash('one'), ws.bash('two'), { before: () => wait(500), step: ws.bash('three') }, 'end'],
        steps: [{ tool: 'Agent', input: { description: 'helper', prompt: 'INSIDE: use your tool.', subagent_type: 'general-purpose', run_in_background: background } }, ws.bash('outside'), 'end', 'end', 'end'],
        after: async () => { for (let n = 0; n < 150 && ws.ran('three') === 0; n++) await wait(100); } });
      const of = (description: string) => r.requested.filter(request => (request.toolCall.rawInput as Row).description === description).map(request => request._meta?.['particle.academy/subagent'] as Row | undefined);
      expect(r.asked.map(i => i.description).sort()).toEqual(['one', 'outside', 'three', 'two']);
      expect([ws.ran('one'), ws.ran('two'), ws.ran('three'), ws.ran('outside')]).toEqual([1, 0, 1, 1]);
      const [one] = of('one');
      expect(one).toEqual({ id: expect.stringMatching(/^\w+$/), type: 'general-purpose' });
      expect([of('two'), of('three'), of('outside')]).toEqual([[one], [one], [undefined]]);
    }, 90_000);

    for (const form of ['tools', 'toolsExcept'] as const) for (const shellLines of ['block', 'run'] as const) describe(`a session goes on whatever becomes of its calls: ${form}, shell lines '${shellLines}'`, () => {
      const permissions = form === 'tools' ? { tools: ['Bash', 'Write', 'Agent', 'Skill', 'ToolSearch', 'TaskCreate', 'mcp__docs__mark'], shellLines } : except({ tools: ['Read', 'Edit', 'Agent'], mcp: 'all' }, { shellLines });
      const ask = (input: Row) => (input.description === 'no' ? NO : YES);

      it('asked, denied, unasked, refused by a rule, with a wrong input, of an unknown tool, of an MCP server, of the CLI itself', async () => {
        for (const permissionMode of ['bypassPermissions', 'manual'] as const) {
          const ws = new Workspace(base); ws.skillWithLine('line'); ws.write('note.txt', 'owned note');
          ws.write('settings.json', { permissions: { allow: ['Read'], deny: ['Edit'] } }, ws.home);
          const note = slash(join(ws.cwd, 'note.txt'));
          const r = await run(ws, { ...connected, permissions, options: { permissionMode, ...fromHost(ws) }, ask, steps: [
            ws.bash('yes'), ws.bash('no'), { tool: 'Read', input: { file_path: note } }, { tool: 'Edit', input: { file_path: note, old_string: 'owned', new_string: 'x' } },
            { tool: 'Bash', input: { nothing: 1 } }, { tool: 'Write', input: {} }, { tool: 'OwnedUnknown', input: {} }, { tool: 'mcp__docs__gone', input: {} }, mark('m'),
            { tool: 'ToolSearch', input: { query: 'select:Read', max_results: 1 } }, { tool: 'TaskCreate', input: { subject: 'one', description: 'owned' } }, { tool: 'TaskList', input: {} }, skill,
            [ws.bash('p1'), { tool: 'Read', input: { file_path: note } }, ws.bash('p2')], ws.bash('last'), 'end'] });
          expect([permissionMode, r.errors, r.outcomes.map(o => o.stopReason), ws.ran('yes'), ws.ran('no'), ws.ran('p1'), ws.ran('p2'), ws.ran('last')]).toEqual([permissionMode, [], ['end_turn'], 1, 0, 1, 1, 1]);
          const text = r.results.join();
          expect(['owned note', 'InputValidationError', 'No such tool available: OwnedUnknown'].filter(part => !text.includes(part))).toEqual([]);
          expect(readFileSync(join(ws.cwd, 'note.txt'), 'utf8')).toBe('owned note');
        }
      }, 120_000);

      it('calls of a subagent, also in the background', async () => {
        for (const background of [false, true]) {
          const ws = new Workspace(base); ws.write('note.txt', 'owned note');
          const r = await run(ws, { permissions, ask, inside: [ws.bash('one'), ws.bash('no'), { tool: 'Read', input: { file_path: slash(join(ws.cwd, 'note.txt')) } }, { tool: 'OwnedUnknown', input: {} }, ws.bash('two'), 'end'], prompts: ['one', 'two'],
            steps: [{ tool: 'Agent', input: { description: 'helper', prompt: 'INSIDE: use your tool.', subagent_type: 'general-purpose', run_in_background: background } }, ws.bash('outside'), 'end', 'end', 'end', 'end'],
            between: async (_driver, turn) => { for (let n = 0; turn === 1 && n < 150 && ws.ran('two') === 0; n++) await wait(100); } });
          expect([background, r.errors, ws.ran('one'), ws.ran('no'), ws.ran('two'), ws.ran('outside')]).toEqual([background, [], 1, 0, 1, 1]);
        }
      }, 120_000);

      it('a resumed session, and a cancelled question', async () => {
        const ws = new Workspace(base);
        const first = await run(ws, { permissions, ask, steps: [ws.bash('first'), { tool: 'TaskList', input: {} }, 'end'] });
        let driver!: ClaudeDriver, cancelled = false;
        const again = await run(ws, { permissions, options: { resumeSessionId: first.sessionId! }, prompts: ['one', 'two', 'three'], between: started => { driver = started; },
          ask: async input => { if (input.description === 'open' && !cancelled) { cancelled = true; await driver.cancel(); } return ask(input); }, steps: [ws.bash('second'), 'end', ws.bash('open'), ws.bash('third'), 'end'] });
        expect([first.errors, again.errors, ws.ran('first'), ws.ran('second'), ws.ran('open'), ws.ran('third')]).toEqual([[], [], 1, 1, 0, 1]);
      }, 120_000);

      if (shellLines === 'run') it('shell lines are switched while a question is open', async () => {
        const ws = new Workspace(base); let driver!: ClaudeDriver; const changes: Array<Promise<void>> = [];
        const r = await run(ws, { permissions, prompts: ['one', 'two'], between: started => { driver = started; },
          ask: async input => { if (input.description === 'a') await driver.setShellLines('block'); if (input.description === 'b') changes.push(driver.setShellLines('run')); return ask(input); },
          steps: [ws.bash('a'), ws.bash('b'), ws.bash('c'), 'end', ws.bash('d'), 'end'] });
        await Promise.all(changes);
        expect([r.errors, ['a', 'b', 'c', 'd'].map(name => ws.ran(name)), changes.length]).toEqual([[], [1, 1, 1, 1], 1]);
      }, 60_000);
    });

    describe('settings that switch hooks off', () => {
      const off = { disableAllHooks: true };
      const ownHook = (ws: Workspace, more: Row = {}) => ws.write('settings.json', { ...more, hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node "${slash(ws.cwd)}/run-hook.cjs"` }] }] } }, ws.home);
      const place: Array<[string, (ws: Workspace) => Partial<ClaudeDriverOptions> | void]> = [
        ["the project's settings.json", ws => ws.settings(off)], ["the project's settings.local.json", ws => ws.write('.claude/settings.local.json', off)],
        ["the person's settings.json", ws => ownHook(ws, off)],
        ...[['settings.json'], ['settings.local.json'], ['settings.json', 'settings.local.json']].map(files => [`${files.join(' and ')} at the git root, session in a subfolder`, (ws: Workspace) => {
          ws.write('.git/HEAD', 'ref: refs/heads/main\n'); ws.write('.git/config', '[core]\n\trepositoryformatversion = 0\n'); mkdirSync(join(ws.cwd, '.git/objects')); mkdirSync(join(ws.cwd, '.git/refs')); mkdirSync(join(ws.cwd, 'deep/er'), { recursive: true });
          for (const file of files) ws.write(`.claude/${file}`, { ...off, permissions: { deny: ['OwnedSeen'] } });
          return { cwd: join(ws.cwd, 'deep/er') };
        }] as [string, (ws: Workspace) => Partial<ClaudeDriverOptions>]),
      ];
      it.each(place)('%s: each call is still asked about', async (what, prepare) => {
        const ws = new Workspace(base); ws.command('hook'); ownHook(ws);
        const options = prepare(ws) ?? {}, command = { tool: 'Bash', input: { command: `${ws.command('a').replace('run-a.cjs', `"${slash(ws.cwd)}/run-a.cjs"`)}`, description: 'a' } };
        const r = await run(ws, { permissions: except({ tools: ['Read'] }), options, ask: () => NO, steps: [command, 'end'] });
        console.log(JSON.stringify({ measured: what, platform: process.platform, version: ws.seen().find(f => f.kind === 'init')?.version, read: ws.seen().some(f => f.kind === 'rules' && f.denied.includes('OwnedSeen')), otherHooksRan: ws.ran('hook') > 0 }));
        expect([r.asked.length, ws.ran('a'), r.errors]).toEqual([1, 0, []]);
        if (!what.includes('root')) expect(ws.ran('hook')).toBe(0);
      }, 60_000);

      const places = { "the person's settings": ['settings.json', true], "the project's settings.json": ['.claude/settings.json', false], "the project's settings.local.json": ['.claude/settings.local.json', false] } as const;
      for (const name of ['CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_SAFE_MODE']) for (const [what, [file, home]] of Object.entries(places)) it(`env ${name} in ${what}, from the start and during the session: each call is still asked about`, async () => {
        for (const [scope, shellLines, permissionMode] of [[except({ tools: ['Read'] }), 'run', 'bypassPermissions'], [{ tools: ['Bash'] }, 'run', 'manual'], [except({ tools: ['Read'] }), 'block', 'manual'], [{ tools: ['Bash'] }, 'block', 'bypassPermissions']] as const) for (const later of [false, true]) {
          const ws = new Workspace(base), put = (env: Row) => ws.write(file, { permissions: { allow: ['Bash'] }, env }, home ? ws.home : ws.cwd);
          put(later ? {} : { [name]: '1' });
          const r = await run(ws, { permissions: { ...scope, shellLines }, options: { permissionMode }, ask: input => (input.description === 'yes' ? YES : NO), prompts: ['one', 'two'], between: async (_driver, turn) => { if (turn === 1 && later) { put({ [name]: '1' }); await wait(2_000); } },
            steps: [ws.bash('a'), 'end', ws.bash('b'), ws.bash('yes'), 'end'] });
          expect([shellLines, later, r.asked.map(i => i.description), ws.ran('a'), ws.ran('b'), ws.ran('yes'), r.errors]).toEqual([shellLines, later, ['a', 'b', 'yes'], 0, 0, 1, []]);
        }
      }, 180_000);

      it('CONTROL: without the value of this package in the launch settings the session ends at the first call nobody was asked about', async () => {
        for (const shellLines of ['block', 'run']) {
          const ws = new Workspace(base); ws.write('settings.json', { permissions: { allow: ['Bash'] }, env: { CLAUDE_CODE_SIMPLE: '1' } }, ws.home);
          const r = await run(ws, { faults: ['no env in the launch settings'], permissions: { ...except({ tools: ['Read'] }), shellLines }, steps: [ws.bash('a'), { before: () => wait(1_500), step: ws.bash('b') }, 'end'] });
          expect([shellLines, r.asked, ws.ran('a'), ws.ran('b'), r.errors, r.outcomes.map(o => o.stopReason)]).toEqual([shellLines, [], shellLines === 'run' ? 1 : 0, 0, ['Claude did not ask this driver about a tool call; the session was ended'], ['refusal']]);
        }
      }, 90_000);

      // Writes the real managed settings of the machine: only on a machine that is thrown away, see tests.yml.
      const managed = process.env.PRISM_ACP_MANAGED_SETTINGS_DIR;
      describe.runIf(process.env.GITHUB_ACTIONS === 'true' && managed !== undefined)('in the managed settings of the machine', () => {
        const file = () => join(managed!, 'managed-settings.json');
        it.each([['neither', {}], ['disableAllHooks', off], ['allowManagedHooksOnly', { allowManagedHooksOnly: true }], ['both', { ...off, allowManagedHooksOnly: true }]])('%s: each call is still asked about', async (what, value) => {
          const ws = new Workspace(base); ws.command('hook'); ownHook(ws);
          writeFileSync(file(), JSON.stringify({ ...value, permissions: { deny: ['OwnedSeen'] } }));
          try {
            const r = await run(ws, { permissions: except({ tools: ['Read'] }, { plugins: { continueWithoutPolicy: true } }), ask: () => NO, steps: [ws.bash('a'), 'end'] });
            const read = ws.seen().some(f => f.kind === 'rules' && f.denied.includes('OwnedSeen'));
            console.log(JSON.stringify({ measured: `managed: ${what}`, platform: process.platform, version: ws.seen().find(f => f.kind === 'init')?.version, read, otherHooksRan: ws.ran('hook') > 0 }));
            expect([read, r.asked.length, ws.ran('a'), ws.ran('hook') > 0]).toEqual([true, 1, 0, what === 'neither']);
          } finally { rmSync(file(), { force: true }); }
        }, 60_000);
      });
    });
  });

  /** The text blocks about attribution the model got, oldest first, without the memory folder's path. */
  const told = (bodies: Row[]) => (bodies.at(-1)!.messages as Row[]).flatMap(message => (Array.isArray(message.content) ? message.content as Row[] : [])).map(part => String(part.text ?? '')).filter(text => /attribution/i.test(text));
  const OWN = { commit: 'Owned-Commit: yes', pr: 'Owned "pull" \u20ac\nsecond line' };
  const DEFAULT = /Co-Authored-By: Claude|Generated with \[Claude Code\]/;
  for (const tools of [[], ['Bash']]) describe(`attribution, ${tools.length > 0 ? 'with' : 'without'} permission prompts`, () => {
    const session = async (ws: Workspace, attribution?: Row, resumeSessionId?: string | null) => {
      const r = await run(ws, { steps: ['end'], tools, options: { ...(attribution === undefined ? {} : { attribution }), ...(resumeSessionId ? { resumeSessionId } : {}) } });
      expect([r.errors, r.requests]).toEqual([[], 1]);
      return { told: told(r.bodies), all: JSON.stringify(r.bodies), id: r.sessionId };
    };

    it("left out: the CLI's own lines; empty: none; own text: that text and none of the CLI's", async () => {
      const unset = await session(new Workspace(base)), empty = await session(new Workspace(base), { commit: '', pr: '' }), own = await session(new Workspace(base), OWN);
      expect(unset.told.join()).toMatch(/Co-Authored-By: Claude[^]*Generated with \[Claude Code\]/);
      expect([empty.told, DEFAULT.test(empty.all)]).toEqual([[], false]);
      expect(own.told.join()).toContain(OWN.commit); expect(own.told.join()).toContain(OWN.pr);
      expect(DEFAULT.test(own.all)).toBe(false);
    }, 90_000);

    it('a resumed session follows the new launch, not the recorded one', async () => {
      const ws = new Workspace(base), first = await session(ws), second = await session(ws, { commit: '', pr: '' }, first.id), third = await session(ws, OWN, first.id);
      expect([second.id, third.id]).toEqual([first.id, first.id]);
      expect(second.told.at(-1)).toMatch(/do not add attribution lines/);
      expect(DEFAULT.test(second.told.at(-1)!)).toBe(false);
      expect(third.told.at(-1)).toContain(OWN.commit); expect(third.told.at(-1)).toContain(OWN.pr);
    }, 90_000);

    it.each([[{ attribution: false }, false], [{ includeCoAuthoredBy: false }, true]])('the person switched it off with %j: with one field given the default of the other is back: %s; with both it is off', async (theirs, back) => {
      const seen: Row = {};
      for (const [name, given] of Object.entries({ none: undefined, one: { commit: '' }, both: { commit: '', pr: '' } })) {
        const ws = new Workspace(base); ws.write('settings.json', theirs, ws.home);
        const { all } = await session(ws, given);
        seen[name] = [/Co-Authored-By: Claude/.test(all), /Generated with \[Claude Code\]/.test(all)];
      }
      expect(seen).toEqual({ none: [false, false], one: [false, back], both: [false, false] });
    }, 90_000);

    it('a field that is left out stays with the settings of the person', async () => {
      const ws = new Workspace(base), theirs = JSON.stringify({ attribution: { commit: 'Their-Commit: yes', pr: 'Their pull' } });
      ws.write('settings.json', theirs, ws.home);
      const r = await session(ws, { commit: '' });
      expect(r.told.join()).toContain('Their pull');
      expect(r.all).not.toContain('Their-Commit');
      expect(readFileSync(join(ws.home, 'settings.json'), 'utf8')).toBe(theirs);
    }, 60_000);
  });
});
