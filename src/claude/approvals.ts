import { randomBytes } from 'node:crypto';
import type { PermissionOutcome, PermissionRequest } from '../acp/agent.js';
import { META_SUBAGENT } from '../meta.js';
import { ALLOW_ONCE_OR_DENY, permissionDecision } from '../permissions.js';
import { boundProviderText } from '../text.js';
import { namedTools, type ApprovalScope, type McpServerProblem } from './approval-scope.js';

/**
 * PERMISSION PROMPTS FOR CLAUDE (issue #1): a person approves a tool call before it runs, as CodexDriver already
 * allows. Everything travels on the CLI's own stdin and stdout.
 *
 *  1. The control `initialize` request registers a PreToolUse callback for the tools in scope (`onFailure: 'block'`).
 *  2. The callback waits until the other PreToolUse hooks announced for the call have ended, takes the input they leave
 *     behind as the final one, and asks the person about that input.
 *  3. A yes is stored by the call's id with the input that was shown. The callback answers `ask` with that input.
 *  4. An ask rule for the same tools makes the CLI ask the host once more (`can_use_tool`). Only a stored id is allowed,
 *     once, and always with the stored input.
 *
 * Which tools those are is the {@link ApprovalScope}: the named ones, or every tool except the named ones. In the second
 * form the callback sees every call and has no opinion about an excepted one.
 *
 * The second check is the ask rule and step 4 together. So the callback answers `ask` only for a name that one of the rules
 * stands for, which is looked up when the answer is sent, and the rules stay as long as a call is open. An input that a
 * `PermissionRequest` hook of the workspace changes in step 4 is looked up in the rules again, and refused. An MCP tool
 * whose name is excepted, but whose server is not the one the host meant, has no rule and is denied without a question; so
 * it is with `shellLines: 'run'`, where the same call could be asked about, to have one rule for both.
 *
 * With `shellLines: 'run'` there is no ask rule and step 3 answers `allow`; see the README for what that leaves out.
 * Measured on claude-code 2.1.310 and 2.1.358.
 */

/** A PreToolUse input, as Claude Code sends it (the fields this package reads). */
export interface HookInput {
  readonly tool_name?: unknown;
  readonly tool_input?: unknown;
  readonly tool_use_id?: unknown;
  readonly permission_mode?: unknown;
  /** Only for an MCP tool: the server's name as configured, and where the CLI has it from. */
  readonly mcp_server?: unknown;
  /** Only inside a subagent. */
  readonly agent_id?: unknown;
  readonly agent_type?: unknown;
  readonly [key: string]: unknown;
}

/** Whether shell lines in skills and command files may run. */
export type ShellLines = 'run' | 'block';

export type ShellLinesErrorCode = 'shell_lines_refused' | 'shell_lines_no_answer' | 'shell_lines_question_open' | 'shell_lines_unavailable';

/** Why {@link ClaudeDriver.setShellLines} did not change the setting. */
export class ShellLinesError extends Error {
  override readonly name = 'ShellLinesError';
  constructor(readonly code: ShellLinesErrorCode, message: string) { super(message); }
}

/** Why a call was denied for its length. */
export interface InputTooLong {
  readonly code: 'input_too_long';
  readonly limit: 'executed_text' | 'whole_input';
  readonly size: number;
  readonly max: number;
  readonly unit: 'characters' | 'bytes';
}

/** How long a call may wait for a person, in seconds: a person may be away. */
export const APPROVAL_WAIT_SECONDS = 86_400;
/** The largest input a call may have, as UTF-8 JSON. It is held in memory until the answer and sent in several frames. */
export const MAX_APPROVAL_INPUT_BYTES = 16_000_000;
/** The longest text that is executed as it stands. It is never shortened for display, so a longer one is refused. */
export const MAX_EXECUTED_CHARACTERS = 100_000;
/** How long a hook announcement may stay without the callback of the call it belongs to. */
const CLAIM_MS = 2_000;
export const APPROVAL_CALLBACK_ID = 'prism-acp-approval';

