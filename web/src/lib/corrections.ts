// The point chart's "corrections" view: one model's wind at every level and correction, side by
// side with the station's observations and the gap-flow estimate, so the reader can judge which
// fits this spot. (Against stations: 10 m is closest in sheltered spots, and on exposed ridgetops
// the truth falls between 10 m × WindNinja and the blend.)

import { BLEND } from "./pipeline";
import { blendWeight } from "./data";
import type { ChartSeries, VariantKey } from "./types";

export const VARIANTS: { key: VariantKey; label: (elev: number) => string; color: string }[] = [
  { key: "10m", label: () => "10 m", color: "#6aabf1" },
  { key: "wn", label: () => "10 m × WindNinja", color: "#00c49a" },
  { key: "blend", label: (e) => `Blend (${Math.round(blendWeight(2, e, BLEND) * 100)}% 700 hPa here)`, color: "#e6a118" },
  { key: "700", label: () => "700 hPa (~3,000 m)", color: "#e24d8b" },
  { key: "fit", label: () => "Fitted to stations", color: "#9887ef" },
];

/** Lines for the corrections view of `model`: observations first, then each level, then gap flow. */
export function correctionSeries(series: ChartSeries[], model: string, elev: number, gap: ChartSeries | null): ChartSeries[] | null {
  const m = series.find((s) => s.key === model);
  if (!m?.variants) return null;
  const out: ChartSeries[] = series.filter((s) => s.key === "obs");
  const w = blendWeight(2, elev, BLEND);
  for (const v of VARIANTS) {
    const d = m.variants[v.key];
    if (!d || (v.key === "blend" && (w <= 0.01 || w >= 0.99))) continue; // the same line as 10 m or 700 hPa
    out.push({ key: `v-${v.key}`, label: v.label(elev), color: v.color, times: m.times, extra: true, ...d });
  }
  if (gap) out.push(gap);
  return out;
}

/** A model label without its resolution: "HRDPS 2.5 km" becomes "HRDPS". */
export const short = (label: string) => label.replace(/ \d.*$/, "");
