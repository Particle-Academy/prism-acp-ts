/**
 * Translate the Claude CLI's `stream-json` output into ACP session updates.
 *
 * Every shape handled here was taken from CAPTURED TRAFFIC against
 * `claude --print --output-format stream-json --verbose
 * --include-partial-messages`, not from a schema reading. That distinction is
 * load-bearing in this package: the one handover we were offered turned out to
 * be a transcription plus a reading of an adapter's schema, never observed
 * bytes, so the mapping was written from a capture instead.
 *
 * One exception, said out loud: `background_tasks_changed` and `task_progress`
 * are mapped from the shapes DOCUMENTED in the Claude Agent SDK TypeScript
 * reference, because no capture contains them yet. The other three task frames
 * (`task_started`, `task_updated`, `task_notification`) are in the captured
 * subagent turn as well as the reference.
 *
 * The ACP field names and enum values come from the specification --
 * `sessionUpdate` discriminators, `tool_call` fields, the ten `kind` literals,
 * the four `status` literals. They are not inferred.
 *
 * ## Stateful on purpose
 *
 * `content_block_start` names a block and its index; the deltas that follow
 * reference only the index. A tool call's identity arrives in the start frame
 * and its arguments arrive across many `input_json_delta` frames. So a mapper
 * has to remember what each index is -- a stateless function would see
 * `{"index": 0, "delta": {...}}` and have no idea whether that is prose,
 * reasoning, or the arguments to a command about to run.
 */
import {
  META_BACKGROUND_TASKS,
  META_CLI_SESSION_ID,
  META_COMMAND_SOURCE,
  META_FILE_EDITS,
  projectBudgetedToolMeta,
  META_MODEL,
  META_PERMISSION_DENIED,
  META_PLUGINS,
  META_SUBAGENTS,
  META_RATE_LIMIT,
  META_RATE_LIMIT_READING,
  META_TASK,
  META_THINKING_DISPLAY,
  META_THINKING_SIGNATURE,
  META_THINKING_TOKENS_ESTIMATE,
  META_UNMAPPED_FRAME,
  META_COMPACTION,
  META_COMPACTION_REASON,
  META_COMPACTION_TRIGGER,
  META_LOCAL_COMMAND,
  META_MCP_SERVERS,
  META_PARENT_TOOL_CALL,
  META_USAGE,
  withMeta,
} from '../meta.js';
import { randomUUID } from 'node:crypto';
import { claudeMcpServers } from '../mcp-status.js';
import { stripAnsiControlSequences } from '../text.js';
import { rateLimitNotice, readRateLimit } from './rate-limit.js';
import { claudeRateLimitReading, unsupportedRateLimitReading } from '../rate-limit-reading.js';
import { claudeFileEdits, FileEditRefused } from '../edits.js';

/** An ACP `session/update` payload: the `update` object, without the sessionId. */
export type AcpUpdate = Record<string, unknown> & { readonly sessionUpdate: string };

/** ACP's four tool-call states. */
export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

/**
 * ACP's ten tool kinds.
 *
 * Mapped from a tool NAME, which is a heuristic, so an unrecognised tool gets
 * NO kind rather than `other`. `kind` is optional in ACP, and the distinction
 * matters the same way `null` and `[]` differ: `other` asserts "this is none of
 * the ten", while omitting it says "we do not know which". Only one of those is
 * true for a custom MCP tool nobody here has seen.
 */
const TOOL_KINDS: Readonly<Record<string, string>> = {
  read: 'read',
  notebookread: 'read',
  write: 'edit',
  edit: 'edit',
  notebookedit: 'edit',
  multiedit: 'edit',
  bash: 'execute',
  bashoutput: 'execute',
  killshell: 'execute',
  glob: 'search',
  grep: 'search',
  webfetch: 'fetch',
  websearch: 'fetch',
  task: 'think',
  todowrite: 'other',
};

/** The most of a `thinking_display` that is passed on: it is a short word of Claude Code's. */
const MAX_THINKING_DISPLAY_CHARS = 64;

/** The thought chunks of one frame, with that frame's own `thinking_display`. Any short text: the values are not ours. */
function withThinkingDisplay(updates: AcpUpdate[], display: unknown): AcpUpdate[] {
  if (typeof display !== 'string' || display === '' || display.length > MAX_THINKING_DISPLAY_CHARS) return updates;
  return updates.map((update) => (update.sessionUpdate === 'agent_thought_chunk' ? withMeta(update, { [META_THINKING_DISPLAY]: display }) : update));
}

interface BlockState {
  readonly kind: 'text' | 'thinking' | 'tool_use';
  readonly toolCallId?: string;
  readonly name?: string;
  rawInputJson: string;
}

export class ClaudeToAcp {
  readonly #cwd: string | undefined;

  readonly #rateLimitsSupported: boolean;
  readonly #interrupted: (frame: unknown) => boolean;

  /**
   * A known workspace enables file-relative normalisation; the legacy standalone mapper needs no root.
   * `rateLimitsSupported: false` marks an API-key session, whose rate-limit reading is `unsupported`.
   * `interrupted` says whether the host's interrupt of the running turn stood when this frame came: no frame says so.
   */
  constructor(cwd?: string, options: { readonly rateLimitsSupported?: boolean; readonly interrupted?: (frame: unknown) => boolean } = {}) {
    this.#cwd = cwd;
    this.#rateLimitsSupported = options.rateLimitsSupported !== false;
    this.#interrupted = options.interrupted ?? (() => false);
  }

  /** Live content blocks, keyed by the index the CLI assigns them. */
  readonly #blocks = new Map<number, BlockState>();

