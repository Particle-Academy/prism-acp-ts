import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ClaudeToAcp, type AcpUpdate } from '../src/claude/to-acp.js';
import { META_THINKING_DISPLAY, META_THINKING_SIGNATURE, META_THINKING_TOKENS_ESTIMATE } from '../src/index.js';

const map = (frames: unknown[]) => { const mapper = new ClaudeToAcp(); return frames.flatMap((frame) => mapper.frame(frame)); };
const thoughts = (updates: AcpUpdate[]) => updates.filter((update) => update.sessionUpdate === 'agent_thought_chunk');
const frame = (event: object, top: object = {}, parent: string | null = null) => ({ type: 'stream_event', parent_tool_use_id: parent, event, ...top });
const start = (id: string, top?: object) => frame({ type: 'message_start', message: { id } }, top);
const block = (top?: object) => frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }, top);
const thinking = (text: string, top?: object, parent?: string) => frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: text } }, top, parent);
const shown = (thinking_display: unknown) => ({ thinking_display });

describe('the display that Claude\'s thinking was requested with', () => {
  it.each(['plan', 'subagent-tools', 'subagent', 'tool'])('recorded turn %s: each thought chunk has what its own frame says, and nothing else has it', (name) => {
    const frames = readFileSync(fileURLToPath(new URL(`./fixtures/claude-${name}-turn.ndjson`, import.meta.url)), 'utf8')
      .split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
    const mapper = new ClaudeToAcp();
    let named = 0;
    for (const one of frames) {
      for (const update of mapper.frame(one)) {
        const meta = update._meta as Record<string, unknown> | undefined;
        if (update.sessionUpdate === 'agent_thought_chunk' && 'thinking_display' in one) {
          expect(meta).toMatchObject({ [META_THINKING_DISPLAY]: 'updates' });
          named += 1;
        } else expect(meta ?? {}).not.toHaveProperty([META_THINKING_DISPLAY]);
      }
    }
    expect(named).toBeGreaterThan(0);
  });

  it('is beside the words, the token estimate and the signature', () => {
    const top = shown('updates'), delta = (one: object) => frame({ type: 'content_block_delta', index: 0, delta: one }, top);
    expect(map([block(top), thinking('some words', top), delta({ type: 'thinking_delta', thinking: '', estimated_tokens: 50 }), delta({ type: 'signature_delta', signature: 'abc' })])).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'some words' }, _meta: { 'particle.academy/thinking_display': 'updates' } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' }, _meta: { [META_THINKING_TOKENS_ESTIMATE]: 50, [META_THINKING_DISPLAY]: 'updates' } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' }, _meta: { [META_THINKING_SIGNATURE]: 'abc', [META_THINKING_DISPLAY]: 'updates' } },
    ]);
  });

  it('each chunk has its own, also in two responses of one turn and in a subagent; none is remembered', () => {
    const updates = thoughts(map([
      start('msg_A', shown('updates')), block(shown('updates')), thinking('a', shown('updates')), thinking('b'),
      thinking('sub', shown('full'), 'toolu_1'),
      start('msg_B', shown('omitted')), block(shown('omitted')), thinking('c', shown('omitted')), thinking('d'),
    ]));
    expect(updates.map((update) => [(update.content as { text: string }).text, update._meta])).toEqual([
      ['a', { [META_THINKING_DISPLAY]: 'updates' }], ['b', undefined], ['sub', { [META_THINKING_DISPLAY]: 'full' }],
      ['c', { [META_THINKING_DISPLAY]: 'omitted' }], ['d', undefined],
    ]);
  });

  it.each([['a new value', 'Something New/2'], ['64 characters', 'x'.repeat(64)]])('%s is passed on unchanged', (_, value) => {
    expect(thoughts(map([block(), thinking('a', shown(value))]))[0]!._meta).toEqual({ [META_THINKING_DISPLAY]: value });
  });

  it.each([['missing', {}], ['null', shown(null)], ['a number', shown(1)], ['an object', shown({ type: 'updates' })], ['a list', shown(['updates'])], ['empty', shown('')], ['65 characters', shown('x'.repeat(65))]])(
    '%s: the chunk comes without the key', (_, top) => {
      expect(map([block(), thinking('a', top)])).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'a' } }]);
    });

  it('only a thought chunk has it, whatever frame names one', () => {
    const [said] = map([start('msg_A'), frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a' } }, shown('updates'))]);
    expect(said).toEqual({ sessionUpdate: 'agent_message_chunk', messageId: 'msg_A', content: { type: 'text', text: 'a' } });
  });

  it('a complete assistant message still adds no thought chunk', () => {
    expect(map([{ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_A', content: [{ type: 'thinking', thinking: 'a', signature: 'b' }] }, ...shown('updates') }])).toEqual([]);
  });
});
