import { ShellLinesError, type ShellLines, type ShellLinesErrorCode } from './approvals.js';

/** No change takes longer than this altogether, and one step of it no longer than {@link STEP_MS}. */
const TOTAL_MS = 30_000;
const STEP_MS = 10_000;
/** What a change to 'run' has left for the answer once the open calls had their step. */
const ANSWER_MS = TOTAL_MS - STEP_MS;

export interface ShellLinesSwitchOptions {
  /** Send the approval settings for `to`. Resolves when the CLI confirmed it; a refusal is a ShellLinesError `shell_lines_refused`. */
  readonly send: (to: ShellLines, timeoutMs: number) => Promise<void>;
  /** Resolves when no call is open that could still need its second check, and with it the ask rules. */
  readonly settled: () => Promise<void>;
  /** Prompts may go out: called whenever {@link ShellLinesSwitch.holding} may have become false. */
  readonly release: () => void;
  /** End the session. */
  readonly fail: (reason: string) => void;
}

const FROZEN = 'shellLines cannot be changed in this session';

interface Request { readonly to: ShellLines; readonly until: number; readonly timer: ReturnType<typeof setTimeout>; readonly resolve: () => void; readonly reject: (cause: ShellLinesError) => void }

/**
 * The `shellLines` setting of one session. Only the setting that was asked for last counts: one worker brings the CLI
 * there, one settings request at a time, and a request for the other setting replaces those that still wait.
 *
 *  - Asked for 'block': prompts are held until the CLI has confirmed it. A refusal ends the session.
 *  - Asked for 'run': waits for every open call first, whatever the setting was when it came in, because its second check
 *    needs the ask rules that 'run' takes back. A refusal leaves 'block'.
 *  - Launched with 'block': 'run' is rejected, because the launch policy holds the block and cannot be taken back.
 *  - Frozen, because the launch policy is not in force: every change is rejected and the launch setting stays.
 *  - No answer ends the session in both cases: a request without an answer could still take effect later.
 */
export class ShellLinesSwitch {
  readonly #options: ShellLinesSwitchOptions;
  #wanted: ShellLines;
  /** What the CLI has confirmed. 'unknown': nothing yet, or a change is on its way. */
  #confirmed: ShellLines | 'unknown' = 'unknown';
  /** What the last settings request asked for; a refused one does not count. The CLI follows its requests in order. */
  #sent: ShellLines | null = null;
  #steady: Array<() => void> = [];
  #requests: Request[] = [];
  #launched = false;
  /** The setting at the launch. */
  #atLaunch: ShellLines;
  #frozen = false;
  #ready = false;
  #ended = false;
  #working = false;
  /** Ends the wait for open calls when 'block' is asked for. */
  #abandon: (() => void) | null = null;

  constructor(initial: ShellLines, options: ShellLinesSwitchOptions) {
    this.#wanted = this.#atLaunch = initial;
    this.#options = options;
  }