  /**
   * Frames this mapper did not recognise.
   *
   * Kept rather than counted. A mapper that only counted unknowns would tell
   * you something was missed without telling you what, and the first question
   * anyone asks is which.
   */
  readonly unmapped: unknown[] = [];

  /**
   * The last MAIN-THREAD API call of the turn so far, which is what the context holds.
   *
   * The `result` frame's usage totals every call in the turn, so a turn of many tool calls counted the same context once
   * per call (Genie showed "6364.9k / 1000.0k"). A subagent's calls (`parent_tool_use_id` set) are left out: they fill
   * the subagent's own context, not this conversation's. Cleared at each `result`, so one turn's figure is never
   * reported for the next.
   */
  #lastCall: { inputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; outputTokens: number } | null = null;

  /** The message id of {@link #lastCall}, so a call already seen on the stream is not overwritten by its replay. */
  #lastCallId: unknown = null;

  /** Note one call's usage. Later frames for the same call (its `message_delta`) carry the final output count. */
  #noteCall(parent: unknown, usage: unknown): void {
    if ((parent !== null && parent !== undefined) || !isObject(usage)) return;
    if (typeof usage.input_tokens !== 'number' && typeof usage.output_tokens !== 'number') return;

    this.#lastCall = {
      inputTokens: numberOf(usage.input_tokens),
      cacheReadInputTokens: numberOf(usage.cache_read_input_tokens),
      cacheCreationInputTokens: numberOf(usage.cache_creation_input_tokens),
      outputTokens: numberOf(usage.output_tokens),
    };
  }

  /** Translate one CLI frame into zero or more ACP updates. */
  frame(input: unknown): AcpUpdate[] {
    if (!isObject(input)) return this.#unknown(input);

    switch (input.type) {
      case 'stream_event':
        if (isObject(input.event)) {
          if (input.event.type === 'message_start' && isObject(input.event.message)) {
            this.#noteCall(input.parent_tool_use_id, input.event.message.usage);
            if (input.parent_tool_use_id === null || input.parent_tool_use_id === undefined) {
              this.#lastCallId = input.event.message.id;
            }
          } else if (input.event.type === 'message_delta') {
            this.#noteCall(input.parent_tool_use_id, input.event.usage);
          }
        }
        return withThinkingDisplay(this.#streamEvent(input.event, threadOf(input.parent_tool_use_id)), input.thinking_display);
      case 'user':
        return this.#userFrame(input);
      case 'system':
        return this.#systemFrame(input);
      case 'result':
        // A turn that ends with its compaction still open cut it off.
        return [...this.endCompaction(), ...this.#resultFrame(input)];
      case 'rate_limit_event':
        return this.#rateLimit(input);
      case 'assistant':
        // Its CONTENT is deliberately ignored: with --include-partial-messages
        // the complete assistant message is a REPLAY of deltas already emitted,
        // and mapping both would duplicate every word of every reply. Its USAGE
        // is the one per-call figure a turn without streaming has. The output
        // count on it can be a mid-stream snapshot, so a `message_delta` for the
        // same call, when there is one, arrives after it and replaces it.
        // A SYNTHETIC message is the CLI's own answer (model "<synthetic>": e.g. "/compact" on an empty session says
        // "Error: No messages to compact"). It never streams, so this frame is the only place its text appears, and it
        // is no API call, so its zero usage must never become the context meter.
        if (isObject(input.message) && input.message.model === '<synthetic>') {
          return this.#syntheticText(input.message);
        }
        if (isObject(input.message) && (input.parent_tool_use_id === null || input.parent_tool_use_id === undefined)
          && this.#lastCallId !== input.message.id) {
          this.#noteCall(input.parent_tool_use_id, input.message.usage);
          this.#lastCallId = input.message.id;
        }
        // A SUBAGENT's calls are the exception to "a replay": they never stream, so this frame is the only place
        // their names and arguments appear. Ignoring it left their results as updates for calls the client was never
        // told about, which Genie rendered as empty "(tool call)" rows.
        return this.#subagentCalls(input);
      default:
        return this.#unknown(input);
    }
  }

  /** A compaction's post-compaction size in this turn, from `compact_boundary`; cleared at each `result`. */
  #compactedTo: number | null = null;

  /**
   * The compaction that was reported as started and not yet as ended. `reported`: the CLI has said since that it worked.
   * `interrupted`: the host has sent an interrupt for its turn.
   */
  #compacting: { readonly id: string; reported: boolean; interrupted: boolean } | null = null;

  /**
   * The host has sent an interrupt. An open compaction that does not succeed after this was cancelled, whatever the CLI
   * calls it: its own text cannot tell a cancel of the host from an abort of its own.
   */
  interruptCompaction(): void {
    if (this.#compacting !== null) this.#compacting.interrupted = true;
  }

  /**
   * End a compaction that was cut off; nothing without an open one, so each start has exactly one end. The driver calls
   * this too, when the session ends or fails: no further frame can end it then. One the CLI said had worked is
   * `completed` all the same: that is its own word, only the boundary is missing.
   */
  endCompaction(): AcpUpdate[] {
    return this.#closeCompaction(this.#compacting?.reported === true ? 'completed' : this.#compacting?.interrupted === true ? 'cancelled' : 'failed');
  }

  #closeCompaction(status: 'completed' | 'failed' | 'cancelled', meta?: Record<string, unknown>): AcpUpdate[] {
    if (this.#compacting === null) return [];
    const update = { sessionUpdate: 'compaction_update', compactionId: this.#compacting.id, status };
    this.#compacting = null;
    return [meta === undefined ? update : withMeta(update, meta)];
  }

  /**
   * `system/status`, as far as it is about a compaction. RECORDED with 2.1.301 (test/fixtures/claude-compact-turn.json)
   * and with 2.1.358 on Linux, by /compact and automatic: `compacting`, then `null` with `compact_result: 'success'`, then
   * `compact_boundary`; a failure, and an interrupt too, is `null` with `compact_result: 'failed'` and a `compact_error`.
   * `compacting` comes again every 30 seconds while it runs, with nothing that marks a repeat: recorded for a /compact of
   * 81 seconds with 2.1.358, not for an automatic one of more than 30 seconds.
   * READ in the code of 2.1.310, not recorded: one that was skipped or blocked by a hook is a bare `null`; and a changed
   * permission mode is `null` with `permissionMode`, which says nothing about a compaction. That code sends no status for a
   * subagent's own compaction; a frame that names a parent call is left alone all the same, and so is a replayed one.
   * Every other status stays recorded as unmapped, and so does the frame of a failure. Its `compact_error` can hold
   * anything the API answered, so only a short code is passed on, and none of it as the update's `error`.
   */
  #status(input: Record<string, unknown>): AcpUpdate[] {
    if (isOfAnotherThread(input) || input.isReplay === true) return this.#unknown(input);
    if (input.status === 'compacting') {
      if (this.#compacting !== null && !this.#compacting.reported) return [];
      // The CLI said the one before had worked, but no boundary came for it: it ends here, and a new one starts.
      const before = this.endCompaction();
      // Not a counter: a resumed session has a new mapper, and the id must be unique in the whole session.
      const id = `prism_compaction_${randomUUID()}`;
      this.#compacting = { id, reported: false, interrupted: this.#interrupted(input) };
      return [...before, { sessionUpdate: 'compaction_update', compactionId: id, status: 'in_progress' }];
    }
    if (input.status !== null || this.#compacting === null) return this.#unknown(input);
    if (input.compact_result === 'success') {
      this.#compacting.reported = true;
      return [];
    }
    if (input.compact_result === undefined && (input.permissionMode !== undefined || this.#compacting.reported)) return this.#unknown(input);
    const code = input.compact_result === 'failed' && typeof input.compact_error === 'string' && COMPACT_ERROR_CODE.test(input.compact_error)
      ? { [META_COMPACTION_REASON]: input.compact_error } : undefined;
    return [...this.#closeCompaction(this.#compacting.interrupted ? 'cancelled' : 'failed', code), ...this.#unknown(input)];
  }

  #syntheticText(message: Record<string, unknown>): AcpUpdate[] {
    const blocks = Array.isArray(message.content) ? message.content : [];
    // One synthetic message, one id: its own when usable, else one generated for it alone.
    const messageId = upstreamMessageId(message.id) ?? generatedMessageId();
    return blocks
      .filter((block): block is Record<string, unknown> => isObject(block) && block.type === 'text' && typeof block.text === 'string')
      .map((block) => ({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: block.text as string } }));
  }

  /**
   * The assistant message each thread is streaming now, by `parent_tool_use_id` (`''` for the main thread), set at its
   * `message_start` and cleared at its `message_stop` (G-312). Keyed per thread so a subagent's message can never lend
   * its id to the main thread's text, or the reverse.
   */
  readonly #streaming = new Map<string, string>();

  /** The id of the message `thread` is streaming; one is generated (and kept until its stop) if no start named one. */
  #messageIdOf(thread: string): string {
    let id = this.#streaming.get(thread);
    if (id === undefined) {
      id = generatedMessageId();
      this.#streaming.set(thread, id);
    }
    return id;
  }

  /** Subagent calls already announced: the CLI can repeat a frame, and a call is announced once. */
  readonly #announced = new Set<string>();

  /**
   * A subagent's `tool_use` blocks, as `tool_call`s marked with the call that spawned the subagent. Complete when they
   * arrive (nothing streams), so the arguments go straight into `rawInput`.
   */
  #subagentCalls(input: Record<string, unknown>): AcpUpdate[] {
    const parent = asString(input.parent_tool_use_id);
    const message = isObject(input.message) ? input.message : undefined;
    if (parent === undefined || message === undefined || !Array.isArray(message.content)) return [];

    const updates: AcpUpdate[] = [];
    for (const block of message.content) {
      if (!isObject(block) || block.type !== 'tool_use') continue;
      const toolCallId = asString(block.id);
      if (toolCallId === undefined || this.#announced.has(toolCallId)) continue;
      this.#announced.add(toolCallId);

      const name = asString(block.name) ?? 'unknown';
      const update: AcpUpdate = {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: stripAnsiControlSequences(name).text,
        name,
        status: 'pending' satisfies ToolStatus,
        ...(isObject(block.input) ? { rawInput: block.input } : {}),
      };
      const kind = toolKind(name);
      updates.push(withMeta(kind === undefined ? update : { ...update, kind }, { [META_PARENT_TOOL_CALL]: parent }));
    }
    return updates;
  }

  #streamEvent(event: unknown, thread: string): AcpUpdate[] {
    if (!isObject(event)) return this.#unknown(event);

    switch (event.type) {
      case 'content_block_start':
        return this.#blockStart(event);
      case 'content_block_delta':
        return this.#blockDelta(event, thread);
      case 'content_block_stop':
        return this.#blockStop(event);
      case 'message_start':
        // A new assistant message: every text chunk until its stop carries its id. The Anthropic message id when the
        // stream gives a usable one, else one generated HERE, at the boundary, so it is still one id per message.
        this.#streaming.set(thread, upstreamMessageId(isObject(event.message) ? event.message.id : undefined) ?? generatedMessageId());
        return [];
      case 'message_stop':
        this.#streaming.delete(thread);
        return [];
      case 'message_delta':
        // An envelope update with no ACP counterpart: its usage is read in
        // frame(). Listed explicitly so it is not silently absorbed by the
        // default branch, which would make the unmapped list noisy enough to
        // stop being read. The start and stop above emit nothing either; they
        // only open and close the message id.
        return [];
      default:
        return this.#unknown(event);
    }
  }

  #blockStart(event: Record<string, unknown>): AcpUpdate[] {
    const index = asIndex(event.index);
    const block = isObject(event.content_block) ? event.content_block : {};

    if (block.type === 'text') {
      this.#blocks.set(index, { kind: 'text', rawInputJson: '' });
      return [];
    }

    if (block.type === 'thinking') {
      this.#blocks.set(index, { kind: 'thinking', rawInputJson: '' });
      return [];
    }

    if (block.type === 'tool_use') {
      const toolCallId = asString(block.id) ?? `tool_${index}`;
      const name = asString(block.name) ?? 'unknown';
      this.#blocks.set(index, { kind: 'tool_use', toolCallId, name, rawInputJson: '' });

      const update: AcpUpdate = {
        sessionUpdate: 'tool_call',
        toolCallId,
        // `name` is the machine lookup key and stays verbatim; `title` is UI chrome.
        title: stripAnsiControlSequences(name).text,
        name,
        status: 'pending' satisfies ToolStatus,
      };
      const kind = toolKind(name);
      // Omitted when unrecognised -- see TOOL_KINDS.
      return [kind === undefined ? update : { ...update, kind }];
    }

    return this.#unknown(event);
  }

  #blockDelta(event: Record<string, unknown>, thread: string): AcpUpdate[] {
    const index = asIndex(event.index);
    const delta = isObject(event.delta) ? event.delta : {};
    const state = this.#blocks.get(index);

    switch (delta.type) {
      case 'text_delta':
        return [
          {
            sessionUpdate: 'agent_message_chunk',
            // Same name and place as the Codex driver's (the update's root, beside `content`), so a client groups
            // both drivers' chunks the same way.
            messageId: this.#messageIdOf(thread),
            content: { type: 'text', text: asString(delta.text) ?? '' },
          },
        ];

      case 'thinking_delta': {
        // The estimate rides in _meta, never in usage_update: it is an
        // estimate, and usage_update reports measurement. See src/meta.ts.
        const chunk: AcpUpdate = {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: asString(delta.thinking) ?? '' },
        };
        const estimate = delta.estimated_tokens;
        return [
          typeof estimate === 'number'
            ? withMeta(chunk, { [META_THINKING_TOKENS_ESTIMATE]: estimate })
            : chunk,
        ];
      }

      case 'signature_delta':
        // PRESERVED. This is the integrity signature on a thinking block, and
        // an exhaustive switch with no case for it would look complete while
        // quietly making every thinking block unverifiable.
        return [
          withMeta(
            { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } },
            { [META_THINKING_SIGNATURE]: asString(delta.signature) ?? '' },
          ),
        ];

      case 'input_json_delta': {
        // Accumulated, not emitted per fragment: a partial JSON string is not
        // parseable and a client shown half an argument list would render
        // something misleading about what is going to run.
        if (state?.kind === 'tool_use') {
          state.rawInputJson += asString(delta.partial_json) ?? '';
        }
        return [];
      }

      default:
        return this.#unknown(event);
    }
  }

  #blockStop(event: Record<string, unknown>): AcpUpdate[] {
    const index = asIndex(event.index);
    const state = this.#blocks.get(index);
    this.#blocks.delete(index);

    if (state?.kind !== 'tool_use' || state.toolCallId === undefined) return [];

    const update: AcpUpdate = {
      sessionUpdate: 'tool_call_update',
      toolCallId: state.toolCallId,
      status: 'in_progress' satisfies ToolStatus,
    };

    // rawInput is a real ACP field, so the arguments go there rather than into
    // _meta. Only when they parse: handing a client a half-written string under
    // a field named rawInput would be worse than omitting it.
    const parsed = tryParse(state.rawInputJson);
    if (parsed === undefined) return [update];
    const mapped = { ...update, rawInput: parsed };
    if (this.#cwd === undefined) return [mapped];
    try {
      const edits = claudeFileEdits(state.name, parsed, this.#cwd);
      if (edits === undefined) return [mapped];
      const projection = projectBudgetedToolMeta(mapped, mapped, { [META_FILE_EDITS]: edits }, { fields: ['file_edits'] });
      return projection.notice === undefined ? [projection.update] : [projection.update, projection.notice];
    } catch (cause) {
      if (!(cause instanceof FileEditRefused)) throw cause;
      return [mapped, { sessionUpdate: 'notice', notice: {
        level: 'warning', message: 'The native edit remains in rawInput; a workspace diff could not be represented.',
      } }];
    }
  }

  #userFrame(input: Record<string, unknown>): AcpUpdate[] {
    const message = isObject(input.message) ? input.message : {};

    if (typeof message.content === 'string') {
      // A built-in command's own output (e.g. /compact's "Compacted"), replayed as a user frame wrapped in
      // <local-command-stdout>, or its error text in <local-command-stderr>. It is what the command SAID, so it is shown as agent text, marked as a command's.
      const output = /^<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>$/.exec(message.content.trim());
      if (output !== null) {
        const said = output[2]!.trim();
        return said === '' ? [] : [withMeta(
          // A command's output is its own message, not part of the reply around it.
          { sessionUpdate: 'agent_message_chunk', messageId: generatedMessageId(), content: { type: 'text', text: said } },
          { [META_LOCAL_COMMAND]: true },
        )];
      }
      // The summary a compaction carries forward, replayed as a synthetic user message. It is the model's next
      // context, not something said in this conversation, and it is long; the compaction notice reports the event.
      if (input.isSynthetic === true) return [];
    }

    const content = Array.isArray(message.content) ? message.content : [];
    const updates: AcpUpdate[] = [];

    for (const entry of content) {
      if (!isObject(entry) || entry.type !== 'tool_result') continue;
      const toolCallId = asString(entry.tool_use_id);
      if (toolCallId === undefined) continue;

      // `is_error` decides between two of ACP's four statuses. Defaulting a
      // failed call to `completed` would report a failure as a success, which
      // is the direction that misleads.
      const failed = entry.is_error === true;
      const update: AcpUpdate = {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: (failed ? 'failed' : 'completed') satisfies ToolStatus,
        content: [{ type: 'content', content: { type: 'text', text: textOf(entry.content) } }],
      };
      // A subagent's result names the call that spawned the subagent, as its announcement did.
      const parent = asString(input.parent_tool_use_id);
      updates.push(parent === undefined ? update : withMeta(update, { [META_PARENT_TOOL_CALL]: parent }));
    }

    return updates.length > 0 ? updates : this.#unknown(input);
  }

  #systemFrame(input: Record<string, unknown>): AcpUpdate[] {
    switch (input.subtype) {
      case 'commands_changed':
        // Reported even when empty: `[]` says the agent offers none, which is a
        // claim worth making. Reporting nothing would leave a client unable to
        // tell "offers none" from "we never asked".
        return [
          {
            sessionUpdate: 'available_commands_update',
            availableCommands: Array.isArray(input.commands) ? input.commands : [],
          },
        ];

      case 'compact_boundary': {
        const meta = isObject(input.compact_metadata) ? input.compact_metadata : {};
        const pre = typeof meta.pre_tokens === 'number' ? meta.pre_tokens : null;
        const post = typeof meta.post_tokens === 'number' ? meta.post_tokens : null;
        if (post !== null) this.#compactedTo = post;
        const compaction = {
          trigger: typeof meta.trigger === 'string' ? meta.trigger : null,
          preTokens: pre,
          postTokens: post,
          ...(typeof meta.cumulative_dropped_tokens === 'number' ? { droppedTokens: meta.cumulative_dropped_tokens } : {}),
          ...(typeof meta.duration_ms === 'number' ? { durationMs: meta.duration_ms } : {}),
          raw: meta,
        };
        const message = pre !== null && post !== null
          ? `Compacted the context from ${pre.toLocaleString('en-US')} to ${post.toLocaleString('en-US')} tokens.`
          : 'Compacted the context.';
        return [
          // Only this frame says what started the compaction, so only the end can name it.
          ...(isOfAnotherThread(input) || input.isReplay === true ? [] : this.#closeCompaction('completed', compaction.trigger === 'auto' || compaction.trigger === 'manual' ? { [META_COMPACTION_TRIGGER]: compaction.trigger } : undefined)),
          withMeta({ sessionUpdate: 'notice', notice: { level: 'info', message } }, { [META_COMPACTION]: compaction }),
        ];
      }

      case 'thinking_tokens':
        return [
          withMeta(
            { sessionUpdate: 'notice', notice: { level: 'debug', message: 'thinking' } },
            { [META_THINKING_TOKENS_ESTIMATE]: input.estimated_tokens ?? null },
          ),
        ];

      case 'permission_denied': {
        // This payload shape was captured from Claude Code 2.1.295; the ids in
        // the checked-in projection are redacted, and the rejection text is UI input.
        const toolCallId = asString(input.tool_use_id);
        if (toolCallId === undefined) return this.#unknown(input);

        // `failed` is ACP's nearest honest status; it cannot distinguish a
        // refusal from a crash, so the metadata below carries that distinction.
        // Emit even without a prior tool_call: a missing opener must not hide
        // the denial, and the provider id is the only correlation we have.
        const details: Record<string, unknown> = {};
        let providerTextSanitized = false;
        for (const field of [
          'tool_name',
          'decision_reason_type',
          'decision_reason_code',
          'decision_reason',
        ]) {
          const value = asString(input[field]);
          if (value !== undefined) {
            const sanitized = stripAnsiControlSequences(value);
            details[field] = sanitized.text;
            providerTextSanitized ||= sanitized.changed;
          }
        }

        const message = asString(input.message);
        const content = message === undefined ? undefined : stripAnsiControlSequences(message);
        if (content?.changed) providerTextSanitized = true;
        // Preserve the fact of sanitization without echoing removed provider bytes.
        if (providerTextSanitized) details.providerTextSanitized = true;

        const update: AcpUpdate = {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed' satisfies ToolStatus,
          ...(content === undefined
            ? {}
            : {
                content: [
                  {
                    type: 'content' as const,
                    content: { type: 'text' as const, text: content.text },
                  },
                ],
              }),
        };

        return [withMeta(update, { [META_PERMISSION_DENIED]: details })];
      }

      case 'init': {
        // The init frame carries the CLI's OWN session id, and that is the only
        // string `--resume` accepts -- so it is the only string `session/load`
        // can work with. It used to be recorded as unmapped, which meant the
        // driver captured it, kept it correctly separate from ACP's sessionId,
        // and then nothing handed it to the client. Resume was a method the
        // client could not supply an argument for.
        //
        // Emitted on the FIRST frame of a session rather than at the end of a
        // turn: a session that fails early still needs to be resumable, and a
        // client cannot store what it was never sent.
        const cliSessionId = asString(input.session_id);
        if (cliSessionId === undefined) return this.#unknown(input);

        // The model in use, when the CLI names it (measured: `--model haiku` -> `model: 'claude-haiku-5-5'`).
        const model = asString(input.model);
        const commands = commandsFromInit(input);
        // genie#1202: which MCP servers came up, and with how many tools. Status alone is not enough --
        // the CLI calls a server `connected` when its tools/list failed (see src/mcp-status.ts).
        const mcpServers = claudeMcpServers(input);
        return [
          withMeta(
            { sessionUpdate: 'notice', notice: { level: 'debug', message: 'session started' } },
            {
              [META_CLI_SESSION_ID]: cliSessionId,
              ...(model === undefined || model.length === 0 ? {} : { [META_MODEL]: model }),
              ...(mcpServers === undefined ? {} : { [META_MCP_SERVERS]: mcpServers }),
            },
          ),
          // After the notice, so the resume id stays the first thing a client learns.
          ...(commands === undefined ? [] : [commands]),
        ];
      }

      case 'background_tasks_changed':
        return this.#backgroundTasks(input);

      case 'task_started':
      case 'task_progress':
      case 'task_updated':
      case 'task_notification':
        return this.#task(input, input.subtype);

      case 'status':
        return this.#status(input);

      case 'api_retry':
        // Not mapped, but RECORDED. api_retry especially: it is how an
        // outranked credential announces itself (401, ten times), and a mapper
        // that dropped it would hide the single most expensive failure this
        // package exists to prevent.
        return this.#unknown(input);

      default:
        return this.#unknown(input);
    }
  }

  /**
   * The full live set of background tasks (Claude Code >= 2.1.203).
   *
   * Shapes from the Claude Agent SDK reference (SDKBackgroundTasksChangedMessage).
   * Before this case the frame fell to `#unknown`, so a client could see none
   * of the shells, Monitor watches and subagents an agent had running.
   *
   * An empty array is emitted: "nothing is running" is a claim, and a client
   * that replaces its cached set with each payload needs it to clear.
   */
  #backgroundTasks(input: Record<string, unknown>): AcpUpdate[] {
    if (!Array.isArray(input.tasks)) return this.#unknown(input);

    const tasks: Record<string, unknown>[] = [];
    let malformed = false;
    for (const entry of input.tasks) {
      const taskId = isObject(entry) ? nonEmptyString(entry.task_id) : undefined;
      if (!isObject(entry) || taskId === undefined) {
        malformed = true;
        continue;
      }
      tasks.push({ taskId, ...copyFields(entry, BACKGROUND_TASK_FIELDS) });
    }
    // A bad entry must not withhold the rest of the set (that would read as
    // "nothing running"), and must not vanish either: the frame is recorded.
    if (malformed) this.unmapped.push(input);

    return [
      withMeta(
        { sessionUpdate: 'notice', notice: { level: 'debug', message: 'background tasks' } },
        { [META_BACKGROUND_TASKS]: tasks },
      ),
    ];
  }

  /**
   * One task's lifecycle event: task_started / task_progress / task_updated /
   * task_notification. Shapes from the Claude Agent SDK reference; the
   * started/updated/notification trio is also in the captured subagent turn.
   *
   * ACP's `subagent_update` has no published payload shape, so these ride as
   * debug notices with the detail under META_TASK rather than inventing one.
   */
  #task(input: Record<string, unknown>, subtype: keyof typeof TASK_EVENTS): AcpUpdate[] {
    const taskId = nonEmptyString(input.task_id);
    if (taskId === undefined) return this.#unknown(input);

    const { event, message } = TASK_EVENTS[subtype];
    const task: Record<string, unknown> = { event, taskId, ...copyFields(input, TASK_FIELDS) };
    let sanitized = task.providerTextSanitized === true;

    if (isObject(input.patch)) {
      const patch = copyFields(input.patch, TASK_PATCH_FIELDS);
      if (patch.providerTextSanitized === true) {
        delete patch.providerTextSanitized;
        sanitized = true;
      }
      task.patch = patch;
    }
    if (isObject(input.usage)) task.usage = copyFields(input.usage, TASK_USAGE_FIELDS);

    // Preserve the fact of sanitization without echoing removed provider bytes.
    if (sanitized) task.providerTextSanitized = true;

    return [
      withMeta(
        { sessionUpdate: 'notice', notice: { level: 'debug', message } },
        { [META_TASK]: task },
      ),
    ];
  }

  #resultFrame(input: Record<string, unknown>): AcpUpdate[] {
    const usage = isObject(input.usage) ? input.usage : {};
    // The TURN's totals, kept in _meta for cost. Not `used`: they count the context once per call in the turn. `used`
    // counts ALL the input of the last call -- fresh, read from cache, written to cache -- plus its output, because
    // `input_tokens` alone excludes the cached input (issue #3: a one-word turn's 6 for a context of ~35.5k).
    const cacheRead = typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : null;
    const cacheCreation = typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : null;
    const split = {
      scope: 'turn' as const,
      inputTokens: numberOf(usage.input_tokens),
      outputTokens: numberOf(usage.output_tokens),
      cacheReadInputTokens: cacheRead,
      cacheCreationInputTokens: cacheCreation,
    };
    const size = contextWindowOf(input.modelUsage);
    const lastCall = this.#lastCall;
    const compactedTo = this.#compactedTo;
    this.#lastCall = null;
    this.#lastCallId = null;
    this.#compactedTo = null;

    // ACP requires BOTH `used` and `size` on usage_update. Without a context
    // window there is no honest update to send, so none is sent and the figures
    // ride in _meta instead -- a required field is not somewhere to put a guess.
    if (size === undefined) {
      return [
        withMeta({ sessionUpdate: 'notice', notice: { level: 'debug', message: 'turn complete' } }, {
          [META_UNMAPPED_FRAME]: { reason: 'usage_update needs a context size', usage },
        }),
      ];
    }

    // `used` is how full the context is: the last main-thread call. Without one there is nothing measured to report,
    // so the turn's figures ride in _meta and no usage_update is sent -- the turn total is not a stand-in, it is the
    // number that read 6364.9k against a 1000k window.
    // A compaction with no model call after it: the context now holds what the compaction left, which the CLI measured.
    if (lastCall === null && compactedTo !== null) {
      return [withMeta({ sessionUpdate: 'usage_update', used: compactedTo, size }, { [META_USAGE]: split })];
    }

    if (lastCall === null) {
      return [
        withMeta({ sessionUpdate: 'notice', notice: { level: 'debug', message: 'turn complete' } }, {
          [META_UNMAPPED_FRAME]: { reason: 'usage_update needs a per-call usage; the turn reported none', usage },
        }),
      ];
    }

    const used = lastCall.inputTokens + lastCall.cacheReadInputTokens + lastCall.cacheCreationInputTokens + lastCall.outputTokens;
    const update: AcpUpdate = withMeta({ sessionUpdate: 'usage_update', used, size }, { [META_USAGE]: { ...split, lastCall } });
    const cost = input.total_cost_usd;
    return [
      typeof cost === 'number'
        ? { ...update, cost: { amount: cost, currency: 'USD' } }
        : update,
    ];
  }

  #rateLimit(input: Record<string, unknown>): AcpUpdate[] {
    // A notice because it is genuinely user-facing, AND _meta so a client can
    // act on the reset times rather than parse a sentence.
    //
    // The payload is NARROWED rather than passed through. A rename by the
    // provider used to reach the consumer as a field it could not read, which
    // a gauge renders as empty -- and an empty headroom gauge reads as plenty
    // of headroom. So an unrecognised payload now emits no rate-limit value at
    // all and keeps the frame under `unmapped_frame` instead: absent and
    // explained, rather than zero and plausible.
    //
    // The refusal NAMES THE FIELD, because the refusal is total: one bad field
    // rejects the whole payload, so this reason is the only thing a human gets.
    // A generic "not recognised" would turn a bug report from "they renamed
    // utilization" into "the gauge vanished", and someone diffing a frame by
    // hand to tell the difference.
    const payload = input.rate_limit_info ?? input;
    const read = readRateLimit(payload);
    const reading = this.#rateLimitsSupported
      ? claudeRateLimitReading(payload, Date.now())
      : unsupportedRateLimitReading(Date.now());

    if (!read.ok) {
      return [
        withMeta(
          {
            sessionUpdate: 'notice',
            notice: { level: 'warning', message: 'The provider reported a rate limit.' },
          },
          {
            [META_UNMAPPED_FRAME]: { reason: read.reason, frame: input },
            [META_RATE_LIMIT_READING]: reading,
          },
        ),
      ];
    }

    return [
      withMeta(
        {
          sessionUpdate: 'notice',
          notice: { level: 'warning', message: rateLimitNotice(read.limit) },
        },
        { [META_RATE_LIMIT]: read.limit, [META_RATE_LIMIT_READING]: reading },
      ),
    ];
  }

  /**
   * Record a frame with no mapping and emit nothing.
   *
   * Nothing is dropped silently -- `unmapped` keeps the frame itself, so the
   * question "what did we not handle" has an answer rather than a count. This
   * is the opposite of a `default:` that absorbs the unknown, which makes a
   * surface quietly stop showing something nobody remembers it had.
   */
  #unknown(frame: unknown): AcpUpdate[] {
    this.unmapped.push(frame);
    return [];
  }
}

