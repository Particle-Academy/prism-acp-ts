/**
 * Where a value goes when ACP has no field for it.
 *
 * This module is a DECISION, written down, because the alternative is each
 * mapping site deciding separately and three of them deciding differently.
 *
 * ## The rule
 *
 * An ACP field carries only what matches its semantics. Anything else rides in
 * `_meta` under our namespace. **Nothing is silently dropped.**
 *
 * The spec forces half of this and we chose the other half. ACP is explicit
 * that an implementation *"MUST NOT add any custom fields at the root of a type
 * that's part of the specification"* -- every root name is reserved for future
 * protocol versions -- so a non-ACP value cannot be smuggled in beside the real
 * ones. `_meta` is the sanctioned extension slot, allowed on requests,
 * responses, notifications, content blocks and tool calls, with namespaced keys
 * by convention (`zed.dev/debugMode`).
 *
 * What we chose is the part that matters: **a value whose meaning differs from
 * a field's meaning does not go in that field**, even when the types line up.
 * The temptation runs the other way, because putting a number in a number field
 * always looks like a mapping and never looks like a loss.
 *
 * ## The three frames this exists for
 *
 * The Claude CLI emits three things ACP has no home for. Each was a decision,
 * and the reasoning is kept because the wrong choice is plausible in all three.
 *
 * **`signature_delta` -- PRESERVED, and this is the important one.** It is the
 * integrity signature on a thinking block. Dropping it is the easy default: an
 * exhaustive switch over content-block deltas that simply has no case for it
 * looks complete, passes review, and quietly makes every thinking block
 * unverifiable. A mapping can be structurally correct and still destroy the
 * thing a field exists for.
 *
 * **`system/thinking_tokens` -- NOT merged into `usage_update`.** It is an
 * ESTIMATE (`estimated_tokens`, `estimated_tokens_delta`) and `usage_update`
 * reports measured usage. The types are both numbers, which is exactly why this
 * needed deciding rather than doing: a consumer summing estimates alongside
 * measurements gets a figure that is wrong in a way nothing reveals. Same
 * family as reporting `[]` when the truth is `null` -- a confident answer in
 * place of an honest one.
 *
 * **`rate_limit_event` -- a `notice` AND `_meta`.** Being rate-limited is
 * genuinely user-facing, so it earns a notice a human can read; the structured
 * detail also rides in `_meta` so a client can act on it rather than regex a
 * sentence.
 */

/**
 * Our `_meta` namespace.
 *
 * Domain-shaped, following the convention the spec's own examples use, so a key
 * of ours can never collide with a key of theirs or a future protocol field.
 */
import { MAX_LINE_BYTES } from './ndjson.js';

export const META_NS = 'particle.academy';

/**
 * Keys ACP reserves at the root of `_meta` for W3C trace context.
 *
 * Listed so {@link metaKey} can refuse to shadow one. Nothing here namespaces
 * these, which is precisely why a careless `_meta` writer could stamp on them.
 */
export const RESERVED_META_KEYS: readonly string[] = ['traceparent', 'tracestate', 'baggage'];

/** Build a namespaced `_meta` key. */
export function metaKey(name: string): string {
  if (name.length === 0) throw new Error('meta key name must not be empty');
  if (name.includes('/')) {
    throw new Error(`meta key name must not contain '/': ${name}`);
  }
  if (RESERVED_META_KEYS.includes(name)) {
    // Reachable only by passing a bare reserved name, which is a mistake worth
    // an error rather than a namespaced key that merely looks fine.
    throw new Error(`'${name}' is reserved by ACP for W3C trace context`);
  }
  return `${META_NS}/${name}`;
}

/** The integrity signature of a thinking block. Preserved, never dropped. */
export const META_THINKING_SIGNATURE = metaKey('thinking_signature');

/** An ESTIMATE of thinking tokens. Deliberately not merged into measured usage. */
export const META_THINKING_TOKENS_ESTIMATE = metaKey('thinking_tokens_estimate');

/**
 * On an `agent_thought_chunk` of Claude: the display its text was requested with, as Claude Code names it. It says nothing
 * about how to show the text. Only where the frame of that chunk says it: two responses of one turn can differ, and no
 * key states nothing. Claude Code marks the field as internal, so it can go away.
 */
export const META_THINKING_DISPLAY = metaKey('thinking_display');

/** Structured rate-limit detail, alongside the human-readable notice. */
export const META_RATE_LIMIT = metaKey('rate_limit');