  /** Before the launch the setting to start with; after it 'run' only while it is both asked for and confirmed. */
  get setting(): ShellLines { return this.#wanted === 'run' && (!this.#launched || this.#confirmed === 'run') ? 'run' : 'block'; }
  /** What was asked for last. */
  get wanted(): ShellLines { return this.#wanted; }
  /** Whether prompts have to wait for a confirmation. */
  get holding(): boolean { return this.#wanted === 'block' && this.#confirmed !== 'block'; }

  /** The CLI process is being started. Until here a request changes the launch setting only. */
  launch(): void { this.#launched = true; this.#atLaunch = this.#wanted; }

  /** Before start(): the setting of the launch holds for the whole session, and no change is accepted. */
  freeze(): void {
    this.#frozen = true;
    this.#wanted = this.#atLaunch;
    this.#reject('shell_lines_unavailable', FROZEN);
    this.#wake();
  }

  /**
   * Resolves when it is known what the CLI answers a question about its settings with: no change to 'run' is on its way, and
   * a change to 'block' that was asked for has been sent.
   */
  async steady(): Promise<void> {
    while (this.#ready && !this.#ended && ((this.#sent === 'run' && this.#confirmed === 'unknown') || (this.#wanted === 'block' && this.#sent !== 'block'))) {
      await new Promise<void>(resolve => { this.#steady.push(resolve); });
    }
  }

  #wake(): void { for (const resolve of this.#steady.splice(0)) resolve(); }

  /** The CLI has answered `initialize`: send the settings, in every case, then follow the requests. Rejects unconfirmed. */
  async start(): Promise<void> {
    const to = this.#wanted;
    await this.#options.send(to, TOTAL_MS);
    this.#confirmed = this.#sent = to;
    this.#ready = true;
    void this.#work();
  }

  request(to: ShellLines): Promise<void> {
    if (this.#ended) return Promise.reject(new ShellLinesError('shell_lines_unavailable', 'the Claude session is not running'));
    if (this.#frozen) return Promise.reject(new ShellLinesError('shell_lines_unavailable', FROZEN));
    if (this.#launched && this.#atLaunch === 'block' && to === 'run') return Promise.reject(new ShellLinesError('shell_lines_unavailable', "a session launched with 'block' cannot change to 'run'"));
    this.#wanted = to;
    if (!this.#launched) return Promise.resolve();
    this.#reject('shell_lines_unavailable', 'a later change replaced this one', request => request.to !== to);
    if (to === 'block') this.#abandon?.();
    else this.#options.release();
    return new Promise<void>((resolve, reject) => {
      const request: Request = { to, until: Date.now() + TOTAL_MS, timer: setTimeout(() => this.#expired(request), TOTAL_MS), resolve, reject };
      request.timer.unref?.();
      this.#requests.push(request);
      void this.#work();
    });
  }

  /** The session is over. */
  end(): void {
    this.#ended = true;
    this.#abandon?.();
    this.#reject('shell_lines_unavailable', 'the Claude session is not running');
    this.#wake();
  }

  async #work(): Promise<void> {
    if (this.#working || !this.#ready) return;
    this.#working = true;
    while (!this.#ended && this.#wanted !== this.#confirmed) {
      if (this.#wanted === 'block') await this.#block();
      else await this.#run();
      if (!this.#ended && !this.holding) this.#options.release();
    }
    this.#working = false;
    if (this.#ended) return;
    for (const request of this.#requests.splice(0)) { clearTimeout(request.timer); request.resolve(); }
  }

  async #block(): Promise<void> {
    this.#confirmed = 'unknown';
    try {
      const answer = this.#options.send('block', this.#left(STEP_MS));
      this.#sent = 'block';
      this.#wake();
      await answer;
      this.#confirmed = 'block';
    } catch (cause) { this.#fail(codeOf(cause)); }
  }

  async #run(): Promise<void> {
    const waited = await within(Promise.race([
      this.#options.settled().then(() => 'settled' as const),
      new Promise<'abandoned'>(resolve => { this.#abandon = () => resolve('abandoned'); }),
    ]), this.#left(STEP_MS));
    this.#abandon = null;
    if (this.#ended || this.#wanted !== 'run') return;
    if (waited === undefined) return this.#stayBlocked('shell_lines_question_open', 'a tool call is still open, it waits for an answer or still runs; shell lines stay blocked');

    this.#confirmed = 'unknown';
    this.#sent = 'run';
    let code: ShellLinesErrorCode | null = null;
    try { await this.#options.send('run', this.#left(ANSWER_MS)); } catch (cause) { code = codeOf(cause); }
    if (this.#ended) return;
    if (code === null) { this.#confirmed = 'run'; return this.#wake(); }
    if (code !== 'shell_lines_refused') return this.#fail(code);
    this.#confirmed = this.#sent = 'block';
    this.#stayBlocked(code, 'Claude refused the change; shell lines stay blocked');
    this.#wake();
  }

  /** At most `step`, and no longer than until the oldest open request is due. */
  #left(step: number): number {
    const until = Math.min(...this.#requests.map(request => request.until), Date.now() + step);
    return Math.max(1, until - Date.now());
  }

  /** A change to 'run' did not happen. Unless something else was asked for since, 'block' is what is wanted now. */
  #stayBlocked(code: ShellLinesErrorCode, message: string): void {
    this.#wanted = 'block';
    this.#reject(code, message, request => request.to === 'run');
  }

  #expired(request: Request): void {
    if (!this.#requests.includes(request)) return;
    if (request.to === 'block' || this.#confirmed === 'unknown') this.#fail('shell_lines_no_answer');
    else this.#stayBlocked('shell_lines_no_answer', 'Claude did not confirm the change in time; shell lines stay blocked');
  }

  #fail(code: ShellLinesErrorCode): void {
    if (this.#ended) return;
    const reason = 'Claude did not confirm the approval settings; the session was ended';
    const open = this.#requests.splice(0);
    this.#ended = true;
    this.#options.fail(reason);
    this.#wake();
    for (const request of open) { clearTimeout(request.timer); request.reject(new ShellLinesError(code, reason)); }
  }

  #reject(code: ShellLinesErrorCode, message: string, which: (request: Request) => boolean = () => true): void {
    const out = this.#requests.filter(which);
    this.#requests = this.#requests.filter(request => !out.includes(request));
    for (const request of out) { clearTimeout(request.timer); request.reject(new ShellLinesError(code, message)); }
  }
}

function codeOf(cause: unknown): ShellLinesErrorCode {
  return cause instanceof ShellLinesError ? cause.code : 'shell_lines_no_answer';
}

/** The value of `promise`, or undefined after `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]); }
  finally { clearTimeout(timer); }
}
