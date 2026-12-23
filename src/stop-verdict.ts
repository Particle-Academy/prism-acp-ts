import type { StopVerdict, UntrackedClass } from './process-tree.js';

/** What no tree of this platform is sure to hold. It does not depend on what the session did. */
export function untrackedClasses(): readonly UntrackedClass[] {
  if (process.platform === 'win32') return ['started_by_another_service'];
  if (process.platform === 'linux') return ['started_by_another_service', 'environment_cleared'];
  return ['started_by_another_service', 'left_process_group'];
}

/** Nothing was observed: unknown, not survived. */
export function unknownStopVerdict(): StopVerdict {
  return { graceful: false, treeEmpty: false, treeSurvivors: null, treeVerified: false, mayHaveUntrackedSurvivors: true, untrackedClasses: untrackedClasses() };
}

/** No process was ever started. */
export function nothingStartedVerdict(): StopVerdict {
  return { graceful: true, treeEmpty: true, treeSurvivors: 0, treeVerified: true, mayHaveUntrackedSurvivors: false, untrackedClasses: [] };
}

/** Copy native facts without upgrading an unobserved one. What a custom transport leaves out counts as not observed. */
export function stopVerdictSnapshot(verdict: StopVerdict): StopVerdict {
  const classes = Array.isArray(verdict.untrackedClasses) ? verdict.untrackedClasses : untrackedClasses();
  return Object.freeze({
    graceful: verdict.graceful === true, treeEmpty: verdict.treeEmpty === true, treeSurvivors: verdict.treeSurvivors ?? null, treeVerified: verdict.treeVerified === true,
    mayHaveUntrackedSurvivors: verdict.mayHaveUntrackedSurvivors !== false, untrackedClasses: Object.freeze([...classes]),
  });
}

/** Observation only: a host callback must never change or delay process cleanup. */
export function observeStopVerdict(observer: ((verdict: StopVerdict) => void) | undefined, verdict: StopVerdict): void {
  try {
    // A void callback can still be implemented as async by a host. Do not await it;
    // isolate its rejection as well as a synchronous throw.
    void Promise.resolve(observer?.(verdict)).catch(() => { /* Observation cannot affect native cleanup. */ });
  } catch { /* Observation cannot affect native cleanup. */ }
}
