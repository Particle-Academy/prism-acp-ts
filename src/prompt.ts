/**
 * Prompt content: what a person sends in one turn, as ACP carries it (issue #4).
 *
 * `PromptBlock` is ACP's own prompt ContentBlock, field for field -- `text`, `image` (base64 `data` + `mimeType`) and
 * an embedded `resource` holding either `text` or a base64 `blob` -- so a client can hand session/prompt's blocks to a
 * driver unchanged. A plain string is still a prompt: it is one text block.
 */

import { createHash } from 'node:crypto';

export interface TextBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface ImageBlock {
  readonly type: 'image';
  readonly mimeType: string;
  /** Base64, no data-URL prefix. */
  readonly data: string;
  readonly uri?: string;
}

export interface TextResource {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text: string;
}

export interface BlobResource {
  readonly uri: string;
  readonly mimeType?: string;
  /** Base64. */
  readonly blob: string;
}

export interface ResourceBlock {
  readonly type: 'resource';
  readonly resource: TextResource | BlobResource;
}

export type PromptBlock = TextBlock | ImageBlock | ResourceBlock;

/** One turn: a string (one text block) or ACP content blocks. */
export type PromptContent = string | readonly PromptBlock[];

/**
 * The kinds a driver declares it takes, in `DriverCapabilities.promptBlocks`. A resource is two kinds because a
 * provider that reads a text file may have no documented way to take a binary one.
 */
export type PromptBlockKind = 'text' | 'image' | 'resource-text' | 'resource-blob';

/**
 * A prompt a driver will not send, naming the block. The WHOLE prompt is refused: sending the sentence without the
 * picture beside it would answer a question the person did not ask.
 */
export class PromptRefused extends Error {
  constructor(
    /** Zero-based position of the refused block, or -1 when the refusal is of the prompt as a whole. */
    readonly index: number,
    /** What the block was, as far as it could be read (`image/bmp`, `resource_link`, ...). */
    readonly block: string,
    reason: string,
  ) {
    super(index < 0 ? `prompt refused (${block}): ${reason}` : `prompt refused at block ${index + 1} (${block}): ${reason}`);
    this.name = 'PromptRefused';
  }
}

/**
 * The image types both providers document taking: Anthropic's vision guide lists JPEG, PNG, GIF and WebP
 * (https://platform.claude.com/docs/en/build-with-claude/vision). An image of any other type is refused by name rather
 * than sent: the Agent SDK's streaming-input page records that an image Claude cannot read is replaced by a text note
 * and the session simply continues, which is a silent drop by another name.
 */
export const PROMPT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The most blocks one prompt may hold. A person's turn is a handful of blocks; ten thousand is far past any real one,
 * and it bounds the work a single prompt can ask of the checks below.
 */
export const MAX_PROMPT_BLOCKS = 10_000;

/** A block's fields, each read exactly once. Every check and every byte sent is taken from this, never the block. */
interface Snapshot {
  readonly typeOf: string;
  readonly record: boolean;
  readonly type?: unknown;
  readonly text?: unknown;
  readonly mimeType?: unknown;
  readonly data?: unknown;
  readonly resource?: { readonly uri: unknown; readonly mimeType: unknown; readonly text: unknown; readonly blob: unknown };
}

function snapshot(block: unknown): Snapshot {
  const b = asRecord(block);
  if (b === undefined) return { typeOf: typeof block, record: false };
  const { type, text, mimeType, data } = b;
  const r = asRecord(b.resource);
  return {
    typeOf: 'object',
    record: true,
    type,
    text,
    mimeType,
    data,
    resource: r === undefined ? undefined : { uri: r.uri, mimeType: r.mimeType, text: r.text, blob: r.blob },
  };
}

function kindOf(s: Snapshot): PromptBlockKind | null {
  if (s.type === 'text') return 'text';
  if (s.type === 'image') return 'image';
  if (s.type === 'resource' && s.resource !== undefined) {
    if (typeof s.resource.text === 'string') return 'resource-text';
    if (typeof s.resource.blob === 'string') return 'resource-blob';
  }
  return null;
}

/** The kind of a block, or null when it is not one of ACP's prompt blocks this package knows how to send. */
export function promptBlockKind(block: unknown): PromptBlockKind | null {
  return kindOf(snapshot(block));
}

/** The sender's words in a refusal: well-formed, then written as the frame header writes them -- one ASCII line. */
function oneLine(value: string): string {
  return fileHeaderValue(wellFormed(value));
}