/**
 * The provider-neutral {@link RateLimitReading} (src/rate-limit-reading.ts), beside the provider's own detail under
 * {@link META_RATE_LIMIT}. Plain JSON: no raw payload, plan or account identifiers.
 */
export const META_RATE_LIMIT_READING = metaKey('rate_limit_reading');

/**
 * The session's MCP servers as `McpServerReport[]` (src/mcp-status.ts): name, normalised status, and how
 * many of each server's tools are callable. Claude reports it once, from system/init; Codex every time a
 * server's startup status changes, as the full current list.
 */
export const META_MCP_SERVERS = metaKey('mcp_servers');

/** An update projected from saved history rather than newly produced activity. */
export const META_REPLAY = metaKey('replay');
/** Bounded counts/diagnostics for one history replay. */
export const META_REPLAY_SUMMARY = metaKey('replay_summary');

/** Refusal details for a provider-denied tool call. */
export const META_PERMISSION_DENIED = metaKey('permission_denied');

/** Measured capabilities of the selected agent driver. */
export const META_DRIVER_CAPABILITIES = metaKey('driver_capabilities');
export const META_STEER = metaKey('steer');
export const META_ACTIVE_TURN = metaKey('active_turn');

/** A command-line approval's persistent execpolicy amendment, tied to its ACP option. */
export const META_EXEC_POLICY_AMENDMENT = metaKey('execpolicy_amendment');

/**
 * The FULL live set of an agent's background tasks -- `run_in_background` shells, Monitor watches, subagents.
 *
 * From Claude Code's `system`/`background_tasks_changed` (Claude Code >= 2.1.203), camelCased:
 * `{ taskId, runId?, taskType, subagentType?, description, parentTaskId?, ambient?, providerTextSanitized? }[]`.
 * REPLACE any cached set with each payload; an empty array means nothing is running. Nothing is sent at startup, so a
 * client resets to empty when the agent process starts.
 */
export const META_BACKGROUND_TASKS = metaKey('background_tasks');

/**
 * On a plan update (the `plan`, or `plan_update`'s plan): `{ planId, revision, planStatus, holdingApprovalId }`. The
 * plan's own state, which ACP has no field for. See plan.ts.
 */
export const META_PLAN = metaKey('plan');

/**
 * On each plan entry: `{ id, state, owner, approvalId }` -- the step's real state. ACP has no failed or skipped
 * status, so such an entry is unchecked and labelled, and this is where the state is. See plan.ts.
 */
export const META_PLAN_STEP = metaKey('plan_step');

/**
 * One task's lifecycle event, from Claude Code's `task_started` / `task_progress` / `task_updated` /
 * `task_notification` frames, camelCased with `event: 'started' | 'progress' | 'updated' | 'ended'`.
 * `taskId` is always present; key a task by `taskId` (and `runId` when given -- a resumed task gets a new run).
 */
export const META_TASK = metaKey('task');

/** The CLI frame a mapping could not place, kept so nothing is lost unseen. */
export const META_UNMAPPED_FRAME = metaKey('unmapped_frame');

/**
 * The provider's OWN session id -- the identity `session/load` can resume with.
 *
 * This exists because its absence was a hole in the middle of resume. ACP's
 * `sessionId` is minted by this server; providers have their own identities
 * (Claude's CLI accepts a UUID or title, while Codex uses its App Server thread
 * id). The two were kept correctly separate inside the driver and then
 * **never handed to the client**, so a client that
 * stored the id `session/new` returned and passed it back to `session/load`
 * was passing a string the CLI cannot resume.
 *
 * ACP has no field for a provider's internal session id, which is precisely
 * what `_meta` is for. It rides on the `init` frame's notice, so it is the
 * first thing a client learns about a session -- a client that only reads it
 * after the first turn would miss it on a session that fails early.
 *
 * Store it against your own record of the session. It is what you pass to
 * `session/load` after a restart, and ACP's own `sessionId` is not.
 */
export const META_CLI_SESSION_ID = metaKey('cli_session_id');

/**
 * The model the session runs on, AS THE PROVIDER REPORTED IT (issue #5).
 *
 * Claude Code reports it on its first `system`/`init` frame (`model`), Codex on the `thread/start` / `thread/resume`
 * response and again on `model/rerouted` when it switches. It rides on a notice, as the CLI session id does. A provider
 * that did not say carries no key -- never a guessed default.
 */
