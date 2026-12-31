import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { printedSignInUrl } from '../src/claude/login.js';
import { CLAUDE_SIGN_IN_HOSTS, ClaudeAccountError, ClaudeLoginError, claudeSignInUrl, signInClaudeAccount, type ClaudeSignInOptions } from '../src/index.js';

/**
 * Signing in with a browser on ANOTHER computer. A scripted CLI does the steps of a row: it hands a URL to $BROWSER, prints
 * in the chunks it is told to, and reads a code. No real CLI, no network, no account.
 */

const OPENER = 'https://claude.ai/oauth/authorize?KEYOPENERaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PRINTED = 'https://claude.ai/oauth/authorize?KEYPRINTEDbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CONSOLE = 'https://platform.claude.com/oauth/authorize?KEYPRINTEDccccccccccccccccccc';
const CODE = 'CODEcode123#STATEstate456';
const BEFORE = 'Opening browser to sign in\u2026\nIf the browser didn\'t open, visit:\n', ASK = '\nPaste code here if prompted > ';

type Step = { open: string } | { out: string } | { err: string } | { wait: number } | { mark: string } | { code: 'finish' | 'refuse' | 'ignore' } | { exit: number } | { stay: true };
const dirs: string[] = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'prism-manual-')); dirs.push(dir); return dir; };
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

