import type { ProcessTree, ProcessTreeOptions, StopOptions, StopVerdict } from '../process-tree.js';
import { nothingStartedVerdict, observeStopVerdict, stopVerdictSnapshot, unknownStopVerdict } from '../stop-verdict.js';
import { codexModelsOf, type AvailableModel, type SessionModelState } from '../models.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnv } from '../env.js';
import { apiKeyEnvironment, apiKeyHome, type ProviderCredentials } from '../credentials.js';
import { codexRateLimitReading, unreadableRateLimitReading, unsupportedRateLimitReading } from '../rate-limit-reading.js';
import { preparePrompt, type PreparedBlock, type PromptContent } from '../prompt.js';
import { codexFailureOf } from '../turn-failure.js';
import { cleanProviderText, isSecretName, redactProviderText } from '../provider-text.js';
import { REDACTED } from '../redact.js';
import { codexMcpConfig, codexMcpSessionConfig, codexMcpShellPolicy, codexMcpDisabledConfig, readDisabledMcpServers, readMcpServers, type McpServer, type McpToolApproval } from '../mcp.js';
import { isValidCliSessionId } from '../session-id.js';
import { stripAnsiControlSequences } from '../text.js';
import { assertRestrictedCli, assertRestrictedConfig, assertRestrictedModel, CODEX_NATIVE_TOOLS_NONE, CodexNativeToolsRefused, RESTRICTED_STARTUP_ARGS, restrictedToolConfig } from './native-tools.js';
import { JsonRpcPeer, RpcError, rpcCodeWasGiven, RpcTimeoutError } from '../jsonrpc.js';
import { SteerInputError, SteerLedger, SteerUnsupported, safeNativeId, steeringCliVersion, steeringVersionSupported, validSteerId, type SteerAcceptance, type SteerOptions, type SteerState, type SteerUpdate, type SteeringState } from '../steer.js';
import { readCodexConfig, mergeCodexConfig, type CodexConfig } from './config.js';
import {
  META_CLI_SESSION_ID,
  META_STEER,
  META_ACTIVE_TURN,
  META_MODEL,
  META_COMMAND_SOURCE,
  META_COMMAND_CATALOG,
  META_PROVIDER_NOTICE,
  META_NATIVE_METHOD,
  META_NATIVE_ITEM,
  META_NATIVE_ITEM_TYPE,
  META_FILE_EDITS,
  assertModel,
  META_EXEC_POLICY_AMENDMENT,
  META_MCP_SERVERS,
  META_RATE_LIMIT,
  META_RATE_LIMIT_READING,
  META_REPLAY,
  META_REPLAY_SUMMARY,
  META_UNMAPPED_FRAME,
  META_USAGE,
  withMeta,
  projectBudgetedToolMeta,
  type ProviderNotice,
} from '../meta.js';
import { PLAN_ENTRY_PRIORITY, planTitle } from '../plan.js';
import { codexListedReport, codexStartupReport, type McpServerReport } from '../mcp-status.js';
import { LivenessGate, pingTimeoutMs, type PingOptions } from '../liveness.js';
import { assertNoRemoteControlArgs, encodeCodexFrame } from '../remote-control.js';
import { codexFileEdits, FileEditRefused, type FileEdit } from '../edits.js';
import { codexCommand, CommandUnsupported, type CodexCommand } from './commands.js';
import type {
  AgentDriver,
  DriverEvents,
  DriverCapabilities,
  PermissionOutcome,
  PermissionRequest,
} from '../acp/agent.js';
import type { AcpUpdate } from '../claude/to-acp.js';
import type { TurnOutcome } from '../claude/driver.js';
import {
  codexRateLimitNotice,
  readCodexRateLimit,
} from './rate-limit.js';
import {
  StdioCodexTransport,
  type CodexTransport,
  type CodexTransportHandlers,
  type CodexTransportOptions,
} from './transport.js';

export interface CodexDriverOptions {
  readonly cwd: string;
  /** Trusted process transport configuration; AppContainer provisioning remains the embedder's responsibility. */
  readonly processTree?: ProcessTreeOptions;
  /** Trusted configuration; must not be built from untrusted input. */
  readonly binary?: string;
  /**
   * Arguments placed before the provider's own, for a binary that is an interpreter: `{ binary: process.execPath,
   * binaryArgs: ['/abs/stub.mjs'] }`. The way to run a script provider on Windows, where a `.cmd` that is not an npm
   * shim is refused (it would need cmd.exe, which interprets its arguments).
   */
  readonly binaryArgs?: readonly string[];
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  readonly allowEnv?: readonly string[];
  readonly resumeSessionId?: string;
  /** Project saved history into ACP on resume (default true). False keeps native context and skips history-list RPCs. */
  readonly replayHistory?: boolean;
  readonly mcpServers?: readonly McpServer[];
  /** Disable inherited user/project mcp_servers entries by name for this run; other entries stay available. */
  readonly disabledMcpServers?: readonly string[];
  /** Per-thread JSON configuration for start/resume. Driver-owned settings are refused; copied and frozen at construction. */
  readonly config?: CodexConfig;
  readonly turnInactivityTimeoutMs?: number;
  /**
   * The model to run (`model` on `thread/start` / `thread/resume`). Omitted means Codex's own default. The model in use --
   * which the app-server returns on both, and announces again on `model/rerouted` -- is reported as
   * `_meta[particle.academy/model]`.
   */
  readonly model?: string;
  /**
   * Opt-in measured restriction: 'none' disables native execution, web/image/browser, agent, goal and human-input
   * tools. Supported only on CODEX_NATIVE_TOOLS_NONE's explicit CLI/model matrix; omitted/other models and
   * unmeasured CLI versions refuse. Three read-only MCP resource brokers remain, scoped to the session's servers.
   * Only explicitly supplied mcpServers survive; inherited servers are disabled by ID. Fresh sessions only:
   * resumeSessionId refuses because a saved thread can restore native tools. This is not an OS sandbox.
   * Reroutes close on native notification; preceding output/tool activity and unannounced backend model changes
   * cannot be prevented or independently detected by this driver.
   */
  readonly nativeTools?: 'default' | 'none';
  /**
   * Codex approval policy on thread/start and thread/resume. New threads default to `on-request`; on resume,
   * omitted leaves Codex's setting unchanged. Trusted configuration; never derive it from model or tool output.
   * `never` with sandbox `danger-full-access` turns off Codex's approval prompts AND its sandbox:
   * commands run with the user's full permissions and nobody is asked.
   */
  readonly approvalPolicy?: 'untrusted' | 'on-request' | 'never';
  /**
   * Codex sandbox on thread/start and thread/resume. Omitted uses Codex's own default or resumed setting.
   * Trusted configuration; never derive it from model or tool output. `danger-full-access` with approvalPolicy
   * `never` turns off Codex's approval prompts AND its sandbox: commands run with the user's full permissions
   * and nobody is asked.
   */
  readonly sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /**
   * Codex's MCP tool approval per server, by the server's name in `mcpServers`
   * (`mcp_servers.<id>.default_tools_approval_mode`). `approve` lets a server the caller trusts -- its own -- run
   * its tools without Codex asking. Absent: Codex's own default for every server.
   */
  readonly mcpToolApproval?: Readonly<Record<string, McpToolApproval>>;
  /**
   * How the app-server authenticates: the person's ChatGPT login (the default), or an API key the app supplies, under
   * an app- or tenant-owned CODEX_HOME so the person's own login is never replaced. See credentials.ts. App or tenant
   * configuration; never built from what an ACP client sends.
   */
  readonly credentials?: ProviderCredentials;
}

export type CodexTransportFactory = (
  options: CodexTransportOptions,
  handlers: CodexTransportHandlers,
) => CodexTransport;

interface Choice {
  readonly option: Record<string, unknown>;
  readonly decision: unknown;
}

interface PendingApproval {
  readonly cancel: () => void;
  /** Codex cleared the request: settle locally without sending a second answer. */
  readonly resolved: () => void;
}

interface ReplayState {
  turns: number;
  items: number;
  diagnostics: number;
  reasons: Map<string, number>;
  omittedDiagnostics: number;
  incomplete: boolean;
}

const DEFAULT_TRANSPORT_FACTORY: CodexTransportFactory = (options, handlers) =>
  new StdioCodexTransport(options, handlers);

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'applyPatchApproval',
  'execCommandApproval',
]);
const MAX_HISTORY_PAGES = 10_000;
/** Codex's codes for a request it did not take: invalid request, invalid parameters, internal error, overloaded. */
const REFUSAL_CODES: ReadonlySet<number> = new Set([-32600, -32602, -32603, -32001]);
const MAX_REPLAY_DIAGNOSTIC_REASONS = 32;
const DEFAULT_TURN_INACTIVITY_TIMEOUT_MS = 600_000;
const MAX_COMMAND_OUTPUT_CHARS = 1_000_000;
/** How many different errors in one wait, and warnings in one session, are told to the client. */
const MAX_REPEATED_NOTICES = 50;
/** A frame nested deeper than this is not passed on: the copy that is cleaned could not be made. */
const MAX_UNMAPPED_DEPTH = 500;
const TOO_DEEP = Object.freeze({ description: `nested deeper than ${MAX_UNMAPPED_DEPTH}` });
const COMMAND_OUTPUT_INTERVAL_MS = 200;

/**
 * Codex driver's behavior claim, published by initialize for clients.
 * Clients should read this declaration rather than branch on a provider name.
 */
export const CODEX_DRIVER_CAPABILITIES = {
  permissionRequests: true,
  transcriptReplay: true,
  mcpCapabilities: { http: true, sse: false },
  // Text, images and text files, as App Server input items (see #inputItems). A binary file has no documented item.
  promptBlocks: ['text', 'image', 'resource-text'],
  // session/cancel interrupts the turn with app-server `turn/interrupt` and keeps the app-server and thread (#16).
  cancel: true,
  steer: true,
  // session/load resumes through the CLI's own session identity (see AcpAgent's session/load).
  loadSession: true,
} as const satisfies DriverCapabilities;

/** The file extension of each image type a prompt may carry, for the localImage file Codex reads. */
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** One App Server `UserInput` item, as turn/start takes it. */
type InputItem = { type: 'text'; text: string } | { type: 'localImage'; path: string };

const KNOWN_NOTIFICATIONS = new Set([
  'model/rerouted',
  'thread/started',
  'thread/status/changed',
  'turn/started',
  'turn/completed',
  'item/started',
  'item/completed',
  'item/commandExecution/outputDelta',
  'serverRequest/resolved',
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'turn/plan/updated',
  'turn/plan/delta',
  'thread/tokenUsage/updated',
  'account/rateLimits/updated',
  'mcpServer/startupStatus/updated',
  'collabAgentSpawnBegin',
  'collabAgentSpawnEnd',
  'collabAgentMessage',
  'collabAgentToolCall',
  'collabAgentToolResult',
]);

/**
 * Codex App Server driver. The App Server owns the durable thread identity;
 * this driver only captures it from thread/start or thread/resume.
 */
export class CodexDriver implements AgentDriver {
  readonly #options: CodexDriverOptions;
  readonly #events: DriverEvents;
  readonly #transportFactory: CodexTransportFactory;
  readonly #pendingApprovals = new Map<string, PendingApproval>();
  readonly #completedTurns = new Set<string>();
  readonly #items = new Map<string, Record<string, unknown>>();
  readonly #activeItemIds = new Set<string>();
  readonly #messageDeltas = new Set<string>();
  /** The API key this app-server was logged in with, if any: redacted from forwarded provider failure text (G-311). */
  #loginKey: string | null = null;
  /** The errors of the running turn told since it last made progress; all others since the last turn ended. */
  readonly #toldErrors = new Set<string>();
  readonly #toldOtherErrors = new Set<string>();
  /** Whether a turn or an item was reported since a command was sent: then it may have begun, whatever its answer says. */
  #commandBegan = false;
  readonly #toldWarnings = new Set<string>();
  readonly #reasoningDeltas = new Set<string>();
  readonly #commandOutputs = new Map<string, { text: string; truncated: boolean }>();
  readonly #commandOutputTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The compactions of this driver's session, by item id. */
  readonly #compactions = new Map<string, 'open' | 'ended'>();
  #itemSequence = 0;
  #approvalSequence = 0;
  #transport: CodexTransport | null = null;
  #stopPromise: Promise<StopVerdict> | null = null;
  /** The model this thread uses: what thread/start reported, a reroute, or setModel(). Null until known. */
  #currentModelId: string | null = null;
  /** Chosen by setModel(); sent with the next turn/start, which applies it to that turn and every later one. */
  #modelOverride: string | null = null;
  #peer: JsonRpcPeer | null = null;
  #started = false;
  #closed = false;
  /** Early thread/started notifications cannot authorize turns before the restricted handshake is verified. */
  #restrictedReady = false;
  #ready: Promise<void> = Promise.resolve();
  #queuedPrompt: readonly InputItem[] | null = null;
  /** The private directory holding this session's prompt images; created on the first, removed when it ends. */
  #imageDir: string | null = null;
  #imageSequence = 0;
  #activeTurn: string | null = null;
  #turnInFlight = false;
  #turnGeneration = 0;
  #turnDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  #turnDeadlineExpiresAt = 0;
  #turnDeadlineRemainingMs = 0;
  readonly #turnInactivityTimeoutMs: number;
  readonly #mcpConfig: Record<string, unknown> | undefined;
  readonly #mcpEnv: Readonly<Record<string, string>>;
  readonly #disabledMcpServers: readonly string[];
  readonly #suppliedMcpServers: ReadonlySet<string>;
  #sessionUpdateSent = false;
  #threadId: string | null = null;
  /** A cancel that arrived before turn/start named its turn; sent the moment the id is known. */
  #pendingCancel: { promise: Promise<void>; resolve: () => void; reject: (cause: Error) => void } | null = null;
  #cancellingTurn: string | null = null;
  /** The interrupts of the running turn that Codex has not refused: unanswered or accepted. */
  readonly #standingInterrupts = new Set<object>();
  #cliVersion: string | null = null;
  #steerMethodMissing = false;
  readonly #missingCommands = new Set<CodexCommand>();
  readonly #steers: SteerLedger;
  /** G-314: the one ping in flight, and the one probe request on the wire. */
  readonly #liveness = new LivenessGate();
  #lastFrameAt: number | undefined = undefined;
  /** The transport reported its process closed (onExit). Read by {@link running} only for a transport without `running`. */
  #transportExited = false;

