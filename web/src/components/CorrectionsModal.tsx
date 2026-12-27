// The corrections behind one icon: what each does, how well it scored against the stations, and a
// switch, and with a spot open what each did to one model's wind there. The default is the best stack
// (lib/corrections BEST); "Reset to best" returns to it.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SetSettings } from "../hooks/useSettings";
import type { CalibFile, FitUse } from "../lib/calib";
import { BEST, notBest } from "../lib/corrections";
import { compass } from "../lib/data";
import { fmtTime } from "../lib/format";
import { BLEND, choiceOf, toggle, WN_IDLE, type CorrId } from "../lib/pipeline";
import type { Settings } from "../lib/settings";
import { hereModels, hereOf, type Effect, type Here, type HereCtx, type Wind } from "../lib/spotcorr";
import { fmtSpeed, renderUnits, unitLabel } from "../lib/units";

const km = (v: number | null | undefined) => (v == null ? null : `${fmtSpeed(v)} ${unitLabel()}`);

/** Out-of-sample typical miss (mean absolute error, whole weeks the fit never saw) of each stack for one model. */
export function scoreLines(calib: CalibFile | null, model: string): Record<"10m" | "blend" | "fit" | "gap" | "wn" | "turn", string> {
  const sc = calib?.models[model]?.global.score?.hidden_weeks;
  const g = (calib as { gap?: Record<string, { mae?: Record<string, number> }> } | null)?.gap?.[model]?.mae;
  const m = (k: "10m" | "blend" | "fit") => km(sc?.[k].all);
  const none = "no score yet";
  const vt = calib?.models[model]?.valley_turn;
  return {
    "10m": m("10m") ? `Plain 10 m wind: typical miss ${m("10m")}.` : `Plain 10 m wind: ${none}.`,
    blend: m("blend") ? `Typical miss ${m("blend")}, ${(sc!.blend.all ?? 0) > (sc!["10m"].all ?? 0) ? "worse" : "better"} than plain 10 m (${m("10m")}).` : `Height blend: ${none}.`,
    fit: m("fit") ? `Typical miss ${m("fit")}, against ${m("10m")} for plain 10 m and ${m("blend")} for the blend.` : `${none} for this model.`,
    gap: g?.["10m"] != null && g.cv_mslp != null ? `At valley and pass stations: ${km(g["10m"])} for plain 10 m, ${km(g.cv_mslp)} with gap flow.` : `Gap flow: ${none}.`,
    turn: vt?.gain == null ? `At pins: ${none}.` : vt.rule ? `At stations left out of the fit it cut the direction error by ${vt.gain.toFixed(1)}° on average.`
      : `Not used at pins for this model: it cut the direction error by ${vt.gain.toFixed(1)}° on average at stations left out of the fit, and it needs 3°.`,
    wn: "No score of its own here; /skill has a 10 m × WindNinja column per station.",
  };
}

type Id = CorrId | "free" | "gap" | "turn" | "gust";
/** `partOf`: no switch of its own, it comes with that one. */
interface Row { id: Id; name: string; what: string; score?: string; on: boolean; scope?: string; note?: string; partOf?: string }

const wind = (w: Wind) => <b style={{ whiteSpace: "nowrap" }}>{fmtSpeed(w.speed)} {compass(w.from)}</b>;
/** Whether the numbers shown differ. */
const moved = (e: Effect) => fmtSpeed(e.before.speed) !== fmtSpeed(e.after.speed) || compass(e.before.from) !== compass(e.after.from) || Math.abs(((e.after.from - e.before.from + 540) % 360) - 180) >= 3;

