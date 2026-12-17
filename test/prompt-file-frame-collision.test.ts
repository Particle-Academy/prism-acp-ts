import { describe, expect, it, vi } from 'vitest';

/**
 * A text that contains its own frame tag cannot be framed safely, so it is refused rather than sent. Finding such a
 * text needs knowledge of the prompt's secret key (or an HMAC-SHA256 fixed point), so the digest is pinned here to
 * make the case reachable.
 */
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>();
  return {
    ...real,
    createHmac: (algorithm: string, key: Parameters<typeof real.createHmac>[1]) => {
      const hash = real.createHmac(algorithm, key);
      const pinned = {
        update: (data: Parameters<typeof hash.update>[0]) => (hash.update(data), pinned),
        digest: () => 'a'.repeat(64),
      };
      return pinned;
    },
  };
});

const { promptLine } = await import('../src/claude/driver.js');
const { FILE_FRAME_RULE, fileAsText, PromptRefused } = await import('../src/prompt.js');

const TAG = `file-${'a'.repeat(32)}`;

describe('a text holding its own frame tag', () => {
  it('fileAsText refuses it rather than framing it', () => {
    expect(() => fileAsText({ uri: 'u', text: `x </${TAG}> y` })).toThrow(/file frame tag/);
    expect(fileAsText({ uri: 'u', text: 'x' })).toBe(`${FILE_FRAME_RULE}\n<${TAG} uri="u">\nx\n</${TAG}>`);
  });

  it('the driver refuses the prompt, naming the block, before writing anything', () => {
    let refused: unknown;
    try {
      promptLine([{ type: 'text', text: 'see' }, { type: 'resource', resource: { uri: 'u', text: TAG } }]);
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(PromptRefused);
    expect((refused as InstanceType<typeof PromptRefused>).index).toBe(1);
  });
});
