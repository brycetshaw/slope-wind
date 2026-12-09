// Valley channelling and gap flow at pins and stations (v2.x). The ingest (gap.py) finds each spot's
// valley axis, whether it sits in a basin (and where the basin's head is), and the flat, smooth fetch
// around it; then, per model and hour, the pressure difference along the axis and a gap-flow
// estimate k·√(2Δp/ρ). Models can't resolve these valleys, but they do get the pressure field, which
// drives the flow. Since 0.22 the pressure is the model's surface pressure reduced to the valley
// floor (or sea-level pressure, whichever verified better), and k is fitted per model on the
// channelled stations; only models whose estimate beat their plain 10 m wind out of sample ("ready")
// are shown.

import { compass } from "./data";
import type { ChartSeries } from "./types";

const HOUR = 3600e3;

export interface GapSite {
  name?: string;
  axis: number;
  kind: "valley" | "basin" | "pass" | "bowl" | "open";
  chan: "channelled" | "partly" | "open";
  outlet: number | null;
  head: number | null;
  walls: number[];
  /** Wind factor for a flow from each of 16 directions over the flat, smooth fetch (1 = none). */
  smooth16: number[];
  fetch16: number[];
}

export interface GapModel {
  /** Unix seconds. */
  t: number[];
  dp: number[];
  frm: number[];
  est: number[];
  along: number[];
  fr: (number | null)[];
  /** Fitted for this model (0.22); estimates of models that aren't ready are not shown. */
  k?: number;
  method?: "floor" | "mslp";
  ready?: boolean;
}

export interface GapFile {
  site: GapSite;
  params: { k: number };
  models: Record<string, GapModel>;
}

export interface GapNow {
  dp: number;
  frm: number;
  /** Estimate including the smooth-surface factor, km/h. */
  est: number;
  smooth: number;
  along: number;
  fr: number | null;
}

/** Whether a model's gap estimate passed verification (only those are shown). */
export const gapReady = (file: GapFile | null, model: string): boolean => !!file?.models[model]?.ready;

/** The models with a verified gap estimate at this spot. */
export const gapModels = (file: GapFile | null): string[] => Object.keys(file?.models ?? {}).filter((m) => gapReady(file, m));

/** The 16-direction value for a flow from `from` degrees, linear between directions. */
export function at16(v: readonly number[], from: number): number {
  if (v.length !== 16) return 1;
  const f = (((from % 360) + 360) % 360) / 22.5, i = Math.floor(f) % 16, w = f - Math.floor(f);
  return v[i] * (1 - w) + v[(i + 1) % 16] * w;
}

/** Gap flow for a model nearest to time t (ms), within 3 h. */
export function gapAt(file: GapFile | null, model: string, t: number): GapNow | null {
  const m = file?.models[model];
  if (!m?.t.length || !m.ready) return null;
  let best = -1, bd = Infinity;
  m.t.forEach((s, i) => { const d = Math.abs(s * 1000 - t); if (d < bd) { bd = d; best = i; } });
  if (best < 0 || bd > 3 * HOUR) return null;
  const smooth = at16(file!.site.smooth16, m.frm[best]);
  return { dp: m.dp[best], frm: m.frm[best], est: m.est[best] * smooth, smooth, along: m.along[best], fr: m.fr[best] };
}

/** Whether the indicator means something here: a walled valley or basin. */
export const gapRelevant = (site: GapSite): boolean => site.kind === "valley" || site.kind === "basin" || site.kind === "pass" || site.chan !== "open";

const angle = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/** What kind of place this is, for labels: "valley", "basin" or "pass". */
export const gapPlace = (s: GapSite): string => (s.kind === "basin" || s.kind === "pass" ? s.kind : "valley");

/** The point view's gap-flow row: what the estimate is made of, and warnings. */
export function gapText(file: GapFile, g: GapNow, model: string, modelLabel: string, shown: number | null): { detail: string; flags: string[] } {
  const s = file.site;
  const axis = `${compass(s.axis % 180 + 180)}–${compass(s.axis % 180)}`;
  const where = s.kind === "basin" || s.kind === "pass" ? `this ${s.kind} (${axis})` : `the ${axis} valley`;
  const detail = `${g.dp.toFixed(1)} hPa along ${where}`
    + (g.smooth >= 1.05 ? `, ×${g.smooth.toFixed(2)} for the smooth flat upwind` : "")
    + `; ${modelLabel}: k = ${(file.models[model]?.k ?? 0).toFixed(2)}, ${file.models[model]?.method === "mslp" ? "sea-level pressure" : "pressure at the valley floor"}`;
  const out: string[] = [];
  if (shown != null && g.est >= 15 && g.est >= 1.5 * shown) out.push(`well above the wind above (${Math.round(shown)}): channelled wind likely`);
  if (s.kind === "pass" && g.est >= 10) out.push("flowing through the pass: fastest at the col and just past it");
  if (s.kind === "basin" && s.outlet != null && s.head != null && angle(g.frm, s.outlet) <= 45 && g.est >= 10)
    out.push(`flowing in from the outlet toward the basin head (${compass(s.head)}): expect it to speed up toward and up the headwall`);
  if (g.fr != null && g.fr >= 0.6 && g.fr <= 1.6 && g.along >= 30)
    out.push(`stable layer with strong flow along the valley (Froude ${g.fr.toFixed(1)}): downslope-windstorm conditions`);
  return { detail, flags: out };
}

/** The selected model's gap-flow estimate as an extra (non-model) line for the total-wind chart. */
export function gapSeries(file: GapFile, model: string, label: string, color: string): ChartSeries | null {
  const m = file.models[model];
  if (!m?.t.length || !m.ready) return null;
  return {
    key: "gap", label: `Gap-flow estimate (${label})`, color, extra: true, dash: true,
    times: m.t.map((s) => s * 1000),
    speed: m.est.map((e, i) => e * at16(file.site.smooth16, m.frm[i])),
    from: m.frm,
  };
}

/** The gap file's name for a pin or station ("pin:abc" -> "pin_abc"). */
export const gapFileKey = (key: string): string => key.replace(":", "_").replace(/[^A-Za-z0-9_.-]/g, "-");

export async function loadGap(key: string): Promise<GapFile | null> {
  const r = await fetch(`/data/gap/site/${gapFileKey(key)}.json`, { cache: "no-cache" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`gap: HTTP ${r.status}`);
  return r.json();
}