export const META_MODEL = metaKey('model');

/**
 * Where one entry of `available_commands_update` comes from: `'command'` (a slash command) or `'skill'`. It rides on
 * each `AvailableCommand`'s own `_meta`. Claude Code lists both on its `system`/`init` frame (`slash_commands`, `skills`);
 * a client runs either by sending `/<name>` as the prompt.
 */
export const META_COMMAND_SOURCE = metaKey('command_source');

/** The measured native item discriminator, without translating it into a tool label. */
export const META_NATIVE_ITEM_TYPE = metaKey('native_item_type');
/** A detached snapshot of the native tool item, including its original file-change shape. */
export const META_NATIVE_ITEM = metaKey('native_item');
/** Normalised FileEdit[]; textScope distinguishes whole-file text from replacement fragments. */
export const META_FILE_EDITS = metaKey('file_edits');
/** Native app-server method behind an advertised command. */
export const META_NATIVE_METHOD = metaKey('native_method');
/** Known native-backed operations are a partial view, not the CLI's complete slash-command catalog. */
export const META_COMMAND_CATALOG = metaKey('command_catalog');
/** Additive payload omitted whole for framing, never an empty edit list or truncated native shape. */
export const META_OMITTED = metaKey('omitted');

export interface InlineMetadataOmission {
  readonly native_item?: 'frame_budget';
  readonly file_edits?: 'frame_budget';
  /** UTF-8 bytes of the encoded update before omission, excluding its surrounding ACP envelope. */
  readonly frameBytes: number;
}

export interface ToolDescriptionOmission {
  /** Null only for a missing or unbounded malformed native identifier; never echo unbounded data in a notice. */
  readonly toolCallId: string | null;
  readonly fields: readonly ('name' | 'native_type' | 'native_item' | 'file_edits')[];
  readonly reason: 'frame_budget';
  readonly frameBytes: number;
}

export type MetadataOmission = InlineMetadataOmission | ToolDescriptionOmission;

/** Reserve space for the enclosing ACP notification, session ID, replay provenance and the omission marker. */
const TOOL_METADATA_MARGIN_BYTES = 4096;

/** Internal projection helper: never removes an existing field. Only complete additive payloads may be omitted. */
export function withBudgetedToolMeta<T extends Record<string, unknown>>(
  base: T,
  additions: Readonly<Record<string, unknown>>,
  budget = MAX_LINE_BYTES - TOOL_METADATA_MARGIN_BYTES,
): T & { _meta: Record<string, unknown> } {
  const extra = { ...additions };
  const full = withMeta(base, extra);
  const frameBytes = Buffer.byteLength(JSON.stringify(full), 'utf8');
  if (frameBytes <= budget) return full;
  const omitted: { native_item?: 'frame_budget'; file_edits?: 'frame_budget'; frameBytes: number } = { frameBytes };
  const project = () => withMeta(base, { ...extra, [META_OMITTED]: { ...omitted } });
  if (Object.hasOwn(extra, META_NATIVE_ITEM)) {
    delete extra[META_NATIVE_ITEM]; omitted.native_item = 'frame_budget';
    const reduced = project();
    if (Buffer.byteLength(JSON.stringify(reduced), 'utf8') <= budget) return reduced;
  }
  if (Object.hasOwn(extra, META_FILE_EDITS)) {
    delete extra[META_FILE_EDITS]; omitted.file_edits = 'frame_budget';
  }
  // A base frame which already fills its budget is never repaired by deleting legacy fields.
  return project();
}

/** Keep the exact legacy row at the cap edge; explain missing description on the existing notice channel. */
export function projectBudgetedToolMeta<T extends Record<string, unknown>>(
  legacy: T,
  required: T,
  additions: Readonly<Record<string, unknown>>,
  options: { readonly budgetBytes?: number; readonly capBytes?: number; readonly fields?: ToolDescriptionOmission['fields'] } = {},
): { update: T; notice?: { sessionUpdate: 'notice'; notice: { level: 'debug'; message: string }; _meta: Record<string, unknown> } } {
  const budget = options.budgetBytes ?? MAX_LINE_BYTES - TOOL_METADATA_MARGIN_BYTES;
  const cap = options.capBytes ?? MAX_LINE_BYTES;
  // Preserve the old frame, including its old rejection at the receiving framer. No new payload or notice repairs it.
  if (Buffer.byteLength(JSON.stringify(legacy), 'utf8') > cap) return { update: legacy };
  const update = withBudgetedToolMeta(required, additions, budget);
  const frameBytes = Buffer.byteLength(JSON.stringify(update), 'utf8');
  if (frameBytes <= budget) return { update };
  const id = legacy.toolCallId;
  const omitted: ToolDescriptionOmission = {
    toolCallId: typeof id === 'string' && id.length <= 200 ? id : null,
    fields: options.fields ?? ['name', 'native_type', 'native_item', 'file_edits'],
    reason: 'frame_budget', frameBytes,
  };
  return { update: legacy, notice: withMeta({ sessionUpdate: 'notice' as const,
    notice: { level: 'debug' as const, message: 'Tool description unavailable: frame budget exceeded.' } }, { [META_OMITTED]: omitted }) };
}

