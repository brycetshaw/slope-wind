import { useCallback, useEffect, useState } from "react";
import { parseSettings, settingsQuery, type Settings } from "../lib/settings";

export type SetSettings = (patch: Partial<Settings> | ((s: Settings) => Partial<Settings>)) => void;

/** Settings from the URL query, written back to it on every change (the map position stays in the hash). */
export function useSettings(): [Settings, SetSettings] {
  const [s, setS] = useState(() => parseSettings(location.search));
  const set = useCallback<SetSettings>((patch) => setS((old) => {
    const p = typeof patch === "function" ? patch(old) : patch;
    return (Object.keys(p) as (keyof Settings)[]).some((k) => !Object.is(old[k], p[k])) ? { ...old, ...p } : old;
  }), []);
  useEffect(() => {
    history.replaceState(history.state, "", `?${settingsQuery(s)}${location.hash}`);
  }, [s]);
  return [s, set];
}