/** What a block is, for a refusal message: its MIME type where it has one, else its ACP type. */
function describe(s: Snapshot): string {
  if (!s.record) return s.typeOf;
  const mime = typeof s.mimeType === 'string' ? s.mimeType : typeof s.resource?.mimeType === 'string' ? s.resource.mimeType : undefined;
  const type = typeof s.type === 'string' ? s.type : 'untyped';
  return mime === undefined ? oneLine(type) : `${oneLine(type)} ${oneLine(mime)}`;
}

/** A label a person would recognise for each kind, in a refusal. */
const KIND_LABEL: Record<PromptBlockKind, string> = {
  text: 'text',
  image: 'images',
  'resource-text': 'text files',
  'resource-blob': 'binary files',
};

/**
 * One block as a driver sends it, built from a single read of each of the block's fields. A text file is already
 * framed ({@link fileAsText}); `tag` is its frame tag.
 */
export type PreparedBlock =
  | { readonly type: 'text'; readonly index: number; readonly text: string }
  | { readonly type: 'image'; readonly index: number; readonly mimeType: string; readonly data: string }
  | { readonly type: 'file'; readonly index: number; readonly text: string; readonly tag: string }
  | {
      readonly type: 'binary-file';
      readonly index: number;
      readonly uri: string;
      readonly mimeType: string | undefined;
      readonly blob: string;
    };

/**
 * Check a prompt against what a driver takes, and return it as the driver will send it. Each block's fields are read
 * ONCE; every check and every byte sent comes from that single read. Throws {@link PromptRefused} -- naming the
 * first block it will not send, or the prompt as a whole -- for:
 *
 * - more than {@link MAX_PROMPT_BLOCKS} blocks;
 * - an unknown type, a kind outside `accepts`, an image of an undocumented type, or a block whose required fields are
 *   missing or empty;
 * - a prompt whose emitted text does not hold its file frames exactly as framed (see {@link checkPromptFrames}).
 *
 * Text is sent well-formed: each unpaired surrogate becomes U+FFFD.
 */
export function preparePrompt(content: PromptContent, accepts: readonly PromptBlockKind[]): readonly PreparedBlock[] {
  const raw: unknown[] = [];
  if (typeof content === 'string') raw.push({ type: 'text', text: content });
  else {
    const length = content.length;
    if (length > MAX_PROMPT_BLOCKS) {
      throw new PromptRefused(-1, 'prompt', `a prompt may hold at most ${MAX_PROMPT_BLOCKS} blocks`);
    }
    for (let i = 0; i < length; i += 1) raw.push(content[i]);
  }
  if (raw.length === 0) throw new Error('a prompt needs at least one block');
  const prepared: PreparedBlock[] = [];
  raw.forEach((block, index) => {
    const s = snapshot(block);
    const kind = kindOf(s);
    if (kind === null) throw new PromptRefused(index, describe(s), 'not a prompt block this driver can send');
    if (!accepts.includes(kind)) {
      throw new PromptRefused(index, describe(s), `this driver does not take ${KIND_LABEL[kind]}`);
    }
    if (kind === 'text') {
      if (typeof s.text !== 'string') throw new PromptRefused(index, 'text', 'it has no text');
      prepared.push({ type: 'text', index, text: wellFormed(s.text) });
      return;
    }
    if (kind === 'image') {
      if (typeof s.mimeType !== 'string' || !(PROMPT_IMAGE_TYPES as readonly string[]).includes(s.mimeType)) {
        throw new PromptRefused(index, describe(s), `images must be one of ${PROMPT_IMAGE_TYPES.join(', ')}`);
      }
      if (typeof s.data !== 'string' || s.data.length === 0 || !BASE64.test(s.data)) {
        throw new PromptRefused(index, describe(s), 'its data is not base64 image bytes');
      }
      prepared.push({ type: 'image', index, mimeType: s.mimeType, data: s.data });
      return;
    }
    const r = s.resource!;
    if (typeof r.uri !== 'string' || r.uri.length === 0) throw new PromptRefused(index, describe(s), 'it has no uri');
    const mimeType = typeof r.mimeType === 'string' ? wellFormed(r.mimeType) : undefined;
    if (kind === 'resource-blob') {
      if ((r.blob as string).length === 0) throw new PromptRefused(index, describe(s), 'its blob is empty');
      prepared.push({ type: 'binary-file', index, uri: wellFormed(r.uri), mimeType, blob: r.blob as string });
      return;
    }
    const framed = frame({ uri: wellFormed(r.uri), mimeType, text: wellFormed(r.text as string) });
    prepared.push({ type: 'file', index, text: framed.text, tag: framed.tag });
  });
  const problem = checkPromptFrames(prepared);
  if (problem !== null) throw new PromptRefused(problem.index, problem.index < 0 ? 'prompt' : describe(snapshotOf(raw, problem.index)), problem.reason);
  return prepared;
}

