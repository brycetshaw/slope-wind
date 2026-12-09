import { useCallback, useState } from "react";
import { readDismissed, setDismissed, writeDismissed } from "../lib/provisional";

/** Provisional sites marked as a bad idea, kept in this browser's localStorage. */
export function useDismissed(): [ReadonlySet<string>, (id: string, on: boolean) => void] {
  const [ids, setIds] = useState<ReadonlySet<string>>(() => readDismissed(localStorage));
  const set = useCallback((id: string, on: boolean) => setIds((old) => {
    const next = setDismissed(old, id, on);
    writeDismissed(localStorage, next);
    return next;
  }), []);
  return [ids, set];
}
