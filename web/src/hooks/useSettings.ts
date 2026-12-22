import { useCallback, useEffect, useState } from "react";
import { parseSettings, settingsQuery, type Settings } from "../lib/settings";
import { throttle } from "../lib/throttle";

export type SetSettings = (patch: Partial<Settings> | ((s: Settings) => Partial<Settings>)) => void;

/** How often the URL follows the settings at most. */
const URL_MS = 300;

/** Write the settings into the URL query. */
function writeUrl(s: Settings): void {
  try {
    history.replaceState(history.state, "", `?${settingsQuery(s)}${location.hash}`);
  } catch (e) {
    // Safari throws a SecurityError past 100 history calls in 10 s: the URL can wait, the app must not die
    console.warn(e);
  }
}

/**
 * Settings from the URL query, written back to it on change (the map position stays in the hash).
 * The writes are throttled: a dragged time cursor changes the time many times a second, and Safari
 * throws on the 101st history call within 10 s (an error in an effect unmounted the whole app: a black screen).
 */
export function useSettings(): [Settings, SetSettings] {
  const [s, setS] = useState(() => parseSettings(location.search));
  const set = useCallback<SetSettings>((patch) => setS((old) => {
    const p = typeof patch === "function" ? patch(old) : patch;
    return (Object.keys(p) as (keyof Settings)[]).some((k) => !Object.is(old[k], p[k])) ? { ...old, ...p } : old;
  }), []);
  const [url] = useState(() => throttle(writeUrl, URL_MS));
  useEffect(() => { url.push(s); }, [s, url]);
  useEffect(() => {
    const flush = () => url.flush();
    addEventListener("pagehide", flush);
    return () => { removeEventListener("pagehide", flush); flush(); };
  }, [url]);
  return [s, set];
}
