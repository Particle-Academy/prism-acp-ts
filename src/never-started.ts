import type { StartFailure } from './acp/agent.js';

/** The CLI was never started: the system refused, or there was nothing it could start. */
export const SPAWN_FAILED: StartFailure = Object.freeze({ code: 'spawn_failed', noToolRan: true, reportedVersion: null });

/** True only when it is known that no provider ran: the error says so, or the supervisor could not be started itself. */
export function neverStarted(error: Error): boolean {
  const { syscall, startFailure } = error as NodeJS.ErrnoException & { startFailure?: StartFailure };
  return startFailure?.code === 'spawn_failed' || (typeof syscall === 'string' && syscall.startsWith('spawn'));
}
