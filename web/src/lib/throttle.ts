// Rate-limiting a stream of values (a time cursor being dragged): the first value goes through at once,
// then at most one every `ms`, and the last value always arrives (trailing), so a drag ends on its final time.

export interface Throttle<T> {
  push(v: T): void;
  /** Deliver a pending value now. */
  flush(): void;
  cancel(): void;
}

export function throttle<T>(fn: (v: T) => void, ms: number): Throttle<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { v: T } | null = null;
  const fire = () => {
    timer = null;
    if (!pending) return;
    const { v } = pending;
    pending = null;
    fn(v);
    timer = setTimeout(fire, ms); // the quiet period after a delivery
  };
  return {
    push(v) {
      pending = { v };
      if (!timer) fire();
    },
    flush() {
      if (timer) clearTimeout(timer);
      fire();
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      pending = null;
    },
  };
}
