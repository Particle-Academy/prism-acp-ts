import { describe, expect, it } from 'vitest';
import { cleanProviderText, redactProviderText } from '../src/provider-text.js';
import { MAX_PROVIDER_TEXT_CHARS, PROVIDER_TEXT_TRUNCATED } from '../src/text.js';

const R = '[redacted]';
const KEY = 'sk-proj-Ab12Cd34Ef56Gh78';

describe('text from Codex without secrets', () => {
  it.each([
    ['Incorrect API key provided: sk-Ab12Cd34Ef56.', `Incorrect API key provided: ${R}.`],
    ['Incorrect API key provided: abcd1234***wxyz. See the page.', `Incorrect API key provided: ${R}. See the page.`],
    ['Authorization: Bearer abcdefgh12345678', `Authorization: ${R} ${R}`],
    ['{"access_token":"abc123def"}', `{"access_token":"${R}"}`],
    ['password=hunter2&user=me', `password=${R}&user=me`],
    ['token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln expired', `token ${R} expired`],
    ['for jane.doe@example.com', `for ${R}`],
    ['<jane@example.com>, please', `<${R}>, please`],
    ['in organization org-Ab12Cd34Ef56Gh on tokens per min', `in organization ${R} on tokens per min`],
    ['https://user:pass@host.example/v1', `https://${R}@host.example/v1`],
    ['HTTPS://USER:PASS@HOST.EXAMPLE/V1', `HTTPS://${R}@HOST.EXAMPLE/V1`],
    ['postgres://u:pa/ss?x#y@db:5432/n', `postgres://${R}`],
    ['https://token@host/x', `https://${R}@host/x`],
    ['user:pass@10.0.0.1', R],
    ['next=https%3A%2F%2Fuser%3Apass%40host.example', `next=https%3A%2F%2F${R}%40host.example`],
    ['https%253a%252f%252fuser%253apass%2540host', `https%253a%252f%252f${R}%2540host`],
    ['{"url":"https:\\/\\/user:pass@host\\/v1"}', `{"url":"https:\\/\\/${R}@host\\/v1"}`],
    ['GET https://host.example/v1/x?key=1&sig=2 failed', `GET https://host.example/v1/x?${R} failed`],
    ['via https://a:b@one/ and https://c:d@two/', `via https://${R}@one/ and https://${R}@two/`],
  ])('%s', (text, clean) => { expect(redactProviderText(text)).toBe(clean); });

  it.each([
    'Reconnecting... waiting for network', 'stream disconnected before completion: Transport error: network error: error decoding response body',
    'Model metadata for `qwen3.5:4b` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.',
    'http://127.0.0.1:11434/v1/responses', 'https://registry.npmjs.org/@openai/codex', '@openai/codex@0.180.0', 'C:/x/node_modules/@openai/codex/bin',
    'max tokens: 4096 exceeded', 'risk-assessment-of-the-task', 'da39a3ee5e6b4b0d3255bfef95601890afd80709', 'unexpected status 502 Bad Gateway: at 12:30:01',
  ])('leaves %s as it is', (text) => { expect(redactProviderText(text)).toBe(text); });

  it('a key that is split by hidden characters or terminal colours, and one that this process holds in any form', () => {
    for (const split of ['\u200b', '\u202e', '\u0000', '\u00ad', '\u{e0041}', '\u001b[31m']) {
      for (const at of [1, 3, 9, KEY.length - 1]) expect(redactProviderText(`x ${KEY.slice(0, at)}${split}${KEY.slice(at)} y`)).toBe(`x ${R} y`);
    }
    const own = 'pa+ss w/rd';
    expect(redactProviderText(`a${own}b pa+s\u200bs w/rd ${encodeURIComponent(own)}`, [own])).toBe(`a${R}b ${R} ${R}`);
    expect(redactProviderText('text', [''])).toBe('text');
  });

  it('is cut after the secrets are out, and a secret at the end of what is read leaves no part of itself', () => {
    expect(cleanProviderText('a'.repeat(100_000))).toBe('a'.repeat(MAX_PROVIDER_TEXT_CHARS) + PROVIDER_TEXT_TRUNCATED);
    for (const before of [MAX_PROVIDER_TEXT_CHARS - 5, 16_384 - 5, 12_288 - 5]) {
      for (const secret of [KEY, 'https://user:PASSWORD@host/']) {
        // Hidden characters are long when marked, repeated keys short when replaced: both move the end.
        for (const fill of ['a ', `${KEY} `, '\u200b']) expect(cleanProviderText(fill.repeat(Math.ceil(before / fill.length)).slice(0, before) + ` ${secret} ` + 'b '.repeat(20_000))).not.toMatch(/PASS|sk-|Cd34/);
      }
    }
    // Long keys leave a short text, so that the end of what was read is in what is shown.
    const long = `sk-${'Ab1'.repeat(300)} `, short = long.repeat(18);
    for (let at = 1; at < KEY.length; at += 1) {
      const clean = cleanProviderText(`${short}${'x '.repeat(9_000)}`.slice(0, 16_384 - at - 1) + ` ${KEY} ${'b '.repeat(9_000)}`);
      expect(clean).not.toMatch(/sk|Ab/);
      expect(clean.endsWith(PROVIDER_TEXT_TRUNCATED)).toBe(true);
    }
    expect(cleanProviderText(`https://user:${'p'.repeat(50_000)}@host`)).not.toContain('ppp');
  });

  it('takes no more than linear time on hostile text', () => {
    const size = 200_000;
    for (const piece of ['a', 'a@', '@', ':', '://', 'sk-', 'bearer ', 'token', 'token ', 'token:', ' ', '%25', '%', '\\', ':\\', '\u001b[', '\u200b', 'https://a:', '/', '?', 'eyJ', 'aA1-', 'password"', '.', '(', '"']) {
      const began = performance.now();
      const clean = cleanProviderText(piece.repeat(Math.ceil(size / piece.length)));
      expect(performance.now() - began, piece).toBeLessThan(1_000);
      expect(clean.length).toBeLessThanOrEqual(MAX_PROVIDER_TEXT_CHARS + PROVIDER_TEXT_TRUNCATED.length);
    }
  });

  /** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
  const numbers = (seed: number) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  it('random texts: no secret that was put in comes out, in whole or in part, and what is clean stays clean', () => {
    for (let seed = 1; seed <= 3_000; seed += 1) {
      const random = numbers(seed), pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
      const word = (length: number) => Array.from({ length }, () => pick([...'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'])).join('');
      const secrets: string[] = [], own = `own${word(12)}`;
      const secret = () => { const value = `Q7${word(14)}`; secrets.push(value); return value; };
      const scheme = () => pick(['https', 'HTTPS', 'wss', 'postgres']);
      const hidden = (text: string) => (random() < 0.4 ? [...text].map((char) => (random() < 0.2 ? char + pick(['\u200b', '\u202e', '\u0007', '\u001b[0m']) : char)).join('') : text);
      const kinds = [
        () => `sk-${secret()}`, () => `ghp_${secret()}`, () => `Bearer ${secret()}`, () => `api_key=${secret()}`, () => `"password": "${secret()}"`,
        () => `${secret()}@mail.example`, () => own, () => `org-${secret()}`,
        () => `${scheme()}://${pick(['u', 'U', ''])}:${secret()}${pick(['', '/x', '?x', '#x'])}@host.example/p`, () => `${scheme()}://${secret()}@host`,
        () => `${scheme()}://host:80/p?q=${secret()}`, () => encodeURIComponent(`${scheme()}://u:${secret()}@host/`), () => encodeURIComponent(encodeURIComponent(`https://${secret()}@host/`)),
      ];
      const parts = Array.from({ length: 1 + Math.floor(random() * 8) }, () => (random() < 0.5 ? hidden(pick(kinds)()) : pick(['Reconnecting...', 'at', '502', '(no)', 'x'.repeat(Math.floor(random() * 900)), '\u200b\u200b'])));
      const text = parts.join(pick([' ', '\n', ' , ', '\t'])), clean = cleanProviderText(text, [own]), about = `seed ${seed}: ${text}`;
      for (const value of [...secrets, own]) for (let at = 0; at + 6 <= value.length; at += 1) expect(clean.includes(value.slice(at, at + 6)), about).toBe(false);
      expect(redactProviderText(redactProviderText(text, [own]), [own]), about).toBe(redactProviderText(text, [own]));
    }
  });
});