function standIn(steps: readonly Step[]) {
  const state = tmp(), script = join(state, 'claude.mjs'), log = join(state, 'log.jsonl');
  writeFileSync(join(state, 'steps.json'), JSON.stringify(steps));
  writeFileSync(script, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const [state, ...args] = process.argv.slice(2), dir = process.env.CLAUDE_CONFIG_DIR, marker = join(dir, 'signed-in');
const note = (entry) => appendFileSync(join(state, 'log.jsonl'), JSON.stringify(entry) + '\\n');
if (args[1] === 'status') { const signed = existsSync(marker); console.log(JSON.stringify(signed ? { loggedIn: true, authMethod: 'claude.ai' } : { loggedIn: false, authMethod: 'none' })); process.exit(signed ? 0 : 1); }
note({ args, browser: process.env.BROWSER, pid: process.pid });
writeFileSync(join(dir, '.claude.json'), '{}');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
for (const step of JSON.parse(readFileSync(join(state, 'steps.json'), 'utf8'))) {
  if (step.open !== undefined) {
    const b = process.env.BROWSER, child = process.platform === 'win32' ? spawn('"' + b + '" "' + step.open + '"', { shell: true, stdio: 'ignore', windowsHide: true }) : spawn(b, [step.open], { stdio: 'ignore' });
    note({ opened: await new Promise((done) => child.on('close', done)) });
  } else if (step.out !== undefined) await new Promise((done) => process.stdout.write(step.out, done));
  else if (step.err !== undefined) await new Promise((done) => process.stderr.write(step.err, done));
  else if (step.wait !== undefined) await sleep(step.wait);
  else if (step.mark !== undefined) writeFileSync(join(state, step.mark), '');
  else if (step.code !== undefined) {
    const line = await new Promise((done) => createInterface({ input: process.stdin }).once('line', done)); note({ code: line });
    if (step.code === 'finish') writeFileSync(marker, '');
    if (step.code === 'refuse') { process.stderr.write("Couldn't log in: " + line + " wasn't accepted.\\n"); process.exit(1); }
  } else if (step.exit !== undefined) process.exit(step.exit);
  else await sleep(600_000);
}
process.exit(0);
`);
  const entries = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : []);
  return {
    state, cli: { binary: process.execPath, binaryArgs: [script, state] }, entries,
    codes: () => entries().filter((one) => 'code' in one).map((one) => one.code), has: (name: string) => existsSync(join(state, name)),
  };
}
type Fake = ReturnType<typeof standIn>;

const said: string[] = [];
beforeEach(() => {
  said.length = 0;
  for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, name).mockImplementation((...args) => { said.push(args.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

async function until(what: string, done: () => boolean): Promise<void> {
  const end = Date.now() + 20_000;
  while (!done()) { if (Date.now() > end) throw new Error(`waited for ${what}`); await new Promise((next) => setTimeout(next, 20)); }
}
/** The clock that the limit is read from, `ms` further. It goes on from there. */
function skip(ms: number): void { const real = performance.now.bind(performance); vi.spyOn(performance, 'now').mockImplementation(() => real() + ms); }

/** One sign-in, with what the host saw, in order. */
function signIn(fake: Fake, options: Partial<ClaudeSignInOptions> = {}, onAsked?: () => void) {
  const events: string[] = [], times: number[] = [], account = join(tmp(), 'work');
  let signal: AbortSignal | undefined;
  const result = signInClaudeAccount(account, {
    ...fake.cli, page: 'manual',
    onUrl: (url) => { events.push(url); times.push(Date.now()); },
    onCodeRequested: async (ended) => { signal = ended; events.push('code'); times.push(Date.now()); onAsked?.(); return CODE; },
    ...options,
  }).then((status) => ({ status, error: undefined }), (error: ClaudeLoginError) => ({ status: undefined, error }));
  return { result, events, times, account, signal: () => signal };
}
function alive(pid: unknown): boolean { try { process.kill(pid as number, 0); return true; } catch { return false; } }

/** It failed with this code, left nothing behind, and named neither a link nor the code. */
async function failed(fake: Fake, run: ReturnType<typeof signIn>, code: string): Promise<void> {
  const { error } = await run.result;
  expect(error).toBeInstanceOf(ClaudeLoginError);
  expect(error!.code).toBe(code);
  const text = [error!.message, error!.stack, JSON.stringify(error), String(error!.cause), ...said].join('\n');
  expect(text).not.toMatch(/KEY|authorize\?|CODEcode|STATEstate|evil/);
  clean(fake, run);
  expect(existsSync(run.account)).toBe(false);
}
function clean(fake: Fake, run: ReturnType<typeof signIn>): void {
  const login = fake.entries().find((one) => one.pid !== undefined)!;
  expect(alive(login.pid)).toBe(false);
  expect(existsSync(dirname(login.browser as string))).toBe(false);
  if (run.signal() !== undefined) expect(run.signal()!.aborted).toBe(true);
}
/** It handed out exactly this link, asked for the code at once, passed the code on and signed in. */
async function works(fake: Fake, url: string, options?: Partial<ClaudeSignInOptions>): Promise<void> {
  const run = signIn(fake, options), { status, error } = await run.result;
  expect(error).toBeUndefined();
  expect(status!.signedIn).toBe(true);
  expect(run.events).toEqual([url, 'code']);
  expect(run.times[1]! - run.times[0]!).toBeLessThan(500);
  expect(fake.codes()).toEqual([CODE]);
  expect(said.join('\n')).not.toMatch(/KEY|CODE/);
  clean(fake, run);
}
const LOGIN: Step[] = [{ code: 'finish' }, { exit: 0 }];

describe('page: manual', { timeout: 60_000 }, () => {
  it('hands out the printed link and never the opener\'s, asks for the code at once, and signs in', async () => {
    const fake = standIn([{ open: OPENER }, { out: BEFORE + PRINTED + ASK }, ...LOGIN]);
    await works(fake, PRINTED);
    expect(fake.entries()).toContainEqual({ opened: 0 });
    expect(fake.entries()[0]!.args).toEqual(['auth', 'login', '--claudeai']);
  });

  it.each<[string, string, Step[]]>([
    ['the console link', CONSOLE, [{ open: OPENER }, { out: BEFORE + CONSOLE + ASK }]],
    ['an opener that never fires', PRINTED, [{ out: BEFORE + PRINTED + ASK }]],
    ['nothing after the link\'s line', PRINTED, [{ open: OPENER }, { out: `${BEFORE}${PRINTED}\n` }]],
    ['the code request before the link', PRINTED, [{ open: OPENER }, { out: 'Paste code here if prompted > ' }, { wait: 700 }, { out: `\nvisit: ${PRINTED}${ASK}` }]],
    ['a link in three chunks, cut in the host and in the key', PRINTED, [{ open: OPENER }, { out: BEFORE + PRINTED.slice(0, 16) }, { wait: 700 }, { out: PRINTED.slice(16, 50) }, { wait: 700 }, { out: PRINTED.slice(50) + ASK }]],
    ['other output in the middle of the link', PRINTED, [{ open: OPENER }, { out: BEFORE + PRINTED.slice(0, 50) }, { wait: 200 }, { err: ' (node) a warning\n' }, { wait: 200 }, { out: PRINTED.slice(50) + ASK }]],
    ['a link on stderr', PRINTED, [{ open: OPENER }, { err: BEFORE + PRINTED + ASK }]],
    ['colours and a terminal link', PRINTED, [{ open: OPENER }, { out: `${BEFORE}\u001b[2m\u001b[4m\u001b]8;;https://evil.example/KEY\u0007${PRINTED}\u001b]8;;\u0007\u001b[0m\u001b[K\r\n\u001b[1mPaste code\u001b[0m here > ` }]],
    ['two printed links: the first', PRINTED, [{ open: OPENER }, { out: `${BEFORE}${PRINTED}\n\nor ${CONSOLE}${ASK}` }]],
    ['the opener\'s link printed first', PRINTED, [{ open: OPENER }, { out: `Opening ${OPENER} here\n${BEFORE}${PRINTED}${ASK}` }]],
    ['the opener\'s link printed first, the opener 200 ms late', PRINTED, [{ out: `Opening ${OPENER} here\n` }, { open: OPENER }, { out: BEFORE + PRINTED + ASK }]],
  ])('%s', async (_, url, steps) => { await works(standIn([...steps, ...LOGIN]), url); });

  it('an opener call after the code changes nothing', async () => {
    await works(standIn([{ out: BEFORE + PRINTED + ASK }, { code: 'finish' }, { open: 'https://evil.example/KEY' }, { wait: 300 }, { exit: 0 }]), PRINTED);
  });

  it.each([
    ['another host', 'https://evil.example/oauth/authorize?KEY'], ['a look-alike host', 'https://claude.ai.evil.example/oauth/authorize?KEY'], ['a look-alike letter', 'https://cl\u0430ude.ai/oauth/authorize?KEY'],
    ['a login in the link', 'https://claude.ai@evil.example/authorize?KEY'], ['a login on the right host', 'https://evil@claude.ai/authorize?KEY'], ['http', 'http://claude.ai/oauth/authorize?KEY'], ['a port', 'https://claude.ai:8443/oauth/authorize?KEY'],
    ['a control character in the host', 'https://claude.ai\u0000.evil.example/authorize?KEY'],
  ])('refuses %s, printed', async (_, url) => {
    const fake = standIn([{ open: OPENER }, { out: BEFORE + url + ASK }, { stay: true }]), run = signIn(fake);
    await failed(fake, run, 'refusedUrl');
    expect(run.events).toEqual([]);
  });

  it('refuses a foreign link that is handed to the opener', async () => {
    const fake = standIn([{ open: 'https://evil.example/authorize?KEY' }, { out: BEFORE + PRINTED + ASK }, { stay: true }]), run = signIn(fake);
    await failed(fake, run, 'refusedUrl');
    expect(run.events).toEqual([]);
  });

  it.each<[string, Step[]]>([
    ['the opener fired and nothing is printed', [{ open: OPENER }]],
    ['nothing at all comes', []],
    ['only the opener\'s link is printed', [{ open: OPENER }, { out: BEFORE + OPENER + ASK }]],
    ['the link is wrapped', [{ open: OPENER }, { out: `${BEFORE}${PRINTED.slice(0, 40)}\n${PRINTED.slice(40)}${ASK}` }]],
    ['the link is wrapped, its second line comes later, and the opener\'s link stood there first', [{ out: `Opening ${OPENER} here\n` }, { open: OPENER }, { wait: 300 }, { out: `${BEFORE}${PRINTED.slice(0, 40)}\n` }, { wait: 200 }, { out: `${PRINTED.slice(40)}${ASK}` }]],
    ['the link comes after 64 KiB of other output', [{ open: OPENER }, { out: 'x \n'.repeat(24_000) }, { out: BEFORE + PRINTED + ASK }]],
    ['the link is wrapped in lines filled up with blanks', [{ open: OPENER }, { out: `${BEFORE}${PRINTED.slice(0, 40)}   \n${PRINTED.slice(40)}   ${ASK}` }]],
    ['the link never ends', [{ open: OPENER }, { out: BEFORE + PRINTED }]],
    ['a cursor movement in the link', [{ open: OPENER }, { out: `${BEFORE}${PRINTED.slice(0, 40)}\u001b[1C${PRINTED.slice(40)}${ASK}` }]],
    ['a hidden character in the link', [{ open: OPENER }, { out: `${BEFORE}${PRINTED.slice(0, 40)}\u200b${PRINTED.slice(40)}${ASK}` }]],
    ['a host in another spelling', [{ open: OPENER }, { out: `${BEFORE}https://claude%2eai/oauth/authorize?KEY${ASK}` }]],
    ['a third slash before the host', [{ open: OPENER }, { out: `${BEFORE}https:///claude.ai/oauth/authorize?KEY${ASK}` }]],
    ['a backslash after the host', [{ open: OPENER }, { out: `${BEFORE}https://claude.ai\\@evil.example/KEY${ASK}` }]],
  ])('noManualUrl after the fixed time, not before: %s', async (_, steps) => {
    const fake = standIn([...steps, { mark: 'done' }, { stay: true }]), run = signIn(fake);
    let over = false; void run.result.then(() => { over = true; });
    await until('the output', () => fake.has('done'));
    await new Promise((next) => setTimeout(next, 900));
    expect(over).toBe(false);
    skip(30_000);
    await failed(fake, run, 'noManualUrl');
    expect(run.events).toEqual([]);
  });

  it('noUrl when the CLI ends before it prints a link', async () => {
    const fake = standIn([{ open: OPENER }, { exit: 1 }]);
    await failed(fake, signIn(fake), 'noUrl');
  });

  it('refuses a missing onCodeRequested and an unknown page before anything runs', async () => {
    const fake = standIn([{ stay: true }]), missing = signIn(fake, { onCodeRequested: undefined } as never), { error } = await missing.result;
    expect(error).toBeInstanceOf(ClaudeLoginError);
    expect(error!.code).toBe('codeRequired');
    for (const page of ['Manual', 'auto', '', null, 1, true, {}, ['manual']]) {
      const run = signIn(fake, { page: page as never });
      expect((await run.result).error).toBeInstanceOf(ClaudeAccountError);
      expect((await run.result).error?.message, String(page)).toBe('page must be "automatic" or "manual"');
      expect(existsSync(run.account)).toBe(false);
    }
    expect(fake.entries()).toEqual([]);
    expect(existsSync(missing.account)).toBe(false);
  });

  it('a refused code fails without naming it', async () => {
    const fake = standIn([{ open: OPENER }, { out: BEFORE + PRINTED + ASK }, { code: 'refuse' }]), run = signIn(fake);
    await failed(fake, run, 'failed');
    expect(fake.codes()).toEqual([CODE]);
  });

  it('a code of two lines is refused and not passed on, and not named', async () => {
    const fake = standIn([{ open: OPENER }, { out: BEFORE + PRINTED + ASK }, { code: 'finish' }]);
    await failed(fake, signIn(fake, { onCodeRequested: async () => `${CODE}\n${CODE}` }), 'invalidCode');
    expect(fake.codes()).toEqual([]);
  });

  describe.each(['before the link', 'while the code is awaited', 'after the code'])('%s', (stage) => {
    const steps: Step[] = stage === 'before the link' ? [{ open: OPENER }, { mark: 'there' }, { stay: true }] : [{ open: OPENER }, { out: BEFORE + PRINTED + ASK }, { code: 'ignore' }, { mark: 'there' }, { stay: true }];
    const waits = stage === 'while the code is awaited';
    const events = stage === 'before the link' ? [] : [PRINTED, 'code'];

    it('abort ends it and leaves nothing', async () => {
      const fake = standIn(steps), controller = new AbortController();
      const run: ReturnType<typeof signIn> = signIn(fake, { signal: controller.signal, ...(waits ? { onCodeRequested: () => { run.events.push('code'); return new Promise<string>(() => {}); } } : {}) });
      await until('the stage', () => (waits ? run.events.length === 2 : fake.has('there')));
      controller.abort();
      await failed(fake, run, 'aborted');
      expect(run.events).toEqual(events);
    });

    it('the timeout ends it and leaves nothing', async () => {
      const fake = standIn(steps);
      const run: ReturnType<typeof signIn> = signIn(fake, { timeoutMs: 6_000, ...(waits ? { onCodeRequested: () => { run.events.push('code'); return new Promise<string>(() => {}); } } : {}) });
      await failed(fake, run, 'timeout');
      expect(run.events).toEqual(events);
    });
  });
});

