import { useCallback, useEffect, useRef, useState } from "react";
import { parseSettings, settingsQuery, type Settings } from "../lib/settings";
import { throttle, type Throttle } from "../lib/throttle";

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

let live: Throttle<Settings> | null = null;

/** Write a pending settings change to the URL now: call before history.pushState, which copies the URL. */
export function flushSettingsUrl(): void {
  live?.flush();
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
  const current = useRef(s);
  current.current = s;
  useEffect(() => { url.push(s); }, [s, url]);
  useEffect(() => {
    live = url;
    const flush = () => url.flush();
    // back/forward lands on an entry with an older URL: the settings stay, so write them again
    const pop = () => writeUrl(current.current);
    addEventListener("pagehide", flush);
    addEventListener("popstate", pop);
    return () => {
      removeEventListener("pagehide", flush);
      removeEventListener("popstate", pop);
      flush();
      if (live === url) live = null;
    };
  }, [url]);
  return [s, set];
}
