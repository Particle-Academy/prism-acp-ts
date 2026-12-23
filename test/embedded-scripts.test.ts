import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { launchProvider, supervisorScript } from '../src/process-tree.js';

/** Scripts this package carries as text, whole, as they are started. The compiler does not read them. */
const SCRIPTS: Record<string, string> = {
  'supervisor, in Node': supervisorScript(false, undefined),
  'supervisor, in Electron': supervisorScript(true, undefined),
  'supervisor, in Electron with the flag already set': supervisorScript(true, '1'),
  'supervisor, in Electron with any other text in the flag': supervisorScript(true, 'a "quoted" \'text\' \\ \n ${x} `y`'),
};
const parse = (script: string) => { execFileSync(process.execPath, ['--check', '-'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] }); };

describe('scripts carried as text', () => {
  it.each(Object.entries(SCRIPTS))('%s: valid JavaScript', (_name, script) => { expect(() => parse(script)).not.toThrow(); });
  it('CONTROL: a line break inside a string is refused, and so are two parts joined without a separator', () => {
    const plain = supervisorScript(false, undefined), whole = supervisorScript(true, undefined);
    const broken = plain.replace("say('hello ' + token)", "say('hello \n' + token)"), joined = whole.replace('RUN_AS_NODE;\n', 'RUN_AS_NODE');
    expect([broken === plain, joined === whole]).toEqual([false, false]);
    expect(() => parse(broken)).toThrow(); expect(() => parse(joined)).toThrow();
  });
  // The command line of the running supervisor, so the text parsed above is the text that is started.
  it.runIf(process.platform === 'linux').each([false, true])('the supervisor is started with exactly this text (Electron: %s)', async electron => {
    const before = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    if (electron) Object.defineProperty(process.versions, 'electron', { value: '1', configurable: true });
    let provider: ReturnType<typeof launchProvider>;
    try { provider = launchProvider(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: process.cwd(), env: { PATH: process.env.PATH } }); }
    finally { if (electron) { if (before === undefined) delete (process.versions as Record<string, string>).electron; else Object.defineProperty(process.versions, 'electron', before); } }
    try {
      const tree = await provider.started;
      expect(readFileSync(`/proc/${tree.supervisorPid}/cmdline`, 'utf8').split('\0').slice(1, 3)).toEqual(['-e', supervisorScript(electron, undefined)]);
    } finally { await provider.stop({ graceMs: 0 }); }
  });
  // A hint, not a gate: it warns. It sees only a template literal with `require(` that is assigned directly to a name. It
  // does not see an imported String.raw, joined lines, a template written in the `-e` argument, or an object property.
  it('hint: names other texts that look like a script', () => {
    const src = fileURLToPath(new URL('../src', import.meta.url));
    const found = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts')).flatMap(file => [...readFileSync(join(src, file), 'utf8').matchAll(/(\w+)\s*(?::\s*string\s*)?=\s*(?:String[.]raw)?`[^`]*\brequire\(/g)].map(match => match[1]!));
    const others = found.filter(name => name !== 'SUPERVISOR_JS');
    if (others.length > 0) console.warn(`not parsed by this test: ${others.join(', ')}`);
  });
});