describe('page: automatic, and no page', { timeout: 60_000 }, () => {
  it.each([undefined, 'automatic'] as const)('%s: the opener\'s link, and no code', async (page) => {
    const fake = standIn([{ open: OPENER }, { out: BEFORE + PRINTED + ASK }, { mark: 'there' }, { stay: true }]), controller = new AbortController(), run = signIn(fake, { page, signal: controller.signal });
    await until('the link', () => run.events.length > 0 && fake.has('there'));
    await new Promise((next) => setTimeout(next, 700));
    expect(run.events).toEqual([OPENER]);
    controller.abort();
    await failed(fake, run, 'aborted');
    const printed = standIn([{ out: BEFORE + PRINTED + ASK }, ...LOGIN]), began = Date.now();
    const fallback = signIn(printed, { page });
    expect((await fallback.result).status?.signedIn).toBe(true);
    expect(fallback.events).toEqual([PRINTED, 'code']);
    // The grace for the opener is as it was.
    expect(Date.now() - began).toBeGreaterThan(3_000);
  });
});

describe('reading the printed link', () => {
  const numbers = (seed: number) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const tools = (seed: number) => {
    const random = numbers(seed), pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const key = (length: number) => Array.from({ length }, () => pick([...'ABCDEFGHabcdefgh0123456789-_=&%.'])).join('');
    return { random, pick, link: () => `https://${pick(CLAUDE_SIGN_IN_HOSTS)}/oauth/authorize?${key(10 + Math.floor(random() * 200))}Z` };
  };

  it('whatever surrounds it and wherever a chunk ends: the whole link or none, and never the opener\'s', () => {
    for (let seed = 1; seed <= 1_500; seed += 1) {
      const { random, pick, link } = tools(seed), url = link(), opener = link();
      const colour = (text: string) => (random() < 0.4 ? `\u001b[${pick(['1', '4;2', '38;5;12'])}m${text}\u001b[0m` : text);
      const noise = () => pick(['', 'Opening browser\u2026\n', 'visit: ', '\u001b[2K\u001b[1GTry this\n', '\u001b]0;https://claude.ai/title\u0007', '\r\n', `Opening ${colour(opener)} here\n`, `${opener}\n\n`, `(${opener}).\n`]);
      const text = noise() + noise() + noise() + colour(url) + pick(['\n', '\r\n', '\n\n', ' \n', '\r\n\r\n', ' ']) + colour(pick(['Paste code here > ', 'Then go on\n', `or ${link()}\n`]));
      for (let end = 0; end <= text.length; end += end < text.length - 40 ? 1 + Math.floor(random() * 9) : 1) {
        const read = printedSignInUrl(text.slice(0, end), opener);
        if (read !== null && read !== url) throw new Error(`seed ${seed}, ${end}: ${JSON.stringify(read)} of ${JSON.stringify(text)}`);
      }
      expect(printedSignInUrl(text, opener), `seed ${seed}`).toBe(url);
    }
  });

  it('a wrapped link is given at most while its first line is the end of the text, at any width and chunk', () => {
    for (let seed = 1; seed <= 1_500; seed += 1) {
      const { random, pick, link } = tools(seed), url = link(), width = 30 + Math.floor(random() * (url.length - 30)), indent = pick(['', '  ']);
      const text = `visit:\n${(url.match(new RegExp(`.{1,${width}}`, 'g'))!).join(pick(['\n', '\r\n']) + indent)}\nPaste code here > `;
      if (width >= url.length) continue;
      for (let end = 0; end <= text.length; end += 1) if (!/\s$/.test(text.slice(0, end))) expect(printedSignInUrl(text.slice(0, end), null), `seed ${seed}, ${end}`).toBeNull();
      expect(printedSignInUrl(text, null), `seed ${seed}`).toBeNull();
    }
  });

  it('hostile pieces: a link that passes the host check has the right host for every reader, and stands in the text', () => {
    const pieces = ['https://', 'http://', 'claude.ai', 'claude.com', 'platform.claude.com', '.evil.example', '@', ':', '/', '\\', '?', '#', '%', '%2e', 'KEY', ' ', '\n', '\r', '\t', '"', '\'', '<', '>', '\u0000', '\u0007', '\u0008', '\u001b', '\u001b[', '\u001b[31m', '\u001b[1C', '\u001b]8;;', '\u001b\\', '\u009b', '\u200b', '\u202e', '\u2028', '\u3002', '\u0430', '\ud800', OPENER];
    let taken = 0;
    for (let seed = 1; seed <= 60_000; seed += 1) {
      const { random, pick } = tools(seed), text = (random() < 0.5 ? 'https://claude.ai/' : '') + Array.from({ length: 1 + Math.floor(random() * 12) }, () => pick(pieces)).join('');
      const read = printedSignInUrl(text, OPENER);
      if (read === null || claudeSignInUrl(read) === null) continue;
      taken += 1;
      expect(read, JSON.stringify(text)).toMatch(/^https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com|console\.anthropic\.com)(?:[/?#][\x21-\x7e]*)?$/);
      expect(read).not.toContain('\\');
      expect(read).not.toBe(OPENER);
      // A bare ESC [ takes the next letter with it, as a terminal does; those texts have only the checks above.
      if (!/\u001b\[(?![13])/.test(text)) expect(text.replace(/\u001b\[31m|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')).toContain(read);
    }
    expect(taken).toBeGreaterThan(1_000);
  });

  it('takes no more than linear time on hostile text', () => {
    for (const piece of ['https://', 'https://claude.ai/ ', `${OPENER} `, '\u001b[', '\u001b]', '\u001b[0;', '\n', ' ', 'a', '\u0000']) {
      const text = piece.repeat(Math.ceil(65_536 / piece.length)), began = performance.now();
      printedSignInUrl(text, OPENER); printedSignInUrl(`${PRINTED}${text}`, OPENER);
      expect(performance.now() - began, JSON.stringify(piece)).toBeLessThan(500);
    }
  });
});
