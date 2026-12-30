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
    // A header: its scheme and all that follows on the line, or up to the quote it stands in.
    ['Authorization: Basic dXNlcjpwYXNz', `Authorization: ${R} ${R}`],
    ['authorization: token abcdef1234567890', `authorization: ${R} ${R}`],
    ['Proxy-Authorization: Bearer abc', `Proxy-Authorization: ${R} ${R}`],
    ['Authorization: Digest username="jo", response="66 29"\nnext line', `Authorization: ${R} ${R}\nnext line`],
    ['Authorization: abc', `Authorization: ${R}`],
    ['curl -H "Authorization: ApiKey a b" http://127.0.0.1/', `curl -H "Authorization: ${R} ${R}" http://127.0.0.1/`],
    ['{"authorization":"Basic dXNlcjpwYXNz","n":1}', `{"authorization":"${R}","n":1}`],
    ['Cookie: theme=dark; session=S3cretS3cret\r\nHost: x', `Cookie: ${R}\nHost: x`],
    ['Set-Cookie: id=a3f; Path=/; Expires=Wed, 21 Oct', `Set-Cookie: ${R}`],
    ["'cookie: a=1; b=2' next", `'cookie: ${R}' next`],
    // A quoted value: up to its closing quote, or else to the end of the line.
    ['{"password":"correct horse battery staple"}', `{"password":"${R}"}`],
    ['{"password":"ab,cdSECRET;ef&gh"}', `{"password":"${R}"}`],
    ['{"password":"ab\\"cd ef","n":1}', `{"password":"${R}","n":1}`],
    ['"{\\"password\\":\\"ab\\\\\\"cd ef\\",\\"n\\":1}"', `"{\\"password\\":\\"${R}\\",\\"n\\":1}"`],
    ["password = 'it is, this' and", `password = '${R}' and`],
    ['password: "never closed, at all\nnext', `password: "${R}\nnext`],
    ["password='a b\npassword='c d\nend", `password='${R}'${R}\nend`],
    ["password='two\nlines' end", `password='${R}' end`],
    ['{"password":"","n":"1"}', '{"password":"","n":"1"}'],
    // A wrapped one: up to its closing bracket.
    ['api_key: Some("SECRET"), next', `api_key: ${R}, next`],
    ['Auth { api_key: Some(Secret("a) b")), n: 1 }', `Auth { api_key: ${R}, n: 1 }`],
    ['{"api_key":["S1", "S2"],"n":1}', `{"api_key":${R},"n":1}`],
    ['{"credentials": { "user": "a]", "key": {"b": "c d"} }, "n": 1}', `{"credentials": ${R}, "n": 1}`],
    ['password=[["a b"]] end', `password=${R} end`],
    ["password=('a b') end", `password=${R} end`],
    ['"{\\"token\\":[\\"a \\\\\\" ] b\\"],\\"n\\":1}"', `"{\\"token\\":${R},\\"n\\":1}"`],
    ['token: Some("123456")', `token: ${R}`],
    ['password=["a b\nnext', `password=${R}\nnext`],
    ['{"cookie": a="1"; b=SECRET\nnext', `{"cookie": ${R}\nnext`],
    // With the hidden characters around it, but not with the brackets of a mark.
    ['x \u200bsk-Ab12Cd34Ef56\u200b\u0007 y', `x ${R} y`],
    [`password=${R}SECRET y`, `password=${R} y`],
    // A value of JSON without quotes ends where JSON ends it; elsewhere the comma can belong to the value.
    ...['null', 'true', 'false', '0', '-12.5e+3', '1234567890', '[]', '{}'].flatMap((literal): [string, string][] => [
      [`{"token":${literal},"error":"model_not_found","status":404}`, `{"token":${literal === '0' ? literal : R},"error":"model_not_found","status":404}`],
      [`{"error":{"code":"quota","account_id":${literal}},"status":429}`, `{"error":{"code":"quota","account_id":${R}},"status":429}`],
      [`[{"password":${literal}},{"n":"x"}]`, `[{"password":${R}},{"n":"x"}]`],
      [`"{\\"api_key\\":${literal},\\"code\\":\\"expired\\"}"`, `"{\\"api_key\\":${R},\\"code\\":\\"expired\\"}"`],
      [`{"password":${literal}`, `{"password":${R}`],
      [`{"password":${literal},SECRET`, `{"password":${R}`],
      [`{"password":${literal}},SECRET x`, `{"password":${R} x`],
      [`{"password":${literal}"SECRET`, `{"password":${R}`],
      [`password=${literal},SECRET x`, `password=${R} x`],
      [`password=${literal},"SECRET" x`, `password=${R} x`],
      [`password=${literal}-SECRET,"x"`, `password=${R}`],
    ]),
    [`{"password":${R},"code":"expired"}`, `{"password":${R},"code":"expired"}`],
    ['{"token":123456,"error":"model_not_found"}', '{"token":123456,"error":"model_not_found"}'],
    ['{"error":{"message":"Incorrect API key provided: sk-Ab12Cd34Ef56. You can find your key at https://host.example/keys.","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}',
      `{"error":{"message":"Incorrect API key provided: ${R}. You can find your key at https://host.example/keys.","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}`],
    ['password=12"SECRET x', `password=${R} x`],
    [`password=a${R} y`, `password=${R} y`],
    // A bare value: to the next space or `&`.
    ['password=ab"cdSECRET next', `password=${R} next`],
    ['password=ab<SECRET> next', `password=${R} next`],
    ['password=<SECRET>&n=1', `password=${R}&n=1`],
    ['{"password":12345,x', `{"password":${R}`],
    ['{"authorization": Basic dXNl, x', `{"authorization": ${R} ${R}`],
    // A carriage return alone does not end the line of a header.
    ['Cookie: a=1;\rb=2\nnext', `Cookie: ${R}\nnext`],
    [`{"token":${R}}\u200b`, `{"token":${R}}\u200b`],
    ['password=ab,cd;ef&user=me', `password=${R}&user=me`],
    ["password=it's&n=1", `password=${R}&n=1`],
    ['(password=abc), next', `(password=${R}), next`],
    // Addresses.
    ['for jane.doe@163.com, jane@1und1.de', `for ${R}, ${R}`],
    ['https://host.example/a/user:pass@b', `https://host.example/a/${R}`],
    ['to jane@dev-mail.com, jo@beta.example', `to ${R}, ${R}`],
    // By form.
    ['basic dXNlcjpwYXNzd29yZA==', `basic ${R}`],
    [`x ${'aB3'.repeat(14)} y`, `x ${R} y`],
  ])('%j: the whole value', (text, clean) => { expect(redactProviderText(text)).toBe(clean); });

  it.each(['sk-', 'pk_', 'rk_', 'sess-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_', 'glpat-', 'xoxb-', 'xapp-1-', 'hf_', 'gsk_', 'xai-', 'whsec_', 'AIza', 'AKIA', 'ASIA', 'ya29.', 'eyJ',
    'org-', 'proj_', 'acct_', 'account-', 'user-', 'cus_'])('the prefix %s', (prefix) => {
    expect(redactProviderText(`got ${prefix}Q7w8e9r0t1y2u3, sorry`)).toBe(`got ${R}, sorry`);
  });

  it.each(['api_key', 'x-api-key', 'apiKey', 'access_key', 'private-key', 'secret_key', 'secret access key', 'aws_secret_access_key', 'signing_key', 'encryption_key', 'client_key', 'AccountKey', 'shared_key', 'SharedAccessKey', 'master_key',
    'secret', 'client_secret', 'password', 'passphrase', 'passwd', 'pwd', 'credential', 'credentials', 'session_id', 'sessionId', 'account_id', 'org_id', 'organization-id', 'token', 'refresh_token'])('the name %s, bare and quoted', (name) => {
    expect(redactProviderText(`${name}=a1b2 ${name}: a1b2, x`)).toBe(`${name}=${R} ${name}: ${R}, x`);
    expect(redactProviderText(`{"${name}": "a1 b2, c3", "n": 1}`)).toBe(`{"${name}": "${R}", "n": 1}`);
  });

  it.each([
    'Reconnecting... waiting for network', 'stream disconnected before completion: Transport error: network error: error decoding response body',
    'Model metadata for `qwen3.5:4b` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.',
    'http://127.0.0.1:11434/v1/responses', 'https://registry.npmjs.org/@openai/codex', 'http://127.0.0.1:4873/@openai/codex', '@openai/codex@0.180.0', 'C:/x/node_modules/@openai/codex/bin',
    'claude-opus-5-6@default is not available', 'use codex@latest.', 'codex@next, react@19.2.0-rc.1', 'icon@2x.png',
    'max tokens: 4096 exceeded', 'token: 128, limit', 'max_token=4096', 'risk-assessment-of-the-task', 'da39a3ee5e6b4b0d3255bfef95601890afd80709', 'unexpected status 502 Bad Gateway: at 12:30:01',
  ])('leaves %s as it is', (text) => { expect(redactProviderText(text)).toBe(text); });

  it('a key that is split by hidden characters or terminal colours, and one that this process holds in any form', () => {
    for (const split of ['\u200b', '\u202e', '\u0000', '\u00ad', '\u{e0041}', '\u001b[31m']) {
      for (const at of [1, 3, 9, KEY.length - 1]) expect(redactProviderText(`x ${KEY.slice(0, at)}${split}${KEY.slice(at)} y`)).toBe(`x ${R} y`);
    }
    const own = 'pa+ss w/rd';
    expect(redactProviderText(`a${own}b pa+s\u200bs w/rd ${encodeURIComponent(own)}`, [own])).toBe(`a${R}b ${R} ${R}`);
    expect(redactProviderText('text', [''])).toBe('text');
  });

  it('two secrets side by side leave one mark, and a mark that is there already stays one', () => {
    expect(redactProviderText('ab', ['a', 'b'])).toBe(R);
    expect(redactProviderText(`password=${R} Cookie: ${R}.`)).toBe(`password=${R} Cookie: ${R}.`);
  });

  it('is cut after the secrets are out, and a secret at the end of what is read leaves no part of itself', () => {
    expect(cleanProviderText('a'.repeat(100_000))).toBe('a'.repeat(MAX_PROVIDER_TEXT_CHARS) + PROVIDER_TEXT_TRUNCATED);
    for (const before of [MAX_PROVIDER_TEXT_CHARS - 5, 16_384 - 5, 12_288 - 5]) {
      for (const secret of [KEY, 'https://user:PASSWORD@host/', 'password="a PASSWORD, b"', 'Cookie: a=1; b=PASSWORD']) {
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
    // The end of what was read is not used, also when a secret is found in it.
    expect(cleanProviderText(`${long.repeat(13).padEnd(13_000, '. ')} UNUSED ${KEY}${' y'.repeat(5_000)}`)).not.toContain('UNUSED');
    expect(cleanProviderText(`https://user:${'p'.repeat(50_000)}@host`)).not.toContain('ppp');
  });

  it('a quote or bracket that the cut leaves open: nothing of its value shows, on any line', () => {
    const block = `-----BEGIN KEY-----\n${'line of the KEYTEXT\n'.repeat(3_000)}`;
    for (const open of ['private_key="', "private_key='", '{\\"private_key\\":\\"', 'private_key: Some("', 'private_key=["a", "']) {
      const clean = cleanProviderText(`${open}${block}" end`);
      expect(clean).not.toMatch(/KEYTEXT|BEGIN/);
      expect(clean.endsWith(PROVIDER_TEXT_TRUNCATED)).toBe(true);
    }
  });

  it('takes no more than linear time on hostile text', () => {
    const size = 200_000;
    for (const piece of ['a', 'a@', '@', ':', '://', 'sk-', 'bearer ', 'token', 'token ', 'token:', ' ', '%25', '%', '\\', ':\\', '\u001b[', '\u200b', 'https://a:', '/', '?', 'eyJ', 'aA1-', 'password"', '.', '(', '"', 'password="', 'password=\\"', 'password=\'\n', 'password="\n', 'cookie:', 'Cookie: a\n', '"cookie:', 'authorization: a ', 'secret-access-', 'x-', 'a@1.', 'a@1-', '`', 'password=[', 'password=["', 'password=(\\"', 'password=["a"', 'token:x(', 'password=a(((((((', '\u001b[1111', '\u001b[31msk-']) {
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
        () => `Authorization: ${pick(['Basic', 'token', 'X'])} ${secret()}\n`, () => `{"secret_key":"a ${secret()}, b;${secret()}&"}`, () => `Cookie: a=${secret()}; b=${secret()}\n`, () => `password='${secret()} ${secret()}\n`,
        () => `api_key: Some("${secret()} ${secret()}")`, () => `{"token":["${secret()}", {"a": "${secret()}"}]}`, () => `password=x"${secret()}<${secret()}>`,
        () => `{"account_id":${pick(['null', 'true', '-1.5', '[]', '{}'])},"password":"${secret()}"}`, () => `{"password":${pick(['null', '12', '[]', '{}'])}${pick([',', '}', '-', ''])}${secret()}`,
        () => `${secret()}@163.com`, () => `${secret()}@mail.example`, () => own, () => `org-${secret()}`,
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
