// Polling the data the ingest writes: the manifest and the station observations.

import { useCallback, useEffect, useState } from "react";
import { loadManifest } from "../lib/data";
import { loadStations } from "../lib/stations";
import type { Manifest, StationsFile } from "../lib/types";

const MIN = 60e3;

/** The manifest, reloaded every 10 minutes (kept if unchanged). */
export function useManifest(onError: (msg: string) => void) {
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const refresh = useCallback(async (first = false) => {
    try {
      const m = await loadManifest();
      setManifest((old) => (old && old.updated === m.updated ? old : m));
    } catch (e) {
      if (first) onError(`Could not load forecast data (${(e as Error).message}). The ingest may still be starting.`);
    }
  }, [onError]);
  useEffect(() => {
    refresh(true);
    const id = setInterval(refresh, 10 * MIN);
    return () => clearInterval(id);
  }, [refresh]);
  return { manifest, setManifest };
}

/** Station observations, reloaded every 10 minutes while the page is visible. */
export function useStations(): StationsFile | null {
  const [data, setData] = useState<StationsFile | null>(null);
  useEffect(() => {
    const load = () => loadStations().then(setData, () => {});
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 10 * MIN);
    return () => clearInterval(id);
  }, []);
  return data;
}
