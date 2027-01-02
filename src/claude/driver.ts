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
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { childEnv } from '../env.js';
import { apiKeyEnvironment, apiKeyHome, type ProviderCredentials } from '../credentials.js';
import { claudeConfigDir, type ClaudeConfigDir } from './accounts.js';
import { restrictToCurrentUser } from '../private-directory.js';
import { SecretRedactor } from '../redact.js';
import { claudeMcpConfig, readDisabledMcpServers, readMcpServers, type McpServer } from '../mcp.js';
import { claudeMcpServers, type McpServerReport } from '../mcp-status.js';
import { META_INPUT_TOO_LONG, assertModel } from '../meta.js';
import { ClaudeTurnFailures, type TurnFailure } from '../turn-failure.js';
import { isValidCliSessionId } from '../session-id.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { PermissionOutcome, PermissionRequest, ProblemDetail, StartFailure } from '../acp/agent.js';
export type { ProblemDetail, StartFailure } from '../acp/agent.js';
import { APPROVAL_CLAUDE_VERSION, ClaudeApprovals, ShellLinesError, approvalCliVersion, approvalHooks, approvalSettingsRequest, approvalShellLines, approvalWaitSeconds, type ShellLines } from './approvals.js';
import { approvalWithheldTools, everyToolExcept, namedTools, type ApprovalScope, type OfferedTool, type ToolsExcept } from './approval-scope.js';
import { NdjsonFramer, encodeLine } from '../ndjson.js';
import { ModelListError, claudeModelsOf, type SessionModelState } from '../models.js';
import { ShellLinesSwitch } from './shell-lines.js';
import { pluginGuard, PluginGuardError, pluginPermissions, pluginPolicyJson, pluginLaunchSettings, pluginProblem, policyState, refuseDevMods, type DroppedMarketplace, type PluginGuard, type PluginPermissions, type PluginProblem } from './plugin-guard.js';
import { claudeAttribution, type ClaudeAttribution } from './attribution.js';
import { SPAWN_FAILED, neverStarted } from '../never-started.js';
import { ProcessTreeError, launchProvider, createWindowsPrivateDirectory, type ProcessTree, type ProcessTreeOptions, type ProviderIo, type ProviderProcess, type StopOptions, type StopVerdict } from '../process-tree.js';
import { type AcpUpdate, ClaudeToAcp } from './to-acp.js';
import type { DriverCapabilities } from '../acp/agent.js';
import { nothingStartedVerdict, observeStopVerdict, stopVerdictSnapshot, unknownStopVerdict } from '../stop-verdict.js';
import { preparePrompt, type PreparedBlock, type PromptContent } from '../prompt.js';
import { LivenessGate, pingTimeoutMs, type PingOptions } from '../liveness.js';
import { assertNoRemoteControlArgs, claudeFeatureFlagEnv, claudeForcedSettingsJson, claudeLaunchSettings } from '../remote-control.js';

const SETTINGS_ID = 'prism-acp-settings-';
/** Stands for a message that is no object or has no type. */
const MALFORMED = Object.freeze({});

/**
 * The CLI's answer about its effective settings holds everything the person has set, environment values included. This
 * replaces it by two yes/no values in the step that parses the line, before any other code sees the frame, so that
 * nothing can keep, show or report the rest. An answer that is broken or comes too late is replaced as well, and a message
 * that is none of the protocol by {@link MALFORMED}.
 */
function settingsTaken(frame: ReturnType<NdjsonFramer['push']>[number]): typeof frame {
  if (!frame.ok) return frame;
  if (!isObject(frame.value) || typeof frame.value.type !== 'string') return { ok: true, value: MALFORMED };
  if (frame.value.type !== 'control_response') return frame;
  const answer = isObject(frame.value.response) ? frame.value.response : {};
  const id = answer.request_id;
  if (typeof id !== 'string') return { ok: true, value: { type: 'control_response' } };
  if (!id.startsWith(SETTINGS_ID)) return frame;
  const effective = isObject(answer.response) && isObject(answer.response.effective) ? answer.response.effective : {};
  const blocked = effective.disableSkillShellExecution === true;
  const asks = isObject(effective.sandbox) && effective.sandbox.autoAllowBashIfSandboxed === false;
  return { ok: true, value: { type: 'control_response', response: { subtype: answer.subtype === 'success' ? 'success' : 'error', request_id: id, response: { blocked, asks } } } };
}

