// The corrections behind one icon: what each does, how well it scored against the stations, and a
// switch. The default is the best stack (lib/corrections BEST); "Reset to best" returns to it.

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { SetSettings } from "../hooks/useSettings";
import type { CalibFile, FitUse } from "../lib/calib";
import { BEST, notBest } from "../lib/corrections";
import { MODEL_LABEL } from "../lib/models";
import { toggle, type CorrId } from "../lib/pipeline";
import type { Settings } from "../lib/settings";
import { fmtSpeed, renderUnits, unitLabel } from "../lib/units";

const km = (v: number | null | undefined) => (v == null ? null : `${fmtSpeed(v)} ${unitLabel()}`);

/** Out-of-sample typical miss (mean absolute error, whole weeks the fit never saw) of each stack for one model. */
export function scoreLines(calib: CalibFile | null, model: string): Record<"10m" | "blend" | "fit" | "gap" | "wn", string> {
  const sc = calib?.models[model]?.global.score?.hidden_weeks;
  const g = (calib as { gap?: Record<string, { mae?: Record<string, number> }> } | null)?.gap?.[model]?.mae;
  const m = (k: "10m" | "blend" | "fit") => km(sc?.[k].all);
  const none = "no score yet";
  return {
    "10m": m("10m") ? `Plain 10 m wind: typical miss ${m("10m")}.` : `Plain 10 m wind: ${none}.`,
    blend: m("blend") ? `Typical miss ${m("blend")}, ${(sc!.blend.all ?? 0) > (sc!["10m"].all ?? 0) ? "worse" : "better"} than plain 10 m (${m("10m")}).` : `Height blend: ${none}.`,
    fit: m("fit") ? `Typical miss ${m("fit")}, against ${m("10m")} for plain 10 m and ${m("blend")} for the blend.` : `${none} for this model.`,
    gap: g?.["10m"] != null && g.cv_mslp != null ? `At valley and pass stations: ${km(g["10m"])} for plain 10 m, ${km(g.cv_mslp)} with gap flow.` : `Gap flow: ${none}.`,
    wn: "No score of its own here; /skill has a 10 m × WindNinja column per station.",
  };
}

interface Row { id: CorrId | "free" | "gap"; name: string; what: string; score: string; on: boolean; scope?: string; note?: string }

export function CorrectionsModal({ s, set, calib, fit, modelLabel, onClose }: {
  s: Settings; set: SetSettings; calib: CalibFile | null; fit: FitUse | null; modelLabel: string; onClose: () => void;
}) {
  const sc = scoreLines(calib, s.a);
  const free = s.level === 1;
  const hasFit = !!fit && fit.source !== "default";
  const rows: Row[] = [
    { id: "fit", name: "Fitted to stations", on: s.level === 3,
      what: "Mixes in some 700 hPa wind by elevation and scales the speed, fitted to weather-station observations.",
      score: sc.fit, note: hasFit ? undefined : `${modelLabel}: ${renderUnits(fit?.how ?? "no fit yet")}.` },
    { id: "wn", name: "WindNinja terrain", on: s.wn, scope: "pins and stations only",
      what: `Reshapes the 10 m wind with the real terrain around a spot: speed-up over crests, shelter in hollows. Used where there is no station fit (e.g. ${MODEL_LABEL.rrfs}); where a fit exists the fit takes priority, except at stations whose own fit includes it.`, score: sc.wn },
    { id: "gap", name: "Gap flow", on: s.gap, scope: "pins and stations in valleys only",
      what: "A separate dashed estimate for valleys, basins and passes that channel wind along them.", score: sc.gap },
    { id: "height", name: "Height blend", on: s.level === 2,
      what: "Mixes 700 hPa wind into the 10 m wind by elevation, with a fixed guess instead of a fit.", score: sc.blend },
    { id: "free", name: "700 hPa instead", on: free,
      what: "Shows the free wind about 3,000 m up, uncorrected.", score: "An upper bound: it ran about 30 km/h high at the stations." },
  ];
  const change = (r: Row) => (v: boolean) => set(r.id === "gap" ? { gap: v } : toggle(r.id, v, s.level));
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const box = ref.current;
    const items = () => [...(box?.querySelectorAll<HTMLElement>("input,button,a[href]") ?? [])].filter((e) => !(e as HTMLInputElement).disabled);
    items()[0]?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); closeRef.current(); return; }
      if (e.key !== "Tab") return;
      const f = items();
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1], at = document.activeElement;
      if (!box?.contains(at)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && at === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("keydown", key, true); opener?.focus(); };
  }, []);
  return createPortal(
    <div id="corrModal" style={{ position: "fixed", inset: 0, zIndex: 1000, background: "#000a", display: "flex", alignItems: "center", justifyContent: "center", padding: 12 }}
      onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label="Wind corrections"
        style={{ background: "var(--surface-2)", border: "1px solid var(--line)", borderRadius: 10, padding: "14px 16px", maxWidth: 440, width: "100%", maxHeight: "90vh", overflow: "auto", boxShadow: "0 8px 30px #000c" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <b>Wind corrections</b>
          <button type="button" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <p className="hint" style={{ margin: "6px 0 10px" }}>The defaults are the best-scoring set against the weather stations. Scores are for {modelLabel}, on whole weeks the fit never saw.</p>
        {rows.map((r) => {
          const off = free && r.id !== "free" && r.id !== "gap";
          return (
            <div key={r.id} style={{ padding: "8px 0", borderTop: "1px solid var(--line)", opacity: off ? 0.5 : 1 }}>
              <label style={{ display: "flex", gap: 8, alignItems: "baseline", fontWeight: 600 }}
                title={off ? "The 700 hPa wind is shown as is: switch it off to correct the surface wind" : undefined}>
                <input type="checkbox" checked={r.on} disabled={off} onChange={(e) => change(r)(e.target.checked)} />
                <span>{r.name}{r.scope && <span style={{ fontWeight: 400, color: "var(--text-2)" }}> · {r.scope}</span>}</span>
              </label>
              <div style={{ margin: "2px 0 0 24px", fontSize: 12.5 }}>
                <div>{r.what}</div>
                <div style={{ color: "var(--text-2)" }}>{r.score}{r.note ? ` ${r.note}` : ""}</div>
              </div>
            </div>
          );
        })}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10, borderTop: "1px solid var(--line)", paddingTop: 10 }}>
          <a href="/skill">Model vs stations →</a>
          <button type="button" disabled={!notBest(s)} onClick={() => set({ level: BEST.level, wn: BEST.wn, gap: BEST.gap })}>Reset to best</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The sliders icon, with a dot when the corrections aren't the best stack. */
export function CorrectionsButton({ changed, onClick }: { changed: boolean; onClick: () => void }) {
  return (
    <button type="button" id="corrBtn" aria-label={changed ? "Wind corrections (changed from the best)" : "Wind corrections"} title="Wind corrections" onClick={onClick}
      style={{ position: "relative", padding: "3px 6px", lineHeight: 0 }}>
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
        <path d="M2 5h14M2 13h14" /><circle cx="6" cy="5" r="2" fill="var(--surface)" /><circle cx="12" cy="13" r="2" fill="var(--surface)" />
      </svg>
      {changed && <span style={{ position: "absolute", top: 1, right: 1, width: 7, height: 7, borderRadius: "50%", background: "var(--accent)" }} />}
    </button>
  );
}
