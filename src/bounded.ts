/**
 * The first of `waits` to settle, or `late()` after `ms`. The timer keeps the event loop alive, so a promise that depends
 * on this wait settles in a host that has nothing else to wait for. It is cleared as soon as the wait is decided.
 */
/** One turn of the event loop: what has already arrived is read in it. A timer that fires late runs before that. */
export const arrived = () => new Promise<void>((resolve) => { setImmediate(resolve); });

export async function within<T, L>(ms: number, waits: readonly Promise<T>[], late: () => L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race<T | L>([...waits, new Promise<L>((resolve) => { timer = setTimeout(() => resolve(late()), ms); })]); }
  finally { clearTimeout(timer); }
}
