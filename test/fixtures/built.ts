import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The URL of a built module, for a test that runs the package in a process of its own. Fails without a current build. */
export function builtModule(name: string): string {
  const src = fileURLToPath(new URL('../../src', import.meta.url)), url = new URL(`../../dist/${name}`, import.meta.url);
  const newest = Math.max(...readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts')).map(file => statSync(join(src, file)).mtimeMs));
  const built = statSync(url, { throwIfNoEntry: false })?.mtimeMs;
  if (built === undefined || built < newest) throw new Error(`dist/${name} is ${built === undefined ? 'missing' : 'older than src'}: run "npm run build" before this test`);
  return url.href;
}
