// The shared pin list (polled every minute and when the page comes back into view), its
// mutations, and pins kept only in this browser by older versions.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { createPin, deletePin, editPin, listPins, mergeShareLink, readLocalPins, renamePin, writeLocalPins } from "../lib/pins";
import type { Pin } from "../lib/types";
import type { PinExtras } from "../lib/pins";
import { keys } from "./queries";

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
  const client = useQueryClient();
  const q = useQuery({ queryKey: keys.pins, queryFn: listPins, refetchInterval: 60e3, refetchOnWindowFocus: "always" });
  const pins = q.data ?? [];
  const setPins = (f: (ps: Pin[]) => Pin[]) => client.setQueryData<Pin[]>(keys.pins, (ps) => f(ps ?? []));

  const add = useMutation({
    mutationFn: ({ name, lng, lat, extras }: { name: string; lng: number; lat: number; extras?: PinExtras }) => createPin(name, lng, lat, extras),
    onSuccess: (p) => setPins((ps) => (ps.some((x) => x.id === p.id) ? ps : [...ps, p])),
  });
  const rename = useMutation({
    mutationFn: ({ p, name }: { p: Pin; name: string }) => renamePin(p.id, name),
    onSuccess: (next, { p }) => setPins((ps) => ps.map((x) => (x.id === p.id ? { ...x, ...next } : x))),
  });
  const edit = useMutation({
    mutationFn: ({ p, patch }: { p: Pin; patch: PinExtras }) => editPin(p.id, patch),
    onSuccess: (next, { p }) => setPins((ps) => ps.map((x) => (x.id === p.id ? { ...x, ...next } : x))),
  });
  const remove = useMutation({
    mutationFn: (p: Pin) => deletePin(p.id),
    onSuccess: (_, p) => setPins((ps) => ps.filter((x) => x.id !== p.id)),
  });

  const [local, setLocal] = useState<Pin[]>(() => initialLocal(toast));
  const localRef = useRef(local);
  const updateLocal = (next: Pin[]) => {
    localRef.current = next;
    writeLocalPins(localStorage, next);
    setLocal(next);
  };
  const [uploading, setUploading] = useState(false);
  const uploadLocal = async () => {
    setUploading(true);
    let n = 0;
    try {
      for (const p of [...localRef.current]) {
        await add.mutateAsync({ name: p.name, lng: p.lng, lat: p.lat });
        updateLocal(localRef.current.filter((x) => x !== p));
        n++;
      }
      toast(`Added ${n} pin${n === 1 ? "" : "s"} to the shared list.`);
    } catch (e) {
      toast(`${n ? `Added ${n}, then: ` : ""}${(e as Error).message}`);
    }
    setUploading(false);
  };

  return {
    pins,
    /** False while the pin server can't be reached (the last list is shown). */
    ok: !q.isError,
    local,
    uploading,
    add: useCallback((name: string, lng: number, lat: number, extras?: PinExtras) => add.mutateAsync({ name, lng, lat, extras }), [add.mutateAsync]),
    edit: (p: Pin, patch: PinExtras) => edit.mutateAsync({ p, patch }),
    rename: (p: Pin, name: string) => rename.mutateAsync({ p, name }),
    remove: (p: Pin) => remove.mutateAsync(p),
    uploadLocal,
    discardLocal: () => updateLocal([]),
  };
}

export type PinsApi = ReturnType<typeof usePins>;
