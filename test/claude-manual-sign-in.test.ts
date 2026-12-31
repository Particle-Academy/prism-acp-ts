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
const LATE = 'https://claude.ai/oauth/authorize?KEYOTHERdddddddddddddddddddddddddddddddd';
const CODE = 'CODEcode123#STATEstate456';
const BEFORE = 'Opening browser to sign in\u2026\nIf the browser didn\'t open, visit:\n', ASK = '\nPaste code here if prompted > ';

type Step = { open: string } | { opens: readonly string[] } | { out: string } | { err: string } | { wait: number } | { mark: string } | { gone: true } | { code: 'finish' | 'refuse' | 'ignore' } | { exit: number } | { stay: true };
const dirs: string[] = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'prism-manual-')); dirs.push(dir); return dir; };
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

function standIn(steps: readonly Step[]) {
  const state = tmp(), script = join(state, 'claude.mjs'), log = join(state, 'log.jsonl');
  writeFileSync(join(state, 'steps.json'), JSON.stringify(steps));
  writeFileSync(script, `
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
const [state, ...args] = process.argv.slice(2), dir = process.env.CLAUDE_CONFIG_DIR, marker = join(dir, 'signed-in');
const note = (entry) => appendFileSync(join(state, 'log.jsonl'), JSON.stringify(entry) + '\\n');
if (args[1] === 'status') { const signed = existsSync(marker); console.log(JSON.stringify(signed ? { loggedIn: true, authMethod: 'claude.ai' } : { loggedIn: false, authMethod: 'none' })); process.exit(signed ? 0 : 1); }
note({ args, browser: process.env.BROWSER, pid: process.pid });
writeFileSync(join(dir, '.claude.json'), '{}');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const open = (url) => new Promise((done) => {
  const b = process.env.BROWSER;
  (process.platform === 'win32' ? spawn('"' + b + '" "' + url + '"', { shell: true, stdio: 'ignore', windowsHide: true }) : spawn(b, [url], { stdio: 'ignore' })).on('close', done);
});
for (const step of JSON.parse(readFileSync(join(state, 'steps.json'), 'utf8'))) {
  if (step.open !== undefined) {
    note({ opened: await open(step.open) });
  } else if (step.opens !== undefined) {
    await Promise.all(step.opens.map(open));
  } else if (step.out !== undefined) await new Promise((done) => process.stdout.write(step.out, done));
  else if (step.err !== undefined) await new Promise((done) => process.stderr.write(step.err, done));
  else if (step.wait !== undefined) await sleep(step.wait);
  else if (step.gone !== undefined) { process.chdir(state); rmSync(dirname(process.env.BROWSER), { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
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
    ['the opener\'s link printed first, the opener 1.5 s late', PRINTED, [{ out: `Opening ${OPENER} here\n` }, { wait: 1_500 }, { open: OPENER }, { out: BEFORE + PRINTED + ASK }]],
    ['three opener links at once, all printed first', PRINTED, [{ opens: [OPENER, LATE, CONSOLE] }, { out: `Opening ${OPENER} here\nor ${LATE} here\nor ${CONSOLE} here\n${BEFORE}${PRINTED}${ASK}` }]],
    ['two opener links after each other, the first printed', PRINTED, [{ open: OPENER }, { wait: 300 }, { open: LATE }, { out: `Opening ${OPENER} here\n${BEFORE}${PRINTED}${ASK}` }]],
    ...([['wrapped, with words behind it', '\n', ' and more\n'], ['cut by a quote', '\'', ' here\n'], ['cut by a no-break space', '\u00a0', ' here\n'], ['cut by a hidden character', '\u200b', ' here\n']] as const).map(([what, cut, behind]): [string, string, Step[]] =>
      [`the opener's link printed first, ${what}`, PRINTED, [{ open: OPENER }, { out: `Opening ${OPENER.slice(0, 45)}${cut}${OPENER.slice(45)}${behind}${BEFORE}${PRINTED}${ASK}` }]]),
    ...['https://claude.com/changelog', 'https://claude.ai/public/artifacts/KEY', 'https://claude.ai/oauth/authorize?'].map((other): [string, string, Step[]] => [`another link before it: ${other}`, PRINTED, [{ open: OPENER }, { out: `See ${other} today\n` }, { wait: 700 }, { out: BEFORE + PRINTED + ASK }]]),
    ['a warning with a link on stderr, a second before it', PRINTED, [{ open: OPENER }, { err: '(node:1) Warning: see https://nodejs.org/api/cli.html for more\n' }, { wait: 1_000 }, { out: BEFORE + PRINTED + ASK }]],
    ['a longer path', 'https://claude.com/cai/oauth/authorize?KEYPRINTED', [{ open: OPENER }, { out: `${BEFORE}https://claude.com/cai/oauth/authorize?KEYPRINTED${ASK}` }]],
  ])('%s', async (_, url, steps) => { await works(standIn([...steps, ...LOGIN]), url); });

  it('an opener call after the code changes nothing', async () => {
    await works(standIn([{ out: BEFORE + PRINTED + ASK }, { code: 'finish' }, { open: 'https://evil.example/KEY' }, { wait: 300 }, { exit: 0 }]), PRINTED);
  });

  it('is quick once the opener was called, and gives it three seconds before that', async () => {
    const waited = async (steps: Step[]) => {
      const fake = standIn([...steps, { out: BEFORE + PRINTED + ASK }, { mark: 'printed' }, ...LOGIN]), run = signIn(fake);
      await until('the link', () => fake.has('printed'));
      const from = Date.now();
      expect((await run.result).status?.signedIn).toBe(true);
      expect(run.events).toEqual([PRINTED, 'code']);
      return run.times[0]! - from;
    };
    expect(await waited([{ open: OPENER }])).toBeLessThan(2_000);
    expect(await waited([])).toBeGreaterThan(2_500);
  });

  describe('the opener gets the link that is already out', () => {
    it.each<[string, string, string]>([
      ['whole', `Opening ${OPENER} here\n`, OPENER],
      ['cut by wrapping', `Opening ${OPENER.slice(0, 45)}\n${OPENER.slice(45)} here\n`, OPENER.slice(0, 45)],
      ['with a full stop', `Opening ${OPENER}.\n`, `${OPENER}.`],
    ])('%s, while the code is awaited: noManualUrl, once, and the code is not taken any more', async (_, text, out) => {
      let give: ((code: string) => void) | undefined;
      const fake = standIn([{ out: text }, { wait: 4_200 }, { open: OPENER }, { code: 'finish' }, { exit: 0 }]);
      const run: ReturnType<typeof signIn> = signIn(fake, { onCodeRequested: (ended) => { run.events.push('code'); ended.addEventListener('abort', () => { run.events.push('ended'); give!(CODE); }); return new Promise<string>((done) => { give = done; }); } });
      await failed(fake, run, 'noManualUrl');
      await new Promise((next) => setTimeout(next, 200));
      expect(run.events).toEqual([out, 'code', 'ended']);
      expect(fake.codes()).toEqual([]);
    });

    it('at the moment the code comes: noManualUrl, and the code is not passed on', async () => {
      const fake = standIn([{ out: `Opening ${OPENER} here\n` }, { code: 'finish' }, { exit: 0 }]);
      const run = signIn(fake, { onCodeRequested: async () => { writeFileSync(join(dirname(fake.entries()[0]!.browser as string), 'url-1'), OPENER); return CODE; } });
      await failed(fake, run, 'noManualUrl');
      expect(fake.codes()).toEqual([]);
    });

    it('after the code was passed on: the CLI\'s answer to the code is the outcome', async () => {
      await works(standIn([{ out: `Opening ${OPENER} here\n` }, { code: 'finish' }, { open: OPENER }, { wait: 500 }, { exit: 0 }]), OPENER);
      const fake = standIn([{ out: `Opening ${OPENER} here\n` }, { code: 'ignore' }, { open: OPENER }, { wait: 500 }, { exit: 1 }]);
      await failed(fake, signIn(fake), 'failed');
    });

    it('another link, a foreign one or an empty one changes nothing', async () => {
      const fake = standIn([{ out: BEFORE + PRINTED + ASK }, { wait: 4_200 }, { opens: [LATE, 'https://evil.example/oauth/authorize?KEY', ''] }, { wait: 300 }, { mark: 'there' }, ...LOGIN]);
      const run: ReturnType<typeof signIn> = signIn(fake, { onCodeRequested: async () => { run.events.push('code'); await until('the opener', () => fake.has('there')); return CODE; } });
      expect((await run.result).status?.signedIn).toBe(true);
      expect(run.events).toEqual([PRINTED, 'code']);
      clean(fake, run);
    });
  });

  it('refuses a wrong host at once, also when the CLI ends right after it and other links came before', async () => {
    const fake = standIn([{ out: `See https://claude.com/changelog today\n${BEFORE}https://evil.example/oauth/authorize?KEY${ASK}` }, { wait: 400 }, { exit: 1 }]), run = signIn(fake);
    await failed(fake, run, 'refusedUrl');
    expect(run.events).toEqual([]);
  });

  it.each([
    ['another host', 'https://evil.example/oauth/authorize?KEY'], ['a look-alike host', 'https://claude.ai.evil.example/oauth/authorize?KEY'], ['a look-alike letter', 'https://cl\u0430ude.ai/oauth/authorize?KEY'],
    ['a login in the link', 'https://claude.ai@evil.example/oauth/authorize?KEY'], ['a login on the right host', 'https://evil@claude.ai/oauth/authorize?KEY'], ['http', 'http://claude.ai/oauth/authorize?KEY'], ['a port', 'https://claude.ai:8443/oauth/authorize?KEY'],
    ['a control character in the host', 'https://claude.ai\u0000.evil.example/oauth/authorize?KEY'],
  ])('refuses %s, printed', async (_, url) => {
    const fake = standIn([{ open: OPENER }, { out: BEFORE + url + ASK }, { stay: true }]), run = signIn(fake);
    await failed(fake, run, 'refusedUrl');
    expect(run.events).toEqual([]);
  });

  it('refuses a foreign link that is handed to the opener', async () => {
    const fake = standIn([{ open: 'https://evil.example/oauth/authorize?KEY' }, { out: BEFORE + PRINTED + ASK }, { stay: true }]), run = signIn(fake);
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
    ...(['\ufeff', '\''].map((cut): [string, Step[]] => [`the link is cut by ${JSON.stringify(cut)}`, [{ open: OPENER }, { out: `${BEFORE}${PRINTED.slice(0, 40)}${cut}${PRINTED.slice(40)}${ASK}` }]])),
    ['the link is wrapped, with a hidden character on the next line', [{ open: OPENER }, { out: `${BEFORE}${PRINTED.slice(0, 40)}\n\u200b\u00a0${PRINTED.slice(40)}${ASK}` }]],
    ['only other links are printed', [{ open: OPENER }, { out: 'See https://claude.com/changelog and https://nodejs.org/api today\n' }]],
    ['the link never ends', [{ open: OPENER }, { out: BEFORE + PRINTED }]],
    ['a cursor movement in the link', [{ open: OPENER }, { out: `${BEFORE}${PRINTED.slice(0, 40)}\u001b[1C${PRINTED.slice(40)}${ASK}` }]],
    ['a hidden character in the link', [{ open: OPENER }, { out: `${BEFORE}${PRINTED.slice(0, 40)}\u200b${PRINTED.slice(40)}${ASK}` }]],
    ['a host in another spelling', [{ open: OPENER }, { out: `${BEFORE}https://claude%2eai/oauth/authorize?KEY${ASK}` }]],
    ['a third slash before the host', [{ open: OPENER }, { out: `${BEFORE}https:///claude.ai/oauth/authorize?KEY${ASK}` }]],
    ['a backslash after the host', [{ open: OPENER }, { out: `${BEFORE}https://claude.ai\\@evil.example/oauth/authorize?KEY${ASK}` }]],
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

  // On Windows the folder is in use as the CLI's working directory, and cannot be removed.
  it.skipIf(process.platform === 'win32')('a temporary folder that disappears while the CLI runs does not throw into the host', async () => {
    const fake = standIn([{ open: OPENER }, { wait: 300 }, { gone: true }, { out: BEFORE + PRINTED + ASK }, { stay: true }]), controller = new AbortController();
    const run: ReturnType<typeof signIn> = signIn(fake, { signal: controller.signal, onCodeRequested: () => { run.events.push('code'); return new Promise<string>(() => {}); } });
    await until('the link', () => run.events.length === 2);
    expect(existsSync(dirname(fake.entries()[0]!.browser as string))).toBe(false);
    controller.abort();
    await failed(fake, run, 'aborted');
    expect(run.events).toEqual([PRINTED, 'code']);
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

describe('reading the printed link', { timeout: 60_000 }, () => {
  const numbers = (seed: number) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const tools = (seed: number) => {
    const random = numbers(seed), pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const key = (length: number) => Array.from({ length }, () => pick([...'ABCDEFGHabcdefgh0123456789-_=&%.'])).join('');
    return { random, pick, link: () => `https://${pick(CLAUDE_SIGN_IN_HOSTS)}/oauth/authorize?k${key(10 + Math.floor(random() * 200))}Z` };
  };

  it('whatever surrounds it and wherever a chunk ends: the whole link or none, and never the opener\'s', () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const { random, pick, link } = tools(seed), url = link(), opener = link();
      const colour = (text: string) => (random() < 0.4 ? `\u001b[${pick(['1', '4;2', '38;5;12'])}m${text}\u001b[0m` : text);
      const noise = () => pick(['', 'Opening browser\u2026\n', 'visit: ', '\u001b[2K\u001b[1GTry this\n', '\u001b]0;https://claude.ai/title\u0007', '\r\n', `Opening ${colour(opener)} here\n`, `${opener}\n\n`, `(${opener}).\n`, `${opener.slice(0, 48)}${pick(['\n', '\r\n  ', '\'', '"', '\u00a0', '\ufeff', '\u200b'])}${opener.slice(48)} words\n`, 'See https://claude.com/changelog or https://nodejs.org/x?y=1 today\n']);
      const text = noise() + noise() + noise() + colour(url) + pick(['\n', '\r\n', '\n\n', ' \n', '\r\n\r\n', ' ']) + colour(pick(['Paste code here > ', 'Then go on\n', `or ${link()}\n`]));
      for (let end = 0; end <= text.length; end += end < text.length - 40 ? 1 + Math.floor(random() * 9) : 1) {
        const read = printedSignInUrl(text.slice(0, end), [link(), opener]);
        if (read !== null && read !== url) throw new Error(`seed ${seed}, ${end}: ${JSON.stringify(read)} of ${JSON.stringify(text)}`);
      }
      expect(printedSignInUrl(text, [link(), opener]), `seed ${seed}`).toBe(url);
    }
  });

  it('a wrapped link is given at most while its first line is the end of the text, at any width and chunk', () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const { random, pick, link } = tools(seed), url = link(), width = 30 + Math.floor(random() * (url.length - 30)), indent = pick(['', '  ']);
      const text = `visit:\n${(url.match(new RegExp(`.{1,${width}}`, 'g'))!).join(pick(['\n', '\r\n']) + indent)}\nPaste code here > `;
      if (width >= url.length) continue;
      for (let end = 0; end <= text.length; end += 1) if (!/\s$/.test(text.slice(0, end))) expect(printedSignInUrl(text.slice(0, end), []), `seed ${seed}, ${end}`).toBeNull();
      expect(printedSignInUrl(text, []), `seed ${seed}`).toBeNull();
    }
  });

  it('hostile pieces: a link that passes the host check has the right host for every reader, and stands in the text', () => {
    const pieces = ['https://', 'http://', '/oauth/authorize?', '/oauth/authorize', 'claude.ai', 'claude.com', 'platform.claude.com', '.evil.example', '@', ':', '/', '\\', '?', '#', '%', '%2e', 'KEY', ' ', '\n', '\r', '\t', '"', '\'', '<', '>', '\u0000', '\u0007', '\u0008', '\u001b', '\u001b[', '\u001b[31m', '\u001b[1C', '\u001b]8;;', '\u001b\\', '\u009b', '\u200b', '\u202e', '\u2028', '\u3002', '\u0430', '\ud800', OPENER];
    let taken = 0;
    for (let seed = 1; seed <= 60_000; seed += 1) {
      const { random, pick } = tools(seed), text = (random() < 0.6 ? pick(['https://claude.ai', 'https://claude.ai/oauth/authorize?', 'https://claude.ai/oauth/authorize?K']) : '') + Array.from({ length: 1 + Math.floor(random() * 12) }, () => pick(pieces)).join('');
      const read = printedSignInUrl(text, [OPENER]);
      if (read === null || claudeSignInUrl(read) === null) continue;
      taken += 1;
      expect(read, JSON.stringify(text)).toMatch(/^https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com|console\.anthropic\.com)\/(?:[\x21-\x7e]*\/)?oauth\/authorize\?[\x21-\x7e]+$/);
      expect(read).not.toContain('\\');
      expect(read).not.toBe(OPENER);
      // A bare ESC [ takes the next letter with it, as a terminal does; those texts have only the checks above.
      if (!/\u001b\[(?![13])/.test(text)) expect(text.replace(/\u001b\[31m|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')).toContain(read);
    }
    expect(taken).toBeGreaterThan(1_000);
  });

  it.each(['https://claude.com/changelog', 'https://claude.ai/public/artifacts/KEY', 'https://claude.ai/oauth/authorize', 'https://claude.ai/oauth/authorize?', 'https://claude.ai/oauth/authorize?#KEY', 'https://claude.ai/oauth/authorize/more?KEY', 'https://claude.ai/go?to=/oauth/authorize?KEY', 'https://claude.ai/go#/oauth/authorize?KEY',
      'https://nodejs.org/api/cli.html?KEY', 'http://localhost:1234/callback?KEY', 'https://evil.example/go?to=/oauth/authorize?KEY'])('%s is passed over', (other) => {
    for (const around of [`${other}\n`, `(${other})\n`, `See ${other} today\n`]) {
      expect(printedSignInUrl(around, [])).toBeNull();
      expect(printedSignInUrl(`${around}${PRINTED}${ASK}`, [OPENER])).toBe(PRINTED);
    }
  });

  it.each(['\ufeff', '\u00a0', '\u2028', '\u3000', '\'', '"', '<', '>'])('a link cut by %j is not used', (cut) => {
    for (const at of [40, 60]) expect(printedSignInUrl(`${BEFORE}${PRINTED.slice(0, at)}${cut}${PRINTED.slice(at)}${ASK}`, [])).toBeNull();
  });

  it.each(['"', '\'', '<', '>', '.', ')'])('a link with %s behind it, at the end of a word, is used', (behind) => {
    expect(printedSignInUrl(`visit ${PRINTED}${behind} now${ASK}`, [])?.startsWith(PRINTED)).toBe(true);
  });

  it('takes no more than linear time on hostile text', () => {
    for (const piece of ['https://', '/oauth/authorize', `${PRINTED}/oauth/authorize?`, '\u00a0', '\u200b', 'https://claude.ai/ ', `${OPENER} `, '\u001b[', '\u001b]', '\u001b[0;', '\n', ' ', 'a', '\u0000']) {
      const text = piece.repeat(Math.ceil(65_536 / piece.length)), began = performance.now();
      printedSignInUrl(text, [OPENER]); printedSignInUrl(`${PRINTED}${text}`, [OPENER]);
      expect(performance.now() - began, JSON.stringify(piece)).toBeLessThan(500);
    }
  });
});