/** How long the CLI may take to list its rules or its effective settings. */
const POLICY_ANSWER_MS = 10_000;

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
   * CodexDriver raises, and runs only on an explicit "allow once", with the input the request carried. The
   * questions travel on the CLI's own control stream; anything but an explicit allow denies. Tool names are single
   * identifiers (`Bash`, `WebFetch`, `Write`, ...). Give either `tools` or `toolsExcept`. Requires Claude Code 2.1.310 or
   * later.
   */
  readonly permissionPrompts?: ({
    /** The tools that are asked about. */
    readonly tools: readonly string[];
    readonly toolsExcept?: undefined;
    readonly offer?: undefined;
  } | {
    readonly tools?: undefined;
    /** Every tool is asked about except these, future and MCP tools included. An excepted tool follows the person's own rules. */
    readonly toolsExcept: ToolsExcept;
    /** Hand these to the model as well; they are asked about. Left out, the model does not have them. */
    readonly offer?: readonly OfferedTool[];
  }) & {
    /** @deprecated Accepted and checked for shape, otherwise ignored. */
    readonly nodePath?: string;
    /** Approval deadline in seconds (1–86400); default 86400. Expiry denies the call. */
    readonly timeoutSeconds?: number;
    /**
     * Whether shell lines in skills and command files may run. `'block'` (default): Claude Code puts a placeholder in
     * their place and the rest of the file reaches the model. `'run'`: they run without a question, and the second check
     * of each approval is off; the README says what that leaves out. {@link ClaudeDriver.setShellLines} changes it later.
     */
    readonly shellLines?: ShellLines;
    /**
     * Plugins this session may load beside the CLI's own and {@link ClaudeDriverOptions.pluginDirs}; default none. Take
     * both lists from the person's own user settings, never from the workspace. An entry that leads into the workspace
     * or cannot be resolved is left out; {@link ClaudeDriver.droppedMarketplaces} names the marketplaces. A plugin that
     * is loaded without being permitted ends the session with `plugin_not_allowed`.
     */
    readonly plugins?: PluginPermissions;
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
  /**
   * The lines Claude Code asks the model to put into commit messages and pull request descriptions, for this launch
   * only. `''` asks for none; give both fields for none at all, see {@link ClaudeAttribution}. Left out, the person's
   * settings and the CLI's default apply. Passed in the launch's `--settings`; this package reads and writes no settings
   * file of the person for it.
   */
  readonly attribution?: ClaudeAttribution;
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
  /**
   * A frame that arrived but could not be framed or parsed, or a problem that ends the session. When a problem ends the
   * session the order is fixed: onProtocolError, then onTurnEnd for every open turn, then onExit.
   */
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

/** The control `initialize` request had no answer in time. */
class InitializeTimeout extends ModelListError {}
/** The CLI answered `initialize` with a version the session cannot use. */
class UnsupportedVersion extends ModelListError {
  constructor(message: string, readonly failure: StartFailure) { super(message); }
}
const startFailure = (code: 'initialize_timeout' | 'initialize_failed'): StartFailure => ({ code, noToolRan: true });
/** Only something that looks like a version is passed on; the CLI's text goes no further. */
const unsupportedVersion = (requiredVersion: string, answer: unknown): StartFailure => {
  const reported = isObject(answer) ? answer.claude_code_version : undefined;
  return { code: 'unsupported_version', noToolRan: true, requiredVersion, reportedVersion: typeof reported === 'string' && /^[0-9]{1,9}([.][0-9]{1,9}){1,3}(-[0-9A-Za-z.-]{1,40})?$/.test(reported) ? reported : null };
};

/** Says which of the cases it was. The refusal and its code are the same for all of them. */
function versionRefusal(answer: unknown, failure: StartFailure, initVersion: string | null): string {
  const reported = failure.reportedVersion ?? null, given = isObject(answer) && answer.claude_code_version !== undefined;
  const found = !given ? 'the CLI named no version in its initialize answer'
    : reported === null ? 'the CLI named something in its initialize answer that is not a version'
    : approvalCliVersion(reported) !== null && initVersion !== null ? `the CLI named ${reported} in its initialize answer and another version in system/init`
    : `the CLI named ${reported}, which cannot be used`;
  return `Claude permission prompts require Claude Code ${APPROVAL_CLAUDE_VERSION} or later: ${found}`;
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
// with claudeLaunchSettings(), as ClaudeDriver does, `attribution` included. There is exactly one `--settings`, so
// nothing can follow ours.
export function claudeArgs(options: ClaudeDriverOptions, mcpConfigPath?: string, settingsPath?: string, guard?: PluginGuard, shellLines?: ShellLines): string[] {
  const restricted = nativeToolsDisabled(options);
  const settingSources = claudeSettingSources(options.settingSources);
  assertStrictMcpConfig(options.strictMcpConfig);
  const appendSystemPromptFile = claudeAppendFile(options.appendSystemPromptFile);
  const pluginDirs = claudePluginDirs(options.pluginDirs, restricted);
  const settings = launchSettings(options, guard);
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
  for (const plugin of guard?.pluginDirs ?? pluginDirs ?? []) args.push('--plugin-dir', plugin);
  if (restricted) args.push('--tools', '', '--strict-mcp-config', '--setting-sources', '', '--restricted');
  else {
    if (settingSources !== undefined) args.push('--setting-sources', settingSources.join(','));
    if (options.strictMcpConfig === true) args.push('--strict-mcp-config');
  }
  const allowedTools = claudeToolRules(options.allowedTools, 'allowedTools');
  const disallowedTools = claudeToolRules(options.disallowedTools, 'disallowedTools');
  // Both flags are variadic (<tools...>). Keep caller-supplied rule boundaries rather than adding delimiters.
  if (allowedTools.length > 0) args.push('--allowed-tools', ...allowedTools);
  // The host answers the CLI's permission requests on the control stream and sees when other hooks start and end.
  const prompts = options.permissionPrompts;
  const denied = [...disallowedTools, ...(prompts === undefined ? [] : prompts.tools === undefined ? approvalWithheldTools(prompts.offer ?? []) : approvalWithheldTools(prompts.tools))];
  if (denied.length > 0) args.push('--disallowed-tools', ...denied);
  if (prompts !== undefined) args.push('--include-hook-events', '--permission-prompt-tool', 'stdio', '--managed-settings', pluginPolicyJson(guard, (shellLines ?? prompts.shellLines) !== 'run'));
  if (((options.mcpServers?.length ?? 0) > 0 || restricted) && mcpConfigPath === undefined) {
    throw new Error('claudeArgs requires an MCP config file path when mcpServers is non-empty');
  }
  // Plain paths on every platform. No shell runs the CLI any more (process-tree.ts quotes the argv itself), so the
  // quotes this once added for cmd.exe would now reach the CLI as part of the path.
  if (mcpConfigPath !== undefined) args.push('--mcp-config', mcpConfigPath);
  args.push('--settings', settingsPath ?? claudeForcedSettingsJson(settings));

  return args;
}

/** The tools a session asks about. Checked and worked out once, before the CLI starts. */
function approvalScope(prompts: NonNullable<ClaudeDriverOptions['permissionPrompts']>, hostServers: readonly string[], allowEnv?: readonly string[]): ApprovalScope {
  if (allowEnv?.some(name => name.toUpperCase() === SIMPLE_MODE)) throw new Error(`allowEnv cannot name ${SIMPLE_MODE} together with permissionPrompts: Claude Code calls no hooks in that mode, so nobody would be asked`);
  if ((prompts.tools === undefined) === (prompts.toolsExcept === undefined)) throw new Error('permissionPrompts needs either tools or toolsExcept');
  if (prompts.toolsExcept !== undefined) return everyToolExcept(prompts.toolsExcept, prompts.offer, hostServers);
  if (prompts.offer !== undefined) throw new Error('permissionPrompts.offer belongs to toolsExcept; with tools, name the tool there');
  return namedTools(prompts.tools!);
}

const SIMPLE_MODE = 'CLAUDE_CODE_SIMPLE';

/** The settings a launch adds beside the forced ones. */
function launchSettings(options: ClaudeDriverOptions, guard?: PluginGuard | null): Record<string, unknown> {
  const attribution = claudeAttribution(options.attribution);
  // In the simple mode the CLI calls no hooks. Only a value in these settings holds against the person's settings, the
  // environment and a settings file that changes while the session runs (measured on 2.1.310 and 2.1.358).
  return { ...pluginLaunchSettings(guard), ...(attribution === undefined ? {} : { attribution }), ...(options.permissionPrompts === undefined ? {} : { env: { [SIMPLE_MODE]: '0' } }) };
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
  /**
   * The session was ended because of its plugins, and this turn with it. `noToolRan`: no tool call of the agent had
   * appeared in this turn when that happened. It is absent as soon as one had, whatever became of it, and on every turn
   * that ended for another reason. It says nothing about code a plugin ran by itself while it was loaded.
   */
  readonly pluginGuard?: PluginProblem & { readonly noToolRan?: true };
  /** The session ended before it was set up, and no prompt had been written. */
  readonly startFailure?: StartFailure;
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
   * other fields repeat the joined turn's outcome, because this prompt's content was handled by that turn. Only
   * `stopReason` can differ: each prompt that was open at a cancel() ends cancelled, and no other one.
   */
  readonly foldedInto?: string;
  /**
   * Set on the end of a turn the CLI started ON ITS OWN, with no prompt of ours behind it (G-313): for example when a
   * background task the agent started (`gh run watch`) finishes after the previous turn settled. Such an outcome names
   * no prompt, so `turnId` is absent; it carries the stop reason, failure and usage like any other. A host must not
   * answer a pending prompt of its own with it. It takes live output before the result, or a result the CLI marks as a
   * task notification that is not empty -- see ClaudeDriver's result handling.
   */
  readonly unsolicited?: true;
  /**
   * The driver-generated id of the self-started turn this outcome ends, set with `unsolicited`. A prompt of ours the
   * CLI only LISTS in that turn's result names it as `foldedInto`. A prompt the result names as its own ends as an
   * ordinary turn, and this turn is then not reported. It is never a prompt id.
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

/** A `result` the CLI marks as the end of a turn it started for a background task: `origin.kind` "task-notification". */
function isTaskNotificationResult(frame: unknown): frame is Record<string, unknown> {
  return isObject(frame) && frame.type === 'result' && isObject(frame.origin) && frame.origin.kind === 'task-notification';
}

export function cliSessionIdOf(frame: unknown): string | null {
  if (!isObject(frame) || frame.type !== 'system' || frame.subtype !== 'init') return null;
  return typeof frame.session_id === 'string' ? frame.session_id : null;
}

/** The process was stopped because its cancel receipt could not account for pending prompts. */
export class ClaudeCancelStateError extends Error {
  override readonly name = 'ClaudeCancelStateError';
  readonly code = 'claude_cancel_state_uncertain';
  /** Immutable facts at throw time. Before cleanup settles, treeVerified:false means unknown, not survived. */
  readonly stopVerdict: StopVerdict;
  constructor(verdict: StopVerdict = unknownStopVerdict()) {
    super('cancel state uncertain; driver stopped');
    this.stopVerdict = stopVerdictSnapshot(verdict);
  }
}

/** Whether a frame shows that the agent has made a tool call: the call itself, a question about it or a hook for it. */
function showsToolCall(frame: Record<string, unknown>): boolean {
  if (frame.type === 'control_request') return true;
  if (frame.type === 'system') return frame.hook_event === 'PreToolUse';
  const block = (value: unknown) => isObject(value) && (value.type === 'tool_use' || value.type === 'tool_result');
  if (frame.type === 'stream_event') return isObject(frame.event) && block(frame.event.content_block);
  return isObject(frame.message) && Array.isArray(frame.message.content) && frame.message.content.some(block);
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

/** One request to cancel: the turns that were open then, and its deadline. */
interface Interrupt {
  readonly id: string;
  readonly targets: ReadonlySet<string>;
  received: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** The two lists of a receipt, or null when it is an error or cannot be read. */
function receiptLists(response: Record<string, unknown>): { cancelled: Set<string>; queued: Set<string> } | null {
  const body = response.response;
  const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === 'string') && new Set(value).size === value.length;
  if (response.subtype !== 'success' || !isObject(body) || !ids(body.cancelled) || !ids(body.still_queued)) return null;
  return { cancelled: new Set(body.cancelled), queued: new Set(body.still_queued) };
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
  /** The frames of the chunk being read that are to be mapped. */
  readonly #accepted: ReturnType<NdjsonFramer['push']> = [];
  /** The status frames that came while an interrupt of ours stood. Noted as they come: they are mapped after the batch. */
  readonly #interruptedStatus = new WeakSet<object>();
  #child: ChildProcess | null = null;
  #io: ProviderIo | ChildProcess | null = null;
  #provider: ProviderProcess | null = null;
  #stopPromise: Promise<StopVerdict> | null = null;
  #stopVerdict: StopVerdict = stopVerdictSnapshot(unknownStopVerdict());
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
  readonly #turns = new Map<string, { outcome: TurnOutcome | null; started: boolean; lifecycleCancelled: boolean; deadline?: ReturnType<typeof setTimeout> }>();
  readonly #writtenTurns = new Set<string>();
  /**
   * The CLI is running a turn of its OWN (G-313): live output arrived after the last accepted result while no prompt
   * of ours was in flight. Only then may a result that names no prompt of ours end a turn; otherwise such a result --
   * a replay on resume, a stray -- is dropped, as before. Cleared by every accepted result. A result the CLI marks as
   * a task notification does not need it: see #taskNotification.
   */
  #unsolicitedLive = false;
  #spawnFailed = false;
  #interrupt: Interrupt | null = null;
  /** Interrupts that a later one has replaced. Each is kept until a receipt comes that can be read. */
  readonly #lateReceipts = new Map<string, Interrupt>();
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
  /** The private launch settings file; null when the launch needs none. */
  #settingsDirectory: string | null = null;
  #settingsPath: string | null = null;
  /** Which tools are asked about; null without `permissionPrompts`. */
  #scope: ApprovalScope | null = null;
  /** The open questions and approvals of this session (issue #1); null without `permissionPrompts`. */
  #approvals: ClaudeApprovals | null = null;
  #approvalVersion: string | null = null;
  #approvalInitVersion: string | null = null;
  /** The version is checked and the approval settings are confirmed by the CLI. */
  #approvalReady = false;
  /** A tool call has appeared since the last result. */
  #toolCallSeen = false;
  /** Which plugins may be loaded (see plugin-guard.ts); null before start() and without `permissionPrompts`. */
  #plugins: PluginGuard | null = null;
  /** The shellLines setting (see shell-lines.ts); null without `permissionPrompts`. */
  readonly #lines: ShellLinesSwitch | null = null;
  #approvalFailure: string | null = null;
  #pluginProblem: PluginProblem | null = null;
  #checkingPrompts = false;
  /** What the CLI listed at the start; 'other' only when the host chose to go on. */
  #policy: 'listed' | 'other' | null = null;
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
    const attribution = claudeAttribution(options.attribution);
    if (options.permissionPrompts?.nodePath !== undefined && !isAbsolute(options.permissionPrompts.nodePath)) {
      throw new Error('permissionPrompts.nodePath must be an absolute executable path');
    }
    let plugins: PluginPermissions = {};
    if (options.permissionPrompts !== undefined) {
      approvalWaitSeconds(options.permissionPrompts.timeoutSeconds);
      plugins = pluginPermissions(options.permissionPrompts.plugins);
      this.#lines = new ShellLinesSwitch(approvalShellLines(options.permissionPrompts.shellLines), {
        send: (to, timeoutMs) => this.#sendSettings(to, timeoutMs),
        settled: () => this.#approvals?.settled() ?? Promise.resolve(),
        release: () => this.#releaseHeld(),
        fail: (reason) => this.#refuseApprovals(reason),
      });
    }
    if (options.configDir !== undefined) {
      claudeConfigDir(options.configDir);
      if (options.credentials?.mode === 'apiKey') throw new Error('configDir cannot be combined with API-key credentials, which bring their own home');
    }
    this.#mcpServers = readMcpServers(options.mcpServers);
    if (options.permissionPrompts !== undefined) this.#scope = approvalScope(options.permissionPrompts, this.#mcpServers.map(server => server.name), options.allowEnv);
    this.#options = { ...options, ...(options.binaryArgs === undefined ? {} : { binaryArgs: Object.freeze([...options.binaryArgs]) }), allowedTools, disallowedTools, appendSystemPromptFile, pluginDirs, attribution, ...(settingSources === undefined ? {} : { settingSources }), ...(options.permissionPrompts === undefined ? {} : { permissionPrompts: { ...options.permissionPrompts, ...(options.permissionPrompts.tools === undefined ? { offer: [...options.permissionPrompts.offer ?? []] } : { tools: [...options.permissionPrompts.tools] }), plugins } as ClaudeDriverOptions['permissionPrompts'] }), mcpServers: this.#mcpServers, disabledMcpServers: readDisabledMcpServers(options.disabledMcpServers, this.#mcpServers) };
    if (options.processTree?.windowsStdio === 'local-pipes' && ((!restricted && this.#mcpServers.length > 0) || options.permissionPrompts !== undefined || this.#options.disabledMcpServers!.length > 0)) {
      throw new ProcessTreeError('LOCAL transport does not support generated Claude MCP configuration or permission hooks');
    }
    this.#mapper = new ClaudeToAcp(this.#options.cwd, {
      rateLimitsSupported: options.credentials?.mode !== 'apiKey',
      interrupted: frame => this.#interruptedStatus.has(frame as object),
    });
    this.#events = events;
  }

  /** Frames the mapper could not place. */
  get unmapped(): readonly unknown[] {
    return this.#mapper.unmapped;
  }

  /** The marketplaces of `permissionPrompts.plugins` that were left out at start(), and why. */
  get droppedMarketplaces(): readonly DroppedMarketplace[] {
    return this.#plugins?.dropped ?? [];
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
    this.#stopVerdict = stopVerdictSnapshot(unknownStopVerdict());
    // Build/hash verification is a startup prerequisite, before credentials/configuration or any CLI process.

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
    if (this.#options.permissionPrompts !== undefined) {
      const configDir = env.CLAUDE_CONFIG_DIR ?? join((process.platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir(), '.claude');
      if (this.#options.resumeSessionId !== undefined) refuseDevMods(configDir, this.#options.resumeSessionId);
      this.#plugins = pluginGuard(this.#options.pluginDirs ?? [], this.#options.permissionPrompts.plugins ?? {}, this.#options.cwd, configDir);
    }

    let child: ChildProcess;
    try {
      if (this.#mcpServers.length > 0 || this.#options.nativeTools === 'none') {
        this.#mcpConfigDirectory = privateMcpDirectory(this.#options.processTree);
        this.#mcpConfigPath = join(this.#mcpConfigDirectory, 'mcp.json');
        writeFileSync(this.#mcpConfigPath, JSON.stringify(claudeMcpConfig(this.#mcpServers)),
          { mode: 0o600, flag: 'wx' });
      }
      let settingsPath: string | undefined;
      if (this.#options.disabledMcpServers!.length > 0) {
        this.#settingsDirectory = privateMcpDirectory();
        settingsPath = join(this.#settingsDirectory, 'settings.json');
        // disableRemoteControl is merged in LAST (claudeLaunchSettings), so this file can never omit or override it.
        const settings = claudeLaunchSettings({ ...launchSettings(this.#options, this.#plugins), deniedMcpServers: this.#options.disabledMcpServers!.map((name) => ({ serverName: name })) });
        writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600, flag: 'wx' });
        this.#settingsPath = settingsPath;
      }
      const prompts = this.#options.permissionPrompts;
      if (prompts !== undefined) {
        this.#approvals = new ClaudeApprovals({
          tools: this.#scope!,
          ...(prompts.timeoutSeconds === undefined ? {} : { timeoutSeconds: prompts.timeoutSeconds }),
          send: (frame) => {
            const stdin = this.#io?.stdin;
            if (stdin === null || stdin === undefined || stdin.destroyed || stdin.writableEnded) return;
            stdin.write(encodeLine(frame));
          },
          ask: this.#events.onRequestPermission,
          strict: () => this.shellLines === 'block',
          // While a cancelled turn has not ended nobody is asked: a yes would come too late for it.
          ready: () => !this.#cancelling && this.#approvalReady && this.#approvalInitVersion !== null && this.#approvalFailure === null && !this.#approvalStopped,
          confirm: () => this.#policyListed(),
          notice: (message, mcpServer) => { try { this.#events.onProtocolError?.(message, { recoverable: true, mcpServer }); } catch { /* The host's reporter threw; the call is denied all the same. */ } },
          fault: (reason) => this.#refuseApprovals(reason),
        });
      }
      // Under a supervisor that owns the whole process tree, and never through a shell (see process-tree.ts).
      this.#provider = launchProvider(this.#options.binary ?? 'claude', [
        ...(this.#options.binaryArgs ?? []),
        ...claudeArgs(this.#options, this.#mcpConfigPath ?? undefined, settingsPath, this.#plugins ?? undefined, this.shellLines),
      ], {
        ...this.#options.processTree,
        cwd: this.#options.cwd,
        env,
      });
      child = this.#provider.child;
    } catch (cause) {
      this.#removeMcpConfig();
      this.#endApprovals();
      // Its message names no path, and says why the CLI could not be run.
      if (cause instanceof ProcessTreeError) throw cause;
      // A filesystem/spawn error can contain a sensitive path. Keep the report structural.
      throw new Error('failed to prepare Claude MCP configuration or spawn CLI');
    }
    this.#child = child;
    this.#lines?.launch();
    const io = this.#provider!.io ?? child;
    this.#io = io;
    io.stdin?.on('error', () => this.#inputFailed());

    io.stdout?.on('data', (chunk: Buffer) => this.#onStdout(chunk));
    io.stderr?.setEncoding('utf8');
    io.stderr?.on('data', (chunk: string) => this.#onStderr(chunk));

    child.on('error', (cause: Error) => {
      this.#removeMcpConfig();
      this.#endApprovals();
      // A spawn failure (ENOENT for a missing binary) arrives here and nowhere
      // else. Reported as a protocol error so a caller cannot mistake "the CLI
      // is not installed" for "the agent said nothing".
      const reason = `failed to spawn: ${cause.message}`;
      if (!neverStarted(cause)) { this.#events.onProtocolError?.(reason); return; }
      if (this.#initializing() && this.#approvalFailure === null) { this.#refuseApprovals(reason, undefined, SPAWN_FAILED); return; }
      this.#spawnFailed = true;
      this.#events.onProtocolError?.(reason, { recoverable: false, startFailure: SPAWN_FAILED });
    });

    this.#currentModelId = this.#options.model ?? null;
    const prompts = this.#options.permissionPrompts;
    this.#models = this.#control({
      subtype: 'initialize',
      ...(prompts === undefined ? {} : { hooks: approvalHooks(this.#scope!, prompts.timeoutSeconds) }),
    }).then(async (response) => {
      // The control_response's `response` is the envelope ({ subtype, request_id, response }); the models are inside.
      if (this.#options.nativeTools === 'none' && (this.#approvalFailure !== null || this.#approvalStopped)) throw new ModelListError('restricted Claude initialization has stopped');
      if (response.subtype !== 'success') throw new ModelListError('the Claude CLI refused the initialize request');
      if (this.#options.nativeTools === 'none' && (!isObject(response.response) || response.response.claude_code_version !== RESTRICTED_CLAUDE_VERSION)) {
        throw new UnsupportedVersion('Claude app MCP only requires measured CLI version 2.1.311', unsupportedVersion(RESTRICTED_CLAUDE_VERSION, response.response));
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
          const failure = unsupportedVersion(APPROVAL_CLAUDE_VERSION, response.response);
          this.#refuseApprovals(versionRefusal(response.response, failure, this.#approvalInitVersion), undefined, failure);
          throw new ModelListError('unsupported Claude permission-hook version');
        }
        this.#approvalVersion = version;
        // The settings go by request, because a launch file could not be taken back. No prompt goes out before the CLI
        // has confirmed them.
        if (!await this.#policyListed()) throw new ModelListError('the launch policy is not listed');
        await this.#lines!.start();
        this.#approvalReady = true;
        this.#releaseHeld();
      }
      if (this.#options.nativeTools === 'none' && this.#options.permissionPrompts === undefined) this.#releaseHeld();
      return availableModels;
    }).catch((cause: unknown) => {
      if (cause instanceof InitializeTimeout && (this.#options.nativeTools === 'none' || prompts !== undefined)) {
        this.#refuseApprovals('Claude did not answer initialize in time; no prompt was sent and the session was ended', undefined, startFailure('initialize_timeout'));
      }
      if (this.#options.nativeTools === 'none' && !this.#approvalStopped) this.#refuseApprovals('Claude app MCP only refused: initialize failed or reported an unsupported version', undefined, cause instanceof UnsupportedVersion ? cause.failure : startFailure('initialize_failed'));
      if (this.#options.permissionPrompts !== undefined) this.#refuseApprovals('Claude permission prompts refused: initialize failed', undefined, startFailure('initialize_failed'));
      throw cause;
    });
    // Nobody may ask for the models; a refusal or an early exit must not become an unhandled rejection.
    this.#models.catch(() => {});

    // Every open turn ends before onExit, and a listener that throws keeps neither the other turns nor onExit back.
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      const thrown: unknown[] = [];
      const step = (run: () => void) => { try { run(); } catch (cause) { thrown.push(cause); } };
      if (this.#options.nativeTools === 'none' && !this.#restrictedInitialized && !this.#approvalStopped) step(() => this.#refuseApprovals('Claude exited before restricted initialization completed', undefined, startFailure('initialize_failed')));
      if (this.#options.permissionPrompts !== undefined && !this.#approvalReady) step(() => this.#refuseApprovals('Claude exited before permission-hook initialization completed', undefined, startFailure('initialize_failed')));
      this.#approvalStopped = true;
      for (const waiter of this.#controlWaiters.values()) waiter.reject(new ModelListError('the Claude CLI exited before answering'));
      this.#controlWaiters.clear();
      step(() => this.#removeMcpConfig());
      step(() => this.#endApprovals());
      // Flush first: a frame can be complete without its trailing newline, and
      // the LAST frame of a turn is the `result` that carries the outcome.
      step(() => this.#emit(this.#noteFrames(this.#framer.end())));
      step(() => this.#endCompaction());
      this.#clearInterrupt();
      for (const [id, turn] of this.#turns) if (turn.outcome === null) this.#settleTurn(id, { stopReason: null, isError: true, raw: 'Claude exited before prompt completion', ...(this.#spawnFailed ? { startFailure: SPAWN_FAILED } : {}) });
      while (this.#pendingOutcomes.length > 0 && !this.#flushingOutcomes) step(() => this.#flushOutcomes());
      if (this.#stderrRedactor !== null) step(() => this.#releaseStderr(this.#stderrRedactor!.end()));
      step(() => this.#events.onExit?.(code, signal));
      if (thrown.length > 0) throw thrown[0];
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
    if (this.#pluginProblem !== null) throw new PluginGuardError(this.#pluginProblem.code, this.#approvalFailure!, this.#pluginProblem);
    if (this.#approvalFailure !== null) throw new Error(this.#approvalFailure);
    if (this.#options.nativeTools === 'none' && this.#approvalStopped) throw new Error('restricted Claude session has stopped');
    const initializing = this.#initializing();
    if (initializing && this.#approvalStopped) throw new Error('Claude permission-hook initialization has stopped');
    if (stdin === null || stdin === undefined || stdin.destroyed || stdin.writableEnded || this.#child?.exitCode !== null) {
      throw new Error('driver is not started, or its stdin has closed');
    }
    if (initializing || this.#lines?.wanted === 'block') {
      if (initializing && this.#options.nativeTools === 'none' && this.#heldPrompts.length >= 1) throw new Error('restricted Claude startup accepts only one pending prompt');
      this.#heldPrompts.push(line);
    }
    this.#turns.set(id, { outcome: null, started: false, lifecycleCancelled: false });
    this.#turnsInFlight += 1;
    if (!this.#heldPrompts.includes(line)) {
      try { this.#writePrompt(line); }
      catch (cause) { this.#turns.delete(id); this.#writtenTurns.delete(id); this.#turnsInFlight -= 1; throw cause; }
    } else if (!initializing) this.#releaseHeld();
    return id;
  }

  /** Send what waited for the initialization, for a change to 'block' or, with 'block', for the check before a prompt. */
  #releaseHeld(): void {
    if (this.#checkingPrompts || (!this.#approvalReady && this.#approvals !== null)) return;
    if (this.#over || this.#lines?.holding) return;
    if (this.#lines?.wanted === 'block' && this.#heldPrompts.length > 0) { void this.#checkHeld(); return; }
    for (const line of this.#heldPrompts.splice(0)) this.#writePrompt(line);
    if (this.#heldEndInput) this.#io?.stdin?.end();
  }

  /** A prompt goes out only after a check that was asked for once the prompt was there. */
  async #checkHeld(): Promise<void> {
    this.#checkingPrompts = true;
    const lines = [...this.#heldPrompts];
    const held = await this.#policyListed();
    this.#checkingPrompts = false;
    if (!held || this.#over) return;
    // A change of shellLines in the meantime has a check of its own.
    if (!this.#lines!.holding) for (const line of lines) {
      const at = this.#heldPrompts.indexOf(line);
      if (at >= 0) { this.#heldPrompts.splice(at, 1); this.#writePrompt(line); }
    }
    this.#releaseHeld();
  }

  /** Whether shell lines in skills and command files may run now. Only meaningful with `permissionPrompts`. */
  get shellLines(): ShellLines {
    return this.#lines?.setting ?? 'block';
  }

  /**
   * Change `permissionPrompts.shellLines` on the running session. Resolves only after the CLI confirmed it. For tool
   * calls the change holds from the next call on, for a typed `/name` from the next prompt on. Settles within 30
   * seconds; a failure is a {@link ShellLinesError}. When several changes are asked for, the last one counts and the
   * others are rejected. Before {@link start} it changes the launch setting.
   *
   * To 'block': new calls are strict at once and prompts wait for the confirmation. If the CLI refuses, the session
   * ends. To 'run': the change waits for every open call, whatever the setting was when it came in, because its second check
   * needs the ask rules. That can be an open question or a call approved under 'run' that still runs. After 10 seconds it
   * fails with `shell_lines_question_open` in both cases; the session stays in 'block', and the host asks again once the
   * call is over. If the CLI refuses, the session stays in 'block' as well. Either way, no answer of the CLI in time ends
   * the session, because it is then not known which setting holds. In a session that goes on without the launch
   * policy (`plugins.continueWithoutPolicy`) every change is refused with `shell_lines_unavailable`, and so is a change to
   * 'run' in a session launched with 'block'.
   */
  setShellLines(shellLines: ShellLines): Promise<void> {
    if (shellLines !== 'run' && shellLines !== 'block') return Promise.reject(new Error("shellLines must be 'run' or 'block'"));
    if (this.#lines === null) return Promise.reject(new ShellLinesError('shell_lines_unavailable', 'shellLines needs permissionPrompts'));
    return this.#lines.request(shellLines);
  }

  /** Send the approval settings and wait for the CLI's confirmation. */
  async #sendSettings(shellLines: ShellLines, timeoutMs: number): Promise<void> {
    const response = await this.#control(approvalSettingsRequest(this.#scope!, shellLines), timeoutMs);
    if (response.subtype !== 'success') throw new ShellLinesError('shell_lines_refused', 'the Claude CLI refused the approval settings');
    if (shellLines === 'block' && !await this.#shellLinesHeld()) throw new ShellLinesError('shell_lines_unavailable', 'shell lines cannot be blocked in this session');
  }

  /**
   * Whether the two settings behind 'block' are the effective ones; a managed setting can outrank them. If they are not,
   * or the CLI does not say, the session ends. Of the answer only two yes/no values are kept, see {@link settingsTaken}.
   */
  async #shellLinesHeld(): Promise<boolean> {
    let held = false;
    try {
      const { subtype, response } = await this.#control({ subtype: 'get_settings' }, POLICY_ANSWER_MS);
      held = subtype === 'success' && isObject(response) && response.blocked === true && response.asks === true;
    } catch { /* no answer shows nothing */ }
    if (!held && !this.#over) this.#refuseApprovals('Claude does not confirm that shell lines of skills are blocked; the session was ended', { code: 'skill_shell_not_blocked' });
    return held && !this.#over;
  }

  /**
   * Whether the CLI lists the launch policy's rule: at the start, at every system/init and before each yes is passed on.
   * If it does not, the session ends, unless the host chose `continueWithoutPolicy` and it was so from the start. The CLI
   * announces no change of its policies, so one that comes in between is seen at the next of these points.
   */
  async #policyListed(): Promise<boolean> {
    let state: ReturnType<typeof policyState> = 'unusable';
    try {
      const response = await this.#control({ subtype: 'list_permission_rules' }, POLICY_ANSWER_MS);
      if (response.subtype === 'success') state = policyState(response.response, this.#plugins!);
    } catch { /* no answer shows nothing */ }
    // The answer about the settings has to fit what is expected of them: not in the middle of a change.
    await this.#lines!.steady();
    if (this.#over) return false;
    if (this.#policy !== null) {
      if (state === 'listed' || (state === 'other' && this.#policy === 'other')) return this.shellLines !== 'block' || await this.#shellLinesHeld();
      this.#refuseApprovals('Claude does not list the launch policy any more; the session was ended', { code: 'plugin_guard_not_effective', reason: 'policy_displaced' });
      return false;
    }
    if (state === 'listed') { this.#policy = state; return true; }
    const problem: PluginProblem = { code: 'plugin_guard_not_effective', reason: 'our_policy_not_in_force', unprotected: ['marketplace_list', 'dev_mods_block',
      ...(this.#lines!.wanted === 'run' ? ['skill_shell_block' as const] : [])] };
    if (state === 'unusable' || !this.#plugins!.continueWithoutPolicy) {
      this.#refuseApprovals('Claude does not list the launch policy; the session was ended', problem);
      return false;
    }
    this.#policy = state;
    this.#lines!.freeze();
    this.#events.onProtocolError?.('Claude does not list the launch policy; the session goes on without it, as the host chose', { recoverable: true, pluginGuard: problem });
    // The host may have ended the session from that report.
    return !this.#over;
  }

  /** The session has ended or is being ended: a check that gets no answer then says nothing. */
  get #over(): boolean { return this.#approvalFailure !== null || this.#approvalStopped || this.#stopPromise !== null; }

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
   * Resolves once written, with outcomes delivered in submission order after output updates. Repeated cancel is a no-op
   * unless a prompt was written since: then it sends a request of its own, for every turn that is open, also while the
   * turns or the receipt of the one before are outstanding. MEASURED on 2026-12-24 with Claude Code 2.1.310 and 2.1.354:
   * the CLI answers both requests in order, the second receipt names the prompt written between them if it was still
   * queued, and a prompt written after the second request runs. A missing/inconsistent receipt settles its remaining
   * targets with a distinct fixed marker (30s control deadline) and stops the process. onProtocolError reports the fixed
   * reason 'cancel state uncertain; driver stopped'; future prompt() calls throw ClaudeCancelStateError with that reason.
   * The host must start a new driver. Valid receipts keep the CLI alive; idle cancel sends nothing.
   */
  cancel(): Promise<void> {
    // An open question ends with its turn: a later yes finds nothing.
    this.#approvals?.drop();
    if (this.#heldPrompts.length > 0) {
      const held = this.#heldPrompts.splice(0);
      for (const line of held) this.#settleTurn((JSON.parse(line) as { uuid: string }).uuid, { stopReason: 'cancelled', isError: false, raw: 'cancelled before permission-hook initialization' });
      this.#flushOutcomes();
      // Prompts can also wait while a turn runs; that turn is still to be interrupted.
      if (this.#writtenTurns.size === 0) return Promise.resolve();
    }
    const stdin = this.#io?.stdin;
    if (this.#turnsInFlight === 0 || stdin === null || stdin === undefined || stdin.destroyed) {
      return Promise.resolve();
    }
    const last = this.#interrupt;
    if (last !== null) {
      if ([...this.#writtenTurns].every(id => last.targets.has(id))) return Promise.resolve();
      // The new interrupt is for every turn that is open, so the receipt of the last one is not awaited any more,
      // deliberately: if it never comes, the new one still has a receipt and a deadline of its own. See #lateReceipt.
      if (!last.received) this.#lateReceipts.set(last.id, last);
      this.#clearInterrupt();
    }
    this.#controlSequence += 1;
    const id = `prism-acp-interrupt-${this.#controlSequence}`;
    const targets = new Set(this.#writtenTurns);
    const timer = setTimeout(() => { if (this.#interrupt?.id === id) { this.#cancelMismatch(); this.#flushOutcomes(); } }, 30_000);
    timer.unref();
    this.#interrupt = { id, targets, received: false, timer };
    this.#mapper.interruptCompaction();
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

  /** A turn of the interrupt under way has not ended yet. */
  get #cancelling(): boolean {
    return this.#interrupt !== null && [...this.#interrupt.targets].some(id => this.#writtenTurns.has(id));
  }

  #clearInterrupt(): void {
    if (this.#interrupt !== null) clearTimeout(this.#interrupt.timer);
    this.#interrupt = null;
  }

  /**
   * How a prompt of ours ends with this outcome of the turn it was in. A prompt that was open when the host cancelled
   * ends cancelled, also when the turn finished before the interrupt reached it: the CLI can send the refusal of an open
   * question to the model and end the turn first. `raw` keeps the CLI's own reason. An error stays an error. Asked for
   * each prompt by itself: a prompt written after the cancel can be folded into the cancelled turn.
   */
  #endOf(id: string, outcome: TurnOutcome): TurnOutcome {
    return outcome.isError || this.#interrupt?.targets.has(id) !== true ? outcome : { ...outcome, stopReason: 'cancelled' };
  }

  #settleTurn(id: string, outcome: TurnOutcome): void {
    const turn = this.#turns.get(id);
    if (turn === undefined || turn.outcome !== null) return;
    turn.outcome = { ...outcome, turnId: id };
    clearTimeout(turn.deadline);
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

  /**
   * No frame can end an open compaction any more: the session ended, or its frames are not read further. A host that
   * throws on this update keeps back neither the end of a turn nor the exit, and it does not throw into the process events.
   */
  #endCompaction(): void {
    try { for (const update of this.#mapper.endCompaction()) this.#events.onUpdate?.(update); }
    catch { try { this.#events.onProtocolError?.('the host threw on the end of a compaction', { recoverable: true }); } catch { /* Nothing left to report it to. */ } }
  }

  #flushOutcomes(): void {
    if (this.#flushingOutcomes) return;
    this.#flushingOutcomes = true;
    try {
      try {
        // A refusal can come in the middle of a chunk. What came before it is reported first, so that a compaction ends by
        // its own frames, and before its turn.
        if (this.#approvalFailure !== null) this.#deliver();
      } finally {
        if (this.#cancelFailure || this.#approvalFailure !== null) this.#endCompaction();
        while (this.#pendingOutcomes.length > 0) {
          const outcome = this.#pendingOutcomes.shift()!;
          this.#events.onTurnEnd?.(outcome);
        }
      }
    }
    finally { this.#flushingOutcomes = false; }
  }

  /**
   * The turn that ran when a cancel came was the CLI's own, and its result does not account for this prompt. Its own
   * result may still be on its way; if none comes in time, it was folded without a word and would stay open for ever.
   * Set once for each prompt, so no later turn and no further cancel puts it off. #settleTurn clears it.
   */
  #expectResult(id: string): void {
    const turn = this.#turns.get(id);
    if (turn === undefined || turn.outcome !== null || turn.deadline !== undefined) return;
    turn.deadline = setTimeout(() => {
      // After stop() or kill() the exit of the CLI ends the prompt.
      if (turn.outcome === null && !this.#approvalStopped) { this.#cancelMismatch(); this.#flushOutcomes(); }
    }, 30_000);
    turn.deadline.unref();
  }

  #cancelMismatch(): void {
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
    const lists = receiptLists(response);
    if (lists === null) { this.#cancelMismatch(); return; }
    const { cancelled, queued } = lists;
    const all = [...cancelled, ...queued];
    // The one active prompt gets a result. Every other pre-interrupt prompt must be named by the receipt.
    const remaining = [...interrupt.targets].filter(id => this.#writtenTurns.has(id) && !cancelled.has(id) && !queued.has(id));
    const unaccountedLifecycle = remaining.some(id => { const turn = this.#turns.get(id)!; return turn.lifecycleCancelled && !turn.started; });
    const queuedBeforeCancel = [...queued].some(id => interrupt.targets.has(id));
    // More than one unnamed prompt is accepted only when every one of them has STARTED: the active turn plus prompts
    // folded into it (G-266; measured on 2.1.325, the receipt names neither). The interrupted turn's result must then
    // list them all, or the result handler fails closed.
    const unaccounted = remaining.length > 1 && remaining.some(id => !this.#turns.get(id)!.started);
    // The CLI answers in order: an earlier receipt that is still missing is lost. It alone would have named a prompt that
    // its interrupt dropped, so an unnamed target of it counts as running only when the CLI said it started. MEASURED on
    // 2026-12-24: 2.1.295, 2.1.310, 2.1.311 and 2.1.354 say so for every prompt that runs; 2.1.203 does not, and sends no
    // receipt that can be read either. Receipts in another order were never seen; that they can end here is on purpose.
    const maybeDropped = remaining.some(id => !this.#turns.get(id)!.started && [...this.#lateReceipts.values()].some(late => late.targets.has(id)));
    if (maybeDropped || all.some(id => !this.#writtenTurns.has(id)) || [...cancelled].some(id => queued.has(id)) || queuedBeforeCancel || unaccounted || unaccountedLifecycle || this.#turnsInFlight !== [...this.#turns.values()].filter(turn => turn.outcome === null).length) { this.#cancelMismatch(); return; }
    interrupt.received = true;
    clearTimeout(interrupt.timer);
    for (const id of cancelled) {
      // lifecycleCancelled, when observed, corroborates this UUID; it never settles a prompt independently.
      this.#settleTurn(id, { stopReason: 'cancelled', isError: false, raw: 'dropped by cancel' });
    }
    if (![...interrupt.targets].some(id => this.#writtenTurns.has(id))) this.#clearInterrupt();
  }

  /**
   * The receipt of an interrupt that a later one has replaced; normally it comes before that of the later one. Nothing is
   * awaited from it, but it is the only one that names the prompts it dropped. That a prompt was written after it changes
   * nothing. Only when it NAMES such a prompt, or calls any open one still queued, is the state uncertain: that prompt may
   * have been dropped, and then no result would ever come for it. A receipt that cannot be read
   * counts as one that never came: see #interruptReceipt.
   */
  #lateReceipt(response: Record<string, unknown>, interrupt: Interrupt): void {
    const lists = receiptLists(response);
    if (lists === null) return;
    // Only a missing receipt leaves a doubt. Kept after this one as well, its targets would end healthy double cancels where
    // the CLI does not say what has started.
    this.#lateReceipts.delete(interrupt.id);
    const dropped = [...lists.cancelled].filter(id => this.#writtenTurns.has(id));
    if ([...lists.queued].some(id => this.#writtenTurns.has(id)) || dropped.some(id => !interrupt.targets.has(id))) { this.#cancelMismatch(); return; }
    for (const id of dropped) this.#settleTurn(id, { stopReason: 'cancelled', isError: false, raw: 'dropped by cancel' });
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
    const id = `${request.subtype === 'get_settings' ? SETTINGS_ID : 'prism-acp-control-'}${this.#controlSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#controlWaiters.delete(id);
        const message = `the Claude CLI did not answer ${String(request.subtype)} within ${timeoutMs} ms`;
        reject(request.subtype === 'initialize' ? new InitializeTimeout(message) : new ModelListError(message));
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
    if (((this.#options.permissionPrompts !== undefined && !this.#approvalReady) || this.#lines?.holding || this.#heldPrompts.length > 0 || (this.#options.nativeTools === 'none' && !this.#restrictedInitialized)) && !this.#approvalStopped) {
      this.#heldEndInput = true;
      return;
    }
    this.#io?.stdin?.end();
  }

  /** End the CLI and every process it started, now. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.#clearInterrupt();
    this.#endQuestions();
    this.#approvalStopped = true;
    this.#heldPrompts = [];
    this.#provider?.kill(signal);
  }

  /**
   * End the CLI and its whole process tree, and say whether anything of it is left: close stdin, give the CLI
   * `graceMs` (default 5000) to exit on its own, terminate the tree, and resolve once the tree is empty (or the wait
   * gave up, see the verdict). Commands of the agent keep running during `graceMs`; with 0 the tree ends at once. A
   * cancelled turn is not a stop: what it left in the background runs until the session is stopped.
   */
  stop(options?: StopOptions): Promise<StopVerdict> {
    if (this.#stopPromise !== null) return this.#stopPromise;
    this.#clearInterrupt();
    this.#endQuestions();
    this.#approvalStopped = true;
    this.#heldPrompts = [];
    const provider = this.#provider;
    const stopping = provider === null
      ? Promise.resolve(nothingStartedVerdict())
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

  /** Prompts are still held: the session is not set up. */
  #initializing(): boolean {
    return (this.#options.permissionPrompts !== undefined && !this.#approvalReady) || (this.#options.nativeTools === 'none' && !this.#restrictedInitialized);
  }

  #refuseApprovals(reason: string, pluginGuard?: PluginProblem, startFailure?: StartFailure): void {
    if (this.#approvalFailure !== null) return;
    this.#approvalFailure = reason;
    this.#pluginProblem = pluginGuard ?? null;
    this.#approvalStopped = true;
    this.#heldPrompts = [];
    this.#clearInterrupt();
    this.#endQuestions();
    // A later approval failure must not discard already settled queued cancellations waiting behind the active turn.
    for (const [id, turn] of this.#turns) if (turn.outcome === null) this.#settleTurn(id, { stopReason: 'refusal', isError: true, raw: reason, ...(pluginGuard === undefined ? {} : { pluginGuard: { ...pluginGuard, ...(this.#toolCallSeen ? {} : { noToolRan: true as const }) } }), ...(startFailure === undefined ? {} : { startFailure }) });
    try { this.#events.onProtocolError?.(reason, ...(pluginGuard === undefined && startFailure === undefined ? [] : [{ recoverable: false, ...(pluginGuard === undefined ? {} : { pluginGuard }), ...(startFailure === undefined ? {} : { startFailure }) }])); }
    finally { void this.#provider?.stop({ graceMs: 0 }); }
    this.#flushOutcomes();
  }

  /** Nothing is approved any further, and a pending change of shellLines is refused. */
  #endQuestions(): void {
    this.#approvals?.close();
    this.#lines?.end();
  }

  /** The CLI does not read its input any more: it died or closed the stream. The session ends as after an exit. */
  #inputFailed(): void {
    this.#endQuestions();
    if (this.#approvalStopped || this.#stopPromise !== null) return;
    this.#approvalStopped = true;
    try { this.#events.onProtocolError?.('the Claude CLI closed its input; the session ends', { recoverable: false }); }
    finally { void this.#provider?.stop({ graceMs: 0 }); }
  }

  /** No question stays open, and the private launch settings file goes away. */
  #endApprovals(): void {
    this.#endQuestions();
    const file = this.#settingsPath;
    const directory = this.#settingsDirectory;
    this.#settingsPath = null;
    this.#settingsDirectory = null;
    for (const [path, remove] of [[file, unlinkSync], [directory, rmdirSync]] as const) {
      if (path === null) continue;
      try { remove(path); }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') this.#events.onProtocolError?.('failed to remove the temporary Claude launch settings', { recoverable: true });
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
    return this.#approvals === null ? frames : frames.map(settingsTaken);
  }

  #emit(frames: ReturnType<NdjsonFramer['push']>): void {
    const acceptedFrames = this.#accepted;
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
      // It could have been a broken answer about the effective settings, so nothing is said about it.
      if (frame.value === MALFORMED) continue;

      if (this.#options.permissionPrompts !== undefined && isObject(frame.value) && frame.value.type === 'system' && frame.value.subtype === 'init') {
        const version = approvalCliVersion(frame.value.claude_code_version);
        if (version === null || (this.#approvalVersion !== null && version !== this.#approvalVersion)) {
          this.#refuseApprovals('Claude system/init omitted or changed the validated permission-hook version');
          continue;
        }
        const problem = pluginProblem(frame.value, this.#plugins!);
        if (problem !== null) {
          this.#refuseApprovals(problem.message, (({ message: _message, ...rest }) => rest)(problem));
          continue;
        }
        this.#approvalInitVersion = version;
        if (this.#policy !== null) void this.#policyListed();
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
      // Dropped before anything reads it as the end of a turn: the turn that is open goes on, with its tool calls and
      // its failure. #noteFrames has counted the frame already.
      const notification = this.#taskNotification(frame.value);
      if (notification === 'empty') continue;
      if (this.#approvals !== null && isObject(frame.value)) {
        if (frame.value.type === 'result') this.#toolCallSeen = false;
        else if (showsToolCall(frame.value)) this.#toolCallSeen = true;
      }
      // Questions about calls, and the start and end of other hooks, are this driver's business only.
      if (this.#approvals !== null && isObject(frame.value) && this.#approvals.handle(frame.value)) continue;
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
        else if (response !== undefined && id !== undefined && this.#lateReceipts.has(id)) this.#lateReceipt(response, this.#lateReceipts.get(id)!);
        if (id === undefined) this.#events.onProtocolError?.('Claude sent a control response without a usable id; it was ignored', { recoverable: true });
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
        // A result marked as a task notification ends a written prompt only by naming it (G-963).
        if (notification === 'turn') id = undefined;
        else if (typeof nativeId === 'string') id = this.#writtenTurns.has(nativeId) ? nativeId : undefined;
        else if (!this.#unsolicitedLive) id = this.#writtenTurns.values().next().value;
        if (id === undefined || !this.#writtenTurns.has(id)) {
          // No live self-started turn: a replay on resume or a stray result, dropped as before. Never a turn end.
          if (!this.#unsolicitedLive && notification !== 'turn') continue;
          id = undefined;
          unsolicited = true;
        }
        this.#unsolicitedLive = false;
      }
      acceptedFrames.push(frame);
      this.#failures.observe(frame.value);
      if (isObject(frame.value) && frame.value.subtype === 'status' && this.#cancelling) this.#interruptedStatus.add(frame.value);
      if (outcome !== null && unsolicited) this.#endUnsolicited(frame.value, outcome);
      if (outcome !== null && id !== undefined) {
        const interrupted = this.#interrupt?.targets.has(id) ? interruptedOutcomeOf(frame.value) : null;
        // Taken for every turn, so a reason never leaks into the next one; attached only to a turn that failed.
        const failure = this.#failures.take();
        const settled = interrupted ?? outcome;
        const final = settled.isError && failure !== undefined ? { ...settled, failure } : settled;
        const covered = coveredPromptsOf(frame.value, id);
        const wasInterruptTarget = this.#interrupt?.targets.has(id) === true;
        this.#settleTurn(id, this.#endOf(id, final));
        // G-266, measured on Claude Code 2.1.325 (scripts/probe-claude-fold.mjs): a prompt written while a turn runs
        // can be FOLDED into that turn. It then gets no result of its own; the joined turn's result lists it in
        // user_message_uuids. Only our own unsettled prompts are settled from the list; a foreign id consumes nothing.
        for (const other of covered ?? []) {
          if (other !== id && this.#writtenTurns.has(other)) this.#settleTurn(other, { ...this.#endOf(other, final), foldedInto: id });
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

    if (this.#options.nativeTools === 'none' && this.#approvalFailure !== null) { this.#accepted.length = 0; return; }
    this.#deliver();

    // Fired AFTER the updates, so a caller resolving a turn on this signal has
    // already received everything the turn produced -- including the
    // usage_update that the same `result` frame generates. Firing first would
    // resolve session/prompt before its own usage arrived.
    this.#flushOutcomes();
  }

  /** Map the frames accepted so far, and tell the host. A restricted session that was refused reports nothing more. */
  #deliver(): void {
    const accepted = this.#accepted.splice(0);
    if (this.#options.nativeTools === 'none' && this.#approvalFailure !== null) return;
    const { updates, problems } = updatesFromFrames(accepted, this.#mapper);
    // A frame that could not be read is ONE lost frame; the stream after it is mapped as normal.
    for (const problem of problems) this.#events.onProtocolError?.(problem, { recoverable: true });
    for (const update of updates) this.#events.onUpdate?.(this.#approvals === null ? update : this.#markTooLong(update));
  }

  #markTooLong(update: AcpUpdate): AcpUpdate {
    const value = update as unknown as Record<string, unknown>;
    if (value.sessionUpdate !== 'tool_call_update' || value.status !== 'failed' || typeof value.toolCallId !== 'string') return update;
    const tooLong = this.#approvals?.takeTooLong(value.toolCallId);
    if (tooLong === undefined) return update;
    return { ...value, _meta: { ...(isObject(value._meta) ? value._meta : {}), [META_INPUT_TOO_LONG]: tooLong } } as unknown as AcpUpdate;
  }

  /**
   * What a `result` marked as a task notification is, when it is not the result of a written prompt of ours (G-963).
   * Null for every other frame, also when it names such a prompt as its own.
   *
   * MEASURED with Claude Code 2.1.358: after a resume with cut background work the CLI sends one or two of them with
   * `num_turns: 0`, each behind a system/init of its own, whether or not a prompt was written; a background task that
   * finishes later gives one with `num_turns: 1`.
   *
   * MEASURED on Linux with 2.1.310 and 2.1.358, a prompt written while a background turn runs. When that turn makes
   * another request to the model, it takes the prompt in: ONE result, marked, that names the prompt as its own, and the
   * prompt ends as an ordinary turn. When it does not, TWO results: a marked one that names no prompt, then the
   * prompt's own without an `origin`, less than a second later. `queued_turn_count` is 0 in all of them, also while the
   * prompt still waits, so it is not used. NOT measured: Windows, the versions between, several prompts at once, a
   * background turn that failed or was cancelled.
   *
   * 'empty': a success, no turn ran and no output of one came before it, so there is nothing to report. 'turn':
   * everything else, also a frame that reports an error, whose list names a prompt of ours, or whose list cannot be
   * trusted.
   */
  #taskNotification(frame: unknown): 'empty' | 'turn' | null {
    if (!isTaskNotificationResult(frame)) return null;
    const own = typeof frame.user_message_uuid === 'string' ? frame.user_message_uuid : undefined;
    if (own !== undefined && this.#writtenTurns.has(own)) return null;
    if (frame.num_turns !== 0 || frame.is_error === true || frame.subtype !== 'success' || this.#unsolicitedLive) return 'turn';
    const covered = coveredPromptsOf(frame, own);
    return covered === null || covered.some(id => this.#writtenTurns.has(id)) ? 'turn' : 'empty';
  }

  /**
   * End a turn the CLI started itself (G-313). Its outcome names no prompt (`unsolicited`, no `turnId`) and is
   * delivered ahead of any prompt it settles, as a joined turn is in a fold. A result that names a prompt of ours as its
   * own never comes here: that is how the CLI normally ends a turn that took a prompt in (see #taskNotification). A
   * prompt that is only listed in its `user_message_uuids` settles with `foldedInto` this turn's generated id, under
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
    for (const other of folded) this.#settleTurn(other, { ...this.#endOf(other, final), foldedInto: turn });
    if (wasInterruptTarget && this.#interrupt?.received === true && [...this.#interrupt.targets].some(target => this.#writtenTurns.has(target))) {
      this.#cancelMismatch();
    }
    // Aborted, or ended after the receipt: this turn was the one the interrupt met, so a target still open was not.
    if (interrupt !== null && (interrupted !== null || interrupt.received)) {
      for (const target of interrupt.targets) if (this.#writtenTurns.has(target)) this.#expectResult(target);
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
