import { useCallback, useRef, useState } from "react";

/** A message at the bottom of the screen; ms = 0 keeps it until the next one. */
export function useToast(): [{ msg: string; shown: boolean }, (msg: string, ms?: number) => void] {
  const [state, setState] = useState({ msg: "", shown: false });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const show = useCallback((msg: string, ms = 5000) => {
    setState({ msg, shown: true });
    clearTimeout(timer.current);
    if (ms) timer.current = setTimeout(() => setState((s) => ({ ...s, shown: false })), ms);
  }, []);
  return [state, show];
}

export function Toast({ msg, shown }: { msg: string; shown: boolean }) {
  return <div id="toast" role="status" hidden={!shown}>{msg}</div>;
}
