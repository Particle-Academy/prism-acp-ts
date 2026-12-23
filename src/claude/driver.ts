/**
 * Spawn the Claude CLI and turn its `stream-json` output into ACP updates.
 *
 * This is the piece that joins the others: {@link childEnv} builds the
 * environment, {@link NdjsonFramer} splits the output, {@link ClaudeToAcp}
 * translates it. Each of those is tested on its own, so what is left here is
 * process handling -- which is the part that cannot be unit-tested, and
 * therefore the part worth keeping small.
 *
 * The argv and the stdin encoding are exported as pure functions for exactly
 * that reason. A driver whose flags could only be checked by spawning something
 * would have its most mistake-prone surface covered by its least reliable test.
 */
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { childEnv } from '../env.js';
import { apiKeyEnvironment, apiKeyHome, type ProviderCredentials } from '../credentials.js';
import { claudeConfigDir, type ClaudeConfigDir } from './accounts.js';
import { restrictToCurrentUser } from '../private-directory.js';
import { SecretRedactor } from '../redact.js';
import { claudeMcpConfig, readDisabledMcpServers, readMcpServers, type McpServer } from '../mcp.js';
import { claudeMcpServers, type McpServerReport } from '../mcp-status.js';
import { assertModel } from '../meta.js';
import { ClaudeTurnFailures, type TurnFailure } from '../turn-failure.js';
import { isValidCliSessionId } from '../session-id.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { PermissionOutcome, PermissionRequest, ProblemDetail } from '../acp/agent.js';
export type { ProblemDetail } from '../acp/agent.js';
import { ApprovalServer, approvalCliVersion, approvalHookScript, approvalSettings, permissionRequestFor } from './approvals.js';
import { NdjsonFramer, encodeLine } from '../ndjson.js';
import { ModelListError, claudeModelsOf, type SessionModelState } from '../models.js';
import { ProcessTreeError, launchProvider, windowsApprovalAdapter, createWindowsPrivateDirectory, type ProcessTree, type ProcessTreeOptions, type ProviderIo, type ProviderProcess, type StopOptions, type StopVerdict } from '../process-tree.js';
import { type AcpUpdate, ClaudeToAcp } from './to-acp.js';
import type { DriverCapabilities } from '../acp/agent.js';
import { observeStopVerdict, stopVerdictSnapshot } from '../stop-verdict.js';
import { preparePrompt, type PreparedBlock, type PromptContent } from '../prompt.js';
import { LivenessGate, pingTimeoutMs, type PingOptions } from '../liveness.js';
import { assertNoRemoteControlArgs, claudeFeatureFlagEnv, claudeForcedSettingsJson, claudeLaunchSettings } from '../remote-control.js';

/**
 * Claude driver's behavior claim, published by initialize for clients.
 * permissionRequests is false by default. An embedder enabling permissionPrompts
 * declares that configured capability through serve's driverCapabilities.
 */
export const CLAUDE_DRIVER_CAPABILITIES = {
  permissionRequests: false,
  transcriptReplay: false,
  mcpCapabilities: { http: true, sse: true },
  // Text, images and text files: see {@link promptLine} for the documented shape of each. A binary file has no
  // documented stream-json block, so it is refused rather than sent in an undocumented one.
  promptBlocks: ['text', 'image', 'resource-text'],
  // Turn cancel (issue #16): session/cancel interrupts the turn and keeps the CLI. See {@link ClaudeDriver.cancel} for
  // what is documented and what was measured.
  cancel: true,
  // session/load resumes through the CLI's own session identity (see AcpAgent's session/load).
  loadSession: true,
} as const satisfies DriverCapabilities;

/** ACP permission modes map onto the CLI's own `--permission-mode` values. */
export type ClaudePermissionMode =
  | 'acceptEdits'
  | 'auto'
  | 'bypassPermissions'
  | 'manual'
  | 'dontAsk'
  | 'plan';

export interface ClaudeDriverOptions {
  /** Working directory for the agent. */
  readonly cwd: string;
  /** Trusted process transport configuration; LOCAL pipes support an app-provisioned Windows AppContainer. */
  readonly processTree?: ProcessTreeOptions;
  /** Binary to run. Overridable for tests and unusual installs. */
  readonly binary?: string;
  /**
   * Arguments placed before the provider's own, for a binary that is an interpreter: `{ binary: process.execPath,
   * binaryArgs: ['/abs/stub.mjs'] }`. The way to run a script provider on Windows, where a `.cmd` that is not an npm
   * shim is refused (it would need cmd.exe, which interprets its arguments).
   */
  readonly binaryArgs?: readonly string[];
  /** Parent environment to build the child's from. Defaults to `process.env`. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  /** Extra environment names to pass through to the child. */
  readonly allowEnv?: readonly string[];
  /** Resume an existing CLI session instead of starting a new one. */
  readonly resumeSessionId?: string;
  /** Explicit per-session MCP servers; independent of the agent's environment. */
  readonly mcpServers?: readonly McpServer[];
  /** CLI settings sources to load. Omit for native defaults; [] loads no file-based sources. */
  readonly settingSources?: readonly ('user' | 'project' | 'local')[];
  /** Use only explicitly supplied MCP configuration, ignoring other CLI MCP configurations. */
  readonly strictMcpConfig?: boolean;
  /** Absolute text file appended to the system prompt; native recorded-prompt behavior applies on resume. */
  readonly appendSystemPromptFile?: string;
  /** Absolute plugin directory or zip paths, each passed separately. Incompatible with nativeTools: 'none'. */
  readonly pluginDirs?: readonly string[];
  /** Deny these inherited MCP names for this run, preserving unrelated servers and permission hooks. */
  readonly disabledMcpServers?: readonly string[];
  readonly permissionMode?: ClaudePermissionMode;
  /**
   * The model to run (`--model`): an alias (`sonnet`, `haiku`) or a full id. Omitted means the CLI's own default. The
   * model actually in use is reported on the init notice as `_meta[particle.academy/model]`.
   */
  readonly model?: string;
  /**
   * Ask a person before these tools run (issue #1): each matching call raises `onRequestPermission`, the same request
   * CodexDriver raises, and runs only on an explicit "allow once". Supplied as a PreToolUse hook for this invocation
   * (`--settings`), over a private socket; anything but an explicit allow denies. Tool names are single identifiers
   * (`Bash`, `WebFetch`, `Write`, ...).
   */
  readonly permissionPrompts?: {
    readonly tools: readonly string[];
    /** Trusted absolute Node executable override; default is this process's runtime, including Electron's Node mode. */
    readonly nodePath?: string;
    /** Approval deadline in seconds (1–86400); default 86400. Expiry denies the call. */
    readonly timeoutSeconds?: number;
  };
  /** CLI auto-allow rules, each passed as an individual value; does not restrict the available tool catalog. */
  readonly allowedTools?: readonly string[];
  /** CLI deny rules, each passed as an individual value. Empty, option-shaped or control-bearing rules are refused. */
  readonly disallowedTools?: readonly string[];
  /**
   * App MCP only on measured Claude2.1.311 fresh sessions: remove native execution/file/web tools and inherited
   * settings/MCP. Trusted embedder policy, never a model argument. Requires private generated configuration.
   */
  readonly nativeTools?: 'none';
  /**
   * How the CLI authenticates: the person's subscription login (the default), or an API key the app supplies, with
   * an app- or tenant-owned configuration home so the person's own login is never touched. See credentials.ts. App or
   * tenant configuration; never built from what an ACP client sends.
   */
  readonly credentials?: ProviderCredentials;
  /**
   * Which Claude account this launch uses: the configuration directory for CLAUDE_CONFIG_DIR, an absolute path, or
   * `null` for the CLI's default directory (an inherited CLAUDE_CONFIG_DIR is then removed). Omitted keeps the old
   * behaviour: an inherited CLAUDE_CONFIG_DIR passes through. Host configuration, never from an ACP client; see
   * claude/accounts.ts. Not combinable with API-key `credentials`, which bring their own home.
   */
  readonly configDir?: ClaudeConfigDir;
  /**
   * Also set `CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1` (and its pre-2.1.319 name `DISABLE_GROWTHBOOK=1`) in the child's
   * environment: a second, blunter remote-control off switch on top of the `disableRemoteControl` setting every launch
   * already carries (see remote-control.ts). Off by default because it disables more than remote control: every
   * feature that needs feature-flag fetching, which the CLI documents as including cross-machine session messaging,
   * `claude import` and `/skill-doctor`. `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` needs Claude Code 2.1.319 or later.
   */
  readonly disableFeatureFlags?: boolean;
}