/** What one correction does at the open spot, in a line. */
function HereLine({ id, h, ctx, model, gapOn }: { id: Id; h: Here; ctx: HereCtx; model: string; gapOn: boolean }) {
  const fit = ctx.fits?.[model];
  const none = (why: string) => <>no change ({renderUnits(why)}).</>;
  const step = (e: Effect | null, why: string) => !e ? none(why)
    : e.off ? <>not used; it would give {wind(e.after)}{e.off !== "off" && ` (${renderUnits(e.off)})`}.</>
    : moved(e) ? <>{wind(e.before)} → {wind(e.after)}{e.detail && ` (${renderUnits(e.detail.replace(/\.$/, ""))})`}.</> : none(e.detail.replace(/\.$/, "") || "nothing to correct at this wind");
  const line = h.free.off == null && id !== "free" && id !== "gap" ? none("the 700 hPa wind is shown as is")
    : id === "gust" ? (h.gust ? <><b>{fmtSpeed(h.gust.before)}</b> → <b>{fmtSpeed(h.gust.after)}</b> {unitLabel()}.</> : <>this model has no gusts at this time.</>)
    : id === "gap" ? (h.gap && !gapOn ? <>not shown; it would give an estimate of {wind(h.gap)} beside the wind.</> : h.gap ? <>an estimate of {wind(h.gap)}, shown beside the wind and not mixed into it.</> : none(ctx.kind === "point" ? "it is worked out only for saved pins and stations" : "no estimate for this model here"))
    : id === "free" ? step(h.free, "")
    : id === "turn" ? step(h.effect("turn"), ctx.kind === "point" ? "only saved pins and stations are turned" : fit?.source === "tuned" ? "your own tuning from the Model vs stations page is in use, and it turns nothing" : fit?.noTurn ?? (fit?.arrowZ ? "the station fit already turns the wind" : "the station's own fit has no turn that passed its test"))
    : id === "now" ? step(h.effect("now"), h.noNow)
    : id === "wn" ? step(h.effect("wn"), ctx.kind === "point" ? "only saved pins and stations have a terrain table" : "no terrain table here yet")
    : id === "height" ? step(h.effect("height"), `this spot is below ${BLEND[0]} m`)
    : step(h.effect(id), "no fit for this model yet");
  return <div data-here={id}>Here: {line}</div>;
}

