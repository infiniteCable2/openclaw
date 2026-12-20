import { addAbortListener } from "node:events";

const VERSION_READ_DRAIN_MS = 20;
const preparationLifetimes = new WeakMap<AbortSignal, AbortSignal>();

export function createSessionReadPreparation(owner: AbortSignal) {
  const invalidation = new AbortController();
  const pause = new AbortController();
  const lifetime = AbortSignal.any([owner, invalidation.signal]);
  const signal = AbortSignal.any([lifetime, pause.signal]);
  preparationLifetimes.set(signal, lifetime);
  return {
    signal,
    pause: () => pause.abort(),
    invalidate: () => invalidation.abort(),
  };
}

export async function runSessionVersionRead<T>(
  signal: AbortSignal,
  read: (readSignal: AbortSignal, onDispatch?: () => void) => Promise<T>,
): Promise<T> {
  const lifetime = preparationLifetimes.get(signal);
  if (!lifetime) {
    return read(signal);
  }

  signal.throwIfAborted();
  const cancellation = new AbortController();
  const physical = AbortSignal.any([lifetime, cancellation.signal]);
  let dispatched = false;
  let timer: NodeJS.Timeout | undefined;
  const cancel = () => cancellation.abort(signal.reason);
  const listener = addAbortListener(signal, () => {
    if (!dispatched || lifetime.aborted) {
      cancel();
      return;
    }
    timer = setTimeout(cancel, VERSION_READ_DRAIN_MS);
    timer.unref();
  });
  try {
    const result = await read(physical, () => {
      signal.throwIfAborted();
      dispatched = true;
    });
    signal.throwIfAborted();
    return result;
  } finally {
    listener[Symbol.dispose]();
    clearTimeout(timer);
  }
}