export interface ClaudeDriverEvents {
  /** One ACP `session/update` payload. */
  readonly onUpdate?: (update: AcpUpdate) => void;
  /**
   * A line the CLI wrote to stderr.
   *
   * Surfaced rather than discarded, because the most valuable diagnostic this
   * CLI produces arrives here and nowhere else:
   *
   *   > claude.ai connectors are disabled because ANTHROPIC_API_KEY or another
   *   > auth source is set and takes precedence over your claude.ai login
   *
   * A driver that dropped stderr would turn the clearest possible explanation
   * of a billing or auth problem into silence followed by a 401.
   */
  readonly onStderr?: (line: string) => void;
  /** A frame that arrived but could not be framed or parsed. */
  readonly onProtocolError?: (problem: string, detail?: ProblemDetail) => void;
  /** Final native facts, once stop settles. Observer failures are isolated; kill() does not wait for a verdict. */
  readonly onStopVerdict?: (verdict: StopVerdict) => void;
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  /**
   * One turn finished.
   *
   * Separate from onExit because with `--input-format stream-json` the CLI
   * stays alive ACROSS turns -- the process exiting and a turn ending are
   * different events, and a server that conflated them would resolve every
   * prompt only when the agent shut down.
   */
  readonly onTurnEnd?: (outcome: TurnOutcome) => void;
  /**
   * A tool call waits for a person (only with `permissionPrompts`). Resolve with the client's choice; anything but
   * `{ outcome: 'selected', optionId: 'allow_once' }` denies the call.
   */
  readonly onRequestPermission?: (request: PermissionRequest) => Promise<PermissionOutcome>;
}

/**
 * Build the CLI arguments.
 *
 * Every flag here is load-bearing and was verified against the binary rather
 * than recalled:
 *
 * - `--print` with `--output-format stream-json` and `--input-format
 *   stream-json` gives a bidirectional structured stream, which is what makes
 *   this possible without a third-party adapter.
 * - `--verbose` is REQUIRED for `stream-json` output; without it the CLI
 *   refuses the combination.
 * - `--include-partial-messages` is what produces the deltas that become
 *   `agent_message_chunk` and `agent_thought_chunk`. Without it the reply
 *   arrives in one lump and the whole point of a streaming transport is lost.
 */
// ClaudeDriver supplies a private, temporary config file. Custom spawners using
// this helper must supply their own file path for non-empty mcpServers.
//
// Remote control is forced off on every argv this returns (G-319): with no settings file, `--settings` carries
// `{"disableRemoteControl":true}` inline; a settings file passed here MUST already carry it -- build its contents
// with claudeLaunchSettings(), as ClaudeDriver does. There is exactly one `--settings`, so nothing can follow ours.
export function claudeArgs(options: ClaudeDriverOptions, mcpConfigPath?: string, settingsPath?: string): string[] {
  const restricted = nativeToolsDisabled(options);
  const settingSources = claudeSettingSources(options.settingSources);
  assertStrictMcpConfig(options.strictMcpConfig);
  const appendSystemPromptFile = claudeAppendFile(options.appendSystemPromptFile);
  const pluginDirs = claudePluginDirs(options.pluginDirs, restricted);
  const args = [
    '--print',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
  ];

  if (options.resumeSessionId !== undefined) args.push('--resume', options.resumeSessionId);
  if (options.permissionMode !== undefined) args.push('--permission-mode', options.permissionMode);
  if (options.model !== undefined) args.push('--model', assertModel(options.model));
  if (appendSystemPromptFile !== undefined) args.push('--append-system-prompt-file', appendSystemPromptFile);
  for (const plugin of pluginDirs ?? []) args.push('--plugin-dir', plugin);
  if (restricted) args.push('--tools', '', '--strict-mcp-config', '--setting-sources', '', '--restricted');
  else {
    if (settingSources !== undefined) args.push('--setting-sources', settingSources.join(','));
    if (options.strictMcpConfig === true) args.push('--strict-mcp-config');
  }
  const allowedTools = claudeToolRules(options.allowedTools, 'allowedTools');
  const disallowedTools = claudeToolRules(options.disallowedTools, 'disallowedTools');
  // Both flags are variadic (<tools...>). Keep caller-supplied rule boundaries rather than adding delimiters.
  if (allowedTools.length > 0) args.push('--allowed-tools', ...allowedTools);
  if (disallowedTools.length > 0) args.push('--disallowed-tools', ...disallowedTools);
  if (((options.mcpServers?.length ?? 0) > 0 || restricted) && mcpConfigPath === undefined) {
    throw new Error('claudeArgs requires an MCP config file path when mcpServers is non-empty');
  }
  // Plain paths on every platform. No shell runs the CLI any more (process-tree.ts quotes the argv itself), so the
  // quotes this once added for cmd.exe would now reach the CLI as part of the path.
  if (mcpConfigPath !== undefined) args.push('--mcp-config', mcpConfigPath);
  args.push('--settings', settingsPath ?? claudeForcedSettingsJson());

  return args;
}

export class ClaudeToolRuleError extends Error {
  readonly code = 'invalid_claude_tool_rule' as const;
  constructor(readonly field: 'allowedTools' | 'disallowedTools', readonly index: number | null) {
    super(`${field}${index === null ? '' : `[${index}]`} must contain non-empty permission rules without option prefixes, control characters or malformed Unicode`);
    this.name = 'ClaudeToolRuleError';
  }
}

function claudeToolRules(value: unknown, field: 'allowedTools' | 'disallowedTools'): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ClaudeToolRuleError(field, null);
  const rules: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const rule: unknown = value[index];
    if (typeof rule !== 'string' || rule.trim().length === 0 || /^\s*-/u.test(rule)
      || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(rule)
      || /[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/.test(rule)) {
      throw new ClaudeToolRuleError(field, index);
    }
    rules.push(rule);
  }
  return rules;
}

function claudeSettingSources(value: ClaudeDriverOptions['settingSources']): ClaudeDriverOptions['settingSources'] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('settingSources must be an array of user, project, or local');
  const sources = [...value];
  if (sources.some(source => source !== 'user' && source !== 'project' && source !== 'local')) {
    throw new Error('settingSources must contain only user, project, or local');
  }
  return Object.freeze(sources);
}

function assertStrictMcpConfig(value: ClaudeDriverOptions['strictMcpConfig']): void {
  if (value !== undefined && typeof value !== 'boolean') throw new Error('strictMcpConfig must be a boolean');
}

function assertAbsoluteCliPath(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !isAbsolute(value)
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)
    || /[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
    throw new Error(`${field} must be an absolute path without control characters or malformed Unicode`);
  }
}

function claudeAppendFile(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  assertAbsoluteCliPath(value, 'appendSystemPromptFile');
  return value;
}

function claudePluginDirs(value: ClaudeDriverOptions['pluginDirs'], restricted: boolean): ClaudeDriverOptions['pluginDirs'] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('pluginDirs must be an array of absolute paths');
  const paths = [...value].map(entry => { assertAbsoluteCliPath(entry, 'pluginDirs'); return entry; });
  if (restricted && paths.length > 0) throw new Error("pluginDirs cannot be combined with nativeTools: 'none'");
  return Object.freeze(paths);
}

function nativeToolsDisabled(options: ClaudeDriverOptions): boolean {
  if (options.nativeTools !== undefined && options.nativeTools !== 'none') throw new Error('nativeTools must be "none" when set');
  if (options.nativeTools === 'none' && options.permissionMode === 'bypassPermissions') throw new Error('nativeTools restriction cannot use bypassPermissions');
  if (options.nativeTools === 'none' && options.resumeSessionId !== undefined) throw new Error('nativeTools restriction requires a fresh Claude session');
  return options.nativeTools === 'none';
}

// The restriction is an opt-in capability claim. Unknown CLI semantics refuse
// before a queued user turn; expand this matrix only after measuring it.
const RESTRICTED_CLAUDE_VERSION = '2.1.311';

/** Check the CLI's actual catalog as well as the flags requested from it. */
function restrictedInitMatches(frame: Record<string, unknown>, servers: readonly McpServer[]): boolean {
  if (frame.claude_code_version !== RESTRICTED_CLAUDE_VERSION || !Array.isArray(frame.tools) || !Array.isArray(frame.mcp_servers)) return false;
  const names = new Set(servers.map(server => server.name));
  const seen = new Set<string>();
  for (const server of frame.mcp_servers) {
    if (!isObject(server) || typeof server.name !== 'string' || !names.has(server.name) || seen.has(server.name)) return false;
    seen.add(server.name);
  }
  if (seen.size !== names.size) return false;
  return frame.tools.every(tool => typeof tool === 'string' && (tool === 'EndConversation' || servers.some(server => {
    const prefix = `mcp__${server.name}__`;
    return tool.startsWith(prefix) && tool.length > prefix.length;
  })));
}

/**
 * Encode one user turn for `--input-format stream-json`.
 *
 * The CLI expects the same message envelope it emits, not a bare string. Its content is the documented user-message
 * content of the Agent SDK's streaming input (https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode,
 * "Streaming Input Mode"): `text` blocks, and an image as `{ type: 'image', source: { type: 'base64', media_type,
 * data } }`. A text file becomes a text block holding its frame. Everything sent comes from {@link preparePrompt},
 * which reads each block once and refuses -- before a byte is written, naming the block -- anything else.
 */
export function promptLine(content: PromptContent): string {
  return encodeLine(promptMessage(content));
}

function promptMessage(content: PromptContent): Record<string, unknown> {
  const blocks = preparePrompt(content, CLAUDE_DRIVER_CAPABILITIES.promptBlocks);
  return {
    type: 'user',
    message: { role: 'user', content: blocks.map(claudeContent) },
  };
}