export function CorrectionsModal({ s, set, calib, fit: mapFit, modelLabel: mapLabel, here = null, onClose }: {
  s: Settings; set: SetSettings; calib: CalibFile | null; fit: FitUse | null; modelLabel: string; here?: HereCtx | null; onClose: () => void;
}) {
  // with a spot open: one model's numbers there, first the one its card shows
  const models = here ? hereModels(here) : [];
  const [picked, setPicked] = useState<string | null>(null);
  const model = models.find((m) => m.key === picked) ?? models[0] ?? null;
  const h = here && model ? hereOf(here, model.key, choiceOf(s.level, s.wn)) : null;
  const fit = h ? here!.fits?.[model!.key] ?? null : mapFit, modelLabel = h ? model!.label : mapLabel;
  const sc = scoreLines(calib, h ? model!.key : s.a);
  const free = s.level === 1;
  const hasFit = !!fit && fit.source !== "default";
  const rows: Row[] = [
    { id: "fit", name: "Fitted to stations", on: s.level === 3,
      what: "Mixes in some 700 hPa wind by elevation and scales the speed, fitted to weather-station observations.",
      score: sc.fit, note: hasFit ? undefined : `${modelLabel}: ${renderUnits(fit?.how ?? "no fit yet")}.` },
    { id: "turn", name: "Direction turn", on: s.level === 3, partOf: "Fitted to stations", scope: "pins and stations only",
      what: "Turns the wind toward the line of a pin's valley, or by a station's own fit. The speed stays the same.",
      score: h && (fit?.station || here!.kind === "station") ? (fit?.turnZ && fit.turnAbout ? `${fit.turnAbout[0]!.toUpperCase()}${fit.turnAbout.slice(1)}.` : undefined) : sc.turn },
    { id: "now", name: "Latest reading", on: s.level === 3, partOf: "Fitted to stations", scope: "stations only",
      what: "Nudges the next hours by how far the station's newest reading is from the fitted wind, fading out by about 9 hours." },
    { id: "wn", name: "WindNinja terrain", on: s.wn, scope: "pins and stations only",
      what: "Reshapes the 10 m wind with the real terrain around a spot: speed-up over crests, shelter in hollows. Replaces the height blend.", score: sc.wn,
      note: s.level === 3 ? WN_IDLE : undefined },
    { id: "gap", name: "Gap flow", on: s.gap, scope: "pins and stations in valleys only",
      what: "A separate dashed estimate for valleys, basins and passes that channel wind along them.", score: sc.gap },
    { id: "height", name: "Height blend", on: s.level === 2,
      what: "Mixes 700 hPa wind into the 10 m wind by elevation, with a fixed guess instead of a fit.", score: sc.blend },
    { id: "free", name: "700 hPa instead", on: free,
      what: "Shows the free wind about 3,000 m up, uncorrected.", score: "An upper bound: it ran about 30 km/h high at the stations." },
    { id: "gust", name: "Gusts", on: !free, partOf: "the wind",
      what: "The model's gust gets the same speed factor as its wind, but none of the 700 hPa wind mixed in, and is never shown below the wind." },
  ];
  /** Whether a part without a switch did something: here, with a spot open. */
  const partOn = (r: Row) => r.on && (!h || (r.id === "gust" ? !!h.gust : h.effect(r.id as "turn" | "now")?.off === null));
  const change = (r: Row) => (v: boolean) => set(r.id === "gap" ? { gap: v } : toggle(r.id as CorrId | "free", v, s.level));
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const box = ref.current;
    const items = () => [...(box?.querySelectorAll<HTMLElement>("input,select,button,a[href]") ?? [])].filter((e) => !(e as HTMLInputElement).disabled);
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
        {h && (
          <div id="corrHere" style={{ margin: "0 0 10px", padding: "8px 10px", border: "1px solid var(--line)", borderRadius: 8, fontSize: 13 }}>
            <div><b>{here!.name}</b> · {fmtTime(here!.t)}</div>
            <label>Model{" "}
              <select aria-label="Model shown here" value={model!.key} onChange={(e) => setPicked(e.target.value)}>
                {models.map((m) => <option key={m.key} value={m.key}>{m.label}{m.key === here!.middle ? " (on the card)" : ""}</option>)}
              </select>
            </label>
            <div>{free ? "Its 10 m wind" : "Its own wind"} {wind(h.model)} → shown {wind(h.shown)} {unitLabel()}</div>
            {h.card && <div style={{ color: "var(--text-2)" }}>This hour is between this model’s steps, where the {model!.key === here!.middle ? "card" : "table of models"} reads {wind(h.card)}.</div>}
          </div>
        )}
        {rows.map((r) => {
          const off = free && r.id !== "free" && r.id !== "gap";
          return (
            <div key={r.id} style={{ padding: "8px 0", borderTop: "1px solid var(--line)", opacity: off ? 0.5 : 1 }}>
              <label style={{ display: "flex", gap: 8, alignItems: "baseline", fontWeight: 600 }}
                title={off ? "The 700 hPa wind is shown as is: switch it off to correct the surface wind" : undefined}>
                {r.partOf ? <span aria-hidden="true" style={{ width: 13, textAlign: "center", color: "var(--text-2)" }}>{partOn(r) ? "✓" : "–"}</span>
                  : <input type="checkbox" checked={r.on} disabled={off} onChange={(e) => change(r)(e.target.checked)} />}
                <span>{r.name}{r.partOf && <span style={{ fontWeight: 400, color: "var(--text-2)" }}> · comes with {r.partOf}</span>}{r.scope && <span style={{ fontWeight: 400, color: "var(--text-2)" }}> · {r.scope}</span>}</span>
              </label>
              <div style={{ margin: "2px 0 0 24px", fontSize: 12.5 }}>
                {h && <HereLine id={r.id} h={h} ctx={here!} model={model!.key} gapOn={s.gap} />}
                <div style={h ? { color: "var(--text-2)" } : undefined}>{r.what}</div>
                {(r.score || r.note) && <div style={{ color: "var(--text-2)" }}>{renderUnits(r.score ?? "")}{r.note ? ` ${r.note}` : ""}</div>}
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
