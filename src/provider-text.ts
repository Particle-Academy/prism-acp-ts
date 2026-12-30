import { REDACTED } from './redact.js';
import { HIDDEN, PROVIDER_TEXT_TRUNCATED, boundProviderText } from './text.js';

/** The most of one text that is read at all. Far more than is ever shown, and it bounds the work on hostile input. */
const MAX_SCANNED_CHARS = 16_384;
/** Of a longer text, the end of what was read is not used: a secret that starts there may not be complete. */
const UNUSED_CHARS = 4_096;

type Range = readonly [start: number, end: number];

/** Terminal colour and cursor sequences, and every hidden character. */
const INVISIBLE = new RegExp(`\\u001b\\[[0-?]*[ -/]*[@-~]|${HIDDEN.source}`, 'gu');
/** What can follow a mark without being part of a value: other marks, punctuation and hidden characters. */
const ONLY_MARKS = new RegExp(`^(?:[.,;:!?"'<>)\\]}]|\\[redacted\\]|${INVISIBLE.source})*$`, 'u');
/** A run without white space, quotes or angle brackets: the longest an address can be. */
const CHUNK = /[^\s"'`<>]+/g;
/** What stands between a scheme and an address, also percent-encoded (more than once, too) or with escaped slashes. */
const SCHEME_END = /(?::|%(?:25)*3a)(?:\\*\/|%(?:25)*2f){2}/gi;
const AT = /@|%(?:25)*40/gi;
const AUTHORITY_END = /[/?#\\]|%(?:25)*(?:2f|3f|23)/i;
const QUERY = /[?#]|%(?:25)*(?:3f|23)/i;
/** A colon that is not the one before a port number. */
const LOGIN_COLON = /(?::|%(?:25)*3a)(?!\d{1,5}$)/i;

/** Where a word begins: not after a letter or digit, unless that one ends a terminal sequence. */
const BEGINS = '(?:(?<![A-Za-z0-9])|(?<=\\u001b\\[[0-?]{0,32}[ -/]{0,8}[@-~]))';
const SECRETS: readonly RegExp[] = [
  // Keys by the prefixes their issuers give them, and ids of accounts, organisations and projects.
  new RegExp(`${BEGINS}(?:sk|pk|rk|sess|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[a-z]|xapp|whsec|hf|gsk|xai)[-_][a-z0-9_.-]{8,}`, 'gi'),
  new RegExp(`${BEGINS}(?:AIza|AKIA|ASIA|ya29\\.|eyJ)[A-Za-z0-9_.-]{10,}`, 'g'),
  new RegExp(`${BEGINS}(?:org|proj|acct|account|user|cus)[-_][a-z0-9]{12,}`, 'gi'),
];
/** A scheme and its secret, group 1, without a name before them. */
const SCHEMES = /\b(?:bearer\s+([^\s"'`<>,;]{8,})|basic\s+([a-z0-9+/=_-]{16,}))/gi;
/**
 * The name of a secret, up to where its value begins. Group 1: the scheme before a header's value. Group 2: a header whose
 * whole line is its value. Group 3: a token, which can also be a count. How far the value goes: see {@link named}.
 */
const CARRIERS = new RegExp(
  '(?:(?:proxy-|x-)?(authorization)|(?:set-)?(cookie)|(token)'
  + '|(?:api|access|private|secret|signing|encryption|client|account|shared|master)(?:[-_ ]?access)?[-_ ]?key'
  + '|secret|password|passphrase|passwd|pwd|credentials?|session[-_ ]?id|account[-_ ]?id|org(?:anization)?[-_ ]?id'
  + ')(?: provided)?["\'\\\\]*\\s*[:=]\\s*', 'gi');
/** The same names, as the key of a value. */
const NAME = new RegExp(`${CARRIERS.source}$`, 'i');
const QUOTE = /(\\*)(["'`])/y;
/** What a quoted value can be wrapped in, as in `Some("x")` or `["x"]`, up to the first quote. */
const WRAPPED = /(?:(?:[\w:]{0,64}\(|[[{])\s*)+(?=\\*["'`])/y;
/** A value without quotes. */
const BARE = /[^\s&]+/y;
/**
 * A value of JSON without quotes, which is no secret text, or the mark that already replaced one: it ends here when only
 * punctuation follows up to a quote, a space or the end. Only after a name in quotes: in `password=true,x` the rest can
 * belong to the password.
 */
const LITERAL = /(?:null|true|false|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|\[\]|\{\}|\[redacted\])(?=$|[,}\]{[]+(?:$|\s|\\*"))/iy;
/** A token COUNT is no secret. */
const COUNT = /\d{1,9}(?![^\s"'`<>,;&.])/y;
/** A long run that mixes capitals, small letters and digits. Names, paths and hashes do not. */
const LONG_RUN = /[A-Za-z0-9_-]{40,}/g;

/**
 * Text that Codex wrote, or passed on from an API, without what a client must not be shown: the secrets this process
 * holds, keys and tokens by their form, logins and queries of addresses, email addresses and account ids. Each is
 * replaced by `[redacted]`. It is looked for with and without the hidden characters in the text, so one that is split by
 * them is found as well. It errs on the side of taking too much. A secret in a form that nothing here knows stays.
 */
export function redactProviderText(value: string, secrets: readonly string[] = []): string {
  const cut = value.length > MAX_SCANNED_CHARS;
  // An address or a named secret that is cut in half could no longer be recognised: then its whole word goes.
  const text = cut ? value.slice(0, MAX_SCANNED_CHARS).replace(/(?<!\S)\S+$/, (word) => (/:|=|%3a/i.test(word) ? '' : word)) : value;
  const until = cut ? Math.min(text.length, MAX_SCANNED_CHARS - UNUSED_CHARS) : text.length;
  const { plain, at } = withoutInvisible(text);
  const ranges = [...find(text, secrets, cut)];
  if (plain !== text) {
    const seen = secrets.map((secret) => withoutInvisible(secret).plain);
    for (const [start, end] of find(plain, seen, cut)) ranges.push([at[start]!, at[end - 1]! + 1]);
    // Each with the hidden characters on both sides of it.
    const shown = new Set(at);
    for (const [index, range] of ranges.entries()) {
      let [start, end] = range;
      while (start > 0 && !shown.has(start - 1)) start -= 1;
      while (end < text.length && !shown.has(end)) end += 1;
      ranges[index] = [start, end];
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let out = '', done = 0;
  for (const [start, end] of ranges) {
    if (end <= done || start >= until) continue;
    if (start >= done) out += text.slice(done, start) + (start === done && out.endsWith(REDACTED) ? '' : REDACTED);
    done = end;
  }
  return out + text.slice(done, Math.max(done, until));
}

/** {@link redactProviderText}, then {@link boundProviderText}: untrusted provider text as a client gets it. */
export function cleanProviderText(value: string, secrets: readonly string[] = []): string {
  const text = boundProviderText(redactProviderText(value, secrets));
  return value.length > MAX_SCANNED_CHARS && !text.endsWith(PROVIDER_TEXT_TRUNCATED) ? text + PROVIDER_TEXT_TRUNCATED : text;
}

/** Whether a value with this key is a secret by its name: the names that {@link redactProviderText} knows in a text. */
export function isSecretName(key: string): boolean {
  return NAME.test(`${withoutInvisible(key).plain}:`);
}

/** The text a reader sees, and where each of its code units stands in `text`. */
function withoutInvisible(text: string): { plain: string; at: number[] } {
  const at: number[] = [];
  let plain = '', from = 0;
  const keep = (to: number) => { for (let index = from; index < to; index += 1) at.push(index); plain += text.slice(from, to); };
  for (const match of text.matchAll(INVISIBLE)) { keep(match.index); from = match.index + match[0].length; }
  keep(text.length);
  return { plain, at };
}

function* find(text: string, secrets: readonly string[], cut: boolean): Generator<Range> {
  for (const secret of secrets) {
    for (const form of new Set([secret, encoded(secret)])) {
      if (form === '') continue;
      for (let index = text.indexOf(form); index !== -1; index = text.indexOf(form, index + form.length)) yield [index, index + form.length];
    }
  }
  for (const pattern of SECRETS) for (const match of text.matchAll(pattern)) yield untilWord(text, match.index, match.index + match[0].length);
  for (const match of text.matchAll(SCHEMES)) {
    const end = match.index + match[0].length;
    yield untilWord(text, end - (match[1] ?? match[2])!.length, end);
  }
  yield* named(text, cut);
  for (const match of text.matchAll(LONG_RUN)) {
    if (/[A-Z]/.test(match[0]) && /[a-z]/.test(match[0]) && /[0-9]/.test(match[0])) yield [match.index, match.index + match[0].length];
  }
  for (const match of text.matchAll(CHUNK)) yield* inChunk(match[0], match.index);
}

/**
 * The value after each name of a secret: a quoted one up to its closing quote, a wrapped one up to its closing bracket, a
 * header up to the end of its line. A quote or bracket that is never closed ends with its line, but if the text was cut,
 * the closing one may have been lost: then all the rest is the value.
 */
function* named(text: string, cut: boolean): Generator<Range> {
  const unclosed = (from: number) => (cut ? text.length : lineEnd(text, from));
  // The search goes on inside each value: a quote that was never closed must not hide the next name.
  for (const match of text.matchAll(CARRIERS)) {
    const start = match.index + match[0].length, quote = sticky(QUOTE, text, start), wrapped = sticky(WRAPPED, text, start);
    let end: number;
    if (quote !== null) {
      const from = start + quote[0].length;
      end = closing(text, from, quote[2]!, quote[1]!.length) ?? unclosed(from);
      if (end > from) yield [from, end];
    } else if (match[1] !== undefined || match[2] !== undefined) {
      // The header as a whole may stand in quotes, as in a command line: then it ends with them.
      const around = /["']/.test(match[0]) ? null : /(\\*)(["'`])$/.exec(text.slice(Math.max(0, match.index - 8), match.index));
      end = around === null ? lineEnd(text, start) : closing(text, start, around[2]!, around[1]!.length) ?? lineEnd(text, start);
      const scheme = match[1] === undefined ? null : /^\S+[ \t]+(?=\S)/.exec(text.slice(start, end));
      if (scheme !== null) yield untilWord(text, start, start + scheme[0].trimEnd().length);
      const from = start + (scheme?.[0].length ?? 0);
      if (end > from) yield untilWord(text, from, end);
    } else if (wrapped !== null) {
      yield [start, unwrapped(text, start) ?? unclosed(start)];
    } else {
      const literal = /["']/.test(match[0]) ? sticky(LITERAL, text, start) : null;
      const count = match[3] !== undefined && sticky(COUNT, text, start) !== null;
      end = start + (count ? 0 : (literal ?? sticky(BARE, text, start))?.[0].length ?? 0);
      if (end > start) yield literal === null ? untilWord(text, start, end) : [start, end];
    }
  }
}

function sticky(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/** Where the text ends that a quote with `slashes` backslashes before it has opened. */
function closing(text: string, from: number, quote: string, slashes: number): number | undefined {
  for (let index = text.indexOf(quote, from); index !== -1; index = text.indexOf(quote, index + 1)) {
    let before = index;
    while (before > from && text[before - 1] === '\\') before -= 1;
    // More backslashes than the opening one had: a quote inside the value.
    if (index - before <= slashes) return before;
  }
  return undefined;
}

/** Behind the bracket that closes the first one from `from` on. Brackets inside quotes do not count. */
function unwrapped(text: string, from: number): number | undefined {
  const mark = /(\\*)(["'`])|([([{])|[)\]}]/g;
  let depth = 0;
  mark.lastIndex = from;
  for (let match = mark.exec(text); match !== null; match = mark.exec(text)) {
    if (match[2] !== undefined) {
      const end = closing(text, mark.lastIndex, match[2], match[1]!.length);
      if (end === undefined) return undefined;
      mark.lastIndex = text.indexOf(match[2], end) + 1;
    } else if (match[3] !== undefined) depth += 1;
    else if ((depth -= 1) === 0) return mark.lastIndex;
  }
  return undefined;
}

/** A carriage return alone is a hidden character here, not the end of a line. */
function lineEnd(text: string, from: number): number {
  const end = text.indexOf('\n', from);
  return end === -1 ? text.length : end;
}

function encoded(secret: string): string {
  try { return encodeURIComponent(secret); } catch { return secret; }
}

/** Without the punctuation that ends a sentence, unless nothing else is there. The mark of an earlier redaction stays whole. */
function untilWord(text: string, start: number, end: number): Range {
  const mark = start + REDACTED.length;
  if (text.startsWith(REDACTED, start) && ONLY_MARKS.test(text.slice(mark, end))) return [start, mark];
  let last = end;
  while (last > start && '.,;:!?)]}'.includes(text[last - 1]!) && !text.endsWith(REDACTED, last)) last -= 1;
  return last === start ? [start, end] : [start, last];
}

function* inChunk(chunk: string, offset: number): Generator<Range> {
  const schemes = [...chunk.matchAll(SCHEME_END)];
  const first = schemes[0]?.index ?? chunk.length;
  if (hasLogin(chunk.slice(0, first))) yield shifted(untilWord(chunk, 0, first), offset);
  for (const [index, scheme] of schemes.entries()) {
    const start = scheme.index + scheme[0].length;
    const region = chunk.slice(start, schemes[index + 1]?.index ?? chunk.length);
    const authority = region.slice(0, ends(region, AUTHORITY_END));
    const inside = lastAt(authority);
    // A password may hold an unescaped slash, question mark or number sign.
    const login = inside !== -1 ? inside : LOGIN_COLON.test(authority) ? lastAt(region) : -1;
    if (login > 0) yield [offset + start, offset + start + login];
    let from = Math.max(login, authority.length);
    for (const segment of region.slice(from).split('/')) {
      if (hasLogin(segment)) yield [offset + start + from, offset + start + from + segment.length];
      from += segment.length + 1;
    }
  }
  if (schemes.length === 0) return;
  const start = first + schemes[0]![0].length, query = start + ends(chunk.slice(start), QUERY);
  if (query + 1 < chunk.length) {
    const mark = QUERY.exec(chunk.slice(query))![0].length;
    if (query + mark < chunk.length) yield shifted(untilWord(chunk, query + mark, chunk.length), offset);
  }
}

const shifted = ([start, end]: Range, by: number): Range => [start + by, end + by];

function ends(text: string, pattern: RegExp): number {
  const index = text.search(pattern);
  return index === -1 ? text.length : index;
}

function lastAt(text: string): number {
  let last = -1;
  for (const match of text.matchAll(AT)) last = match.index;
  return last;
}

/** What makes the part after an `@` a host: it begins with a letter, or it is a domain that begins with a digit. */
const HOST = /^(?:[\p{L}[]|(?!\d+\.\d|\d+x\.)[\w-]+(?:\.[\w-]+)*\.\p{L}{2})/u;
/** What stands there for the version of a package or a model. */
const TAG = /^(?:default|latest|next|stable|preview|beta|alpha|canary|nightly|rc|dev)(?![\w@-]|\.\w)/i;

/** An email address or `user:password@host`; not a package or a version (`@scope/name`, `name@1.2.3`, `name@latest`). */
function hasLogin(text: string): boolean {
  let colon = /^[a-z]:[\\/]/i.test(text) ? -1 : text.search(/:|%(?:25)*3a/i);
  if (colon === -1) colon = text.length;
  for (const match of text.matchAll(AT)) {
    const before = text[match.index - 1];
    if (match.index > colon) return true;
    const host = text.slice(match.index + match[0].length, match.index + match[0].length + 256);
    if (before !== undefined && !'/\\([{,;=|'.includes(before) && HOST.test(host) && !TAG.test(host)) return true;
  }
  return false;
}