function claudeContent(block: PreparedBlock): Record<string, unknown> {
  if (block.type === 'text' || block.type === 'file') return { type: 'text', text: block.text };
  if (block.type === 'image') {
    return { type: 'image', source: { type: 'base64', media_type: block.mimeType, data: block.data } };
  }
  // preparePrompt admits no binary file for this driver.
  throw new Error('a binary file reached the Claude prompt line');
}

/** ACP's five stop reasons. No sixth, and no "unknown". */
export type StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export interface TurnOutcome {
  /** Null when the turn did not finish cleanly -- see {@link turnOutcomeOf}. */
  readonly stopReason: StopReason | null;
  readonly isError: boolean;
  /** The CLI's own reason string, kept even when it maps to nothing. */
  readonly raw: string | null;
  /** Why a failed turn failed, when the provider said (tynn #791). Absent on a turn that completed. */
  readonly failure?: TurnFailure;
  /** Native operation refusal, separate from provider turn failures. */
  readonly commandFailure?: { readonly code: 'command_unsupported'; readonly reason: import('../codex/commands.js').CommandRefusal };
  /**
   * The prompt this outcome settles: the id ClaudeDriver.prompt() returned for it. Set on every ClaudeDriver outcome.
   */
  readonly turnId?: string;
  /**
   * Set when the CLI FOLDED this prompt into another turn that was already running, instead of running it as a turn
   * of its own: the turnId of the turn it joined (G-266). The joined turn's result names every prompt it covered
   * (`user_message_uuids`), and this outcome is settled from that list and nothing else, never from a timeout. The
   * other fields repeat the joined turn's outcome, because this prompt's content was handled by that turn.
   */
  readonly foldedInto?: string;
  /**
   * Set on the end of a turn the CLI started ON ITS OWN, with no prompt of ours behind it (G-313): for example when a
   * background task the agent started (`gh run watch`) finishes after the previous turn settled. Such an outcome names
   * no prompt, so `turnId` is absent; it carries the stop reason, failure and usage like any other. A host must not
   * answer a pending prompt of its own with it. Only a LIVE turn ends this way -- see ClaudeDriver's result handling.
   */
  readonly unsolicited?: true;
  /**
   * The driver-generated id of the self-started turn this outcome ends, set with `unsolicited`. A prompt of ours the
   * CLI folded into that turn names it as `foldedInto`. It is never a prompt id.
   */
  readonly unsolicitedTurnId?: string;
}

/**
 * ACP stop reasons the CLI reports under the same names.
 *
 * Shared vocabulary for the common cases, which is luck rather than design, so
 * it is written as a map instead of passed through. A pass-through would import
 * every future CLI value into a closed ACP enum silently.
 */
const STOP_REASONS: Readonly<Record<string, StopReason>> = {
  end_turn: 'end_turn',
  max_tokens: 'max_tokens',
  max_turn_requests: 'max_turn_requests',
  refusal: 'refusal',
  cancelled: 'cancelled',
  canceled: 'cancelled',
};

/**
 * The prompts a `result` frame says its turn covered, beyond its own (G-266): `user_message_uuids`, measured on Claude
 * Code 2.1.325, lists the turn's own prompt and every prompt folded into it. Absent means nothing was folded (older
 * CLIs). Null means the list is present but cannot be trusted: not unique strings, or missing the result's own prompt.
 *
 * `own` is omitted only for a turn the CLI started itself (G-313): its own message is the CLI's, not a prompt of ours,
 * and whether the list carries it has not been measured, so only the list's shape is checked.
 */
export function coveredPromptsOf(frame: unknown, own?: string): readonly string[] | null {
  if (!isObject(frame) || !('user_message_uuids' in frame) || frame.user_message_uuids === undefined || frame.user_message_uuids === null) return [];
  const list = frame.user_message_uuids;
  if (!Array.isArray(list) || !list.every(id => typeof id === 'string') || new Set(list).size !== list.length || (own !== undefined && !list.includes(own))) return null;
  return list as string[];
}

/**
 * Read a turn's outcome from a `result` frame, or null if it is not one.
 *
 * `stopReason` comes back **null** when the CLI reported an error or a reason
 * ACP has no literal for. That is deliberate and it is the whole reason this
 * returns a structure rather than a string: ACP's five reasons all describe a
 * turn that FINISHED, and none of them describes a crash. Answering `end_turn`
 * for a failed turn would report a clean finish, and `refusal` would report a
 * decision the agent never made. A caller that cannot name the stop reason
 * should fail the request instead of inventing one.
 */
export function turnOutcomeOf(frame: unknown): TurnOutcome | null {
  if (!isObject(frame) || frame.type !== 'result') return null;

  const raw = typeof frame.stop_reason === 'string' ? frame.stop_reason : null;
  const isError = frame.is_error === true || frame.subtype === 'error';
  const mapped = raw === null ? undefined : STOP_REASONS[raw];

  // A built-in command (/compact, /context) runs no model turn, so a successful result carries NO stop reason
  // (subtype success, is_error false, num_turns 0). It finished, cleanly: reported as end_turn, because null means
  // "did not finish" and a client reads it that way (tynn, 2026-10-19).
  if (!isError && raw === null && frame.subtype === 'success') return { stopReason: 'end_turn', isError: false, raw };

  return { stopReason: isError || mapped === undefined ? null : mapped, isError, raw };
}

/**
 * The CLI's own session id, from its `init` frame.
 *
 * Needed for `--resume`, which is how ACP's `session/load` is served. Captured
 * from the stream rather than invented, because the two ids are not the same
 * thing: ACP's sessionId is ours to choose, the CLI's is the CLI's.
 */
/**
 * The result terminal reasons that mean the agent loop was ABORTED. Documented values of `SDKResultMessage.terminal_reason`
 * (https://code.claude.com/docs/en/agent-sdk/typescript). `aborted_streaming` is the one measured after an interrupt
 * (2026-10-15); `aborted_tools` is its documented counterpart for an interrupt that lands while a tool runs.
 */
const ABORTED_TERMINAL_REASONS: ReadonlySet<string> = new Set(['aborted_streaming', 'aborted_tools']);

/**
 * The outcome of a turn THIS driver interrupted: the CLI reports it as an error result
 * (`error_during_execution`, `is_error: true`, `stop_reason: null`, `terminal_reason: 'aborted_streaming'` -- the frame
 * measured), and it is a cancelled turn, not a failed one. Null for anything else, including an abort nobody asked for,
 * which stays an error.
 */
function interruptedOutcomeOf(frame: unknown): TurnOutcome | null {
  if (!isObject(frame) || frame.type !== 'result') return null;
  const reason = frame.terminal_reason;
  if (typeof reason !== 'string' || !ABORTED_TERMINAL_REASONS.has(reason)) return null;
  return { stopReason: 'cancelled', isError: false, raw: reason };
}

/**
 * Whether a frame is evidence of a model turn running NOW (G-313). A `stream_event` is a partial-message delta, which
 * the CLI produces only while it streams (`--include-partial-messages`) and never re-sends for history. A complete
 * `assistant` message also counts, unless the CLI marks it as a replay (`isReplay`) or as synthetic. A `result` is
 * never evidence of liveness on its own: it is what a replay would carry.
 */
function isLiveActivity(frame: unknown): boolean {
  if (!isObject(frame)) return false;
  if (frame.isReplay === true || frame.isSynthetic === true) return false;
  return frame.type === 'stream_event' || frame.type === 'assistant';
}

export function cliSessionIdOf(frame: unknown): string | null {
  if (!isObject(frame) || frame.type !== 'system' || frame.subtype !== 'init') return null;
  return typeof frame.session_id === 'string' ? frame.session_id : null;
}

