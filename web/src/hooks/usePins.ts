// The shared pin list, refreshed every minute and when the page comes back into view.

import { useCallback, useEffect, useRef, useState } from "react";
import { createPin, deletePin, listPins, mergeShareLink, readLocalPins, renamePin, samePins, writeLocalPins } from "../lib/pins";
import type { Pin } from "../lib/types";

/** Local pins from older versions, plus any in an old ?pins= link (removed from the URL by the settings sync). */
function initialLocal(onError: (msg: string) => void): Pin[] {
  let local = readLocalPins(localStorage);
  const raw = new URLSearchParams(location.search).get("pins");
  if (raw) {
    try {
      local = mergeShareLink(raw, local);
      writeLocalPins(localStorage, local);
    } catch {
      setTimeout(() => onError("That pin link couldn't be read."));
    }
  }
  return local;
}

export function usePins(toast: (msg: string, ms?: number) => void) {
  const [pins, setPins] = useState<Pin[]>([]);
  const [ok, setOk] = useState(true);
  const [local, setLocal] = useState<Pin[]>(() => initialLocal(toast));
  const localRef = useRef(local);

  const updateLocal = (next: Pin[]) => {
    localRef.current = next;
    writeLocalPins(localStorage, next);
    setLocal(next);
  };

  const load = useCallback(async () => {
    try {
      const list = await listPins();
      setOk(true);
      setPins((old) => (samePins(old, list) ? old : list));
    } catch {
      setOk(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 60e3);
    const vis = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", vis);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", vis); };
  }, [load]);

  const add = useCallback(async (name: string, lng: number, lat: number) => {
    const p = await createPin(name, lng, lat);
    setPins((ps) => (ps.some((x) => x.id === p.id) ? ps : [...ps, p]));
    return p;
  }, []);

  const rename = useCallback(async (p: Pin, name: string) => {
    const next = await renamePin(p.id, name);
    setPins((ps) => ps.map((x) => (x.id === p.id ? { ...x, ...next } : x)));
  }, []);

  const remove = useCallback(async (p: Pin) => {
    await deletePin(p.id);
    setPins((ps) => ps.filter((x) => x.id !== p.id));
  }, []);

  const [uploading, setUploading] = useState(false);
  const uploadLocal = useCallback(async () => {
    setUploading(true);
    let n = 0;
    try {
      for (const p of [...localRef.current]) {
        await add(p.name, p.lng, p.lat);
        updateLocal(localRef.current.filter((x) => x !== p));
        n++;
      }
      toast(`Added ${n} pin${n === 1 ? "" : "s"} to the shared list.`);
    } catch (e) {
      toast(`${n ? `Added ${n}, then: ` : ""}${(e as Error).message}`);
    }
    setUploading(false);
  }, [add, toast]);

  const discardLocal = useCallback(() => updateLocal([]), []);

  return { pins, ok, local, uploading, add, rename, remove, uploadLocal, discardLocal };
}

export type PinsApi = ReturnType<typeof usePins>;