const EXECUTED_FIELDS: Readonly<Record<string, string>> = { Bash: 'command', PowerShell: 'command', Monitor: 'command', Workflow: 'script' };
/** Modes in which an approved call runs. Any other mode, a missing one included, denies without a question. */
const ASKING_MODES: ReadonlySet<unknown> = new Set(['default', 'acceptEdits', 'auto', 'bypassPermissions']);

/** 2.1.310 is the oldest version the whole approval path was measured on. Opaque and prerelease versions are refused. */
/** The lowest Claude Code version `permissionPrompts` works with. */
export const APPROVAL_CLAUDE_VERSION = '2.1.310';

export function approvalCliVersion(value: unknown): string | null {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return null;
  const parts = value.split('.').map(Number);
  if (parts.some(p => !Number.isSafeInteger(p))) return null;
  const [major, minor, patch] = parts;
  return major! > 2 || (major === 2 && (minor! > 1 || (minor === 1 && patch! >= 310))) ? value : null;
}

export function approvalWaitSeconds(value = APPROVAL_WAIT_SECONDS): number {
  if (!Number.isInteger(value) || value < 1 || value > APPROVAL_WAIT_SECONDS) {
    throw new Error('permission prompt timeoutSeconds must be an integer from 1 to 86400');
  }
  return value;
}

export function approvalShellLines(value: unknown): ShellLines {
  if (value === undefined) return 'block';
  if (value !== 'run' && value !== 'block') throw new Error("permissionPrompts.shellLines must be 'run' or 'block'");
  return value;
}

const scopeOf = (tools: readonly string[] | ApprovalScope): ApprovalScope => ('verdict' in tools ? tools : namedTools(tools));

/** The `hooks` of the control `initialize` request. The CLI's own limit lies behind ours, so our denial comes first. */
export function approvalHooks(tools: readonly string[] | ApprovalScope, timeoutSeconds?: number): Record<string, unknown> {
  const { matcher } = scopeOf(tools);
  return {
    PreToolUse: [{
      ...(matcher === undefined ? {} : { matcher }),
      hookCallbackIds: [APPROVAL_CALLBACK_ID],
      timeout: approvalWaitSeconds(timeoutSeconds) + 5,
      onFailure: 'block',
    }],
  };
}

/**
 * The control request with this package's settings; they hold from the next call on. Its values are constants and the
 * host's tool names, or what follows from them, never anything a call, a hook or a file supplied. null takes a value back.
 *
 * The sandbox value belongs to both settings: a command in Claude's sandbox is a tool call like any other, and a person
 * decides about it. The PreToolUse callback is what asks; this value is defence in depth. For a command in the sandbox it
 * is load-bearing: with it `true` the CLI auto-allows the command and an ask rule alone never reaches the second check, so
 * the driver forces it `false`. Measured with the sandbox on and no usable answer from the callback: `true` ran the command
 * on 2.1.310 and 2.1.354 without reaching can_use_tool; no value did so on 2.1.310 only, on 2.1.354 can_use_tool was reached
 * and the command did not run. As shipped (forced false) a no was honoured in all eight cells on both CLIs, sixteen runs per
 * CLI, two per cell.
 */
export function approvalSettingsRequest(tools: readonly string[] | ApprovalScope, shellLines: ShellLines): Record<string, unknown> {
  const block = shellLines === 'block';
  return {
    subtype: 'apply_flag_settings',
    settings: {
      disableSkillShellExecution: block ? true : null,
      permissions: block ? { ask: scopeOf(tools).rules } : null,
      sandbox: { autoAllowBashIfSandboxed: false },
    },
  };
}