  withheldCredentials: readonly string[] = [];
  cliSessionId: string | null = null;

  constructor(
    options: CodexDriverOptions,
    events: DriverEvents = {},
    transportFactory: CodexTransportFactory = DEFAULT_TRANSPORT_FACTORY,
  ) {
    if (options.model !== undefined) assertModel(options.model);
    // Remote control is off by construction (G-319): no remote-control flag or subcommand reaches the launch.
    assertNoRemoteControlArgs('codex', options.binaryArgs);
    if (options.nativeTools !== undefined && options.nativeTools !== 'default' && options.nativeTools !== 'none') {
      throw new Error("nativeTools must be 'default' or 'none'");
    }
    if (options.nativeTools === 'none') {
      assertRestrictedModel(options.model);
      if (options.resumeSessionId !== undefined) {
        throw new CodexNativeToolsRefused("resume is not supported with nativeTools:'none': a resumed thread can restore native tools the restriction removes");
      }
    }
    if (options.replayHistory !== undefined && typeof options.replayHistory !== 'boolean') throw new Error('replayHistory must be a boolean');
    if (options.approvalPolicy !== undefined && !['untrusted', 'on-request', 'never'].includes(options.approvalPolicy)) {
      throw new Error('approvalPolicy must be one of: untrusted, on-request, never');
    }
    if (options.sandbox !== undefined && !['read-only', 'workspace-write', 'danger-full-access'].includes(options.sandbox)) {
      throw new Error('sandbox must be one of: read-only, workspace-write, danger-full-access');
    }
    // Keep constructor-validated settings stable across asynchronous startup.
    const config = readCodexConfig(options.config, options.nativeTools === 'none');
    this.#options = { ...options, ...(options.binaryArgs === undefined ? {} : { binaryArgs: Object.freeze([...options.binaryArgs]) }), config };
    const servers = readMcpServers(options.mcpServers);
    this.#suppliedMcpServers = new Set(servers.map((server) => server.name));
    this.#disabledMcpServers = readDisabledMcpServers(options.disabledMcpServers, servers);
    if (servers.length === 0 && options.mcpToolApproval !== undefined && Object.keys(options.mcpToolApproval).length > 0) {
      codexMcpConfig(servers, options.mcpToolApproval); // refuses: it names servers that were not given
    }
    const mcp = codexMcpSessionConfig(servers, options.mcpToolApproval);
    this.#mcpConfig = mcp.config;
    this.#mcpEnv = mcp.env;
    this.#events = events;
    this.#steers = new SteerLedger((update) => this.#publishSteer(update));
    this.#transportFactory = transportFactory;
    this.#turnInactivityTimeoutMs = options.turnInactivityTimeoutMs ?? DEFAULT_TURN_INACTIVITY_TIMEOUT_MS;
    if (!Number.isFinite(this.#turnInactivityTimeoutMs) || this.#turnInactivityTimeoutMs <= 0) {
      throw new Error('turnInactivityTimeoutMs must be a positive finite number');
    }
  }

  /** Resolves once initialize and thread start/resume have completed. */
  get ready(): Promise<void> {
    return this.#ready;
  }

  /**
   * Whether the app-server process is running (G-314), with ClaudeDriver's `running` semantics exactly: false before
   * start(); true from the moment start() has spawned the process, across every turn's start and end, whether or not
   * the handshake or a turn has finished; false once the process has exited. stop() and kill() do not make it false on
   * their own -- the process exiting does, as in ClaudeDriver. It is the same expression over the same object: the
   * supervised child's `exitCode === null`, read from the stdio transport. A custom transport without `running` is
   * read as running from start() until it reports onExit.
   */
  get running(): boolean {
    const transport = this.#transport;
    if (transport === null) return false;
    return transport.running ?? !this.#transportExited;
  }

  /**
   * When app-server last wrote a frame, in epoch ms; undefined before the first (G-314). Counts every frame the
   * transport delivers -- responses, notifications and server requests -- and nothing this driver writes: a ping's own
   * request never moves it. The answer to a ping IS a frame, so a ping that is answered advances it.
   */
  get lastFrameAt(): number | undefined {
    return this.#lastFrameAt;
  }

  /**
   * Ask app-server whether it is still answering, without touching the thread (G-314). The shared semantics are in
   * liveness.ts: resolves true when it answered, false on timeout, exit, a write failure or a stopped driver; never
   * rejects; one ping in flight, sharing the first caller's timeout; `timeoutMs` clamped to 100..60000 (default 5000).
   *
   * The request is `model/list` (`{ cursor: null, includeHidden: false }`), the read-only RPC modelState() already
   * sends: it lists the account's models and changes nothing. It names no thread or turn, so it cannot start, steer or
   * interrupt one, and its response carries no method, so it never touches the turn inactivity deadline. Correlated by
   * JSON-RPC id in JsonRpcPeer; a response with any other id resolves nothing. A JSON-RPC ERROR answer counts as an
   * answer: app-server read and processed the request.
   */
  ping(options: PingOptions = {}): Promise<boolean> {
    const peer = this.#peer;
    if (!this.#started || this.#closed || this.#stopPromise !== null || peer === null || peer.failed || !this.running) {
      return Promise.resolve(false);
    }
    return this.#liveness.ping(pingTimeoutMs(options.timeoutMs), () =>
      peer.request('model/list', { cursor: null, includeHidden: false }).catch((cause: unknown) => {
        if (cause instanceof RpcError) return undefined;
        throw cause;
      }));
  }

  start(): void {
    if (this.#started) throw new Error('driver already started');
    this.#stopPromise = null;
    this.#started = true;

    if (this.#options.resumeSessionId !== undefined && !isValidCliSessionId(this.#options.resumeSessionId)) {
      this.#events.onProtocolError?.('invalid resumeSessionId: rejected CLI session id shape');
      this.#closed = true;
      this.#events.onExit?.(1, null);
      return;
    }

    if (this.#options.resumeSessionId !== undefined && isMintedAcpId(this.#options.resumeSessionId)) {
      this.#events.onProtocolError?.(
        `refusing an ACP-minted session id; resume with the Codex id carried as ${META_CLI_SESSION_ID}`,
      );
      this.#events.onExit?.(1, null);
      return;
    }

    this.#ready = this.#connect().catch((cause: unknown) => {
      // Close a restricted driver before callbacks can enqueue a turn after a refusal.
      if (this.#options.nativeTools === 'none') this.#shutdown('SIGTERM');
      this.#events.onProtocolError?.(cause instanceof CodexNativeToolsRefused ? cause.message
        : this.#options.nativeTools === 'none' ? 'Codex app-server startup failed while verifying nativeTools restriction'
          : safeError('Codex app-server startup failed', cause, this.#secrets));
      this.#finishTurn({ stopReason: null, isError: true, raw: 'app-server startup failed' });
      this.#shutdown('SIGTERM');
    });
  }