/** The block at `index`, snapshotted for a refusal message only -- never for a check or a byte sent. */
function snapshotOf(raw: readonly unknown[], index: number): Snapshot {
  return snapshot(raw[index]);
}

/**
 * Check a prompt against what a driver takes and return its blocks. Throws {@link PromptRefused} exactly when
 * {@link preparePrompt} would. A driver sends what {@link preparePrompt} returns; this is for a caller that only wants
 * the verdict.
 */
export function promptBlocks(content: PromptContent, accepts: readonly PromptBlockKind[]): readonly PromptBlock[] {
  preparePrompt(content, accepts);
  return (typeof content === 'string' ? [{ type: 'text', text: content }] : content) as readonly PromptBlock[];
}

/** The emitted text as the frame check reads it: NFKC, then case-folded (lower case; see {@link checkPromptFrames}). */
function fold(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

const TAG_NAME = /file-([0-9a-f]{32})/g;
const HEX_RUN = /[0-9a-f]{32,}/g;

/**
 * Why a folded text does not hold exactly `allowed` frames, or null when it does. Every `file-` followed by 32 hex
 * digits must name a known frame, and each known digest must occur -- anywhere, as any 32-digit window of a run of hex
 * digits -- exactly twice per copy allowed.
 */
function frameProblem(folded: string, allowed: ReadonlyMap<string, number>, known: ReadonlySet<string>): string | null {
  for (const m of folded.matchAll(TAG_NAME)) {
    if (!known.has(m[1]!)) return 'its text names a file frame tag that is not framed in this prompt';
  }
  const counts = new Map<string, number>();
  for (const run of folded.matchAll(HEX_RUN)) {
    const hex = run[0];
    for (let i = 0; i + 32 <= hex.length; i += 1) {
      const window = hex.slice(i, i + 32);
      if (known.has(window)) counts.set(window, (counts.get(window) ?? 0) + 1);
    }
  }
  for (const digest of known) {
    if ((counts.get(digest) ?? 0) !== 2 * (allowed.get(digest) ?? 0)) {
      return 'its text contains a file frame tag of this prompt';
    }
  }
  return null;
}

/**
 * The frame check, over the prompt's EMITTED text: every text the driver sends (text blocks, and each file as framed),
 * joined in order with nothing between them, folded with NFKC and then case-folded. It holds when every `file-`
 * followed by 32 hex digits names a file framed in this prompt, and each framed file's digest occurs exactly twice
 * per identical copy of that file -- its opening and closing tag, nowhere else. Text that splits a tag across blocks,
 * carries one in a header, or spells one with compatibility or case variants is therefore refused. The check is one
 * linear pass; only a refusal re-reads the blocks one by one, to name the first that is wrong on its own, else the
 * prompt.
 *
 * NFKC and case folding come from each language's Unicode tables, so a character added to Unicode after one of them
 * may fold differently between the three ports.
 */
function checkPromptFrames(prepared: readonly PreparedBlock[]): { index: number; reason: string } | null {
  const copies = new Map<string, number>();
  const segments: Array<{ index: number; text: string; own: string | undefined }> = [];
  for (const block of prepared) {
    if (block.type === 'file') {
      const digest = block.tag.slice('file-'.length);
      copies.set(digest, (copies.get(digest) ?? 0) + 1);
      segments.push({ index: block.index, text: block.text, own: digest });
    } else if (block.type === 'text') segments.push({ index: block.index, text: block.text, own: undefined });
  }
  const known = new Set(copies.keys());
  const reason = frameProblem(fold(segments.map((segment) => segment.text).join('')), copies, known);
  if (reason === null) return null;
  for (const segment of segments) {
    const own = new Map(segment.own === undefined ? [] : [[segment.own, 1] as const]);
    const local = frameProblem(fold(segment.text), own, known);
    if (local !== null) return { index: segment.index, reason: local };
  }
  return { index: -1, reason: 'its text, joined, contains a file frame tag of this prompt' };
}

/**
 * A text file as prompt text, in a frame whose tag name is derived from the file itself:
 *
 *     <file-0123456789abcdef0123456789abcdef uri="file:///work/notes.md" mimeType="text/markdown">
 *     ...the file's text, exactly as supplied...
 *     </file-0123456789abcdef0123456789abcdef>
 *
 * The uri, the type and the text are chosen by whoever supplied the file. What holds for the returned text, after
 * NFKC and case folding: the frame's digest occurs exactly twice -- in the opening tag and in the closing tag, which is
 * the final line -- and `file-` followed by 32 hex digits occurs nowhere else; otherwise this throws. The header is
 * one line naming exactly the supplied uri and type. The text is carried RAW -- not escaped -- so a model can quote
 * and edit it byte for byte. Across a whole prompt, {@link preparePrompt} holds the same over all the text it sends.
 *
 * - `H` is {@link fileFrameTag}: 32 lowercase hex digits of SHA-256 over the uri, the type and the text. A text cannot
 *   contain its own digest without a SHA-256 fixed point, so no list of lookalike characters is needed.
 * - A uri or text that is not a string is taken as empty; neither is ever converted with `toString`. Each field of
 *   `resource` is read once.
 * - Header attributes: printable ASCII is kept except `"` `&` `<` `>`, which become `&quot;` `&amp;` `&lt;` `&gt;`;
 *   EVERY other code point (line breaks, controls, bidi marks, any non-ASCII) becomes `&#xHEX;`, uppercase hex
 *   without leading zeros. A `mimeType` that is not a string is left out, as an absent one is.
 * - Before anything else, each unpaired surrogate in the uri, type and text becomes U+FFFD, as `toWellFormed()`
 *   does, so the text is well-formed Unicode and the bytes match the PHP and Python ports.
 */
export function fileAsText(resource: TextResource): string {
  const framed = frame(wellFormedFile(resource));
  const digest = framed.tag.slice('file-'.length);
  if (frameProblem(fold(framed.text), new Map([[digest, 1]]), new Set([digest])) !== null) {
    throw new Error('a text file cannot be framed: its text contains its own frame tag');
  }
  return framed.text;
}

function frame(file: WellFormedFile): { text: string; tag: string } {
  const tag = `file-${digestOf(file)}`;
  const mime = file.mimeType === undefined ? '' : ` mimeType="${fileHeaderValue(file.mimeType)}"`;
  return { tag, text: `<${tag} uri="${fileHeaderValue(file.uri)}"${mime}>\n${file.text}\n</${tag}>` };
}

/**
 * The digest a file's frame tag carries: the first 32 lowercase hex digits of SHA-256 over, in order,
 *
 * - the uri: its UTF-8 byte length as an unsigned 64-bit big-endian integer, then its UTF-8 bytes;
 * - the type: one byte 0x00 when there is none (absent or not a string), else 0x01, then its length and bytes as above;
 * - the text: its length and bytes as above;
 *
 * each taken after unpaired surrogates become U+FFFD.
 */
export function fileFrameTag(resource: TextResource): string {
  return `file-${digestOf(wellFormedFile(resource))}`;
}

interface WellFormedFile {
  readonly uri: string;
  readonly mimeType: string | undefined;
  readonly text: string;
}

const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function wellFormed(value: string): string {
  return value.replace(UNPAIRED_SURROGATE, '\uFFFD');
}

function wellFormedFile(resource: TextResource): WellFormedFile {
  const { uri, mimeType, text } = resource as { uri: unknown; mimeType: unknown; text: unknown };
  return {
    uri: typeof uri === 'string' ? wellFormed(uri) : '',
    mimeType: typeof mimeType === 'string' ? wellFormed(mimeType) : undefined,
    text: typeof text === 'string' ? wellFormed(text) : '',
  };
}

function lengthPrefixed(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  return Buffer.concat([length, bytes]);
}

function digestOf(file: WellFormedFile): string {
  const hash = createHash('sha256');
  hash.update(lengthPrefixed(file.uri));
  if (file.mimeType === undefined) hash.update(Buffer.from([0]));
  else hash.update(Buffer.concat([Buffer.from([1]), lengthPrefixed(file.mimeType)]));
  hash.update(lengthPrefixed(file.text));
  return hash.digest('hex').slice(0, 32);
}

function fileHeaderValue(value: string): string {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === '"') out += '&quot;';
    else if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (cp >= 0x20 && cp <= 0x7e) out += ch;
    else out += `&#x${cp.toString(16).toUpperCase()};`;
  }
  return out;
}