/** The request a client sees: the same shape CodexDriver raises, with Allow once and Deny. The input is complete. */
export function permissionRequestFor(input: HookInput): PermissionRequest {
  const tool = typeof input.tool_name === 'string' ? input.tool_name : 'Tool';
  const args = typeof input.tool_input === 'object' && input.tool_input !== null ? (input.tool_input as Record<string, unknown>) : {};
  const summary = typeof args.command === 'string' ? args.command
    : typeof args.file_path === 'string' ? args.file_path
    : typeof args.url === 'string' ? args.url
    : typeof args.description === 'string' ? args.description
    : '';
  return {
    toolCall: {
      toolCallId: typeof input.tool_use_id === 'string' ? input.tool_use_id : `claude-permission-${randomBytes(4).toString('hex')}`,
      title: summary ? `${tool}: ${summary}` : tool,
      rawInput: input.tool_input ?? null,
    },
    options: ALLOW_ONCE_OR_DENY,
    ...(typeof input.agent_id === 'string' && input.agent_id !== '' ? { _meta: { [META_SUBAGENT]: { id: input.agent_id, type: typeof input.agent_type === 'string' ? input.agent_type : null } } } : {}),
  };
}

/** Every answer this driver can give the CLI about a call. Only 'none' is empty: it leaves an excepted call to the person's rules. */
export type ApprovalAnswer =
  | { readonly to: 'callback'; readonly decision: 'none' }
  | { readonly to: 'callback'; readonly decision: 'deny'; readonly reason: string }
  | { readonly to: 'callback'; readonly decision: 'ask' | 'allow'; readonly reason: string; readonly input: Record<string, unknown> }
  | { readonly to: 'permission'; readonly decision: 'deny'; readonly reason: string; readonly toolUseId?: string }
  | { readonly to: 'permission'; readonly decision: 'allow'; readonly input: Record<string, unknown>; readonly toolUseId: string }
  | { readonly to: 'unsupported' };

/** The ONE place that turns an answer into a frame. Anything that is not one of the answers above becomes a denial. */
export function approvalAnswerFrame(requestId: string, answer: ApprovalAnswer): Record<string, unknown> {
  const success = (response: Record<string, unknown>) => ({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  const hook = (permissionDecision: 'allow' | 'ask' | 'deny', permissionDecisionReason: string, updatedInput?: Record<string, unknown>) =>
    success({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason, ...(updatedInput === undefined ? {} : { updatedInput }) } });
  if (answer.to === 'callback') {
    if (answer.decision === 'none') return success({});
    if ((answer.decision === 'ask' || answer.decision === 'allow') && isRecord(answer.input)) return hook(answer.decision, answer.reason, answer.input);
    return hook('deny', answer.decision === 'deny' && answer.reason ? answer.reason : NO_APPROVAL);
  }
  if (answer.to === 'permission') {
    if (answer.decision === 'allow' && isRecord(answer.input)) return success({ behavior: 'allow', updatedInput: answer.input, toolUseID: answer.toolUseId });
    return success({ behavior: 'deny', message: answer.decision === 'deny' && answer.reason ? answer.reason : NO_APPROVAL, ...(answer.toolUseId === undefined ? {} : { toolUseID: answer.toolUseId }) });
  }
  return { type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'this host does not answer this request' } };
}

const NO_APPROVAL = 'No valid approval was received; the tool call is blocked.';
const ENDED = 'The request was cancelled.';
const NOT_CALLED = 'Claude did not ask this driver about a tool call; the session was ended';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The input another hook leaves behind, or undefined. Output that is not one JSON object changes nothing. */
function rewrittenInput(output: unknown): Record<string, unknown> | undefined {
  if (typeof output !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(output);
    const specific = isRecord(parsed) ? parsed.hookSpecificOutput : undefined;
    return isRecord(specific) && isRecord(specific.updatedInput) ? specific.updatedInput : undefined;
  } catch { return undefined; }
}

/** A PreToolUse hook the CLI announced. `call` is null until the callback of the call it belongs to arrives. */
interface Announced { readonly tool: string; readonly at: number; call: Call | null; ended: boolean; output: unknown; claim: ReturnType<typeof setTimeout> | null }

interface Call {
  readonly id: string;
  readonly tool: string;
  readonly requestId: string;
  readonly hook: HookInput;
  readonly at: number;
  state: 'waiting' | 'asking' | 'approved' | 'closed';
  pending: number;
  /** The final input as JSON, fixed before the person sees it. */
  input: string;
  timer: ReturnType<typeof setTimeout> | null;
  /** A `can_use_tool` request held back until an open hook announcement is explained. */
  second: string | null;
}