  /** Send a user turn: text, or content blocks. A block it cannot send refuses the whole turn, naming it. */
  prompt(content: PromptContent): void {
    // Reserve only exact whole text-only native commands. Every other prompt keeps 0.38's text semantics.
    const commandBlocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (Array.isArray(commandBlocks) && commandBlocks.length > 0
      && commandBlocks.every(block => block?.type === 'text' && typeof block.text === 'string')) {
      const value = commandBlocks.map(block => block.text).join('\n').trim();
      const match = /^\/(compact|review)\s*$/.exec(value);
      if (match !== null) {
        const command = this.#prepareCommand(match[1]);
        void this.#sendCommand(command).catch(() => { /* The turn outcome is emitted by #sendCommand. */ });
        return;
      }
    }
    if (!this.#started || this.#closed) throw new Error('driver is not started, or has exited');
    if (this.#turnInFlight || this.#queuedPrompt !== null) throw new Error('Codex turn already in flight');
    // Checked before anything changes: a refused prompt starts no turn and leaves the session promptable.
    const blocks = preparePrompt(content, CODEX_DRIVER_CAPABILITIES.promptBlocks);
    const input = this.#inputItems(blocks);
    this.#turnInFlight = true;
    this.#turnGeneration++;
    if (this.#peer === null || this.#threadId === null || (this.#options.nativeTools === 'none' && !this.#restrictedReady)) {
      this.#queuedPrompt = input;
      return;
    }
    this.#startTurn(input);
  }

  /** Resolves on native acceptance; completion/cancellation still arrives through onTurnEnd. No arguments are supported. */
  async runCommand(name: string): Promise<void> {
    const command = this.#prepareCommand(name);
    await this.#sendCommand(command);
  }

  #prepareCommand(name: unknown): { command: CodexCommand; generation: number } {
    const command = codexCommand(name);
    if (this.#closed) throw new CommandUnsupported('session_closed');
    if (!this.#started || !this.#restrictedReady || this.#threadId === null || this.#peer === null) throw new CommandUnsupported('not_ready');
    if (this.#options.nativeTools === 'none') throw new CommandUnsupported('native_tools_restricted');
    if (this.#missingCommands.has(command)) throw new CommandUnsupported('native_method_missing');
    if (this.#turnInFlight || this.#queuedPrompt !== null) throw new CommandUnsupported('busy');
    this.#turnInFlight = true;
    this.#commandBegan = false;
    this.#beginTurnDeadline();
    return { command, generation: ++this.#turnGeneration };
  }

  async #sendCommand({ command, generation }: { command: CodexCommand; generation: number }): Promise<void> {
    try {
      const reply = await this.#requirePeer().request(command === 'compact' ? 'thread/compact/start' : 'review/start', {
        threadId: this.#threadId,
        ...(command === 'review' ? { target: { type: 'uncommittedChanges' }, delivery: 'inline' } : {}),
      }, { timeoutMs: 30_000 });
      if (generation !== this.#turnGeneration || this.#closed) return;
      if (command === 'compact' && asObject(reply) === undefined) {
        throw new Error('invalid native command acknowledgement');
      }
      if (command === 'review') {
        const object = asObject(reply), id = asString(asObject(object?.turn)?.id);
        if (object?.reviewThreadId !== this.#threadId || !safeNativeId(id)) throw new Error('invalid native command acknowledgement');
        if (!this.#closed && !this.#completedTurns.has(id)) {
          this.#activeTurn = id;
          this.#publishActiveTurn();
          this.#sendPendingCancel(id);
        }
      }
    } catch (cause) {
      const rejected = cause instanceof RpcError;
      const missing = rejected && (cause.code === -32601 || cause.code === -32600 && /unknown (?:variant|method)|method not found/i.test(cause.message));
      if (generation !== this.#turnGeneration || this.#closed) throw new CommandUnsupported(missing ? 'native_method_missing' : 'native_refused');
      if (missing) this.#missingCommands.add(command);
      // Codex's own refusal, with its code, and nothing of the command was seen: the session goes on. A lost or malformed
      // answer, or an error of another kind, cannot prove that execution never began. Close before another operation.
      const refused = rejected && rpcCodeWasGiven(cause) && REFUSAL_CODES.has(cause.code) && !this.#commandBegan;
      if (!missing && !refused) this.#shutdown('SIGTERM');
      const reason = missing ? 'native_method_missing' : 'native_refused';
      this.#finishTurn({ stopReason: null, isError: true, raw: 'command_unsupported', commandFailure: { code: 'command_unsupported', reason } });
      if (missing) this.#publishCommands();
      throw new CommandUnsupported(reason);
    }
  }

  #publishCommands(): void {
    const supported = this.#options.nativeTools !== 'none';
    this.#emit(withMeta({ sessionUpdate: 'available_commands_update', availableCommands: supported
      ? (['compact', 'review'] as const).filter(name => !this.#missingCommands.has(name)).map(name => ({
        name, description: name === 'compact' ? 'Compact this thread' : 'Review uncommitted changes',
        _meta: { [META_COMMAND_SOURCE]: 'command', [META_NATIVE_METHOD]: name === 'compact' ? 'thread/compact/start' : 'review/start' },
      })) : null }, { [META_COMMAND_CATALOG]: { source: 'native_operations', complete: false, cliVersion: this.#cliVersion } }));
  }

  /** The runtime gate is separate from nativeTools:'none', whose exact measured matrix is unchanged. */
  get steeringState(): SteeringState {
    return Object.freeze({ supported: !this.#closed && this.#restrictedReady && !this.#steerMethodMissing && steeringVersionSupported(this.#cliVersion),
      cliVersion: this.#cliVersion, activeTurnId: !this.#closed && safeNativeId(this.#activeTurn) ? this.#activeTurn : null, retainedRecords: this.#steers.size, capacity: 128 });
  }

  steerState(steerId: string): SteerState { return this.#steers.state(steerId); }
  acknowledgeSteer(steerId: string): boolean { return this.#steers.acknowledge(steerId); }

  /** Send once to the current known turn. Acceptance is not observation; the host retains its original input. */
  async steer(content: PromptContent, options: SteerOptions): Promise<SteerAcceptance> {
    const id = options?.clientId;
    if (!validSteerId(id)) throw new SteerInputError();
    const refuse = (reason: import('../steer.js').SteerRefusal): SteerAcceptance => ({ outcome: 'not_delivered', steerId: id, reason });
    if (this.#closed) return refuse('session_closed');
    if (!this.#started || !this.#restrictedReady) return refuse('not_ready');
    if (!this.steeringState.supported) throw new SteerUnsupported();
    if (!this.#turnInFlight) return refuse('no_active_turn');
    const threadId = this.#threadId, turnId = this.#activeTurn;
    if (threadId === null || turnId === null) return refuse('turn_id_pending');
    if (!safeNativeId(threadId) || !safeNativeId(turnId)) return refuse('invalid_input');
    if (options.expectedTurnId !== undefined && options.expectedTurnId !== turnId) return refuse('turn_mismatch');
    if (this.#pendingCancel !== null || this.#cancellingTurn === turnId) return refuse('cancelling');
    const capacity = this.#steers.refusal(id);
    if (capacity !== null) return refuse(capacity);
    let input: readonly InputItem[];
    try { input = this.#inputItems(preparePrompt(content, CODEX_DRIVER_CAPABILITIES.promptBlocks)); }
    catch { return refuse('invalid_input'); }
    // Validation/conversion can invoke host getters. Never let that retarget a queued update.
    if (this.#closed || this.#threadId !== threadId || this.#activeTurn !== turnId || !this.#turnInFlight) return refuse('turn_mismatch');
    if (this.#pendingCancel !== null || this.#cancellingTurn === turnId) return refuse('cancelling');
    const rechecked = this.#steers.refusal(id);
    if (rechecked !== null) return refuse(rechecked);
    this.#steers.reserve(id, threadId, turnId);
    try {
      const result = asObject(await this.#requirePeer().request('turn/steer', {
        threadId, expectedTurnId: turnId, clientUserMessageId: id, input,
      }, { timeoutMs: 30_000 }));
      if (result?.turnId !== turnId) {
        this.#steers.uncertain(id, 'malformed_reply', true);
        return { outcome: 'unknown', steerId: id, reason: 'malformed_reply' };
      }
      this.#steers.accepted(id);
      return { outcome: 'accepted', steerId: id, turnId };
    } catch (cause) {
      if (cause instanceof RpcError && cause.code === -32601) {
        this.#steerMethodMissing = true;
        this.#steers.refused(id, 'native_validation_refused');
        throw new SteerUnsupported();
      }
      // Only measured exact native validation refusals establish no delivery. Never expose native error data.
      if (cause instanceof RpcError && cause.code === -32600 && cause.message === 'no active turn to steer') {
        this.#steers.refused(id, 'native_validation_refused');
        return refuse('native_validation_refused');
      }
      const reason = cause instanceof RpcTimeoutError ? 'reply_timeout' : 'native_error';
      this.#steers.uncertain(id, reason, true);
      return { outcome: 'unknown', steerId: id, reason };
    }
  }

  #publishSteer(update: SteerUpdate): void {
    try { this.#events.onSteerUpdate?.(update); }
    catch { this.#steerCallbackProblem('steering callback failed; retained state remains available'); }
    try { this.#events.onUpdate?.(withMeta({ sessionUpdate: 'notice', notice: { level: 'debug', message: 'Codex steering state' } }, { [META_STEER]: update })); }
    catch { this.#steerCallbackProblem('steering update callback failed; retained state remains available'); }
  }

  #steerCallbackProblem(message: string): void {
    try { this.#events.onProtocolError?.(message, { recoverable: true }); }
    catch { /* A failing application diagnostic listener must not prevent provider cleanup. State remains queryable. */ }
  }

  #publishActiveTurn(): void {
    try {
      this.#emit(withMeta({ sessionUpdate: 'notice', notice: { level: 'debug', message: 'Codex active turn' } },
        { [META_ACTIVE_TURN]: this.steeringState }));
    } catch { this.#steerCallbackProblem('active-turn callback failed; current state remains available'); }
  }

  /**
   * The blocks as App Server `UserInput` items. Their shapes are the protocol's own schema, generated by the binary
   * (`codex app-server generate-json-schema`, codex-cli 0.156.1: `UserInput` = TextUserInput `{type:'text', text}` |
   * ImageUserInput `{type:'image', url | fileId}` | LocalImageUserInput `{type:'localImage', path}` | ...). An image is
   * a localImage: the schema documents a path, not a data URL, so the bytes go into a file in a private directory
   * (mkdtemp, 0700; the file 0600) that is removed when the session ends. A text file is a text item naming it.
   */
  #inputItems(blocks: readonly PreparedBlock[]): InputItem[] {
    return blocks.map((block): InputItem => {
      if (block.type === 'text' || block.type === 'file') return { type: 'text', text: block.text };
      if (block.type === 'image') {
        this.#imageDir ??= mkdtempSync(join(tmpdir(), 'prism-acp-codex-'));
        this.#imageSequence += 1;
        const path = join(this.#imageDir, `prompt-${this.#imageSequence}.${IMAGE_EXTENSIONS[block.mimeType] ?? 'img'}`);
        writeFileSync(path, Buffer.from(block.data, 'base64'), { mode: 0o600 });
        return { type: 'localImage', path };
      }
      // preparePrompt admits no binary file for this driver.
      throw new Error('a binary file reached the Codex input items');
    });
  }

  /** The session's prompt images removed; a failure is reported, never thrown from a shutdown path. */
  #removeImages(): void {
    const dir = this.#imageDir;
    if (dir === null) return;
    this.#imageDir = null;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      this.#events.onProtocolError?.('failed to remove the temporary Codex prompt-image directory', { recoverable: true });
    }
  }

  /**
   * Interrupt the turn in flight and keep the app-server and its thread (issue #16).
   *
   * The documented request is `turn/interrupt` with `{ threadId, turnId }`: "request cancellation of an in-flight turn;
   * success is {} and the turn ends with status: \"interrupted\"" (https://learn.chatgpt.com/docs/app-server, the API
   * overview and "Interrupt a turn"). This resolves on that `{}`; the turn itself ends when `turn/completed` arrives,
   * which already maps `interrupted` to a `cancelled` turn end, and `completed` too when it follows a cancel. Rejects,
   * naming the request, if Codex refuses it; a turn that completes after that refusal ends as usual.
   *
   * - No turn running: nothing is sent.
   * - The prompt is still queued behind startup: it never reaches Codex, and the turn ends cancelled here.
   * - turn/start has not yet named the turn: the interrupt is sent as soon as it does.
   */
  cancel(): Promise<void> {
    if (this.#closed || !this.#turnInFlight) return Promise.resolve();
    if (this.#queuedPrompt !== null) {
      this.#queuedPrompt = null;
      this.#finishTurn({ stopReason: 'cancelled', isError: false, raw: 'cancelled before start' });
      return Promise.resolve();
    }
    if (this.#activeTurn !== null) return this.#interrupt(this.#activeTurn);
    // A second cancel while the first still waits for the turn id joins it rather than sending twice.
    if (this.#pendingCancel !== null) return this.#pendingCancel.promise;
    let settle!: { resolve: () => void; reject: (cause: Error) => void };
    const promise = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    this.#pendingCancel = { promise, ...settle };
    return promise;
  }

  /** The turn now has an id: send a cancel that was waiting for it. */
  #sendPendingCancel(turnId: string): void {
    const pending = this.#pendingCancel;
    if (pending === null) return;
    this.#pendingCancel = null;
    this.#interrupt(turnId).then(pending.resolve, pending.reject);
  }

  /** The turn ended (or the app-server went away) before a waiting cancel could be sent: nothing left to interrupt. */
  #releasePendingCancel(): void {
    const pending = this.#pendingCancel;
    this.#pendingCancel = null;
    pending?.resolve();
  }

  async #interrupt(turnId: string): Promise<void> {
    const threadId = this.#threadId;
    if (threadId === null) return;
    this.#cancellingTurn = turnId;
    const interrupt = {};
    const failed = () => { this.#standingInterrupts.delete(interrupt); };
    this.#standingInterrupts.add(interrupt);
    try {
      // onRefused as well: the turn's end can come in the same chunk as the refusal, before this promise rejects.
      await this.#requirePeer().request('turn/interrupt', { threadId, turnId }, { onRefused: failed });
    } catch (cause) {
      failed();
      throw new Error(safeError('Codex turn/interrupt failed', cause, this.#secrets));
    }
  }

  /** App Server has no stdin close operation; the thread remains promptable. */
  endInput(): void {}

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.#shutdown(signal);
  }

  /**
   * End app-server and its whole process tree, and say whether anything of it is left (see {@link StopVerdict}). A transport
   * that cannot report is closed, and the verdict says that nothing was observed.
   */
  stop(options?: StopOptions): Promise<StopVerdict> {
    if (this.#stopPromise !== null) return this.#stopPromise;
    const transport = this.#transport;
    const verdict = transport?.stop !== undefined
      ? transport.stop(options)
      : Promise.resolve<StopVerdict>(transport === null
        ? nothingStartedVerdict()
        : unknownStopVerdict());
    this.#shutdown('SIGTERM', transport?.stop === undefined);
    this.#stopPromise = verdict.then(native => {
      const snapshot = stopVerdictSnapshot(native);
      observeStopVerdict(this.#events.onStopVerdict, snapshot);
      return snapshot;
    });
    return this.#stopPromise;
  }

  /**
   * The models the signed-in account offers, and which one this thread uses -- ACP's session model state. The
   * app-server's `model/list`, paged, once the handshake is done; hidden models are left out, as Codex's own picker
   * leaves them out. `currentModelId` is what thread/start reported, a reroute, or the last setModel().
   */
  async modelState(): Promise<SessionModelState> {
    if (!this.#started) throw new Error('driver is not started');
    await this.#ready;
    const peer = this.#requirePeer();
    const availableModels: AvailableModel[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const result = asObject(await peer.request('model/list', { cursor, includeHidden: false })
        .catch((cause: unknown) => { throw this.#cleanRefusal(cause); }));
      availableModels.push(...codexModelsOf(result).filter((model) => this.#options.nativeTools !== 'none'
        || (CODEX_NATIVE_TOOLS_NONE.models as readonly string[]).includes(model.modelId)));
      const next = asString(result?.nextCursor);
      cursor = next === undefined || next.length === 0 ? null : next;
      if (cursor === null) break;
    }
    const current = this.#currentModelId ?? availableModels.find((model) => model.isDefault)?.modelId ?? null;
    return { availableModels, currentModelId: current };
  }

  /**
   * Switch the thread's model. Codex has no separate call for it: turn/start's `model` applies to that turn and every
   * later one, so the choice is sent with the next turn, and a turn already running finishes on the model it began
   * with. The id must pass the same check as the `model` option.
   */
  async setModel(modelId: string): Promise<void> {
    const model = assertModel(modelId);
    if (this.#options.nativeTools === 'none') assertRestrictedModel(model);
    this.#modelOverride = model;
    this.#currentModelId = model;
  }

  /** app-server's pid and what holds its tree; null until it is running. */
  get processTree(): ProcessTree | null {
    return this.#transport?.processTree ?? null;
  }

  async #connect(): Promise<void> {
    const parentEnv = this.#options.parentEnv ?? process.env;
    const keyed = apiKeyHome('codex', this.#options.credentials, parentEnv, this.#options.processTree);
    this.#loginKey = keyed?.apiKey ?? null;
    const { env, withheld } = childEnv(parentEnv, {
      allow: ['CODEX_HOME', 'CODEX_CONFIG_DIR', 'XDG_CONFIG_HOME', ...(this.#options.allowEnv ?? [])],
      ...(keyed === null ? {} : { set: apiKeyEnvironment('codex', keyed) }),
    });
    this.withheldCredentials = withheld;
    Object.assign(env, this.#mcpEnv);

    const handlers: CodexTransportHandlers = {
      onFrame: (frame) => { this.#lastFrameAt = Date.now(); this.#receive(frame); },
      onStderr: (line) => this.#events.onStderr?.(line),
      onProblem: (problem, detail) => { this.#steers.gap(); this.#events.onProtocolError?.(problem, detail); },
      onExit: (code, signal) => { this.#transportExited = true; this.#onExit(code, signal); },
    };
    const binaryArgs = this.#options.nativeTools === 'none'
      ? [...(this.#options.binaryArgs ?? []), ...RESTRICTED_STARTUP_ARGS]
      : this.#options.binaryArgs;
    const factoryTransport = this.#transportFactory(
      {
        cwd: this.#options.cwd,
        ...(this.#options.processTree === undefined ? {} : { processTree: this.#options.processTree }),
        env,
        ...(this.#options.binary === undefined ? {} : { binary: this.#options.binary }),
        ...(binaryArgs === undefined ? {} : { binaryArgs }),
      },
      handlers,
    );
    // Every frame this driver writes -- requests, notifications, server replies -- passes the remoteControl/* refusal
    // first, whatever transport the embedder supplied. A refused frame throws before anything is written.
    const transport = guardRemoteControl(factoryTransport);
    this.#transport = transport;
    this.#peer = new JsonRpcPeer({
      send: (message) => transport.send(message),
      onProtocolError: (problem, frame) => {
        this.#steers.gap();
        // A late/unknown reply may contain echoed input, private paths or provider error data.
        if (asObject(frame)?.method === undefined) this.#recordUnmapped('Codex RPC response could not be correlated', { type: 'rpc_response_gap' });
        else this.#recordUnmapped(problem, frame);
      },
    });

    await transport.start();
    const peer = this.#requirePeer();
    const initialized = await peer.request('initialize', {
      clientInfo: { name: '@particle-academy/prism-acp', version: '0.4.1' },
      capabilities: {},
    });
    this.#cliVersion = steeringCliVersion(initialized);
    if (this.#options.nativeTools === 'none') assertRestrictedCli(initialized);
    peer.notify('initialized');
    if (keyed !== null) await loginWithApiKey(peer, keyed.apiKey);
    let mcpConfig = this.#mcpConfig;
    const bindings = Object.keys(this.#mcpEnv);
    if (this.#disabledMcpServers.length > 0 || bindings.length > 0 || this.#options.nativeTools === 'none') {
      const response = asObject(await peer.request('config/read', { cwd: this.#options.cwd, includeLayers: false }));
      const effective = asObject(response?.config);
      if (effective === undefined) {
        if (this.#options.nativeTools === 'none') throw new CodexNativeToolsRefused("nativeTools:'none' could not verify effective MCP configuration");
        throw new Error('Codex did not return effective MCP configuration');
      }
      if (this.#options.nativeTools === 'none') assertRestrictedConfig(effective);
      if (this.#disabledMcpServers.length > 0 || this.#options.nativeTools === 'none') {
        const inherited = effective.mcp_servers === undefined ? {} : asObject(effective.mcp_servers);
        if (inherited === undefined) {
          if (this.#options.nativeTools === 'none') throw new CodexNativeToolsRefused("nativeTools:'none' could not verify inherited MCP configuration");
          throw new Error('Codex returned invalid inherited MCP configuration');
        }
        const disabled = new Set(this.#disabledMcpServers);
        if (this.#options.nativeTools === 'none') {
          for (const name of Object.keys(inherited)) if (!this.#suppliedMcpServers.has(name)) disabled.add(name);
        }
        mcpConfig = codexMcpDisabledConfig(mcpConfig, [...disabled], inherited);
      }
      if (bindings.length > 0) mcpConfig = codexMcpShellPolicy(mcpConfig!, bindings, effective.shell_environment_policy);
    }
    mcpConfig = mergeCodexConfig(this.#options.config, mcpConfig);
    if (this.#options.nativeTools === 'none') mcpConfig = restrictedToolConfig(mcpConfig);

    if (this.#options.resumeSessionId === undefined) {
      const result = await peer.request('thread/start', {
        cwd: this.#options.cwd,
        approvalPolicy: this.#options.approvalPolicy ?? 'on-request',
        ...(this.#options.sandbox === undefined ? {} : { sandbox: this.#options.sandbox }),
        ...(this.#options.model === undefined ? {} : { model: this.#options.model }),
        ...(mcpConfig === undefined ? {} : { config: mcpConfig }),
      });
      const thread = asObject(asObject(result)?.thread);
      const id = asString(thread?.id);
      if (id === undefined || id.length === 0) throw new Error('thread/start response did not contain thread.id');
      this.#setThreadId(id);
      this.#reportModel(asString(asObject(result)?.model));
    } else {
      const result = await peer.request('thread/resume', {
        threadId: this.#options.resumeSessionId,
        cwd: this.#options.cwd,
        excludeTurns: true,
        ...(this.#options.approvalPolicy === undefined ? {} : { approvalPolicy: this.#options.approvalPolicy }),
        ...(this.#options.sandbox === undefined ? {} : { sandbox: this.#options.sandbox }),
        ...(this.#options.model === undefined ? {} : { model: this.#options.model }),
        ...(mcpConfig === undefined ? {} : { config: mcpConfig }),
      });
      const thread = asObject(asObject(result)?.thread);
      const id = asString(thread?.id);
      if (id === undefined || id.length === 0 || id !== this.#options.resumeSessionId) {
        throw new Error('thread/resume did not return the requested Codex thread id');
      }
      this.#setThreadId(id);
      this.#reportModel(asString(asObject(result)?.model));
      if (this.#options.replayHistory !== false) await this.#replayHistory();
    }

    await this.#readInitialRateLimit();
    if (this.#closed) return;
    this.#restrictedReady = true;
    this.#publishCommands();
    this.#publishActiveTurn();
    const queued = this.#queuedPrompt;
    this.#queuedPrompt = null;
    if (queued !== null) this.#startTurn(queued);
  }

  /**
   * Ask Codex for the account's rate limits now, and emit the reading exactly as the start-up read does (a `notice`
   * carrying the `rate_limit` meta). Starts no turn. Codex volunteers `account/rateLimits/updated` only DURING a turn,
   * so a session held on a spent window never hears that it cleared, and a host waiting for the window's stated reset
   * waits days too long (genie#1195: "resets in 10080 minutes", cleared in under two days). A host can call this
   * periodically on a held session and resume when the reading allows ordinary use. Never rejects: a failed read is
   * reported on the session as an unmapped frame, as at start-up.
   */
  async readRateLimits(): Promise<void> {
    await this.#readInitialRateLimit();
  }

  readonly #mcpReports = new Map<string, McpServerReport>();

  /**
   * The session's MCP servers as their startup updates last reported them; null before the first update
   * (genie#1202). Startup updates carry no tool list, so `toolCount` is null here: ask
   * {@link mcpServerStatus} for counts.
   */
  get mcpServers(): readonly McpServerReport[] | null {
    return this.#mcpReports.size === 0 ? null : [...this.#mcpReports.values()];
  }

  /**
   * Ask Codex now for this thread's MCP servers, with live status and callable tool counts
   * (`mcpServerStatus/list`, scoped to the thread). Scoping is what makes it useful: measured on codex-cli
   * 0.163.0, the unscoped list leaves out servers given to the thread and reports no runtime status. Rejects if
   * the session has no thread yet or Codex refuses the request; then its text is cleaned.
   */
  async mcpServerStatus(): Promise<readonly McpServerReport[]> {
    const threadId = this.#threadId;
    if (threadId === null) throw new Error('mcpServerStatus() needs a started Codex thread');

    const reports: McpServerReport[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const response = asObject(await this.#requirePeer().request('mcpServerStatus/list', {
        threadId,
        detail: 'toolsAndAuthOnly',
        ...(cursor === undefined ? {} : { cursor }),
      }).catch((cause: unknown) => { throw this.#cleanRefusal(cause); }));
      const data = Array.isArray(response?.data) ? response.data : [];
      for (const entry of data) {
        const report = codexListedReport(asObject(entry) ?? {});
        if (report !== undefined) reports.push(report);
      }
      cursor = asString(response?.nextCursor);
      if (cursor === undefined || cursor.length === 0) break;
    }

    return reports;
  }

  async #readInitialRateLimit(): Promise<void> {
    try {
      const result = await this.#requirePeer().request('account/rateLimits/read', {});
      this.#emitRateLimit(result);
    } catch (cause) {
      // Account telemetry is optional; an unavailable read is not a turn error.
      this.#recordUnmapped(safeError('account/rateLimits/read failed', cause, this.#secrets), {
        method: 'account/rateLimits/read',
      }, undefined, {
        [META_RATE_LIMIT_READING]: this.#apiKeySession()
          ? unsupportedRateLimitReading(Date.now())
          : unreadableRateLimitReading('account/rateLimits/read failed', Date.now()),
      });
    }
  }

  async #replayHistory(): Promise<void> {
    const threadId = this.#threadId;
    if (threadId === null) return;
    const replay: ReplayState = { turns: 0, items: 0, diagnostics: 0, reasons: new Map(), omittedDiagnostics: 0, incomplete: false };
    let complete = false;
    try {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      do {
        if (seenCursors.size >= MAX_HISTORY_PAGES) {
          this.#recordUnmapped('thread/turns/list exceeded the 10000-page safety limit', { method: 'thread/turns/list' }, replay);
          return;
        }
        const response = asObject(await this.#requirePeer().request('thread/turns/list', {
          threadId, sortDirection: 'asc',
          // Native0.163.0: 'notLoaded' requests only turns; fetch items separately below. 'none' is refused.
          itemsView: 'notLoaded', limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
        }));
        if (!Array.isArray(response?.data)) {
          this.#recordUnmapped('thread/turns/list response omitted data array', response, replay);
          return;
        }
        for (const entry of response.data) {
          const turnId = asString(asObject(entry)?.id);
          if (turnId === undefined) {
            this.#recordUnmapped('thread/turns/list entry omitted id', entry, replay);
            continue;
          }
          replay.turns++;
          await this.#replayTurnItems(turnId, replay);
        }
        cursor = this.#nextCursor(response, 'thread/turns/list', seenCursors, replay);
      } while (cursor !== undefined);
      complete = true;
    } finally {
      complete = complete && !replay.incomplete;
      this.#emit(withMeta({
        sessionUpdate: 'notice',
        notice: { level: 'debug', message: complete ? 'Codex history replay finished' : 'Codex history replay stopped' },
      }, {
        [META_REPLAY]: true,
        [META_REPLAY_SUMMARY]: {
          turns: replay.turns, items: replay.items, diagnostics: replay.diagnostics,
          reasons: [...replay.reasons].map(([reason, count]) => ({ reason, count })),
          omittedDiagnostics: replay.omittedDiagnostics, complete,
        },
      }));
    }
  }

  async #replayTurnItems(turnId: string, replay: ReplayState): Promise<void> {
    const threadId = this.#threadId;
    if (threadId === null) return;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
      if (seenCursors.size >= MAX_HISTORY_PAGES) {
        replay.incomplete = true;
        this.#recordUnmapped('thread/items/list exceeded the 10000-page safety limit', { method: 'thread/items/list' }, replay);
        return;
      }
      const response = asObject(await this.#requirePeer().request('thread/items/list', {
        threadId, turnId, sortDirection: 'asc', limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      }));
      if (!Array.isArray(response?.data)) {
        replay.incomplete = true;
        this.#recordUnmapped('thread/items/list response omitted data array', response, replay);
        return;
      }
      for (const entry of response.data) {
        replay.items++;
        const object = asObject(entry);
        if (object === undefined) {
          this.#recordUnmapped('thread/items/list entry was not an object', entry, replay);
          continue;
        }
        this.#mapItem(asObject(object.item) ?? object, replay);
      }
      cursor = this.#nextCursor(response, 'thread/items/list', seenCursors, replay);
    } while (cursor !== undefined);
  }

  #nextCursor(response: Record<string, unknown> | undefined, method: string, seen: Set<string>, replay: ReplayState): string | undefined {
    if (response?.nextCursor === undefined || response.nextCursor === null) return undefined;
    if (typeof response.nextCursor === 'string' && response.nextCursor.length > 0) {
      if (seen.has(response.nextCursor)) {
        replay.incomplete = true;
        this.#recordUnmapped(`${method} repeated a page cursor`, { method }, replay);
        return undefined;
      }
      seen.add(response.nextCursor);
      return response.nextCursor;
    }
    replay.incomplete = true;
    this.#recordUnmapped(`${method} nextCursor expected a non-empty string or null`, response, replay);
    return undefined;
  }

  #startTurn(input: readonly InputItem[]): void {
    const threadId = this.#threadId;
    if (threadId === null) {
      this.#queuedPrompt = input;
      return;
    }
    this.#beginTurnDeadline();
    void this.#requirePeer()
      .request('turn/start', {
        threadId,
        cwd: this.#options.cwd,
        input,
        // turn/start's `model` overrides "this turn and subsequent turns" (app-server schema, TurnStartParams).
        ...(this.#modelOverride === null ? {} : { model: this.#modelOverride }),
      })
      .then((value) => {
        const turn = asObject(asObject(value)?.turn);
        const id = asString(turn?.id);
        if (id !== undefined && !this.#completedTurns.has(id)) {
          this.#activeTurn = id;
          this.#publishActiveTurn();
          this.#touchTurnDeadline();
          this.#sendPendingCancel(id);
        }
      })
      .catch((cause: unknown) => {
        this.#events.onProtocolError?.(safeError('Codex turn/start failed', cause, this.#secrets));
        this.#finishTurn({ stopReason: null, isError: true, raw: 'turn/start failed' });
      });
  }

  /**
   * An MCP server's elicitation, which Codex sends before an MCP tool call it wants approved (codex-cli 0.156.1 schema:
   * { serverName, threadId, turnId, mode, message, requestedSchema | url }). There is no ACP mapping for an arbitrary
   * form yet, so it is DECLINED -- explicitly, with the documented `{ action: 'decline' }` -- and SAID, naming the
   * server and Codex's question. It used to get -32601, which Codex reports as "user rejected MCP tool call" while the
   * person was never asked. A client that trusts a server sets `mcpToolApproval` so Codex never asks at all.
   */
  #declineElicitation(id: string | number, params: unknown): void {
    const p = asObject(params);
    const server = asString(p?.serverName) ?? 'an MCP server';
    const message = asString(p?.message) ?? '';
    const mode = asString(p?.mode) ?? 'unknown';
    this.#events.onProtocolError?.(
      `Codex asked ${JSON.stringify(server)} for an answer this driver cannot give (${mode}): ${stripAnsiControlSequences(message).text}. `
        + `Declined. Set mcpToolApproval for ${JSON.stringify(server)} to let its tools run without asking.`,
      { recoverable: true },
    );
    this.#sendServerReply({ jsonrpc: '2.0', id, result: { action: 'decline' } });
  }

  #receive(raw: unknown): void {
    if (this.#closed) return;
    let frame: unknown = raw;
    if (typeof raw === 'string') {
      try {
        frame = JSON.parse(raw) as unknown;
      } catch {
        this.#steers.gap();
        this.#recordUnmapped(`malformed Codex JSON frame: string(${raw.length})`, {
          type: 'malformed_json',
          description: `string(${raw.length})`,
        });
        return;
      }
    }
    const object = asObject(frame);
    if (object === undefined) {
      this.#steers.gap();
      this.#recordUnmapped('Codex frame was not an object', { description: describe(frame) });
      return;
    }

    const method = asString(object.method);
    const params = asObject(object.params);
    const threadId = asString(params?.threadId)
      ?? (method === 'thread/started' && isValidCliSessionId(asObject(params?.thread)?.id)
        ? asString(asObject(params?.thread)?.id) : undefined);
    // App Server may report child-thread activity on the same connection. It must not complete the parent's turn
    // or append the child's prose to the parent's answer. Keep it visible through the unmapped channel instead.
    if (method !== undefined && threadId !== undefined && this.#threadId !== null && threadId !== this.#threadId) {
      this.#recordUnmapped(`Codex frame belongs to another thread: ${method}`, { method });
      if (typeof object.id === 'number' || typeof object.id === 'string') {
        this.#sendServerReply({ jsonrpc: '2.0', id: object.id, error: { code: -32602, message: 'thread is not owned by this driver' } });
      }
      return;
    }
    this.#noteTurnActivity(method, object.params);
    const hasId = typeof object.id === 'number' || typeof object.id === 'string';
    if (method !== undefined && hasId) {
      const turnId = asString(asObject(object.params)?.turnId);
      if (this.#activeTurn !== null && turnId !== undefined && turnId !== this.#activeTurn) {
        this.#recordUnmapped(`Codex request belongs to another turn: ${method}`, object);
        this.#sendServerReply({ jsonrpc: '2.0', id: object.id, error: { code: -32602, message: 'turn is not active in this driver' } });
        return;
      }
      if (APPROVAL_METHODS.has(method)) {
        void this.#handleApproval(object.id as string | number, method, object.params);
      } else if (method === 'mcpServer/elicitation/request') {
        this.#declineElicitation(object.id as string | number, object.params);
      } else {
        this.#recordUnmapped(`unhandled Codex server request: ${method}`, object);
        this.#sendServerReply({
          jsonrpc: '2.0',
          id: object.id,
          error: { code: -32601, message: `method not supported: ${method}` },
        });
      }
      return;
    }
    if (method !== undefined) {
      this.#handleNotification(method, object.params);
      return;
    }
    void this.#requirePeer().receive(frame);
  }

  #handleNotification(method: string, params: unknown): void {
    const object = asObject(params) ?? {};
    const turnId = asString(object.turnId) ?? asString(asObject(object.turn)?.id);
    if (method === 'item/started' || method === 'item/completed') {
      this.#steers.observe(object.threadId, object.turnId, object.item);
      if (turnId !== undefined && this.#completedTurns.has(turnId)) return;
    }
    // Before the check of the turn: that Codex has given up must reach the client, whatever turn it names.
    if (method === 'error' || method === 'warning') { this.#tell(method, object); return; }
    if (this.#activeTurn !== null && turnId !== undefined && turnId !== this.#activeTurn) {
      this.#recordUnmapped(`Codex notification belongs to another turn: ${method}`, { method, params });
      return;
    }
    // The turn goes on: what Codex says of its next wait is news again.
    if (method.startsWith('item/') || method.startsWith('turn/')) { this.#toldErrors.clear(); this.#commandBegan = true; }
    if (!KNOWN_NOTIFICATIONS.has(method)) {
      this.#recordUnmapped(`unmapped Codex notification: ${method}`, { method, params });
      return;
    }
    switch (method) {
      case 'serverRequest/resolved': {
        const id = object.requestId;
        if (typeof id === 'number' || typeof id === 'string') this.#pendingApprovals.get(String(id))?.resolved();
        else this.#recordUnmapped('serverRequest/resolved omitted requestId', object);
        return;
      }
      case 'item/commandExecution/outputDelta': {
        const itemId = asString(object.itemId);
        if (itemId === undefined || typeof object.delta !== 'string') {
          this.#recordUnmapped('command output delta omitted itemId or string delta', object);
          return;
        }
        // ACP content replaces the collection; it is not a delta. Bound the retained preview per command.
        const previous = this.#commandOutputs.get(itemId);
        const combined = (previous?.text ?? '') + object.delta;
        const truncated = combined.length > MAX_COMMAND_OUTPUT_CHARS;
        this.#commandOutputs.set(itemId, {
          text: combined.slice(-MAX_COMMAND_OUTPUT_CHARS), truncated: truncated || previous?.truncated === true,
        });
        if (truncated && previous?.truncated !== true) {
          this.#recordUnmapped('command output preview truncated to the last 1000000 characters', { itemId });
        }
        // Coalesce replacement snapshots so many small deltas cannot flood the client with the full preview.
        if (!this.#commandOutputTimers.has(itemId)) {
          const timer = setTimeout(() => {
            this.#commandOutputTimers.delete(itemId);
            const output = this.#commandOutputs.get(itemId);
            if (output !== undefined) this.#emit({ sessionUpdate: 'tool_call_update', toolCallId: itemId,
              content: textToolContent(output.text) });
          }, COMMAND_OUTPUT_INTERVAL_MS);
          timer.unref();
          this.#commandOutputTimers.set(itemId, timer);
        }
        return;
      }
      case 'model/rerouted': {
        // Codex switched model mid-session (`fromModel` -> `toModel`): the client's model is now the new one.
        const to = asString(object.toModel);
        if (this.#options.nativeTools === 'none') {
          try { assertRestrictedModel(to); }
          catch (cause) {
            this.#shutdown('SIGTERM');
            this.#events.onProtocolError?.(cause instanceof CodexNativeToolsRefused ? cause.message : safeError('Codex restriction refused a model reroute', cause, this.#secrets));
            this.#finishTurn({ stopReason: null, isError: true, raw: 'nativeTools restriction refused model reroute' });
            return;
          }
        }
        if (to === undefined || to.length === 0) this.#recordUnmapped('model/rerouted omitted toModel', object);
        else this.#reportModel(to);
        return;
      }
      case 'thread/started': {
        const thread = asObject(object.thread);
        if (thread !== undefined && 'id' in thread) this.#setThreadId(thread.id);
        else this.#recordUnmapped('thread/started omitted thread.id', object);
        return;
      }
      case 'thread/status/changed': {
        const status = asObject(object.status);
        const flags = Array.isArray(status?.activeFlags) ? status.activeFlags : [];
        if (flags.includes('waitingOnApproval')) {
          this.#emit({ sessionUpdate: 'notice', notice: { level: 'info', message: 'Codex is waiting for permission.' } });
        }
        this.#recordUnmapped('thread/status/changed has no other ACP mapping', object);
        return;
      }
      case 'turn/started': {
        const id = asString(asObject(object.turn)?.id);
        if (id !== undefined) {
          this.#activeTurn = id;
          this.#turnInFlight = true;
          this.#publishActiveTurn();
          this.#sendPendingCancel(id);
        } else this.#recordUnmapped('turn/started omitted turn.id', object);
        return;
      }
      case 'turn/completed': {
        const turn = asObject(object.turn) ?? {};
        const id = asString(turn.id) ?? this.#activeTurn;
        const status = asString(turn.status) ?? 'failed';
        if (turn.status === undefined) this.#recordUnmapped('turn/completed omitted status', object);
        else if (!['completed', 'interrupted', 'canceled', 'cancelled', 'failed'].includes(status)) {
          this.#recordUnmapped('turn/completed had an unknown status', object);
        }
        if (id === null || id === undefined) {
          this.#recordUnmapped('turn/completed did not contain a turn id', object);
          return;
        }
        if (object.threadId === this.#threadId && turn.id === id && typeof turn.status === 'string' && safeNativeId(id)
          && ['completed', 'interrupted', 'canceled', 'cancelled', 'failed'].includes(status)) {
          this.#steers.end(id, status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'interrupted');
        } else this.#steers.gap(id);
        if (status === 'completed') {
          // Codex can finish a turn after it took the interrupt: it then answers `{}` and still reports `completed`. A turn
          // that was open when the host cancelled ends cancelled all the same; `raw` keeps Codex's own status. A cancel
          // that waits for the turn's id is for this turn too: no other one can be open. Once Codex has refused every
          // interrupt, the host knows that its cancel failed, and a turn that ran to its end is not reported as cancelled.
          const cancelled = (this.#cancellingTurn === id && this.#standingInterrupts.size > 0) || this.#pendingCancel !== null;
          this.#finishTurn({ stopReason: cancelled ? 'cancelled' : 'end_turn', isError: false, raw: status }, id);
        } else if (status === 'interrupted' || status === 'canceled' || status === 'cancelled') {
          this.#finishTurn({ stopReason: 'cancelled', isError: false, raw: status }, id);
        } else {
          // The reason rides on the outcome (tynn #791): a usage limit read as an ordinary failure was never resumed.
          // Its provider message and details are untrusted text: bounded, marked, and never holding the login key.
          const failure = codexFailureOf(turn.error, { redact: this.#secrets });
          this.#finishTurn({ stopReason: null, isError: true, raw: status, ...(failure === undefined ? {} : { failure }) }, id);
        }
        return;
      }
      case 'item/started':
      case 'item/completed':
        this.#mapItem(asObject(object.item) ?? {}, undefined, method === 'item/completed');
        return;
      case 'item/agentMessage/delta':
        {
          const itemId = asString(object.itemId);
          if (itemId !== undefined) {
            this.#messageDeltas.add(itemId);
            this.#activeItemIds.add(itemId);
            this.#pauseTurnDeadline();
          } else this.#recordUnmapped('item/agentMessage/delta omitted itemId', object);
        }
        if (typeof object.delta !== 'string') {
          this.#recordUnmapped('item/agentMessage/delta omitted string delta', object);
          return;
        }
        this.#emit({
          sessionUpdate: 'agent_message_chunk',
          ...(typeof object.itemId === 'string' ? { messageId: object.itemId } : {}),
          content: { type: 'text', text: object.delta },
        });
        return;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        {
          const itemId = asString(object.itemId);
          if (itemId !== undefined) {
            this.#reasoningDeltas.add(itemId);
            this.#activeItemIds.add(itemId);
            this.#pauseTurnDeadline();
          } else this.#recordUnmapped(`${method} omitted itemId`, object);
        }
        if (typeof object.delta !== 'string') {
          this.#recordUnmapped(`${method} omitted string delta`, object);
          return;
        }
        this.#emit({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: object.delta },
        });
        return;
      case 'turn/plan/updated':
        this.#emitPlan(object.plan, 'plan');
        return;
      case 'turn/plan/delta':
        // Not forwarded (G-362). ACP's `plan_update` replaces a whole plan by id and may be sent only to a client that
        // advertised plan updates; a delta fits neither. Codex 0.163.0 sends its plan whole, through turn/plan/updated.
        this.#recordUnmapped('turn/plan/delta is not a plan snapshot', object);
        return;
      case 'thread/tokenUsage/updated':
        this.#emitUsage(object.tokenUsage);
        return;
      case 'account/rateLimits/updated':
        this.#emitRateLimit(object.rateLimits, true);
        return;
      case 'mcpServer/startupStatus/updated': {
        // genie#1202. Measured on codex-cli 0.163.0: a server whose tools/list fails reports starting ->
        // failed (with the error), retries once, and fails again. Emitted as the FULL current list, so a host
        // never has to merge partial updates to know where every server stands.
        const report = codexStartupReport(object);
        if (report === undefined) {
          this.#recordUnmapped('mcpServer/startupStatus/updated omitted a server name', object);
          return;
        }
        this.#mcpReports.set(report.name, report);
        this.#emit(withMeta(
          { sessionUpdate: 'notice', notice: { level: report.status === 'failed' ? 'warning' : 'debug', message: `MCP server ${report.name}: ${report.status}` } },
          { [META_MCP_SERVERS]: [...this.#mcpReports.values()] },
        ));
        return;
      }
      default:
        this.#emit({ sessionUpdate: 'subagent_update', ...publicFields(object) });
    }
  }

  #mapItem(item: Record<string, unknown>, replayState?: ReplayState, completed = false): void {
    const replay = replayState !== undefined;
    // This context is explicit/synchronous; live notifications during awaited history reads keep their own provenance.
    const emit = (update: AcpUpdate) => this.#emit(replay ? withMeta(update, { [META_REPLAY]: true }) : update);
    const diagnostic = (reason: string, frame: unknown) => this.#recordUnmapped(reason, frame, replayState);
    const type = asString(item.type) ?? 'unknown';
    const emitTool = (update: AcpUpdate, edits?: readonly FileEdit[]): void => {
      // Separate snapshots also keep application callbacks from mutating retained native items.
      let projected: { update: AcpUpdate; notice?: AcpUpdate };
      try {
        const legacy = structuredClone(update);
        delete legacy.name; // This name is additive in 0.39; all 0.38 tool fields keep their original order and values.
        const required = withMeta({ ...legacy, ...(Object.hasOwn(update, 'name') ? { name: update.name } : {}) }, { [META_NATIVE_ITEM_TYPE]: type });
        projected = projectBudgetedToolMeta(legacy, required, { [META_NATIVE_ITEM]: structuredClone(item),
          ...(edits === undefined ? {} : { [META_FILE_EDITS]: edits }) });
      }
      catch (cause) { if (cause instanceof DOMException && cause.name === 'DataCloneError') { diagnostic('Codex tool item could not be copied', { type }); return; } throw cause; }
      emit(projected.update);
      if (projected.notice !== undefined) emit(projected.notice);
    };
    const id = asString(item.id) ?? asString(item.itemId) ?? `codex-${type}-${++this.#itemSequence}`;
    const finished = completed || replay;
    const toolUpdate = completed && !replay ? 'tool_call_update' : 'tool_call';
    if (!replay) {
      if (completed) {
        this.#activeItemIds.delete(id);
        this.#resumeTurnDeadlineIfReady(true);
      } else {
        this.#activeItemIds.add(id);
        this.#pauseTurnDeadline();
      }
    }
    // Message and reasoning items have no status field in ThreadItem; lifecycle comes from item/completed.
    if (finished && item.status !== undefined && !['completed', 'failed', 'declined', 'canceled', 'cancelled', 'exited', 'interrupted'].includes(asString(item.status) ?? '')) {
      diagnostic('completed Codex item had an unknown status', item);
    }
    if (type === 'userMessage') {
      if (replay || completed) {
        const text = textFromContent(item.content);
        if (text.length > 0) emit({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } });
        else diagnostic('Codex userMessage had no text content', item);
      }
      return;
    }
    if (type === 'agentMessage') {
      if (replay) {
        const text = asString(item.text) ?? '';
        if (text.length > 0) emit({ sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } });
        else diagnostic('replayed agentMessage had no text', item);
      } else if (completed) {
        const hadDeltas = this.#messageDeltas.delete(id);
        const text = asString(item.text) ?? '';
        if (!hadDeltas && text.length > 0) {
          emit({ sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } });
        } else if (!hadDeltas) {
          diagnostic('completed agentMessage had no text or deltas', item);
        }
      }
      return;
    }
    if (type === 'reasoning') {
      const summaryText = Array.isArray(item.summary) ? item.summary.map(textFromContent).join('') : '';
      const summary = summaryText || (Array.isArray(item.content) ? item.content.map(textFromContent).join('') : '');
      if (replay) {
        if (summary.length > 0) emit({ sessionUpdate: 'agent_thought_chunk', messageId: id, content: { type: 'text', text: summary } });
        else diagnostic('replayed reasoning item had no summary', item);
      } else if (completed) {
        const hadDeltas = this.#reasoningDeltas.delete(id);
        if (!hadDeltas && summary.length > 0) {
          emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: summary } });
        } else if (!hadDeltas) {
          diagnostic('completed reasoning item had no summary or deltas', item);
        }
      }
      return;
    }

    if (type === 'commandExecution' || type === 'execCommand') {
      const command = asString(item.command) ?? '';
      const output = asString(item.aggregatedOutput) ?? (!replay ? this.#commandOutputs.get(id)?.text : undefined);
      if (finished && !replay) this.#clearCommandOutput(id);
      emitTool({
        sessionUpdate: toolUpdate,
        toolCallId: id,
        name: 'shell',
        title: command.length === 0 ? 'Run command' : stripAnsiControlSequences(command).text,
        kind: 'execute',
        status: finished ? statusOf(item.status, item.exitCode) : 'in_progress',
        rawInput: { ...(command.length === 0 ? {} : { command }), ...(item.cwd === undefined ? {} : { cwd: item.cwd }) },
        ...(finished ? { rawOutput: {
          ...(output === undefined ? {} : { output }),
          ...(item.exitCode === undefined ? {} : { exitCode: item.exitCode }),
          ...(item.durationMs === undefined ? {} : { durationMs: item.durationMs }),
        } } : {}),
        ...(finished && output !== undefined ? { content: textToolContent(output) } : {}),
      });
      return;
    }

    if (type === 'fileChange' || type === 'patchApply') {
      if (!finished) this.#items.set(id, item);
      const changes = item.changes ?? item.fileChanges ?? item.patch;
      if (changes === undefined) diagnostic('Codex file-change item omitted changes', item);
      let edits: readonly FileEdit[] | undefined;
      if (changes !== undefined) {
        try { edits = codexFileEdits(changes, this.#options.cwd); }
        catch (cause) { if (!(cause instanceof FileEditRefused)) throw cause; diagnostic('Codex file changes could not be represented as workspace diffs', { type, itemId: id }); }
      }
      emitTool({
        sessionUpdate: toolUpdate,
        toolCallId: id,
        name: 'edit',
        title: 'Apply file changes',
        kind: 'edit',
        status: finished ? statusOf(item.status) : 'in_progress',
        ...(changes === undefined ? {} : { rawInput: changes }),
      }, edits);
      if (completed) this.#items.delete(id);
      return;
    }

    if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
      const tool = asString(item.tool) ?? asString(item.name), server = asString(item.server);
      const name = type === 'mcpToolCall' ? server && tool ? server + '.' + tool : undefined : tool || undefined;
      const output = type === 'mcpToolCall'
        ? item.result ?? item.error
        : { contentItems: item.contentItems ?? null, success: item.success ?? null };
      const result = asObject(item.result);
      const content = type === 'mcpToolCall'
        ? result?.content
        : Array.isArray(item.contentItems) ? item.contentItems.map((entry) => {
          const value = asObject(entry);
          return value?.type === 'inputText' ? { type: 'text', text: value.text } : entry;
        }) : undefined;
      // Only text blocks have the same shape on both protocols. Preserve all other result types in rawOutput.
      const text = Array.isArray(content) ? content.flatMap((entry) => {
        const value = asObject(entry);
        return value?.type === 'text' && typeof value.text === 'string' ? textToolContent(value.text) : [];
      }) : [];
      const errorMessage = asString(asObject(item.error)?.message);
      if (errorMessage !== undefined) text.push(...textToolContent(errorMessage));
      emitTool({
        sessionUpdate: toolUpdate,
        toolCallId: id,
        ...(name === undefined ? {} : { name }),
        title: stripAnsiControlSequences(asString(item.tool) ?? asString(item.name) ?? 'Tool call').text,
        status: finished ? (item.success === false || item.error != null ? 'failed' : statusOf(item.status)) : 'in_progress',
        ...(item.arguments === undefined ? {} : { rawInput: item.arguments }),
        ...(finished && output !== undefined ? { rawOutput: output } : {}),
        ...(finished && text.length > 0 ? { content: text } : {}),
      });
      return;
    }

    if (type === 'contextCompaction') {
      // The item is the only source: Codex 0.163.0 has no other message that starts a compaction.
      if (!replay) {
        const known = this.#compactions.get(id);
        // Started already, or ended already: completed, or cut off and closed below. One start and one end for each id.
        if (known === 'ended' || (known === 'open' && !completed)) return;
        // Codex starts every item it completes. Without the start there is nothing to end, and none is made up.
        if (known === undefined && completed) { diagnostic('completed Codex compaction had no start', item); return; }
        this.#compactions.set(id, completed ? 'ended' : 'open');
      }
      emit({ sessionUpdate: 'compaction_update', compactionId: id, ...(replay ? { itemId: id } : {}), status: finished ? 'completed' : 'in_progress' });
      return;
    }

    // Deliberately record both lifecycle points: their payloads differ,
    // because completion adds status and exitCode; unknown types need both.
    // This is useful evidence precisely because the item type is unknown.
    diagnostic(`unmapped Codex item: ${type}`, item);
  }

  async #handleApproval(id: string | number, method: string, value: unknown): Promise<void> {
    const params = asObject(value) ?? {};
    const approvalKey = String(id);
    if (this.#pendingApprovals.has(approvalKey)) {
      this.#recordUnmapped('duplicate active Codex approval request id', { method, id });
      // Reuse of an active id is invalid. Cancel and answer the original once;
      // replying separately here would put two responses on the same request id.
      this.#pendingApprovals.get(approvalKey)?.cancel();
      return;
    }

    let settle!: (result: Record<string, unknown> | null) => void;
    let settled = false;
    let cleared = false;
    const resultPromise = new Promise<Record<string, unknown> | null>((resolve) => {
      settle = resolve;
    });
    if (this.#pendingApprovals.size === 0) this.#pauseTurnDeadline();
    const release = () => {
      this.#pendingApprovals.delete(approvalKey);
      this.#resumeTurnDeadlineIfReady();
    };
    const finish = (result: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      // Keep the request cancellable until its response is actually sent, including across this await.
      settle(result);
    };
    this.#pendingApprovals.set(approvalKey, {
      resolved: () => {
        if (cleared) return;
        cleared = true;
        settled = true;
        release();
        settle(null);
      },
      cancel: () => {
        if (cleared) return;
        cleared = true;
        settled = true;
        release();
        try {
          // Send before closing the socket. Resolving a promise here would let
          // shutdown close the transport before the continuation runs.
          this.#transport?.send({ jsonrpc: '2.0', id, result: cancelApprovalResult(method) });
        } catch {
          // The peer is already gone; local settlement still releases ACP.
        }
        settle(null);
      },
    });

    const { request, choices } = this.#permissionRequest(method, params);
    let permissionPromise: Promise<PermissionOutcome> | undefined;
    try {
      permissionPromise = this.#events.onRequestPermission?.(request);
    } catch {
      finish(cancelApprovalResult(method));
    }
    if (permissionPromise === undefined) {
      finish(cancelApprovalResult(method));
    } else {
      void permissionPromise
        .then((outcome) => finish(codexDecision(method, outcome, choices)))
        .catch(() => finish(cancelApprovalResult(method)));
    }

    const result = await resultPromise;
    if (result === null || cleared) return;
    cleared = true;
    release();
    try {
      this.#transport?.send({ jsonrpc: '2.0', id, result });
    } catch {
      // Transport death is reported separately and the approval has already
      // been settled locally, so it cannot keep an ACP turn parked.
    }
  }

  #permissionRequest(method: string, params: Record<string, unknown>): {
    request: PermissionRequest;
    choices: Map<string, Choice>;
  } {
    const choices = new Map<string, Choice>();
    const options: Record<string, unknown>[] = [];
    const add = (
      optionId: string,
      name: string,
      kind: string,
      decision: unknown,
      meta?: Record<string, unknown>,
    ) => {
      const option: Record<string, unknown> = { optionId, name: stripAnsiControlSequences(name).text, kind };
      if (meta !== undefined) option._meta = meta;
      choices.set(optionId, { option, decision });
      options.push(option);
    };

    let toolCallId = asString(params.itemId) ?? asString(params.callId) ?? asString(params.approvalId) ??
      `codex-permission-${++this.#approvalSequence}`;
    let toolTitle = 'Codex requests permission';
    let rawInput: unknown = undefined;
    let reason = asString(params.reason);

    if (method === 'item/commandExecution/requestApproval') {
      toolTitle = asString(params.command) ?? 'Run command';
      const network = asObject(params.networkApprovalContext);
      if (typeof network?.host === 'string' && typeof network.protocol === 'string') {
        toolTitle = `Allow network access to ${network.host} (${network.protocol})`;
      } else if (params.kind === 'writeStdin') {
        toolTitle = `Send input to terminal: ${asString(params.command) ?? ''}`;
      }
      toolCallId = asString(params.itemId) ?? toolCallId;
      rawInput = {
        ...(params.command === undefined ? {} : { command: params.command }),
        ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
        ...(params.kind === undefined ? {} : { kind: params.kind }),
        ...(params.environmentId === undefined ? {} : { environmentId: params.environmentId }),
        ...(params.additionalPermissions === undefined ? {} : { additionalPermissions: params.additionalPermissions }),
        ...(params.commandActions === undefined ? {} : { commandActions: params.commandActions }),
        ...(params.networkApprovalContext === undefined ? {} : { networkApprovalContext: params.networkApprovalContext }),
        ...(params.proposedNetworkPolicyAmendments === undefined
          ? {}
          : { proposedNetworkPolicyAmendments: params.proposedNetworkPolicyAmendments }),
      };
      const amendment = stringArray(params.proposedExecpolicyAmendment);
      // 0.163.0's generated request omits availableDecisions: the response enum defines the standard choices. Servers can still
      // explicitly restrict them. Never treat an empty or unknown explicit list as permission to invent grants.
      const offered: unknown[] = params.availableDecisions === undefined || params.availableDecisions === null
        ? ['accept', 'acceptForSession', 'decline', 'cancel',
          ...(amendment === undefined ? [] : [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } }]),
          ...(Array.isArray(params.proposedNetworkPolicyAmendments)
            ? params.proposedNetworkPolicyAmendments.map((rule) => ({ applyNetworkPolicyAmendment: { network_policy_amendment: rule } })) : []),
        ]
        : Array.isArray(params.availableDecisions) ? params.availableDecisions : [];
      let networkChoice = 0;
      for (const decision of offered) {
        if (decision === 'accept') add('codex-accept', 'Allow once', 'allow_once', 'accept');
        else if (decision === 'acceptForSession') {
          add('codex-accept-session', 'Allow for this session', 'allow_always', 'acceptForSession');
        } else if (decision === 'cancel') add('codex-cancel', 'Reject', 'reject_once', 'cancel');
        else if (decision === 'decline') add('codex-decline', 'Reject and continue', 'reject_once', 'decline');
        else if (isObject(decision) && isObject(decision.acceptWithExecpolicyAmendment)) {
          const argv = stringArray(
            asObject(decision.acceptWithExecpolicyAmendment)?.execpolicy_amendment,
          ) ?? amendment;
          if (argv !== undefined) {
            add(
              'codex-accept-amendment',
              'Allow and remember this command',
              'allow_always',
              { acceptWithExecpolicyAmendment: { execpolicy_amendment: argv } },
              { [META_EXEC_POLICY_AMENDMENT]: argv },
            );
          } else {
            this.#recordUnmapped('Codex execpolicy amendment omitted its argv', { method, params });
          }
        } else if (isObject(decision) && isObject(decision.applyNetworkPolicyAmendment)) {
          const rule = asObject(asObject(decision.applyNetworkPolicyAmendment)?.network_policy_amendment);
          if (typeof rule?.host === 'string' && (rule.action === 'allow' || rule.action === 'deny')) {
            add(`codex-network-${networkChoice++}`, `${rule.action === 'allow' ? 'Allow' : 'Deny'} ${rule.host} and remember`,
              rule.action === 'allow' ? 'allow_always' : 'reject_always',
              { applyNetworkPolicyAmendment: { network_policy_amendment: { host: rule.host, action: rule.action } } });
          } else this.#recordUnmapped('Codex network policy amendment omitted host or action', { method });
        } else this.#recordUnmapped('unmapped Codex command approval decision', { method, decision });
      }
    } else if (method === 'item/fileChange/requestApproval') {
      const item = this.#items.get(toolCallId);
      toolTitle = 'Apply file changes';
      rawInput = item?.changes ?? item?.fileChanges ?? { grantRoot: params.grantRoot ?? null };
      add('codex-accept', 'Allow once', 'allow_once', 'accept');
      add('codex-accept-session', 'Allow for this session', 'allow_always', 'acceptForSession');
      add('codex-decline', 'Reject', 'reject_once', 'decline');
      add('codex-cancel', 'Cancel request', 'reject_once', 'cancel');
    } else if (method === 'item/permissions/requestApproval') {
      toolTitle = 'Request additional permissions';
      rawInput = params.permissions;
      add('codex-grant-turn', 'Allow for this turn', 'allow_once', { permissions: params.permissions, scope: 'turn' });
      add('codex-grant-session', 'Allow for this session', 'allow_always', {
        permissions: params.permissions,
        scope: 'session',
      });
      add('codex-deny', 'Reject', 'reject_once', { permissions: {}, scope: 'turn' });
    } else {
      const isPatch = method === 'applyPatchApproval';
      toolTitle = isPatch ? 'Apply file changes' : asString(params.command) ?? 'Run command';
      toolCallId = asString(params.callId) ?? toolCallId;
      rawInput = isPatch ? params.fileChanges : { command: params.command, cwd: params.cwd };
      add('codex-approve', 'Allow once', 'allow_once', { decision: 'approved' });
      add('codex-approve-session', 'Allow for this session', 'allow_always', { decision: 'approved_for_session' });
      add('codex-deny', 'Reject and continue', 'reject_once', { decision: { denied: { rejection: 'Declined by user' } } });
      add('codex-abort', 'Cancel this turn', 'reject_once', { decision: 'abort' });
    }

    if (options.length === 0) {
      const fallback = method === 'item/permissions/requestApproval'
        ? { permissions: {}, scope: 'turn' }
        : method === 'applyPatchApproval' || method === 'execCommandApproval'
          ? { decision: 'abort' }
          : 'cancel';
      add('codex-cancel', 'Reject', 'reject_once', fallback);
      this.#recordUnmapped('Codex approval had no recognised available decisions', { method, params });
    }
    const sanitizedTitle = stripAnsiControlSequences(toolTitle);
    const sanitizedReason = reason === undefined ? undefined : stripAnsiControlSequences(reason);
    const toolCall: Record<string, unknown> = {
      toolCallId,
      title: sanitizedTitle.text,
      status: 'pending',
      ...(method.includes('commandExecution') || method === 'execCommandApproval'
        ? { kind: 'execute' }
        : method.includes('fileChange') || method === 'applyPatchApproval'
          ? { kind: 'edit' }
          : {}),
      ...(rawInput === undefined ? {} : { rawInput }),
    };
    const request: PermissionRequest = {
      toolCall,
      options,
      _meta: {
        'particle.academy/codex_permission_method': method,
        ...(sanitizedReason === undefined ? {} : { reason: sanitizedReason.text }),
        ...(sanitizedTitle.changed || sanitizedReason?.changed === true
          ? { providerTextSanitized: true }
          : {}),
      },
    };
    return { request, choices };
  }

  #apiKeySession(): boolean {
    return this.#options.credentials?.mode === 'apiKey';
  }

  /**
   * The neutral reading's `_meta`, or nothing for a sparse update with no window and no limit: Codex says to merge
   * those into the last read, so emitting an empty reading would replace a real gauge with a blank one.
   */
  #rateLimitReadingMeta(value: unknown, sparse: boolean): Record<string, unknown> {
    const asOfMs = Date.now();
    if (this.#apiKeySession()) return { [META_RATE_LIMIT_READING]: unsupportedRateLimitReading(asOfMs) };
    const reading = codexRateLimitReading(value, asOfMs, { sparse });
    if (sparse && reading.state === 'reported' && reading.windows.length === 0 && !reading.limited) return {};
    return { [META_RATE_LIMIT_READING]: reading };
  }

  #emitRateLimit(value: unknown, sparse = false): void {
    const read = readCodexRateLimit(value);
    const readingMeta = this.#rateLimitReadingMeta(value, sparse);
    if (!read.ok) {
      this.#recordUnmapped(read.reason, { method: 'account/rateLimits' }, undefined, readingMeta);
      return;
    }
    this.#emit(
      withMeta(
        {
          sessionUpdate: 'notice',
          notice: {
            level: read.limit.ordinaryUsageAllowed === false ? 'warning' : 'info',
            message: codexRateLimitNotice(read.limit),
          },
        },
        { [META_RATE_LIMIT]: read.limit, ...readingMeta },
      ),
    );
  }

  #emitUsage(value: unknown): void {
    const usage = asObject(value);
    const total = asObject(usage?.total);
    if (total === undefined) {
      this.#recordUnmapped('thread/tokenUsage/updated omitted total', value);
      return;
    }
    if (!isNonNegativeInt(total.inputTokens)) {
      this.#recordUnmapped('thread/tokenUsage/updated total.inputTokens expected a non-negative integer', value);
      return;
    }
    if (!isNonNegativeInt(total.outputTokens)) {
      this.#recordUnmapped('thread/tokenUsage/updated total.outputTokens expected a non-negative integer', value);
      return;
    }
    if (!Number.isSafeInteger(total.inputTokens + total.outputTokens)) {
      this.#recordUnmapped('thread/tokenUsage/updated total token sum exceeds a safe integer', value);
      return;
    }
    for (const field of ['cachedInputTokens', 'reasoningOutputTokens'] as const) {
      if (total[field] !== undefined && total[field] !== null && !isNonNegativeInt(total[field])) {
        this.#recordUnmapped(`thread/tokenUsage/updated total.${field} expected a non-negative integer or null`, value);
        return;
      }
    }
    const contextWindow = typeof usage?.modelContextWindow === 'number' ? usage.modelContextWindow : undefined;
    if (contextWindow === undefined || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
      this.#recordUnmapped('thread/tokenUsage/updated modelContextWindow expected a positive safe integer', value);
      return;
    }
    // `used` is how full the context is, which is the LAST request's total -- Codex's own definition
    // (codex-rs/tui/src/token_usage.rs: for `last_token_usage`, total_tokens "is the latest active context size; for
    // `total_token_usage`, this is the accumulated session total"). The thread total re-counts the context on every
    // request and outgrows the window; it stays in _meta, where it is right for cost.
    const last = asObject(usage?.last);
    if (last === undefined || !isNonNegativeInt(last.totalTokens)) {
      this.#recordUnmapped('thread/tokenUsage/updated last.totalTokens expected a non-negative integer', value);
      return;
    }
    this.#emit({
      sessionUpdate: 'usage_update',
      used: last.totalTokens,
      size: contextWindow,
      _meta: {
        // The namespaced split (issue #3), with its scope: Codex's figures are the thread's running totals.
        [META_USAGE]: {
          scope: 'thread',
          inputTokens: total.inputTokens,
          outputTokens: total.outputTokens,
          cachedInputTokens: total.cachedInputTokens ?? null,
          reasoningOutputTokens: total.reasoningOutputTokens ?? null,
        },
        // The earlier bare keys, kept so a client reading them does not break.
        inputTokens: total.inputTokens,
        outputTokens: total.outputTokens,
        cachedInputTokens: total.cachedInputTokens ?? null,
        reasoningOutputTokens: total.reasoningOutputTokens ?? null,
      },
    });
  }

  #emitPlan(value: unknown, sessionUpdate: string): void {
    if (!Array.isArray(value)) {
      this.#recordUnmapped('turn/plan/updated omitted plan array', value);
      return;
    }
    const entries = value.map((entry, index) => {
      const object = asObject(entry) ?? {};
      const status = asString(object.status);
      const modelTitle = asString(object.step) ?? asString(object.title);
      if (status !== 'completed' && status !== 'inProgress' && status !== 'pending') {
        this.#recordUnmapped('turn/plan/updated entry had an unknown status', entry);
      }
      return {
        // Model text, shown beside host plans that use the `(you)` and `[failed]` labels: cleaned and prefixed the same
        // way, so it never stands where a label stands. A step with no text is named by the host, not the model.
        content: modelTitle === undefined ? `Step ${index + 1}` : planTitle(modelTitle),
        // Required by ACP (G-362): a client built from the schema drops an entry without one. Codex has no priority.
        priority: PLAN_ENTRY_PRIORITY,
        status: status === 'completed' ? 'completed' : status === 'inProgress' ? 'in_progress' : 'pending',
      };
    });
    this.#emit({ sessionUpdate, entries });
  }

  #setThreadId(id: unknown): void {
    if (!isValidCliSessionId(id)) {
      this.#events.onProtocolError?.('invalid thread.id: rejected Codex CLI session id shape');
      return;
    }
    if (this.#threadId !== null && this.#threadId !== id) {
      this.#recordUnmapped('Codex thread id changed during a session', { previous: this.#threadId, current: id });
      return;
    }
    this.#threadId = id;
    this.cliSessionId = id;
    if (this.#sessionUpdateSent) return;
    this.#sessionUpdateSent = true;
    this.#emit(
      withMeta(
        { sessionUpdate: 'notice', notice: { level: 'debug', message: 'Codex session started' } },
        { [META_CLI_SESSION_ID]: id },
      ),
    );
  }

  /** The model in use, as Codex named it; nothing when it did not. */
  #reportModel(model: string | undefined): void {
    if (this.#options.nativeTools === 'none') assertRestrictedModel(model);
    if (model === undefined || model.length === 0) return;
    this.#currentModelId = model;
    this.#emit(withMeta({ sessionUpdate: 'notice', notice: { level: 'debug', message: 'model' } }, { [META_MODEL]: model }));
  }

  get #secrets(): readonly string[] {
    return this.#loginKey === null ? [] : [this.#loginKey];
  }

  /**
   * The texts of every `error` (also `lastError`) in a frame that is passed on as it came, cleaned as they are everywhere
   * else. A text under the name of a secret is one: it is replaced whole.
   */
  #cleanErrors(value: unknown, inError = false, isSecret = false): unknown {
    if (typeof value === 'string') return !inError || value === '' ? value : isSecret ? REDACTED : cleanProviderText(value, this.#secrets);
    if (Array.isArray(value)) return value.map((entry) => this.#cleanErrors(entry, inError, isSecret));
    const object = asObject(value);
    return object === undefined ? value
      : Object.fromEntries(Object.entries(object).map(([key, entry]) => [key, this.#cleanErrors(entry, inError || /error$/i.test(key), isSecret || isSecretName(key))]));
  }

  /** Codex's refusal of a request, for a host that gets the error itself: the same class and code, its texts cleaned. */
  #cleanRefusal(cause: unknown): unknown {
    if (!(cause instanceof RpcError)) return cause;
    const data = nestedDeeper(cause.data, MAX_UNMAPPED_DEPTH) ? TOO_DEEP : this.#cleanErrors(cause.data, true);
    return new RpcError(cause.code, cleanProviderText(cause.message, this.#secrets), data);
  }

  /** Codex's own `error` or `warning`, as a notice a client can show. Its text comes from outside. */
  #tell(type: 'error' | 'warning', params: Record<string, unknown>): void {
    const error = type === 'error' ? asObject(params.error) ?? {} : {};
    const clean = (value: unknown) => (asString(value) ? cleanProviderText(value as string, this.#secrets) : undefined);
    const message = clean(type === 'error' ? error.message : params.message), details = clean(error.additionalDetails);
    const info = error.codexErrorInfo, code = asString(info) ?? Object.keys(asObject(info) ?? {})[0];
    const willRetry = type === 'error' && typeof params.willRetry === 'boolean' ? params.willRetry : undefined;
    // Only the turn that is running: a late error must not be read as the next turn's, nor name the last one.
    const turnId = type === 'error' && this.#turnInFlight && safeNativeId(params.turnId)
      && (this.#activeTurn === null ? !this.#completedTurns.has(params.turnId) : params.turnId === this.#activeTurn) ? params.turnId : undefined;
    const notice: ProviderNotice = {
      type,
      ...(message === undefined ? {} : { message }),
      ...(details === undefined ? {} : { details }),
      ...(code !== undefined && /^[A-Za-z]\w{0,63}$/.test(code) ? { reason: code } : {}),
      ...(willRetry === undefined ? {} : { willRetry }),
      ...(safeNativeId(params.threadId) ? { threadId: params.threadId } : {}),
      ...(turnId === undefined ? {} : { turnId }),
    };
    // Codex repeats itself for as long as it waits. That it has given up is never held back.
    if (willRetry !== false) {
      const told = type === 'warning' ? this.#toldWarnings : turnId === undefined ? this.#toldOtherErrors : this.#toldErrors;
      const key = JSON.stringify(notice);
      if (told.has(key) || told.size >= MAX_REPEATED_NOTICES) return;
      told.add(key);
    }
    this.#emit(withMeta(
      { sessionUpdate: 'notice', notice: { level: willRetry === false ? 'error' : 'warning', message: message ?? `Codex reported ${type === 'error' ? 'an error' : 'a warning'} without a message.` } },
      { [META_PROVIDER_NOTICE]: notice },
    ));
  }

  #recordUnmapped(reason: string, frame: unknown, replay?: ReplayState, extraMeta: Record<string, unknown> = {}): void {
    if (replay !== undefined) {
      replay.diagnostics++;
      // Keep summary size independent of history length and never copy historical payloads into diagnostic metadata.
      const key = stripAnsiControlSequences(reason).text.slice(0, 200);
      const count = replay.reasons.get(key);
      if (count !== undefined || replay.reasons.size < MAX_REPLAY_DIAGNOSTIC_REASONS) replay.reasons.set(key, (count ?? 0) + 1);
      else replay.omittedDiagnostics++;
      return;
    }
    const safeFrame = nestedDeeper(frame, MAX_UNMAPPED_DEPTH) ? TOO_DEEP : this.#cleanErrors(stripPrivateIdentifiers(frame));
    this.#emit(
      withMeta(
        { sessionUpdate: 'notice', notice: { level: 'debug', message: reason } },
        { [META_UNMAPPED_FRAME]: { reason, frame: safeFrame }, ...extraMeta },
      ),
    );
  }

  /**
   * Whether an interrupt of the host stands for the running turn: one that waits for the turn's id, or that Codex has not
   * refused. Only this makes a compaction that was cut off `cancelled`; what Codex calls the turn does not.
   */
  get #interrupted(): boolean {
    return (this.#cancellingTurn !== null && this.#standingInterrupts.size > 0) || this.#pendingCancel !== null;
  }

  /**
   * Close each compaction that was cut off: its turn or the session ended before Codex completed the item. A host that
   * throws on this keeps back neither the turn's end nor the exit, and kill() and stop() go on.
   */
  #endCompactions(status: 'failed' | 'cancelled'): void {
    for (const [compactionId, state] of this.#compactions) {
      if (state !== 'open') continue;
      this.#compactions.set(compactionId, 'ended');
      // Not through #emit: the driver is closed already when the session ends.
      try { this.#events.onUpdate?.({ sessionUpdate: 'compaction_update', compactionId, status }); }
      catch { try { this.#events.onProtocolError?.('the host threw on the end of a compaction', { recoverable: true }); } catch { /* Nothing left to report it to. */ } }
    }
  }

  #emit(update: AcpUpdate): void {
    if (this.#closed) return;
    this.#events.onUpdate?.(update);
  }

  #sendServerReply(frame: Record<string, unknown>): void {
    try {
      this.#transport?.send(frame);
    } catch {
      this.#events.onProtocolError?.('could not answer Codex server request (transport unavailable)');
    }
  }

  #clearCommandOutput(itemId: string): void {
    clearTimeout(this.#commandOutputTimers.get(itemId));
    this.#commandOutputTimers.delete(itemId);
    this.#commandOutputs.delete(itemId);
  }

  #clearCommandOutputs(): void {
    for (const timer of this.#commandOutputTimers.values()) clearTimeout(timer);
    this.#commandOutputTimers.clear();
    this.#commandOutputs.clear();
  }

  #finishTurn(outcome: TurnOutcome, turnId = this.#activeTurn): void {
    if (turnId !== null && this.#completedTurns.has(turnId)) return;
    if (turnId !== null) {
      this.#completedTurns.add(turnId);
      if (this.#completedTurns.size > 64) {
        const oldest = this.#completedTurns.values().next().value as string | undefined;
        if (oldest !== undefined) this.#completedTurns.delete(oldest);
      }
    }
    if (!this.#turnInFlight && this.#activeTurn === null) return;
    const cut = this.#interrupted ? 'cancelled' : 'failed';
    this.#clearTurnDeadline();
    this.#releasePendingCancel();
    this.#activeTurn = null;
    this.#toldErrors.clear();
    this.#toldOtherErrors.clear();
    this.#cancellingTurn = null;
    this.#standingInterrupts.clear();
    this.#turnInFlight = false;
    // App Server clears its requests on turn completion; a delayed UI answer must never approve a later turn.
    for (const pending of [...this.#pendingApprovals.values()]) pending.resolved();
    this.#items.clear();
    this.#activeItemIds.clear();
    this.#messageDeltas.clear();
    this.#reasoningDeltas.clear();
    this.#clearCommandOutputs();
    this.#publishActiveTurn();
    this.#endCompactions(cut);
    this.#events.onTurnEnd?.(outcome);
  }

  #shutdown(signal: NodeJS.Signals, closeTransport = true): void {
    if (this.#closed) return;
    const cut = this.#interrupted ? 'cancelled' : 'failed';
    this.#closed = true;
    this.#steers.close();
    this.#clearTurnDeadline();
    this.#releasePendingCancel();
    this.#removeImages();
    this.#clearCommandOutputs();
    for (const pending of [...this.#pendingApprovals.values()]) pending.cancel();
    if (closeTransport) this.#transport?.close(signal);
    this.#peer?.fail(new Error('Codex driver stopped'));
    this.#endCompactions(cut);
    this.#events.onExit?.(null, signal);
  }

  #onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#closed) return;
    const cut = this.#interrupted ? 'cancelled' : 'failed';
    this.#closed = true;
    this.#steers.close();
    this.#clearTurnDeadline();
    this.#releasePendingCancel();
    this.#removeImages();
    this.#clearCommandOutputs();
    for (const pending of [...this.#pendingApprovals.values()]) pending.cancel();
    this.#peer?.fail(new Error('Codex app-server exited'));
    this.#endCompactions(cut);
    this.#events.onExit?.(code, signal);
  }

  #requirePeer(): JsonRpcPeer {
    if (this.#peer === null) throw new Error('Codex App Server has not started');
    return this.#peer;
  }

  #noteTurnActivity(method: string | undefined, value: unknown): void {
    if (!this.#turnInFlight) return;
    const params = asObject(value) ?? {};
    const item = asObject(params.item);
    const turn = asObject(params.turn);
    const turnId = asString(params.turnId) ?? asString(item?.turnId) ?? asString(turn?.id);
    if (turnId !== undefined) {
      if (this.#activeTurn === null || turnId === this.#activeTurn) this.#touchTurnDeadline();
      return;
    }
    if (method === 'thread/status/changed' || method?.startsWith('turn/') || method?.startsWith('item/')) {
      this.#touchTurnDeadline();
    }
  }

  #beginTurnDeadline(): void {
    this.#turnDeadlineRemainingMs = this.#turnInactivityTimeoutMs;
    this.#scheduleTurnDeadline();
  }

  #touchTurnDeadline(): void {
    if (!this.#turnInFlight || this.#hasOutstandingWork()) return;
    this.#turnDeadlineRemainingMs = this.#turnInactivityTimeoutMs;
    this.#scheduleTurnDeadline();
  }

  #pauseTurnDeadline(): void {
    if (this.#turnDeadlineTimer === null) return;
    this.#turnDeadlineRemainingMs = Math.max(0, this.#turnDeadlineExpiresAt - Date.now());
    clearTimeout(this.#turnDeadlineTimer);
    this.#turnDeadlineTimer = null;
  }

  #resumeTurnDeadlineIfReady(resetRemaining = false): void {
    if (!this.#turnInFlight || this.#hasOutstandingWork()) return;
    if (resetRemaining) this.#turnDeadlineRemainingMs = this.#turnInactivityTimeoutMs;
    this.#scheduleTurnDeadline();
  }

  #scheduleTurnDeadline(): void {
    if (!this.#turnInFlight || this.#hasOutstandingWork() || this.#closed) return;
    if (this.#turnDeadlineTimer !== null) clearTimeout(this.#turnDeadlineTimer);
    const delay = this.#turnDeadlineRemainingMs;
    this.#turnDeadlineExpiresAt = Date.now() + delay;
    this.#turnDeadlineTimer = setTimeout(() => {
      this.#turnDeadlineTimer = null;
      if (!this.#turnInFlight || this.#hasOutstandingWork()) return;
      const message = `Codex turn inactivity deadline expired after ${this.#turnInactivityTimeoutMs} ms.`;
      this.#emit({ sessionUpdate: 'notice', notice: { level: 'warning', message } });
      this.#recordUnmapped('Codex turn deadline expired', {
        method: 'turn deadline',
        timeoutMs: this.#turnInactivityTimeoutMs,
      });
      this.#finishTurn({ stopReason: null, isError: true, raw: 'turn deadline' });
    }, delay);
  }

  #clearTurnDeadline(): void {
    if (this.#turnDeadlineTimer !== null) clearTimeout(this.#turnDeadlineTimer);
    this.#turnDeadlineTimer = null;
    this.#turnDeadlineRemainingMs = 0;
    this.#turnDeadlineExpiresAt = 0;
  }

  #hasOutstandingWork(): boolean {
    // If this driver adds client-served fs/* or terminal/* calls, their in-flight
    // ACP requests belong here too; a slow client tool is outstanding work.
    return this.#pendingApprovals.size > 0 || this.#activeItemIds.size > 0;
  }
}

function codexDecision(method: string, outcome: PermissionOutcome, choices: Map<string, Choice>): Record<string, unknown> {
  if (outcome.outcome !== 'selected') return cancelApprovalResult(method);
  const choice = choices.get(outcome.optionId);
  if (choice === undefined) return cancelApprovalResult(method);
  if (method === 'item/permissions/requestApproval') {
    return isObject(choice.decision) ? choice.decision : { permissions: {}, scope: 'turn' };
  }
  if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
    const decision = isObject(choice.decision) && 'decision' in choice.decision ? choice.decision.decision : choice.decision;
    // A legacy rejection carries text, so the client's reason replaces the default there. The v2 decisions carry none.
    if (outcome.reason !== undefined && outcome.reason !== '' && isObject(decision) && isObject(decision.denied)) {
      return { decision: { denied: { ...decision.denied, rejection: outcome.reason } } };
    }
    return { decision };
  }
  return { decision: choice.decision };
}

function cancelApprovalResult(method: string): Record<string, unknown> {
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
  if (method === 'applyPatchApproval' || method === 'execCommandApproval') return { decision: 'abort' };
  return { decision: 'cancel' };
}

function isMintedAcpId(id: string): boolean {
  return /^sess_\d+_\d+$/.test(id);
}

/**
 * A provider failure, as text an embedder can show. An RPC error keeps its code AND the app-server's own message:
 * dropping the message hid why a graceful restart died ("a codex app-server error", tynn 2026-10-22). The message is
 * provider text, so terminal control sequences are stripped, secrets are replaced, it is put on one line and bounded;
 * a non-RPC cause still reports only its type, since an arbitrary Error message can carry anything.
 */
function safeError(prefix: string, cause: unknown, secrets: readonly string[]): string {
  if (cause !== null && typeof cause === 'object' && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    const raw = (cause as { message?: unknown }).message;
    const message = typeof raw === 'string'
      // Before and after: a sequence can split a secret, and without it one can run into the word before.
      ? redactProviderText(stripAnsiControlSequences(redactProviderText(raw, secrets)).text, secrets).replace(/\s+/g, ' ').trim().slice(0, 300)
      : '';
    return `${prefix} (RPC code ${typeof code === 'number' ? code : 'unknown'}${message === '' ? '' : `: ${message}`})`;
  }
  return `${prefix} (${cause instanceof Error ? cause.name : typeof cause})`;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return asObject(value) !== undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) return undefined;
  return value as string[];
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((entry) => {
      const object = asObject(entry);
      return asString(object?.text) ?? '';
    })
    .join('');
}

function statusOf(status: unknown, exitCode?: unknown): string {
  if (status === 'failed' || status === 'declined' || (typeof exitCode === 'number' && exitCode !== 0)) {
    return 'failed';
  }
  if (status === 'completed' || (status === 'exited' && exitCode === 0)) return 'completed';
  return 'in_progress';
}

function textToolContent(text: string): Record<string, unknown>[] {
  return [{ type: 'content', content: { type: 'text', text } }];
}

function publicFields(value: Record<string, unknown>): Record<string, unknown> {
  return stripPrivateIdentifiers(value) as Record<string, unknown>;
}

function nestedDeeper(value: unknown, limit: number): boolean {
  let level = [value];
  for (let depth = 0; depth <= limit; depth += 1) {
    level = level.flatMap((entry) => (typeof entry === 'object' && entry !== null ? Object.values(entry) : []));
    if (level.length === 0) return false;
  }
  return true;
}

function stripPrivateIdentifiers(value: unknown, sensitiveContext = false): unknown {
  if (Array.isArray(value)) return value.map((entry) => stripPrivateIdentifiers(entry, sensitiveContext));
  const object = asObject(value);
  if (object === undefined) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(object)) {
    const normalized = key.replace(/[_-]/g, '').toLowerCase();
    if (
      /(?:account|credit|ratelimit|limit).*id$/.test(normalized) ||
      (sensitiveContext && normalized === 'id')
    ) {
      continue;
    }
    const childSensitive =
      sensitiveContext ||
      normalized === 'account' ||
      normalized === 'ratelimit' ||
      normalized === 'ratelimits' ||
      normalized === 'limit' ||
      normalized === 'ratelimitresetcredits' ||
      normalized === 'credit' ||
      normalized === 'credits';
    result[key] = stripPrivateIdentifiers(entry, childSensitive);
  }
  return result;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `string(${value.length})`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `array(${value.length})`;
  return typeof value === 'object' ? 'object' : typeof value;
}

/**
 * Log the app-server in with an API key, under the CODEX_HOME the credentials named: Codex's own
 * `account/login/start { type: 'apiKey' }` (codex-cli 0.163.0's schema; measured to answer `{ type: 'apiKey' }` and
 * announce `authMode: apikey`). Codex accepts any non-empty key here and checks it on the first model call, so a bad
 * key surfaces as that turn's failure. The app-server's own error text is not forwarded: it is not ours to promise it
 * never echoes the key.
 */
export async function loginWithApiKey(peer: JsonRpcPeer, apiKey: string): Promise<void> {
  let result: unknown;
  try {
    result = await peer.request('account/login/start', { type: 'apiKey', apiKey });
  } catch {
    throw new Error('Codex refused the API key login');
  }
  if (asObject(result)?.type !== 'apiKey') throw new Error('Codex did not confirm the API key login');
}

/** Wrap a transport so a remoteControl/* frame is refused before it reaches the transport's own send (G-319). */
export function guardRemoteControl(transport: CodexTransport): CodexTransport {
  return new Proxy(transport, {
    get(target, property) {
      if (property === 'send') {
        return (frame: unknown) => {
          // The custom transport receives the value that was checked, read-only, not the original.
          target.send(JSON.parse(encodeCodexFrame(frame), (_key, value: unknown) => (typeof value === 'object' && value !== null ? Object.freeze(value) : value)));
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
