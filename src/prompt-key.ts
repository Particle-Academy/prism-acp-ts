import { randomBytes } from 'node:crypto';

/**
 * A fresh key for the frame digests of one prepared prompt: 32 bytes from the operating system's CSPRNG. It lives only
 * while that prompt is prepared; it is never sent, logged or stored, and nothing in the prompt is derived from it
 * except the digests themselves. Kept in its own module so the tests can pin it; not exported from the package.
 */
export function newFrameKey(): Buffer {
  return randomBytes(32);
}