export interface ClaudeApprovalsOptions {
  readonly tools: readonly string[] | ApprovalScope;
  readonly timeoutSeconds?: number;
  /** Write one frame to the CLI. */
  readonly send: (frame: Record<string, unknown>) => void;
  readonly ask: ((request: PermissionRequest) => Promise<PermissionOutcome>) | undefined;
  /** Whether an answer given now needs the second check. */
  readonly strict: () => boolean;
  /** Whether the session may approve anything at all now. */
  readonly ready: () => boolean;
  /** Checked after a yes and before it is passed on. False: the call is denied. */
  readonly confirm: () => Promise<boolean>;
  /** Something the host should know; the session goes on. Called after the answer was sent. */
  readonly notice?: (message: string, mcpServer: McpServerProblem) => void;
  /** The CLI broke an order this package relies on. Called after the denial was sent. */
  readonly fault: (reason: string) => void;
}

/** The approvals of one session: which calls are open, which were approved and with which input. */
export class ClaudeApprovals {
  readonly #options: ClaudeApprovalsOptions;
  readonly #scope: ApprovalScope;
  readonly #wait: number;
  readonly #calls = new Map<string, Call>();
  /** The tool of each call the CLI reported, until its result, and the ids the callback was called for. */
  readonly #reported = new Map<string, string>();
  readonly #called = new Set<string>();
  /** Ids that were asked about once are never asked about again. */
  readonly #used = new Set<string>();
  readonly #hooks = new Map<string, Announced>();
  /** The MCP servers the host was told about. */
  readonly #others = new Set<string>();
  readonly #idle: Array<() => void> = [];
  readonly #tooLong = new Map<string, InputTooLong>();
  #sequence = 0;
  #closed = false;

  constructor(options: ClaudeApprovalsOptions) {
    this.#options = options;
    this.#scope = scopeOf(options.tools);
    this.#wait = approvalWaitSeconds(options.timeoutSeconds) * 1000;
  }