/**
 * How a provider field becomes a client field: its camelCase name and its type.
 * `text` is a string a person reads, so it is sanitized; `string` is an id or
 * enum and stays verbatim, as a tool's machine `name` does.
 */
type FieldSpec = readonly [from: string, to: string, type: 'string' | 'text' | 'number' | 'boolean'];

const BACKGROUND_TASK_FIELDS: readonly FieldSpec[] = [
  ['run_id', 'runId', 'string'],
  ['task_type', 'taskType', 'string'],
  ['subagent_type', 'subagentType', 'string'],
  ['description', 'description', 'text'],
  ['parent_task_id', 'parentTaskId', 'string'],
  ['ambient', 'ambient', 'boolean'],
];

const TASK_FIELDS: readonly FieldSpec[] = [
  ['run_id', 'runId', 'string'],
  ['tool_use_id', 'toolUseId', 'string'],
  ['description', 'description', 'text'],
  ['task_type', 'taskType', 'string'],
  ['subagent_type', 'subagentType', 'string'],
  ['is_backgrounded', 'isBackgrounded', 'boolean'],
  ['spawn_depth', 'spawnDepth', 'number'],
  ['parent_task_id', 'parentTaskId', 'string'],
  ['ambient', 'ambient', 'boolean'],
  ['status', 'status', 'string'],
  ['reason', 'reason', 'string'],
  ['output_file', 'outputFile', 'string'],
  ['summary', 'summary', 'text'],
  ['last_tool_name', 'lastToolName', 'string'],
];