/**
 * The plugins the agent loaded, on the `available_commands_update` from Claude's `init`:
 * `{ name, source?, version? }[]`. The plugin's local path is never sent.
 */
export const META_PLUGINS = metaKey('plugins');

/** The subagents the agent can delegate to, on the same update: the names from Claude's `init` (`agents`). */
export const META_SUBAGENTS = metaKey('subagents');

/**
 * The token split behind a `usage_update`, with its SCOPE (issue #3): Claude's figures cover the TURN the result frame
 * closed; Codex's are the THREAD's running totals. Fields a provider did not send are `null`, never zero.
 *
 *   Claude: { scope: 'turn', inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, lastCall }
 *   Codex:  { scope: 'thread', inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens }
 *
 * These totals are for COST, not for `used`. `used` is how full the context is: for Claude the turn's last main-thread
 * API call (`lastCall`: its input, cache read, cache written and output), for Codex the `last` request's total. A turn
 * total counts the context once per call, which is how a meter read 6364.9k against a 1000k window.
 *
 * (Codex also keeps its earlier bare `_meta.inputTokens` / `outputTokens` / ... keys.)
 */
export const META_USAGE = metaKey('usage');

/**
 * A model a client asked for, refused before it reaches a provider's command line or request: empty, or shaped like a
 * flag (`--dangerously-skip-permissions` passed as a "model" would be read by the CLI as the flag).
 */
export function assertModel(model: string): string {
  if (model.trim().length === 0 || model.startsWith('-')) {
    throw new Error(`refusing model ${JSON.stringify(model)}: a model is a non-empty name that does not start with "-"`);
  }
  return model;
}

/**
 * Attach `_meta` entries to an ACP object without disturbing its own fields.
 *
 * Returns a new object; the input is not mutated. Existing `_meta` is merged
 * rather than replaced, because two mapping sites can both have something to
 * say about one notification and the second must not erase the first -- the
 * same collision that cost `tynn` a permanently parked agent when a second
 * permission overwrote a first.
 */
export function withMeta<T extends object>(
  value: T,
  entries: Readonly<Record<string, unknown>>,
): T & { _meta: Record<string, unknown> } {
  const existing = (value as { _meta?: Record<string, unknown> })._meta ?? {};
  return { ...value, _meta: { ...existing, ...entries } };
}

/**
 * The tool call a call was made INSIDE, on `tool_call` and `tool_call_update`: a subagent's calls carry the id of the
 * Agent/Task call that spawned it, so a client can nest or fold them. Absent on the main thread's own calls.
 */
export const META_PARENT_TOOL_CALL = metaKey('parent_tool_call_id');

/**
 * Why a turn failed, on the error a failed `session/prompt` answers with (JSON-RPC `error.data`): `{ reason, kind,
 * resetsAtMs? }` (see `TurnFailure` in src/turn-failure.ts). `kind` is `rate_limit`, `overloaded`, `auth`, `billing` or
 * `other`; `reason` is the provider's own value, verbatim; `resetsAtMs` appears only when the provider said when.
 *
 * A Codex failure may also carry `providerMessage` (the provider's own message) and `providerDetails` (allowlisted
 * scalar detail fields). Both are UNTRUSTED provider text: bounded, with hidden and control characters marked
 * `<U+XXXX>`, and never the source of `reason` or `kind` (G-311).
 *
 * Retrying (tynn, 2026-11-25): `retryable: true` on `overloaded` and `rate_limit`, from the kind alone; `retryAfterMs`
 * only when the provider stated a wait and the driver could read it (bounded to an integer 0..3_600_000, never
 * invented); `resumable: true` when the same session takes the next prompt and continues the conversation, `false`
 * when its agent is gone. All three are additions: a client that reads only `reason` and `kind` is unchanged.
 */
