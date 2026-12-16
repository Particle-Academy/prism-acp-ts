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
    /** Zero-based position of the refused block. */
    readonly index: number,
    /** What the block was, as far as it could be read (`image/bmp`, `resource_link`, ...). */
    readonly block: string,
    reason: string,
  ) {
    super(`prompt refused at block ${index + 1} (${block}): ${reason}`);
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

/** The kind of a block, or null when it is not one of ACP's prompt blocks this package knows how to send. */
export function promptBlockKind(block: unknown): PromptBlockKind | null {
  const b = asRecord(block);
  if (b?.type === 'text') return 'text';
  if (b?.type === 'image') return 'image';
  if (b?.type === 'resource') {
    const r = asRecord(b.resource);
    if (r !== undefined && typeof r.text === 'string') return 'resource-text';
    if (r !== undefined && typeof r.blob === 'string') return 'resource-blob';
  }
  return null;
}

/** What a block is, for a refusal message: its MIME type where it has one, else its ACP type. */
function describe(block: unknown): string {
  const b = asRecord(block);
  if (b === undefined) return typeof block;
  const r = asRecord(b.resource);
  const mime = typeof b.mimeType === 'string' ? b.mimeType : typeof r?.mimeType === 'string' ? r.mimeType : undefined;
  const type = typeof b.type === 'string' ? b.type : 'untyped';
  // Both are the sender's words: written as the frame header writes them, so a refusal is one line of plain ASCII.
  return mime === undefined ? fileHeaderValue(type) : `${fileHeaderValue(type)} ${fileHeaderValue(mime)}`;
}

/** A label a person would recognise for each kind, in a refusal. */
const KIND_LABEL: Record<PromptBlockKind, string> = {
  text: 'text',
  image: 'images',
  'resource-text': 'text files',
  'resource-blob': 'binary files',
};

/**
 * Check a prompt against what a driver takes and return its blocks. Throws {@link PromptRefused} for the FIRST block
 * it will not send -- an unknown type, a kind outside `accepts`, an image of an undocumented type, or a block whose
 * required fields are missing or empty, or a text (a text block's or a file's) that contains the frame tag of any text
 * file in the same prompt -- so nothing is written for a prompt that would arrive incomplete or with a frame that
 * could be closed early. Each file's tag is computed once here, before any text is checked.
 */
export function promptBlocks(content: PromptContent, accepts: readonly PromptBlockKind[]): readonly PromptBlock[] {
  const blocks: readonly unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (blocks.length === 0) throw new Error('a prompt needs at least one block');
  blocks.forEach((block, index) => {
    const kind = promptBlockKind(block);
    if (kind === null) throw new PromptRefused(index, describe(block), 'not a prompt block this driver can send');
    if (!accepts.includes(kind)) {
      throw new PromptRefused(index, describe(block), `this driver does not take ${KIND_LABEL[kind]}`);
    }
    const b = block as Record<string, unknown>;
    if (kind === 'text' && typeof b.text !== 'string') throw new PromptRefused(index, 'text', 'it has no text');
    if (kind === 'image') {
      if (typeof b.mimeType !== 'string' || !(PROMPT_IMAGE_TYPES as readonly string[]).includes(b.mimeType)) {
        throw new PromptRefused(index, describe(block), `images must be one of ${PROMPT_IMAGE_TYPES.join(', ')}`);
      }
      if (typeof b.data !== 'string' || b.data.length === 0 || !BASE64.test(b.data)) {
        throw new PromptRefused(index, describe(block), 'its data is not base64 image bytes');
      }
    }
    if (kind === 'resource-text' || kind === 'resource-blob') {
      const r = b.resource as Record<string, unknown>;
      if (typeof r.uri !== 'string' || r.uri.length === 0) throw new PromptRefused(index, describe(block), 'it has no uri');
      if (kind === 'resource-blob' && (r.blob as string).length === 0) {
        throw new PromptRefused(index, describe(block), 'its blob is empty');
      }
    }
  });
  // Every file's frame tag, then every text in the prompt against all of them: a text holding any tag of this prompt
  // -- its own or another file's -- could close that frame early, so the prompt is refused instead.
  const tags = blocks
    .filter((block) => promptBlockKind(block) === 'resource-text')
    .map((block) => fileFrameTag((block as { resource: TextResource }).resource));
  blocks.forEach((block, index) => {
    const kind = promptBlockKind(block);
    const b = block as Record<string, unknown>;
    const text = kind === 'text' ? b.text : kind === 'resource-text' ? (b.resource as Record<string, unknown>).text : undefined;
    if (typeof text === 'string' && tags.some((tag) => text.includes(tag))) {
      throw new PromptRefused(index, describe(block), 'its text contains a file frame tag of this prompt');
    }
  });
  return blocks as readonly PromptBlock[];
}

/**
 * A text file as prompt text, in a frame whose tag name is derived from the file itself:
 *
 *     <file-0123456789abcdef0123456789abcdef uri="file:///work/notes.md" mimeType="text/markdown">
 *     ...the file's text, exactly as supplied...
 *     </file-0123456789abcdef0123456789abcdef>
 *
 * The uri, the type and the text are chosen by whoever supplied the file. The guarantee: the closing tag
 * `</file-H>` occurs exactly once, as the final line, and the header is one line naming exactly the supplied uri and
 * type. The text is carried RAW -- not escaped -- so a model can quote and edit it byte for byte.
 *
 * - `H` is {@link fileFrameTag}: 32 lowercase hex digits of SHA-256 over the uri, the type and the text. A text cannot
 *   contain `file-H` without containing its own digest, so no list of lookalike characters is needed to keep the
 *   frame closed. If it ever does, the file is refused rather than framed.
 * - Across a prompt, {@link promptBlocks} refuses any text block or file whose text contains the frame tag of ANY file
 *   in the same prompt, so each `</file-H>` the model reads occurs exactly once, as the last line of its own frame.
 * - A uri or text that is not a string is taken as empty; neither is ever converted with `toString`.
 * - Header attributes: printable ASCII is kept except `"` `&` `<` `>`, which become `&quot;` `&amp;` `&lt;` `&gt;`;
 *   EVERY other code point (line breaks, controls, bidi marks, any non-ASCII) becomes `&#xHEX;`, uppercase hex
 *   without leading zeros. A `mimeType` that is not a string is left out, as an absent one is.
 * - Before anything else, each unpaired surrogate in the uri, type and text becomes U+FFFD, as `toWellFormed()`
 *   does, so the text is well-formed Unicode and the bytes match the PHP and Python ports.
 */
export function fileAsText(resource: TextResource): string {
  const file = wellFormedFile(resource);
  const tag = `file-${digestOf(file)}`;
  if (file.text.includes(tag)) throw new Error('a text file cannot be framed: its text contains its own frame tag');
  const mime = file.mimeType === undefined ? '' : ` mimeType="${fileHeaderValue(file.mimeType)}"`;
  return `<${tag} uri="${fileHeaderValue(file.uri)}"${mime}>\n${file.text}\n</${tag}>`;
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
  return {
    uri: typeof resource.uri === 'string' ? wellFormed(resource.uri) : '',
    mimeType: typeof resource.mimeType === 'string' ? wellFormed(resource.mimeType) : undefined,
    text: typeof resource.text === 'string' ? wellFormed(resource.text) : '',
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