const TASK_PATCH_FIELDS: readonly FieldSpec[] = [
  ['status', 'status', 'string'],
  ['description', 'description', 'text'],
  ['end_time', 'endTime', 'number'],
  ['total_paused_ms', 'totalPausedMs', 'number'],
  ['error', 'error', 'text'],
  ['is_backgrounded', 'isBackgrounded', 'boolean'],
];

const TASK_USAGE_FIELDS: readonly FieldSpec[] = [
  ['total_tokens', 'totalTokens', 'number'],
  ['tool_uses', 'toolUses', 'number'],
  ['duration_ms', 'durationMs', 'number'],
];

const TASK_EVENTS = {
  task_started: { event: 'started', message: 'task started' },
  task_progress: { event: 'progress', message: 'task progress' },
  task_updated: { event: 'updated', message: 'task updated' },
  task_notification: { event: 'ended', message: 'task ended' },
} as const;

/**
 * Copy the fields that are present AND of the documented type. A field of the
 * wrong type is left out rather than coerced. Sets `providerTextSanitized` when
 * any `text` field had control sequences removed.
 */
function copyFields(source: Record<string, unknown>, specs: readonly FieldSpec[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let sanitized = false;
  for (const [from, to, type] of specs) {
    const value = source[from];
    if (type === 'text') {
      if (typeof value !== 'string') continue;
      const clean = stripAnsiControlSequences(value);
      out[to] = clean.text;
      sanitized ||= clean.changed;
    } else if (typeof value === type) {
      out[to] = value;
    }
  }
  if (sanitized) out.providerTextSanitized = true;
  return out;
}

/**
 * The `available_commands_update` an `init` frame implies: its `slash_commands` (sent with a leading `/`, offered
 * without one, as ACP names are) then its `skills`, each once, with the plugins and subagents in `_meta`.
 *
 * `terminal_slash_commands` are left out, and so is any skill that shares a name with one: they act on the interactive
 * TUI, and which of the two a shared name runs in print mode is not documented. An `init` that
 * carries neither list yields `undefined`: "never told" is not "offers none". Empty lists yield `[]`.
 */
function commandsFromInit(input: Record<string, unknown>): AcpUpdate | undefined {
  const slash = Array.isArray(input.slash_commands) ? input.slash_commands : undefined;
  const skills = Array.isArray(input.skills) ? input.skills : undefined;
  if (slash === undefined && skills === undefined) return undefined;

  // A name the TUI keeps for itself (`terminal_slash_commands`) is not offered even when a skill shares it: Claude's
  // own capture lists both a `doctor` skill and the terminal-only `/doctor`, and which one `/doctor` runs in print mode is
  // not documented. Offering it would be a guess.
  const terminalOnly = new Set(
    (Array.isArray(input.terminal_slash_commands) ? input.terminal_slash_commands : [])
      .map((c) => nonEmptyString(c)?.replace(/^\//, ''))
      .filter((c): c is string => c !== undefined),
  );
  const seen = new Set<string>();
  const availableCommands: Array<Record<string, unknown>> = [];
  const add = (raw: unknown, source: 'command' | 'skill') => {
    const name = nonEmptyString(raw)?.replace(/^\//, '');
    if (name === undefined || name.length === 0 || seen.has(name) || terminalOnly.has(name)) return;
    seen.add(name);
    availableCommands.push({
      name,
      description: source === 'skill' ? 'Skill' : 'Command',
      _meta: { [META_COMMAND_SOURCE]: source },
    });
  };
  for (const c of slash ?? []) add(c, 'command');
  for (const s of skills ?? []) add(s, 'skill');

  const plugins = (Array.isArray(input.plugins) ? input.plugins : []).filter(isObject).flatMap((p) => {
    const name = nonEmptyString(p.name);
    if (name === undefined) return [];
    const source = nonEmptyString(p.source);
    const version = nonEmptyString(p.version);
    return [{ name, ...(source === undefined ? {} : { source }), ...(version === undefined ? {} : { version }) }];
  });
  const subagents = (Array.isArray(input.agents) ? input.agents : []).filter(
    (a): a is string => typeof a === 'string' && a.length > 0,
  );

  return withMeta(
    { sessionUpdate: 'available_commands_update', availableCommands },
    { [META_PLUGINS]: plugins, [META_SUBAGENTS]: subagents },
  );
}

/**
 * A tool's kind by its name. An OWN property only: the name is chosen by whoever defines the tool, and indexing the table
 * directly answered `__proto__` with `{}`, which went out as `"kind":{}` (G-96).
 */
function toolKind(name: string): string | undefined {
  const key = name.toLowerCase();
  return Object.hasOwn(TOOL_KINDS, key) ? TOOL_KINDS[key] : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The thread a stream frame belongs to: its `parent_tool_use_id`, or `''` for the main thread. */
function threadOf(parent: unknown): string {
  return typeof parent === 'string' ? parent : '';
}

/**
 * An upstream message id we will repeat to a client: the Anthropic id (`msg_...`) as the stream names it, when it is a
 * short opaque token. Anything else -- missing, empty, long, or carrying characters outside the token set -- is not
 * used, and the caller generates an id instead (G-312).
 */
function upstreamMessageId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value) ? value : undefined;
}

/** A generated id, for a message the stream gave no usable id: unique, and distinguishable from a provider's. */
function generatedMessageId(): string {
  return `prism_msg_${randomUUID()}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A `compact_error` that is a code of the CLI, such as `too_few_groups`, and not a text. */
const COMPACT_ERROR_CODE = /^[a-z0-9_]{1,64}$/;

/** The frame names the call that spawned a subagent, so it is not about the main conversation. */
function isOfAnotherThread(input: Record<string, unknown>): boolean {
  return input.parent_tool_use_id !== null && input.parent_tool_use_id !== undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asIndex(value: unknown): number {
  return typeof value === 'number' ? value : -1;
}

function numberOf(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

function tryParse(text: string): unknown {
  if (text.trim().length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The context window of whichever model the turn reported usage for. */
function contextWindowOf(modelUsage: unknown): number | undefined {
  if (!isObject(modelUsage)) return undefined;
  for (const entry of Object.values(modelUsage)) {
    if (isObject(entry) && typeof entry.contextWindow === 'number') return entry.contextWindow;
  }
  return undefined;
}

/** Flatten a tool result's content, which is a string or an array of blocks. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((entry) => (isObject(entry) && typeof entry.text === 'string' ? entry.text : ''))
    .join('');
}