export const META_TURN_FAILURE = metaKey('turn_failure');

/**
 * A context compaction, on the `notice` Claude's `compact_boundary` becomes: `{ trigger, preTokens, postTokens,
 * droppedTokens?, durationMs?, raw }`. `trigger` is the CLI's (`manual` for /compact, `auto` when the window filled);
 * `raw` is its `compact_metadata`, verbatim.
 *
 * This notice means that a compaction has FINISHED. That one has started is a `compaction_update` with `status:
 * 'in_progress'`; exactly one more with the same `compactionId` ends it: `completed` (just before this notice),
 * `cancelled` or `failed`. A CLI that reports no start gives the notice alone. Over ACP the `compaction_update`s go only
 * to a client that advertised `clientCapabilities.session.compaction`; this notice does not depend on it.
 */
export const META_COMPACTION = metaKey('compaction');

/**
 * On the `compaction_update` that ends a compaction of Claude as `completed`: what started it, as the CLI names it
 * (`manual` for /compact, `auto` when the window filled). ACP has no field for it. Absent when the CLI said neither.
 */
export const META_COMPACTION_TRIGGER = metaKey('compaction_trigger');

/**
 * On the `compaction_update` that ends a compaction of Claude as `failed` or `cancelled`: the CLI's own code for why,
 * unchanged (such as `too_few_groups`). Only a short code is passed on: lower-case letters, digits and underscores, at
 * most 64. Absent means that the CLI gave no code, not that there was no reason: its text can hold anything the API
 * answered, so it is left out.
 */
export const META_COMPACTION_REASON = metaKey('compaction_reason');

/** What {@link META_PROVIDER_NOTICE} holds. A field that Codex did not give is absent, never guessed. */
export interface ProviderNotice {
  readonly type: 'warning' | 'error';
  /** Codex's own words, cleaned and bounded; also the notice's `message`. */
  readonly message?: string;
  /** What Codex adds to an error, cleaned and bounded. */
  readonly details?: string;
  /** Codex's own code for an error, such as `responseStreamDisconnected`. */
  readonly reason?: string;
  /** For an error: whether Codex tries again by itself. `false`: it has given up. */
  readonly willRetry?: boolean;
  readonly threadId?: string;
  /** Codex's turn. Absent on a warning, and on an error that comes when that turn is not running. */
  readonly turnId?: string;
}

/**
 * On a `notice` that passes on Codex's own `error` or `warning`: a {@link ProviderNotice}. The notice's level is `error`
 * when Codex has given up, else `warning`. The texts are untrusted provider text. How a turn ended is said by the turn's
 * end alone, not by this notice. An error that Codex tries again is sent once for each wait, a warning once in a session.
 */
export const META_PROVIDER_NOTICE = metaKey('provider_notice');

/**
 * On an `agent_message_chunk`: this text is a built-in command's own output (e.g. "Compacted"), not the model's.
 * Claude wraps it in `<local-command-stdout>`; the tags are removed.
 */
export const META_LOCAL_COMMAND = metaKey('local_command');

/**
 * On a failed `tool_call_update`: the call was denied without a question because its input is too long.
 * `{ code: 'input_too_long', limit, size, max, unit }`: `limit` is `'executed_text'` (a command or script, counted in
 * characters) or `'whole_input'` (the input as JSON, counted in bytes). Information for the client; it decides nothing.
 */
export const META_INPUT_TOO_LONG = metaKey('input_too_long');

/**
 * On a permission request: the call was made inside a subagent. `{ id, type }`, as the CLI names them; `id` is the same for
 * every call of one subagent, `type` the kind of agent, or null. Absent for a call of the main agent.
 */
export const META_SUBAGENT = metaKey('subagent');

/**
 * On a `session/request_permission` RESPONSE: the client's reason for its decision, as a string -- what the agent reads
 * instead of the default text, for a refusal or an allow. ACP's outcome union has no reason field, so over the wire it
 * rides here; a library caller sets `PermissionOutcome.reason` instead. It never changes the decision.
 */
export const META_PERMISSION_REASON = metaKey('permission_reason');

/**
 * On one entry of a session's `models.availableModels`: what ACP's model info has no field for -- the concrete model an
 * alias resolves to (`resolvedModel`) and whether the provider marks it as its default (`isDefault`).
 */
export const META_MODEL_INFO = metaKey('model_info');