  /** Take a frame that belongs to the approval path. False: it is none of ours. */
  handle(frame: Record<string, unknown>): boolean {
    if (frame.type === 'system' && typeof frame.subtype === 'string' && frame.subtype.startsWith('hook_')) {
      if (frame.hook_event === 'PreToolUse' && typeof frame.hook_id === 'string') {
        if (frame.subtype === 'hook_started') this.#announced(frame.hook_id, frame.hook_name);
        if (frame.subtype === 'hook_response') this.#ended(frame.hook_id, frame.stdout || frame.output);
      }
      return true;
    }
    if (frame.type === 'control_cancel_request') {
      for (const call of this.#calls.values()) if (call.requestId === frame.request_id || call.second === frame.request_id) this.#close(call);
      return true;
    }
    if (frame.type === 'assistant') { this.#uses(frame); return false; }
    if (frame.type === 'user') { this.#results(frame); return false; }
    if (frame.type !== 'control_request') return false;
    const requestId = frame.request_id;
    const request = isRecord(frame.request) ? frame.request : {};
    if (typeof requestId !== 'string') { this.#options.fault('Claude sent a control request without an id'); return true; }
    const to = request.subtype === 'hook_callback' ? 'callback' as const : request.subtype === 'can_use_tool' ? 'permission' as const : null;
    if (to === null) { this.#send(requestId, { to: 'unsupported' }); return true; }
    try {
      if (to === 'callback') this.#callback(requestId, request);
      else this.#permission(requestId, request);
    } catch { this.#send(requestId, { to, decision: 'deny', reason: NO_APPROVAL }); }
    return true;
  }

  /** Forget every open question and every approval. An answer that comes later finds nothing. */
  drop(): void {
    for (const call of [...this.#calls.values()]) this.#deny(call, ENDED);
  }

  /** The session is over: as drop(), and nothing is accepted. */
  close(): void {
    this.drop();
    this.#closed = true;
    for (const hook of this.#hooks.values()) if (hook.claim !== null) clearTimeout(hook.claim);
    this.#hooks.clear();
  }

  /** Whether, and why, a call was denied for its length. Read once. */
  takeTooLong(id: string): InputTooLong | undefined {
    const found = this.#tooLong.get(id);
    this.#tooLong.delete(id);
    return found;
  }

  /**
   * Resolves when no call is open. Until then the ask rules stay, whatever the setting was when the call came in. A call is
   * over when its second question is answered or the CLI takes it back; without a second question, with its result.
   */
  async settled(): Promise<void> {
    while (this.#calls.size > 0) await new Promise<void>(resolve => { this.#idle.push(resolve); });
  }

  #send(requestId: string, answer: ApprovalAnswer): void {
    // A stream that is gone cannot carry a permission either.
    try { this.#options.send(approvalAnswerFrame(requestId, answer)); } catch { /* the CLI is gone */ }
  }

  #announced(id: string, name: unknown): void {
    if (this.#closed || this.#hooks.has(id)) return;
    const tool = typeof name === 'string' && name.startsWith('PreToolUse:') ? name.slice('PreToolUse:'.length) : '';
    if (!this.#scope.includes(tool)) return;
    const hook: Announced = { tool, at: ++this.#sequence, call: null, ended: false, output: undefined, claim: null };
    this.#hooks.set(id, hook);
    if ([...this.#calls.values()].some(call => call.tool === tool)) this.#watch(hook);
  }

  /** The announcement follows the callback of an open call to the same tool: another callback must explain it. */
  #watch(hook: Announced): void {
    hook.claim = setTimeout(() => {
      if (hook.call !== null) return;
      const late = [...this.#calls.values()].filter(call => call.tool === hook.tool && call.at < hook.at);
      if (late.length === 0) return;
      const reason = 'Claude announced a hook after the approval callback of the same tool; no approval can be given';
      for (const call of late) this.#deny(call, reason);
      this.#options.fault(reason);
    }, CLAIM_MS);
    hook.claim.unref?.();
  }

  #ended(id: string, output: unknown): void {
    const hook = this.#hooks.get(id);
    if (hook === undefined || hook.ended) return;
    hook.ended = true;
    const call = hook.call;
    if (call === null) { hook.output = output; return; }
    this.#hooks.delete(id);
    this.#leave(call, output);
  }

  #leave(call: Call, output: unknown): void {
    call.pending -= 1;
    if (call.state !== 'waiting') return;
    const input = rewrittenInput(output);
    if (input !== undefined) call.input = JSON.stringify(input);
    if (call.pending === 0) void this.#ask(call);
  }

  #callback(requestId: string, request: Record<string, unknown>): void {
    const input: HookInput = isRecord(request.input) ? request.input : {};
    const tool = input.tool_name;
    const id = input.tool_use_id;
    const deny = (reason: string) => this.#send(requestId, { to: 'callback', decision: 'deny', reason });
    if (typeof id === 'string') this.#called.add(id);
    // The announcements before this callback belong to its call, whatever becomes of it.
    const mine = [...this.#hooks].filter(([, hook]) => hook.call === null && hook.tool === tool);
    for (const [, hook] of mine) if (hook.claim !== null) clearTimeout(hook.claim);
    const refuse = (reason: string) => { for (const [key] of mine) this.#hooks.delete(key); deny(reason); this.#explained(); };

    if (request.callback_id !== APPROVAL_CALLBACK_ID || typeof tool !== 'string' || !this.#scope.includes(tool) || !isRecord(input.tool_input)
      || typeof id !== 'string' || id === '' || (request.tool_use_id !== undefined && request.tool_use_id !== id)) return refuse(NO_APPROVAL);
    if (this.#closed || !this.#options.ready()) return refuse(ENDED);
    if (this.#used.has(id)) return refuse('This tool call was already decided; the tool call is blocked.');
    // Its yes would be an answer without the person's choices.
    if (tool === 'AskUserQuestion') return refuse('A permission prompt cannot answer a question to the person; the tool call is blocked.');
    const verdict = this.#scope.verdict(tool, input.mcp_server);
    if (verdict === 'uncovered') return refuse('Nobody can be asked about a tool with this name; the tool call is blocked.');
    if (verdict === 'other-server') {
      refuse('This name was excepted from permission prompts for another MCP server; the tool call is blocked.');
      const inName = tool.split('__')[1]!, reported = isRecord(input.mcp_server) ? input.mcp_server : {};
      if (this.#others.has(inName)) return;
      this.#others.add(inName);
      const shown = (value: unknown, max: number) => (typeof value === 'string' && value !== '' ? boundProviderText(value.replaceAll('\t', '<U+0009>').replaceAll('\n', '<U+000A>'), max) : null);
      const server = shown(reported.name, 200) ?? inName, source = shown(reported.source, 40);
      this.#options.notice?.(`the MCP server ${JSON.stringify(server)} (source: ${source === null ? 'not reported' : JSON.stringify(source)}) is not the one permissionPrompts.toolsExcept means; calls of its tools with an excepted name are denied`, { code: 'excepted_name_of_another_server', server, source });
      return;
    }
    if (verdict === 'exempt') {
      for (const [key] of mine) this.#hooks.delete(key);
      this.#send(requestId, { to: 'callback', decision: 'none' });
      this.#explained();
      return;
    }
    if (!ASKING_MODES.has(input.permission_mode) && !(tool === 'ExitPlanMode' && input.permission_mode === 'plan')) return refuse(typeof input.permission_mode === 'string'
      ? `Tool calls that need approval do not run in permission mode ${JSON.stringify(input.permission_mode.slice(0, 40))}.`
      : 'The permission mode of this call is unknown; the tool call is blocked.');

    this.#used.add(id);
    const call: Call = {
      id, tool, requestId, hook: input, at: ++this.#sequence, state: 'waiting', pending: mine.length,
      input: JSON.stringify(input.tool_input), timer: null, second: null,
    };
    this.#calls.set(id, call);
    call.timer = setTimeout(() => this.#deny(call, 'approval timed out; the tool call is blocked'), this.#wait);
    call.timer.unref?.();
    for (const [, hook] of mine) hook.call = call;
    this.#explained();
    if (mine.length === 0) { void this.#ask(call); return; }
    for (const [key, hook] of mine) {
      if (!hook.ended) continue;
      this.#hooks.delete(key);
      this.#leave(call, hook.output);
    }
  }

  async #ask(call: Call): Promise<void> {
    try {
      const input = JSON.parse(call.input) as Record<string, unknown>;
      const bytes = Buffer.byteLength(call.input);
      if (bytes > MAX_APPROVAL_INPUT_BYTES) {
        this.#tooLong.set(call.id, { code: 'input_too_long', limit: 'whole_input', size: bytes, max: MAX_APPROVAL_INPUT_BYTES, unit: 'bytes' });
        return this.#deny(call, `The tool input is larger than ${MAX_APPROVAL_INPUT_BYTES} bytes; the tool call is blocked.`);
      }
      const field = EXECUTED_FIELDS[call.tool];
      const text = field === undefined ? undefined : input[field];
      if (typeof text === 'string' && text.length > MAX_EXECUTED_CHARACTERS) {
        this.#tooLong.set(call.id, { code: 'input_too_long', limit: 'executed_text', size: text.length, max: MAX_EXECUTED_CHARACTERS, unit: 'characters' });
        return this.#deny(call, `${call.tool} ${field} is longer than ${MAX_EXECUTED_CHARACTERS} characters and cannot be shown in full; the tool call is blocked.`);
      }
      call.state = 'asking';
      const outcome: unknown = this.#options.ask === undefined ? { outcome: 'cancelled' } : await this.#options.ask(permissionRequestFor({ ...call.hook, tool_input: input }));
      if ((call.state as Call['state']) !== 'asking') return;
      if (this.#closed || !this.#options.ready()) return this.#deny(call, ENDED);
      const decision = permissionDecision(ALLOW_ONCE_OR_DENY, outcome);
      if (!decision.allow) return this.#deny(call, decision.reason);
      const confirmed = await this.#options.confirm();
      if ((call.state as Call['state']) !== 'asking') return;
      if (!confirmed || this.#closed || !this.#options.ready()) return this.#deny(call, ENDED);
      // The setting that holds now decides, not the one under which the call came in.
      const second = this.#options.strict();
      if (second && !this.#scope.covers(call.tool)) return this.#deny(call, NO_APPROVAL);
      call.state = 'approved';
      if (call.timer !== null) clearTimeout(call.timer);
      this.#send(call.requestId, { to: 'callback', decision: second ? 'ask' : 'allow', reason: decision.reason, input: JSON.parse(call.input) as Record<string, unknown> });
    } catch { this.#deny(call, NO_APPROVAL); }
  }

  #permission(requestId: string, request: Record<string, unknown>): void {
    const id = request.tool_use_id;
    const tool = typeof request.tool_name === 'string' && /^[\w-]{1,200}$/.test(request.tool_name) ? request.tool_name : 'this tool';
    const deny = (reason: string) => this.#send(requestId, { to: 'permission', decision: 'deny', reason, ...(typeof id === 'string' ? { toolUseId: id } : {}) });
    const call = typeof id === 'string' ? this.#calls.get(id) : undefined;
    if (call === undefined && this.#scope.verdict(tool, request.mcp_server) !== 'ask') return deny(`Claude requested permissions to use ${tool}, but you haven't granted it yet.`);
    if (typeof id === 'string' && !this.#called.has(id) && !this.#closed) { deny(NO_APPROVAL); return this.#options.fault(NOT_CALLED); }
    if (call === undefined || call.state !== 'approved' || call.tool !== tool || call.second !== null || this.#closed || !this.#options.ready()) return deny(NO_APPROVAL);
    call.second = requestId;
    this.#allow(call);
  }

  /** The second check. The answer carries the stored input, whatever the request showed. */
  #allow(call: Call): void {
    if (call.second === null || this.#unexplained(call)) return;
    const requestId = call.second;
    const input = JSON.parse(call.input) as Record<string, unknown>;
    this.#close(call);
    this.#send(requestId, { to: 'permission', decision: 'allow', input, toolUseId: call.id });
  }

  #unexplained(call: Call): boolean {
    return [...this.#hooks.values()].some(hook => hook.call === null && hook.tool === call.tool && hook.at > call.at);
  }

  #explained(): void {
    for (const call of [...this.#calls.values()]) this.#allow(call);
  }

  #uses(frame: Record<string, unknown>): void {
    const content = isRecord(frame.message) ? frame.message.content : undefined;
    if (!Array.isArray(content)) return;
    for (const entry of content) if (isRecord(entry) && entry.type === 'tool_use' && typeof entry.id === 'string' && typeof entry.name === 'string') this.#reported.set(entry.id, entry.name);
  }

  /**
   * A call whose result is in is over. If it succeeded and the callback was never called for it, the CLI does not ask this
   * driver, and the session ends. A call can fail before its hooks, for example one of an unknown tool.
   */
  #results(frame: Record<string, unknown>): void {
    const content = isRecord(frame.message) ? frame.message.content : undefined;
    if (!Array.isArray(content)) return;
    for (const entry of content) {
      if (!isRecord(entry) || entry.type !== 'tool_result' || typeof entry.tool_use_id !== 'string') continue;
      const id = entry.tool_use_id, call = this.#calls.get(id), tool = this.#reported.get(id);
      this.#reported.delete(id);
      if (call !== undefined) this.#close(call);
      if (tool !== undefined && entry.is_error !== true && this.#scope.includes(tool) && !this.#called.has(id) && !this.#closed) return this.#options.fault(NOT_CALLED);
    }
  }

  /** End a call without an approval, answering whichever request of it is open. */
  #deny(call: Call, reason: string): void {
    if (call.state === 'closed') return;
    const { state, second } = call;
    this.#close(call);
    if (second !== null) this.#send(second, { to: 'permission', decision: 'deny', reason, toolUseId: call.id });
    else if (state !== 'approved') this.#send(call.requestId, { to: 'callback', decision: 'deny', reason });
  }

  #close(call: Call): void {
    call.state = 'closed';
    if (call.timer !== null) clearTimeout(call.timer);
    this.#calls.delete(call.id);
    for (const resolve of this.#idle.splice(0)) resolve();
  }
}
