// An "i" button that opens an explanation in place: what a correction does, where its numbers come
// from, and its limits. Click or tap to open; click elsewhere or Esc to close. The popover spans the
// nearest `.info-host` (so it is as wide as the panel, also on phones).

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CorrInfo } from "../lib/pipeline";

export function Info({ info, children }: { info: CorrInfo; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (open) ref.current?.querySelector(".info-pop")?.scrollIntoView({ block: "nearest" });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc, true);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", esc, true); };
  }, [open]);
  return (
    <span className="info" ref={ref}>
      <button type="button" className="info-btn" aria-label={`About: ${info.title}`} aria-expanded={open}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen((o) => !o); }}>i</button>
      {open && (
        <div className="info-pop" role="note">
          <b>{info.title}</b>
          {info.scope === "spot" && <span className="info-scope"> · pins and stations only</span>}
          {info.scope === "estimate" && <span className="info-scope"> · a separate estimate</span>}
          <p>{info.what}</p>
          {children}
          <p><span className="k">Source</span> {info.source}</p>
          <p><span className="k">Limits</span> {info.limits}</p>
        </div>
      )}
    </span>
  );
}
