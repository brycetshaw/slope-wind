// Add a pin: tap "Add pin", pan the map under a fixed centre pin, then ✓ (or Enter) to pick the spot
// or ✗ (or Esc) to cancel. A modal asks for the name, "Works on" and "Best on" directions and a description.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toExtras, toggleDir, type PinDirs, type Row } from "../lib/addpin";
import { DIRS } from "../lib/provisional";

/** The crosshair step: the pin stays at the map's centre while the map pans under it. */
export function AddPinCrosshair({ onPick, onCancel }: { onPick: () => void; onCancel: () => void }) {
  const pick = useRef(onPick), cancel = useRef(onCancel);
  pick.current = onPick; cancel.current = onCancel;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key === "Escape") cancel.current();
      else if (e.key === "Enter" && !t?.closest("button,a,input,textarea,select")) pick.current();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  return (
    <>
      <div className="addpin-cross" aria-hidden="true"><span>📍</span><i /></div>
      <div className="addpin-bar" role="group" aria-label="Add a pin">
        <span>Pan the map to the spot</span>
        <button className="ok" onClick={onPick} aria-label="Use this spot" title="Use this spot (Enter)">✓</button>
        <button className="no" onClick={onCancel} aria-label="Cancel" title="Cancel (Esc)">✗</button>
      </div>
    </>
  );
}


export type AddPinValues = { name: string; description: string } & ReturnType<typeof toExtras>;

/** The details step. onSave returns an error message to keep the modal open, or null when saved. */
export function AddPinModal({ at, onSave, onCancel }: {
  at: { lng: number; lat: number }; onSave: (v: AddPinValues) => Promise<string | null>; onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [dirs, setDirs] = useState<PinDirs>({ works: [], best: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useEffect(() => {
    nameRef.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); cancel.current(); } };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, []);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) { nameRef.current?.focus(); return; }
    setBusy(true);
    setError(null);
    try {
      setError(await onSave({ name: n, description: desc.trim(), ...toExtras(dirs) }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const chips = (row: Row, label: string) => (
    <div className="addpin-row" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="chips8">
        {DIRS.map((d) => <button type="button" key={d} aria-pressed={dirs[row].includes(d)} className={dirs[row].includes(d) ? (row === "best" ? "p" : "a") : ""}
          onClick={() => setDirs((cur) => toggleDir(cur, row, d))}>{d}</button>)}
      </div>
    </div>
  );
  return createPortal(
    <div className="addpin-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <form className="addpin-modal" role="dialog" aria-modal="true" aria-label="New pin" onSubmit={submit}>
        <h2>New pin</h2>
        <p className="hint">{at.lat.toFixed(4)}, {at.lng.toFixed(4)}</p>
        <input ref={nameRef} maxLength={60} placeholder="Name (required)" aria-label="Pin name" value={name} onChange={(e) => setName(e.target.value)} />
        {chips("works", "Works on")}
        {chips("best", "Best on")}
        <p className="hint">Wind directions it kites in. A direction is in one row; best on also works.</p>
        <textarea rows={3} maxLength={500} placeholder="A few words about the spot (optional)" aria-label="Description" value={desc} onChange={(e) => setDesc(e.target.value)} />
        {error && <p className="addpin-error" role="alert">{error}</p>}
        <div className="addpin-actions">
          <button type="submit" className="text" disabled={busy || !name.trim()}>Save</button>
          <button type="button" className="text" onClick={onCancel}>Cancel</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
