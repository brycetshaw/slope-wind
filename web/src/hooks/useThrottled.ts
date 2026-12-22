import { useEffect, useState } from "react";
import { throttle, type Throttle } from "../lib/throttle";

/** value, passed on at most once every ms (the first change at once, the last one always). */
export function useThrottled<T>(value: T, ms: number): T {
  const [out, setOut] = useState(value);
  const [th] = useState<{ t: Throttle<T> | null }>({ t: null });
  useEffect(() => {
    const t = throttle<T>((v) => setOut(() => v), ms);
    th.t = t;
    return () => { t.cancel(); th.t = null; };
  }, [ms, th]);
  useEffect(() => { th.t?.push(value); }, [value, th]);
  return Object.is(out, value) ? value : out;
}