/** The process was stopped because its cancel receipt could not account for pending prompts. */
export class ClaudeCancelStateError extends Error {
  override readonly name = 'ClaudeCancelStateError';
  readonly code = 'claude_cancel_state_uncertain';
  /** Immutable facts at throw time. Before cleanup settles, verified:false means unknown, not survived. */
  readonly stopVerdict: StopVerdict;
  constructor(verdict: StopVerdict = { graceful: false, empty: false, survivors: null, verified: false }) {
    super('cancel state uncertain; driver stopped');
    this.stopVerdict = stopVerdictSnapshot(verdict);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Protect the directory before a credential is written, including Windows ACLs. */
function privateMcpDirectory(transport?: ProcessTreeOptions): string {
  if (process.platform === 'win32' && transport?.windowsStdio === 'local-pipes') {
    const parent = tmpdir();
    let available = false;
    try { available = statSync(parent).isDirectory(); } catch { /* A host-owned parent must already be usable. */ }
    if (!available) throw new ProcessTreeError("the private configuration parent (the process's effective TEMP) is not an accessible directory; the host must provision it before launch");
    const directory = join(parent, `prism-acp-mcp-${randomBytes(24).toString('hex')}`);
    createWindowsPrivateDirectory(directory);
    return directory;
  }
  const directory = mkdtempSync(join(tmpdir(), 'prism-acp-mcp-'));
  try {
    // File modes are ignored on Windows: only this process identity may read or write the directory.
    restrictToCurrentUser(directory);
    return directory;
  } catch {
    rmdirSync(directory);
    throw new Error('failed to protect the temporary MCP directory');
  }
}

/**
 * Turn framed output into ACP updates, separating what mapped from what failed
 * to frame.
 *
 * Extracted from the driver so the wiring has a test that does not require
 * spawning anything. The framer and the mapper are each covered thoroughly on
 * their own, but "the framer's output reaches the mapper and both kinds of
 * result reach the caller" is its own claim, and the only other place it could
 * be checked is an opt-in live test that does not run in CI.
 */
export function updatesFromFrames(
  frames: readonly ReturnType<NdjsonFramer['push']>[number][],
  mapper: ClaudeToAcp,
): { updates: AcpUpdate[]; problems: string[] } {
  const updates: AcpUpdate[] = [];
  const problems: string[] = [];

  for (const frame of frames) {
    if (!frame.ok) {
      problems.push(frame.error.message);
      continue;
    }
    updates.push(...mapper.frame(frame.value));
  }

  return { updates, problems };
}

export class ClaudeDriver {
  readonly #options: ClaudeDriverOptions;
  readonly #events: ClaudeDriverEvents;
  readonly #framer = new NdjsonFramer();
  readonly #mapper: ClaudeToAcp;
  #child: ChildProcess | null = null;
  #io: ProviderIo | ChildProcess | null = null;
  #provider: ProviderProcess | null = null;
  #stopPromise: Promise<StopVerdict> | null = null;
  #stopVerdict: StopVerdict = stopVerdictSnapshot({ graceful: false, empty: false, survivors: null, verified: false });
  #stderr = '';
  #stderrRedactor: SecretRedactor | null = null;
  readonly #pendingOutcomes: TurnOutcome[] = [];
  #flushingOutcomes = false;
  #cancelFailure = false;
  /** The running turn's failure reason, read from its frames; taken at its `result`. */
  readonly #failures = new ClaudeTurnFailures();
  /** Unfinished accepted prompts; a consistency backstop, not prompt identity. */
  #turnsInFlight = 0;
  /** In submission order, including settled queued prompts awaiting an earlier result. */
  readonly #turns = new Map<string, { outcome: TurnOutcome | null; started: boolean; lifecycleCancelled: boolean }>();
  readonly #writtenTurns = new Set<string>();
  /**
   * The CLI is running a turn of its OWN (G-313): live output arrived after the last accepted result while no prompt
   * of ours was in flight. Only then may a result that names no prompt of ours end a turn; otherwise such a result --
   * a replay on resume, a stray -- is dropped, as before. Cleared by every accepted result.
   */
  #unsolicitedLive = false;
  #interrupt: { id: string; targets: Set<string>; received: boolean; timer: ReturnType<typeof setTimeout> } | null = null;
  #controlSequence = 0;
  /** This driver's own control requests awaiting the CLI's control_response, by request_id. */
  readonly #controlWaiters = new Map<string, { resolve: (response: Record<string, unknown>) => void; reject: (cause: Error) => void }>();
  /** The account's models, from the control `initialize` answer. Null until started. */
  #models: Promise<SessionModelState['availableModels']> | null = null;
  /** The model this session uses: the `model` option, then whatever setModel() chose. Null = the CLI's default. */
  #currentModelId: string | null = null;
  #restrictedInitialized = false;
  #restrictedSessionAnnounced = false;
  readonly #mcpServers: readonly McpServer[];
  #mcpConfigDirectory: string | null = null;
  #mcpConfigPath: string | null = null;
  /** The permission-prompt hook's private files and its channel (issue #1); null when not asked for. */
  #approvalDirectory: string | null = null;
  #approvalFiles: string[] = [];
  #approvals: ApprovalServer | null = null;
  #approvalVersion: string | null = null;
  #approvalInitVersion: string | null = null;
  #approvalFailure: string | null = null;
  #approvalStopped = false;
  #heldPrompts: string[] = [];
  #heldEndInput = false;
  /** G-314: the one ping in flight, and the one probe request on the wire. */
  readonly #liveness = new LivenessGate();
  #lastFrameAt: number | undefined = undefined;

  /** Names of credentials withheld from the child, available after start(). */
  withheldCredentials: readonly string[] = [];

  /**
   * The CLI's own session id, once it has announced one.
   *
   * Not the same thing as an ACP sessionId: that one is ours to choose, this
   * one is the CLI's, and `--resume` wants the CLI's. Conflating them is how a
   * resume silently starts a fresh conversation.
   */
  cliSessionId: string | null = null;

  #mcpReports: readonly McpServerReport[] | null = null;

  /**
   * The session's MCP servers as system/init reported them, with each server's callable tool count; null until
   * init (genie#1202). A server can read `connected` with `toolCount: 0` -- the CLI's report when tools/list
   * failed -- so a host checking for a server's tools must check both.
   */
  get mcpServers(): readonly McpServerReport[] | null {
    return this.#mcpReports;
  }

  constructor(options: ClaudeDriverOptions, events: ClaudeDriverEvents = {}) {
    const restricted = nativeToolsDisabled(options);
    const settingSources = claudeSettingSources(options.settingSources);
    assertStrictMcpConfig(options.strictMcpConfig);
    const appendSystemPromptFile = claudeAppendFile(options.appendSystemPromptFile);
    const pluginDirs = claudePluginDirs(options.pluginDirs, restricted);
    const allowedTools = Object.freeze(claudeToolRules(options.allowedTools, 'allowedTools'));
    const disallowedTools = Object.freeze(claudeToolRules(options.disallowedTools, 'disallowedTools'));
    assertNoRemoteControlArgs('claude', options.binaryArgs);
    claudeFeatureFlagEnv(options.disableFeatureFlags);
    if (options.permissionPrompts?.nodePath !== undefined && !isAbsolute(options.permissionPrompts.nodePath)) {
      throw new Error('permissionPrompts.nodePath must be an absolute executable path');
    }
    if (options.configDir !== undefined) {
      claudeConfigDir(options.configDir);
      if (options.credentials?.mode === 'apiKey') throw new Error('configDir cannot be combined with API-key credentials, which bring their own home');
    }
    this.#mcpServers = readMcpServers(options.mcpServers);
    this.#options = { ...options, ...(options.binaryArgs === undefined ? {} : { binaryArgs: Object.freeze([...options.binaryArgs]) }), allowedTools, disallowedTools, appendSystemPromptFile, pluginDirs, ...(settingSources === undefined ? {} : { settingSources }), ...(options.permissionPrompts === undefined ? {} : { permissionPrompts: { ...options.permissionPrompts, tools: [...options.permissionPrompts.tools] } }), mcpServers: this.#mcpServers, disabledMcpServers: readDisabledMcpServers(options.disabledMcpServers, this.#mcpServers) };
    if (options.processTree?.windowsStdio === 'local-pipes' && ((!restricted && this.#mcpServers.length > 0) || options.permissionPrompts !== undefined || this.#options.disabledMcpServers!.length > 0)) {
      throw new ProcessTreeError('LOCAL transport does not support generated Claude MCP configuration or permission hooks');
    }
    this.#mapper = new ClaudeToAcp(this.#options.cwd, { rateLimitsSupported: options.credentials?.mode !== 'apiKey' });
    this.#events = events;
  }

  /** Frames the mapper could not place. */
  get unmapped(): readonly unknown[] {
    return this.#mapper.unmapped;
  }

  get running(): boolean {
    return this.#child !== null && this.#child.exitCode === null;
  }

  /**
   * When the CLI last wrote a frame to stdout, in epoch ms; undefined before the first (G-314). Only complete frames
   * that parse count, and only frames FROM the CLI: a ping's own request is a write and never moves it. The CLI's
   * answer to a ping IS a frame, so a ping that is answered advances it.
   */
  get lastFrameAt(): number | undefined {
    return this.#lastFrameAt;
  }

  /**
   * Ask the CLI whether it is still answering, without touching the session (G-314). The shared semantics are in
   * liveness.ts: resolves true when the CLI answered, false on timeout, exit, a write failure or a stopped driver; never
   * rejects; one ping in flight, sharing the first caller's timeout; `timeoutMs` clamped to 100..60000 (default 5000).
   *
   * The request is the control protocol's `mcp_status`, the one the Agent SDK's own `Query.mcpServerStatus()` sends
   * (`{ type: 'control_request', request_id, request: { subtype: 'mcp_status' } }`). It is read-only: it reports MCP
   * server state, writes no user message, starts no turn, and is answered by the CLI's control loop while a turn runs,
   * as `interrupt` is. Claude Code 2.1.327 itself lists `mcp_status` among the control requests that do not count as
   * session activity. The answer is correlated by `request_id` alone and its content is discarded, so it cannot change
   * {@link mcpServers}. An error answer counts as an answer: the CLI read and processed the request. The other control
   * requests this driver sends are not candidates: `initialize` sets a session up, `set_model` changes it, `interrupt`
   * ends a turn.
   */
  ping(options: PingOptions = {}): Promise<boolean> {
    const stdin = this.#io?.stdin;
    if (!this.running || this.#stopPromise !== null || this.#approvalStopped || this.#cancelFailure || this.#approvalFailure !== null
      || stdin === null || stdin === undefined || stdin.destroyed || stdin.writableEnded) return Promise.resolve(false);
    return this.#liveness.ping(pingTimeoutMs(options.timeoutMs), () => {
      this.#controlSequence += 1;
      const id = `prism-acp-ping-${this.#controlSequence}`;
      return new Promise<void>((resolve, reject) => {
        this.#controlWaiters.set(id, { resolve: () => resolve(), reject });
        stdin.write(encodeLine({ type: 'control_request', request_id: id, request: { subtype: 'mcp_status' } }), (cause) => {
          if (cause === null || cause === undefined) return;
          this.#controlWaiters.delete(id);
          reject(cause);
        });
      });
    });
  }

  start(): void {
    if (this.#child !== null) throw new Error('driver already started');
    this.#stopPromise = null;
    this.#stopVerdict = stopVerdictSnapshot({ graceful: false, empty: false, survivors: null, verified: false });
    // Build/hash verification is a startup prerequisite, before credentials/configuration or any CLI process.
    if (this.#options.permissionPrompts !== undefined && process.platform === 'win32') windowsApprovalAdapter();

    if (this.#options.resumeSessionId !== undefined && !isValidCliSessionId(this.#options.resumeSessionId)) {
      this.#events.onProtocolError?.('invalid resumeSessionId: rejected CLI session id shape');
      this.#events.onExit?.(1, null);
      return;
    }

    const parentEnv = this.#options.parentEnv ?? process.env;
    // Checked before anything starts: a key with no usable home is refused here, naming the field, never the key.
    const keyed = apiKeyHome('claude', this.#options.credentials, parentEnv, this.#options.processTree);
    this.#stderrRedactor = keyed === null ? null : new SecretRedactor(keyed.apiKey);
    // An explicit account choice (configDir) replaces whatever CLAUDE_CONFIG_DIR the parent carried; null removes it.
    const chosenDir = this.#options.configDir === undefined ? undefined : claudeConfigDir(this.#options.configDir);
    const { env, withheld } = childEnv(parentEnv, {
      allow: [
        // The CLI finds the user's own login through these, so they are allowed
        // explicitly rather than inherited wholesale.
        ...(chosenDir === undefined ? ['CLAUDE_CONFIG_DIR'] : []),
        'XDG_CONFIG_HOME',
        ...(this.#options.allowEnv ?? []).filter((name) => chosenDir === undefined || name.toUpperCase() !== 'CLAUDE_CONFIG_DIR'),
      ],
      // API-key mode: the app's key and the app's home, set explicitly. Inherited credentials stay withheld either way.
      ...(keyed !== null ? { set: apiKeyEnvironment('claude', keyed) }
        : typeof chosenDir === 'string' ? { set: { CLAUDE_CONFIG_DIR: chosenDir } } : {}),
    });
    Object.assign(env, claudeFeatureFlagEnv(this.#options.disableFeatureFlags));
    this.withheldCredentials = withheld;

    let child: ChildProcess;
    try {
      if (this.#mcpServers.length > 0 || this.#options.nativeTools === 'none') {
        this.#mcpConfigDirectory = privateMcpDirectory(this.#options.processTree);
        this.#mcpConfigPath = join(this.#mcpConfigDirectory, 'mcp.json');
        writeFileSync(this.#mcpConfigPath, JSON.stringify(claudeMcpConfig(this.#mcpServers)),
          { mode: 0o600, flag: 'wx' });
      }
      let settingsPath: string | undefined;
      if (this.#options.permissionPrompts !== undefined || this.#options.disabledMcpServers!.length > 0) {
        const directory = privateMcpDirectory();
        this.#approvalDirectory = directory;
        const hookPath = join(directory, 'approve.cjs');
        settingsPath = join(directory, 'settings.json');
        if (this.#options.permissionPrompts !== undefined) {
          writeFileSync(hookPath, approvalHookScript(this.#options.permissionPrompts.timeoutSeconds), { mode: 0o600, flag: 'wx' });
          this.#approvalFiles.push(hookPath);
        }
        // disableRemoteControl is merged in LAST (claudeLaunchSettings), so this file can never omit or override it.
        const settings = claudeLaunchSettings({
          ...(this.#options.permissionPrompts !== undefined ? approvalSettings(this.#options.permissionPrompts.nodePath ?? process.execPath, hookPath, this.#options.permissionPrompts.tools, {
            electron: this.#options.permissionPrompts.nodePath === undefined && process.versions.electron !== undefined,
            timeoutSeconds: this.#options.permissionPrompts.timeoutSeconds,
          }) : {}),
          ...(this.#options.disabledMcpServers!.length > 0 ? { deniedMcpServers: this.#options.disabledMcpServers!.map((name) => ({ serverName: name })) } : {}),
          // Merged in last, no other option replaces it.
          ...(this.#options.permissionPrompts !== undefined ? { disableAllHooks: false } : {}),
        });
        writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600, flag: 'wx' });
        this.#approvalFiles.push(settingsPath);
      }
      if (this.#options.permissionPrompts !== undefined) {
        const directory = this.#approvalDirectory!;
        const socket = process.platform === 'win32' ? `\\\\.\\pipe\\prism-acp-${randomBytes(12).toString('hex')}` : join(directory, 'approve.sock');
        const ask = this.#events.onRequestPermission;
        this.#approvals = new ApprovalServer(socket, async (input) => {
          if (!ask || this.#approvalVersion === null || this.#approvalFailure !== null || this.#approvalStopped) return { outcome: 'cancelled' as const };
          const outcome = await ask(permissionRequestFor(input));
          return this.#approvalFailure === null && !this.#approvalStopped ? outcome : { outcome: 'cancelled' as const };
        });
        const channel = this.#approvals.listen();
        // The token travels in the environment, never in argv.
        env.PRISM_ACP_APPROVAL_SOCKET = channel.socket;
        env.PRISM_ACP_APPROVAL_TOKEN = channel.token;
      }
      // Under a supervisor that owns the whole process tree, and never through a shell (see process-tree.ts).
      this.#provider = launchProvider(this.#options.binary ?? 'claude', [
        ...(this.#options.binaryArgs ?? []),
        ...claudeArgs(this.#options, this.#mcpConfigPath ?? undefined, settingsPath),
      ], {
        ...this.#options.processTree,
        cwd: this.#options.cwd,
        env,
      });
      child = this.#provider.child;
    } catch (cause) {
      this.#removeMcpConfig();
      this.#removeApprovals();
      // Its message names no path, and says why the CLI could not be run.
      if (cause instanceof ProcessTreeError) throw cause;
      // A filesystem/spawn error can contain a sensitive path. Keep the report structural.
      throw new Error('failed to prepare Claude MCP configuration or spawn CLI');
    }
    this.#child = child;
    const io = this.#provider!.io ?? child;
    this.#io = io;

    io.stdout?.on('data', (chunk: Buffer) => this.#onStdout(chunk));
    io.stderr?.setEncoding('utf8');
    io.stderr?.on('data', (chunk: string) => this.#onStderr(chunk));

    child.on('error', (cause: Error) => {
      this.#removeMcpConfig();
      this.#removeApprovals();
      // A spawn failure (ENOENT for a missing binary) arrives here and nowhere
      // else. Reported as a protocol error so a caller cannot mistake "the CLI
      // is not installed" for "the agent said nothing".
      this.#events.onProtocolError?.(`failed to spawn: ${cause.message}`);
    });

    this.#currentModelId = this.#options.model ?? null;
    this.#models = this.#control({ subtype: 'initialize' }).then((response) => {
      // The control_response's `response` is the envelope ({ subtype, request_id, response }); the models are inside.
      if (this.#options.nativeTools === 'none' && (this.#approvalFailure !== null || this.#approvalStopped)) throw new ModelListError('restricted Claude initialization has stopped');
      if (response.subtype !== 'success') throw new ModelListError('the Claude CLI refused the initialize request');
      if (this.#options.nativeTools === 'none' && (!isObject(response.response) || response.response.claude_code_version !== RESTRICTED_CLAUDE_VERSION)) {
        throw new ModelListError('Claude app MCP only requires measured CLI version 2.1.311');
      }
      const availableModels = claudeModelsOf(response.response);
      if (this.#options.nativeTools === 'none') {
        if (!isObject(response.response) || !Array.isArray(response.response.models) || availableModels.length !== response.response.models.length) {
          throw new ModelListError('Claude app MCP only requires a valid initialize model list');
        }
        this.#restrictedInitialized = true;
      }
      if (this.#options.permissionPrompts !== undefined) {
        const version = approvalCliVersion(isObject(response.response) ? response.response.claude_code_version : undefined);
        if (version === null || (this.#approvalInitVersion !== null && version !== this.#approvalInitVersion)) {
          this.#refuseApprovals('Claude permission prompts require an initialize version of 2.1.295 or later, consistent with system/init');
          throw new ModelListError('unsupported Claude permission-hook version');
        }
        this.#approvalVersion = version;
        if (!this.#approvalStopped && this.#approvalFailure === null) {
          for (const line of this.#heldPrompts.splice(0)) this.#writePrompt(line);
          if (this.#heldEndInput) this.#io?.stdin?.end();
        }
      }
      if (this.#options.nativeTools === 'none' && this.#options.permissionPrompts === undefined && !this.#approvalStopped && this.#approvalFailure === null) {
        for (const line of this.#heldPrompts.splice(0)) this.#writePrompt(line);
        if (this.#heldEndInput) this.#io?.stdin?.end();
      }
      return availableModels;
    }).catch((cause: unknown) => {
      if (this.#options.nativeTools === 'none' && !this.#approvalStopped) this.#refuseApprovals('Claude app MCP only refused: initialize failed or reported an unsupported version');
      if (this.#options.permissionPrompts !== undefined) this.#refuseApprovals('Claude permission prompts refused: initialize failed, timed out or reported an unsupported version');
      throw cause;
    });
    // Nobody may ask for the models; a refusal or an early exit must not become an unhandled rejection.
    this.#models.catch(() => {});

    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.#options.nativeTools === 'none' && !this.#restrictedInitialized && !this.#approvalStopped) this.#refuseApprovals('Claude exited before restricted initialization completed');
      if (this.#options.permissionPrompts !== undefined && this.#approvalVersion === null) this.#refuseApprovals('Claude exited before permission-hook initialization completed');
      this.#approvalStopped = true;
      for (const waiter of this.#controlWaiters.values()) waiter.reject(new ModelListError('the Claude CLI exited before answering'));
      this.#controlWaiters.clear();
      this.#removeMcpConfig();
      this.#removeApprovals();
      // Flush first: a frame can be complete without its trailing newline, and
      // the LAST frame of a turn is the `result` that carries the outcome.
      this.#emit(this.#noteFrames(this.#framer.end()));
      this.#clearInterrupt();
      for (const [id, turn] of this.#turns) if (turn.outcome === null) this.#settleTurn(id, { stopReason: null, isError: true, raw: 'Claude exited before prompt completion' });
      this.#flushOutcomes();
      if (this.#stderrRedactor !== null) this.#releaseStderr(this.#stderrRedactor.end());
      this.#events.onExit?.(code, signal);
    };
    if (this.#provider!.closed !== undefined) void this.#provider!.closed.then(() => onClose(child.exitCode, child.signalCode));
    else child.on('close', onClose);
  }

  /**
   * Send a user turn: text, or content blocks. A block it cannot send refuses the whole turn, naming it. Returns the
   * turn's id, which its outcome carries as `turnId` (and a prompt folded into it names as `foldedInto`).
   */
  prompt(content: PromptContent): string {
    // Encoded first, so a refused prompt throws PromptRefused whether or not the CLI is running.
    const id = randomUUID();
    const line = encodeLine({ ...promptMessage(content), uuid: id });
    const stdin = this.#io?.stdin;
    if (this.#cancelFailure) throw new ClaudeCancelStateError(this.#stopVerdict);
    if (this.#approvalFailure !== null) throw new Error(this.#approvalFailure);
    if (this.#options.nativeTools === 'none' && this.#approvalStopped) throw new Error('restricted Claude session has stopped');
    const initializing = (this.#options.permissionPrompts !== undefined && this.#approvalVersion === null) || (this.#options.nativeTools === 'none' && !this.#restrictedInitialized);
    if (initializing && this.#approvalStopped) throw new Error('Claude permission-hook initialization has stopped');
    if (stdin === null || stdin === undefined || stdin.destroyed || stdin.writableEnded || this.#child?.exitCode !== null) {
      throw new Error('driver is not started, or its stdin has closed');
    }
    if (initializing) {
      if (this.#options.nativeTools === 'none' && this.#heldPrompts.length >= 1) throw new Error('restricted Claude startup accepts only one pending prompt');
      this.#heldPrompts.push(line);
    }
    this.#turns.set(id, { outcome: null, started: false, lifecycleCancelled: false });
    this.#turnsInFlight += 1;
    if (!this.#heldPrompts.includes(line)) {
      try { this.#writePrompt(line); }
      catch (cause) { this.#turns.delete(id); this.#writtenTurns.delete(id); this.#turnsInFlight -= 1; throw cause; }
    }
    return id;
  }

  #writePrompt(line: string): void {
    const { uuid } = JSON.parse(line) as { uuid: string };
    this.#writtenTurns.add(uuid);
    this.#io?.stdin?.write(line);
  }

  /**
   * Interrupt the turn in flight and keep the CLI and its session (issue #16).
   *
   * What is DOCUMENTED (https://code.claude.com/docs/en/agent-sdk/typescript): the CLI has a control protocol a client
   * may drive directly, with an `interrupt` control request ("A client that drives the CLI's control protocol directly,
   * rather than through `interrupt()`, can set `cancel_queued: true` on the `interrupt` control request",
   * SDKControlInterruptResponse), and its envelope is `{ type: "control_request", request_id, request }`
   * (SDKControlInitializeResponse).
   *
   * What is NOT in Anthropic's docs: the `request` body, `{ subtype: 'interrupt' }`. It is built on a MEASUREMENT --
   * scripts/probe-claude-interrupt.mjs, run 2026-10-15 on the owner's Claude Code: the request was accepted; the turn
   * ended 11 ms later with `{ subtype: 'error_during_execution', stop_reason: null, terminal_reason:
   * 'aborted_streaming', is_error: true }`, which is mapped here to a cancelled turn; the process stayed alive; the next
   * prompt ran to end_turn. Re-run the probe when the CLI changes.
   *
   * Claude Code 2.1.318 was additionally measured on 2026-11-05 at the direct prompt()/cancel() entry used by Genie.
   * With cancel_queued:true, the receipt lists dropped prompt UUIDs but those prompts emit no result. Each user line
   * therefore carries a fresh UUID: dropped UUIDs finish locally, the active prompt through its own result. Lifecycle
   * metadata corroborates the receipt only. ACP still accepts one turn per session; direct embedders can queue notices.
   *
   * Resolves once written, with outcomes delivered in submission order after output updates. Repeated cancel while
   * the same interrupt is outstanding is a no-op. A missing/inconsistent receipt settles its remaining targets with
   * a distinct fixed marker (30s control deadline) and stops the process. onProtocolError reports the fixed reason
   * 'cancel state uncertain; driver stopped'; future prompt() calls throw ClaudeCancelStateError with that reason.
   * The host must start a new driver. Valid receipts keep the CLI alive; idle cancel sends nothing.
   */
  cancel(): Promise<void> {
    if (this.#heldPrompts.length > 0) {
      const held = this.#heldPrompts.splice(0);
      for (const line of held) this.#settleTurn((JSON.parse(line) as { uuid: string }).uuid, { stopReason: 'cancelled', isError: false, raw: 'cancelled before permission-hook initialization' });
      this.#flushOutcomes();
      return Promise.resolve();
    }
    const stdin = this.#io?.stdin;
    if (this.#turnsInFlight === 0 || stdin === null || stdin === undefined || stdin.destroyed) {
      return Promise.resolve();
    }
    if (this.#interrupt !== null) return Promise.resolve();
    this.#controlSequence += 1;
    const id = `prism-acp-interrupt-${this.#controlSequence}`;
    const targets = new Set(this.#writtenTurns);
    const timer = setTimeout(() => { if (this.#interrupt?.id === id) { this.#cancelMismatch(); this.#flushOutcomes(); } }, 30_000);
    timer.unref();
    this.#interrupt = { id, targets, received: false, timer };
    const request = encodeLine({
      type: 'control_request',
      request_id: id,
      request: { subtype: 'interrupt', cancel_queued: true },
    });
    return new Promise<void>((resolve, reject) => {
      stdin.write(request, cause => {
        if (!cause) { resolve(); return; }
        if (this.#interrupt?.id === id) { this.#cancelMismatch(); this.#flushOutcomes(); }
        reject(new Error('failed to write the Claude interrupt request'));
      });
    });
  }

  #clearInterrupt(): void {
    if (this.#interrupt !== null) clearTimeout(this.#interrupt.timer);
    this.#interrupt = null;
  }

  #settleTurn(id: string, outcome: TurnOutcome): void {
    const turn = this.#turns.get(id);
    if (turn === undefined || turn.outcome !== null) return;
    turn.outcome = { ...outcome, turnId: id };
    this.#writtenTurns.delete(id);
    this.#turnsInFlight -= 1;
    // Callback consumers have no UUID field: preserve the order they submitted prompts.
    for (const [first, entry] of this.#turns) {
      if (entry.outcome === null) break;
      this.#turns.delete(first);
      this.#pendingOutcomes.push(entry.outcome);
    }
    if (this.#interrupt?.received && ![...this.#interrupt.targets].some(target => this.#writtenTurns.has(target))) this.#clearInterrupt();
  }

  #flushOutcomes(): void {
    if (this.#flushingOutcomes) return;
    this.#flushingOutcomes = true;
    try {
      while (this.#pendingOutcomes.length > 0) {
        const outcome = this.#pendingOutcomes.shift()!;
        this.#events.onTurnEnd?.(outcome);
      }
    }
    finally { this.#flushingOutcomes = false; }
  }

  #cancelMismatch(): void {
    if (this.#interrupt === null) return;
    // An untrustworthy receipt cannot tell whether a newly written prompt was dropped either.
    // End every unfinished prompt and stop the uncertain process, before callbacks can submit more work.
    const targets = [...this.#turns].filter(([, turn]) => turn.outcome === null).map(([id]) => id);
    this.#clearInterrupt();
    this.#cancelFailure = true;
    this.#heldPrompts = [];
    this.#approvalStopped = true;
    for (const id of targets) this.#settleTurn(id, { stopReason: 'cancelled', isError: false, raw: 'cancel accounting mismatch' });
    try { this.#events.onProtocolError?.('cancel state uncertain; driver stopped', { recoverable: false }); }
    finally { void this.stop({ graceMs: 0 }); }
  }

  #interruptReceipt(response: Record<string, unknown>): void {
    const interrupt = this.#interrupt;
    if (interrupt === null || interrupt.received) return;
    const body = response.response;
    const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === 'string') && new Set(value).size === value.length;
    if (response.subtype !== 'success' || !isObject(body) || !ids(body.cancelled) || !ids(body.still_queued)) { this.#cancelMismatch(); return; }
    const cancelled = new Set(body.cancelled);
    const queued = new Set(body.still_queued);
    const all = [...cancelled, ...queued];
    // The one active prompt gets a result. Every other pre-interrupt prompt must be named by the receipt.
    const remaining = [...interrupt.targets].filter(id => this.#writtenTurns.has(id) && !cancelled.has(id) && !queued.has(id));
    const unaccountedLifecycle = remaining.some(id => { const turn = this.#turns.get(id)!; return turn.lifecycleCancelled && !turn.started; });
    const queuedBeforeCancel = [...queued].some(id => interrupt.targets.has(id));
    // More than one unnamed prompt is accepted only when every one of them has STARTED: the active turn plus prompts
    // folded into it (G-266; measured on 2.1.325, the receipt names neither). The interrupted turn's result must then
    // list them all, or the result handler fails closed.
    const unaccounted = remaining.length > 1 && remaining.some(id => !this.#turns.get(id)!.started);
    if (all.some(id => !this.#writtenTurns.has(id)) || [...cancelled].some(id => queued.has(id)) || queuedBeforeCancel || unaccounted || unaccountedLifecycle || this.#turnsInFlight !== [...this.#turns.values()].filter(turn => turn.outcome === null).length) { this.#cancelMismatch(); return; }
    interrupt.received = true;
    clearTimeout(interrupt.timer);
    for (const id of cancelled) {
      // lifecycleCancelled, when observed, corroborates this UUID; it never settles a prompt independently.
      this.#settleTurn(id, { stopReason: 'cancelled', isError: false, raw: 'dropped by cancel' });
    }
    if (![...interrupt.targets].some(id => this.#writtenTurns.has(id))) this.#clearInterrupt();
  }

  /**
   * The models the signed-in account offers, and which one this session uses -- ACP's session model state. From the
   * CLI's control `initialize` answer (see models.ts for the measurement), sent at start; no turn runs.
   * `currentModelId` is the `model` option or the last setModel(), else the CLI's own `default` entry.
   */
  async modelState(): Promise<SessionModelState> {
    if (this.#models === null) throw new Error('driver is not started');
    const availableModels = await this.#models;
    const current = this.#currentModelId ?? availableModels.find((model) => model.isDefault)?.modelId ?? null;
    return { availableModels, currentModelId: current };
  }

  /**
   * Switch the live session's model; the next turn uses it. The control `set_model` request, MEASURED rather than
   * documented: scripts/probe-claude-models.mjs (claude-code 2.1.301, 2026-10-21) switched a running CLI from its
   * default to haiku, and the next turn's assistant message and result named claude-haiku-5-5. Rejects if the CLI
   * refuses; the id must pass the same check as the `model` option.
   */
  async setModel(modelId: string): Promise<void> {
    const model = assertModel(modelId);
    const response = await this.#control({ subtype: 'set_model', model });
    if (response.subtype !== 'success') throw new Error(`the Claude CLI refused to switch model to ${JSON.stringify(model)}`);
    this.#currentModelId = model;
  }

  /** Send one control request and resolve with the CLI's control_response (its `response` object). */
  #control(request: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const stdin = this.#io?.stdin;
    if (stdin === null || stdin === undefined || stdin.destroyed) return Promise.reject(new Error('driver is not started, or its stdin has closed'));
    this.#controlSequence += 1;
    const id = `prism-acp-control-${this.#controlSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#controlWaiters.delete(id);
        reject(new ModelListError(`the Claude CLI did not answer ${String(request.subtype)} within ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref();
      this.#controlWaiters.set(id, {
        resolve: (response) => { clearTimeout(timer); resolve(response); },
        reject: (cause) => { clearTimeout(timer); reject(cause); },
      });
      stdin.write(encodeLine({ type: 'control_request', request_id: id, request }));
    });
  }

  /** Close stdin, which tells the CLI no more turns are coming. */
  endInput(): void {
    if (((this.#options.permissionPrompts !== undefined && this.#approvalVersion === null) || (this.#options.nativeTools === 'none' && !this.#restrictedInitialized)) && !this.#approvalStopped) {
      this.#heldEndInput = true;
      return;
    }
    this.#io?.stdin?.end();
  }

  /** End the CLI and every process it started, now. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.#clearInterrupt();
    this.#approvalStopped = true;
    this.#heldPrompts = [];
    this.#provider?.kill(signal);
  }

  /**
   * End the CLI and its whole process tree, and say whether anything is left: close stdin, give the CLI `graceMs` to
   * exit on its own, terminate the tree, and resolve once the tree is empty (or the wait gave up -- see the verdict).
   */
  stop(options?: StopOptions): Promise<StopVerdict> {
    if (this.#stopPromise !== null) return this.#stopPromise;
    this.#clearInterrupt();
    this.#approvalStopped = true;
    this.#heldPrompts = [];
    const provider = this.#provider;
    const stopping = provider === null
      ? Promise.resolve<StopVerdict>({ graceful: true, empty: true, survivors: 0, verified: true })
      : provider.stop(options);
    this.#stopPromise = stopping.then(verdict => {
      const snapshot = stopVerdictSnapshot(verdict);
      if (this.#provider === provider) this.#stopVerdict = snapshot;
      observeStopVerdict(this.#events.onStopVerdict, snapshot);
      return snapshot;
    });
    return this.#stopPromise;
  }

  /** The CLI's pid and what holds its tree; null until it is running. */
  get processTree(): ProcessTree | null {
    return this.#provider?.tree ?? null;
  }

  /** Everything the CLI has written to stderr so far. */
  get stderr(): string {
    return this.#stderr;
  }

  #refuseApprovals(reason: string): void {
    if (this.#approvalFailure !== null) return;
    this.#approvalFailure = reason;
    this.#approvalStopped = true;
    this.#heldPrompts = [];
    this.#clearInterrupt();
    // A later approval failure must not discard already settled queued cancellations waiting behind the active turn.
    for (const [id, turn] of this.#turns) if (turn.outcome === null) this.#settleTurn(id, { stopReason: 'refusal', isError: true, raw: reason });
    try { this.#events.onProtocolError?.(reason); }
    finally { void this.#provider?.stop({ graceMs: 0 }); }
    this.#flushOutcomes();
  }

  /** The permission-prompt channel closed and its private files removed (issue #1). */
  #removeApprovals(): void {
    this.#approvals?.close();
    this.#approvals = null;
    const files = this.#approvalFiles;
    const directory = this.#approvalDirectory;
    this.#approvalFiles = [];
    this.#approvalDirectory = null;
    for (const file of files) {
      try { unlinkSync(file); } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') this.#events.onProtocolError?.('failed to remove a temporary Claude permission-prompt file', { recoverable: true });
      }
    }
    if (directory !== null) {
      // The posix socket file lives here too; the server's close() removes it.
      try { rmdirSync(directory); } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') this.#events.onProtocolError?.('failed to remove the temporary Claude permission-prompt directory', { recoverable: true });
      }
    }
  }

  #removeMcpConfig(): void {
    const file = this.#mcpConfigPath;
    const directory = this.#mcpConfigDirectory;
    this.#mcpConfigPath = null;
    this.#mcpConfigDirectory = null;
    for (const [path, remove] of [[file, unlinkSync], [directory, rmdirSync]] as const) {
      if (path === null) continue;
      try { remove(path); }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.#events.onProtocolError?.('failed to remove temporary Claude MCP configuration', { recoverable: true });
        }
      }
    }
  }

  #onStdout(chunk: Buffer): void {
    this.#emit(this.#noteFrames(this.#framer.push(chunk)));
  }

  /** Record when the CLI last wrote a frame that parsed (G-314), before any is handled, so a listener already sees it. */
  #noteFrames(frames: ReturnType<NdjsonFramer['push']>): ReturnType<NdjsonFramer['push']> {
    if (frames.some((frame) => frame.ok)) this.#lastFrameAt = Date.now();
    return frames;
  }

  #emit(frames: ReturnType<NdjsonFramer['push']>): void {
    const acceptedFrames: typeof frames = [];
    // Raw frames are inspected for turn boundaries and the CLI's session id
    // BEFORE mapping, because neither survives translation: the `result` frame
    // becomes a usage_update and the `init` frame maps to nothing at all.
    for (const frame of frames) {
      if (this.#approvalFailure !== null || this.#cancelFailure) continue;
      if (!frame.ok) {
        if (this.#options.nativeTools === 'none') {
          this.#refuseApprovals('Claude app MCP only refused a malformed protocol frame');
          continue;
        }
        acceptedFrames.push(frame);
        continue;
      }

      if (this.#options.nativeTools === 'none') {
        if (!isObject(frame.value) || typeof frame.value.type !== 'string') {
          this.#refuseApprovals('Claude app MCP only refused a malformed protocol message');
          continue;
        }
        if (frame.value.type === 'system' && frame.value.subtype === 'init') {
          if (!restrictedInitMatches(frame.value, this.#mcpServers)) {
            this.#refuseApprovals('Claude app MCP only refused an unexpected system/init version or tool catalog');
            continue;
          }
          this.#restrictedSessionAnnounced = true;
        } else if (!this.#restrictedSessionAnnounced && ['assistant', 'stream_event', 'user', 'result'].includes(frame.value.type)) {
          this.#refuseApprovals('Claude app MCP only refused turn output before system/init');
          continue;
        }
      }

      if (this.#options.permissionPrompts !== undefined && isObject(frame.value) && frame.value.type === 'system' && frame.value.subtype === 'init') {
        const version = approvalCliVersion(frame.value.claude_code_version);
        if (version === null || (this.#approvalVersion !== null && version !== this.#approvalVersion)) {
          this.#refuseApprovals('Claude system/init omitted or changed the validated permission-hook version');
          continue;
        }
        this.#approvalInitVersion = version;
      }

      const cliSessionId = cliSessionIdOf(frame.value);
      if (isObject(frame.value) && frame.value.type === 'system' && frame.value.subtype === 'init' &&
          'session_id' in frame.value && !isValidCliSessionId(cliSessionId)) {
        if (this.#options.nativeTools === 'none') {
          this.#refuseApprovals('Claude app MCP only refused an invalid CLI session id');
          continue;
        }
        this.#events.onProtocolError?.('invalid session_id: rejected Claude CLI session id shape');
        // The mapper independently publishes init ids in _meta; do not pass it a rejected frame.
        continue;
      }
      if (cliSessionId !== null) this.cliSessionId = cliSessionId;
      if (isObject(frame.value) && frame.value.type === 'system' && frame.value.subtype === 'init') {
        this.#mcpReports = claudeMcpServers(frame.value) ?? this.#mcpReports;
      }
      // Internal lifecycle metadata must never reach the mapper's content-retaining unknown-frame path.
      if (isObject(frame.value) && frame.value.type === 'command_lifecycle') {
        if (typeof frame.value.command_uuid === 'string') {
          const turn = this.#turns.get(frame.value.command_uuid);
          if (turn !== undefined) {
            if (frame.value.state === 'cancelled') turn.lifecycleCancelled = true;
            if (frame.value.state === 'started') turn.started = true;
          }
        }
        continue;
      }
      // The CLI's answer to this driver's own request is never agent output or an unmapped frame.
      if (isObject(frame.value) && frame.value.type === 'control_response') {
        const response = isObject(frame.value.response) ? frame.value.response : undefined;
        const id = typeof response?.request_id === 'string' ? response.request_id : undefined;
        if (response !== undefined && id === this.#interrupt?.id) this.#interruptReceipt(response);
        const waiter = id === undefined ? undefined : this.#controlWaiters.get(id);
        if (waiter !== undefined && id !== undefined && response !== undefined) {
          this.#controlWaiters.delete(id);
          waiter.resolve(response);
        }
        continue;
      }
      // G-313: output with no prompt of ours in flight is a turn the CLI started itself (a background task finished).
      if (this.#writtenTurns.size === 0 && isLiveActivity(frame.value)) this.#unsolicitedLive = true;
      const outcome = turnOutcomeOf(frame.value);
      let id: string | undefined;
      let unsolicited = false;
      if (outcome !== null) {
        const nativeId = isObject(frame.value) ? frame.value.user_message_uuid : undefined;
        // A result naming a written prompt of ours is that prompt's, whatever else is true. Older CLI serial results
        // omitted the UUID and settle the first written prompt -- unless a self-started turn is live, whose result
        // this is. Explicit foreign/replayed IDs never consume another turn.
        if (typeof nativeId === 'string') id = this.#writtenTurns.has(nativeId) ? nativeId : undefined;
        else if (!this.#unsolicitedLive) id = this.#writtenTurns.values().next().value;
        if (id === undefined || !this.#writtenTurns.has(id)) {
          // No live self-started turn: a replay on resume or a stray result, dropped as before. Never a turn end.
          if (!this.#unsolicitedLive) continue;
          id = undefined;
          unsolicited = true;
        }
        this.#unsolicitedLive = false;
      }
      acceptedFrames.push(frame);
      this.#failures.observe(frame.value);
      if (outcome !== null && unsolicited) this.#endUnsolicited(frame.value, outcome);
      if (outcome !== null && id !== undefined) {
        const interrupted = this.#interrupt?.targets.has(id) ? interruptedOutcomeOf(frame.value) : null;
        // Taken for every turn, so a reason never leaks into the next one; attached only to a turn that failed.
        const failure = this.#failures.take();
        const settled = interrupted ?? outcome;
        const final = settled.isError && failure !== undefined ? { ...settled, failure } : settled;
        const covered = coveredPromptsOf(frame.value, id);
        const wasInterruptTarget = this.#interrupt?.targets.has(id) === true;
        this.#settleTurn(id, final);
        // G-266, measured on Claude Code 2.1.325 (scripts/probe-claude-fold.mjs): a prompt written while a turn runs
        // can be FOLDED into that turn. It then gets no result of its own; the joined turn's result lists it in
        // user_message_uuids. Only our own unsettled prompts are settled from the list; a foreign id consumes nothing.
        for (const other of covered ?? []) {
          if (other !== id && this.#writtenTurns.has(other)) this.#settleTurn(other, { ...final, foldedInto: id });
        }
        // After an accepted interrupt, the interrupted turn's result must account for every target the receipt did
        // not. One left over would wait forever, so the state is uncertain: fail closed, as cancel already does.
        if (wasInterruptTarget && this.#interrupt?.received === true && [...this.#interrupt.targets].some(target => this.#writtenTurns.has(target))) {
          this.#cancelMismatch();
        }
        // Reported only after every settle above: a throwing listener must not strand a turn.
        if (covered === null) this.#events.onProtocolError?.('result user_message_uuids is malformed or omits its own prompt; folded prompts not settled', { recoverable: true });
      }
    }

    if (this.#options.nativeTools === 'none' && this.#approvalFailure !== null) return;
    const { updates, problems } = updatesFromFrames(acceptedFrames, this.#mapper);
    // A frame that could not be read is ONE lost frame; the stream after it is mapped as normal.
    for (const problem of problems) this.#events.onProtocolError?.(problem, { recoverable: true });
    for (const update of updates) this.#events.onUpdate?.(update);

    // Fired AFTER the updates, so a caller resolving a turn on this signal has
    // already received everything the turn produced -- including the
    // usage_update that the same `result` frame generates. Firing first would
    // resolve session/prompt before its own usage arrived.
    this.#flushOutcomes();
  }

  /**
   * End a turn the CLI started itself (G-313). Its outcome names no prompt (`unsolicited`, no `turnId`) and is
   * delivered ahead of any prompt it settles, as a joined turn is in a fold. A prompt of ours written while it ran and
   * folded into it is named in its `user_message_uuids`, and settles with `foldedInto` this turn's generated id, under
   * the G-266 rules: only our own unsettled prompts settle, and an untrustworthy list folds nothing.
   */
  #endUnsolicited(frame: unknown, outcome: TurnOutcome): void {
    const nativeId = isObject(frame) && typeof frame.user_message_uuid === 'string' ? frame.user_message_uuid : undefined;
    const covered = coveredPromptsOf(frame, nativeId);
    const folded = (covered ?? []).filter(other => this.#writtenTurns.has(other));
    const interrupt = this.#interrupt;
    const wasInterruptTarget = interrupt !== null && folded.some(other => interrupt.targets.has(other));
    // Our interrupt aborts whatever turn runs, this one included: that abort is a cancel, not a failure.
    const interrupted = interrupt !== null ? interruptedOutcomeOf(frame) : null;
    const failure = this.#failures.take();
    const settled = interrupted ?? outcome;
    const final = settled.isError && failure !== undefined ? { ...settled, failure } : settled;
    const turn = randomUUID();
    this.#pendingOutcomes.push({ ...final, unsolicited: true, unsolicitedTurnId: turn });
    for (const other of folded) this.#settleTurn(other, { ...final, foldedInto: turn });
    if (wasInterruptTarget && this.#interrupt?.received === true && [...this.#interrupt.targets].some(target => this.#writtenTurns.has(target))) {
      this.#cancelMismatch();
    }
    if (covered === null) this.#events.onProtocolError?.('result user_message_uuids is malformed or omits its own prompt; folded prompts not settled', { recoverable: true });
  }

  #onStderr(chunk: string): void {
    // API-key mode: the CLI holds the app's key and may echo it in a
    // diagnostic. Neither the stored stderr nor a caller's log ever sees it.
    this.#releaseStderr(this.#stderrRedactor === null ? chunk : this.#stderrRedactor.push(chunk));
  }

  #releaseStderr(text: string): void {
    if (text === '') return;
    this.#stderr += text;
    // Line-wise, so a caller can match on a whole message rather than on
    // whatever happened to land in one chunk.
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    for (const line of lines) this.#events.onStderr?.(line);
  }
}
