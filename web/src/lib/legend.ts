// What the colour legend says for the current settings.

import type { Settings } from "./settings";
import { SNOW_FULL, SNOW_MIN_SLOPE } from "./snow";
import type { Manifest } from "./types";

export interface LegendNote {
  text: string;
  swatch?: string;
  opacity?: number;
  /** A gradient swatch, drawn wider. */
  wide?: boolean;
}

export interface LegendModel {
  /** CSS background of the colour ramp. */
  ramp: string;
  /** Left, middle and right labels under the ramp. */
  labels: [string, string, string];
  notes: LegendNote[];
}

export function legendModel(s: Pick<Settings, "compare" | "comp" | "scale" | "flatDeg" | "filter" | "stripes" | "a" | "b">, manifest: Manifest | null): LegendModel {
  if (s.comp === 2) {
    return {
      ramp: "linear-gradient(90deg, #cccccc, #9e1a85)",
      labels: ["none", "loading", `strong (${SNOW_FULL}+)`],
      notes: [
        { text: "cross-loading", swatch: "#ed9919" },
        { text: "scouring (windward)", swatch: "#739ecc" },
        { text: "reverse loading", swatch: "repeating-linear-gradient(135deg, #ffdb1a 0 3px, #9e1a85 3px 6px)", wide: true },
        { text: `slopes under ${SNOW_MIN_SLOPE}° grey; 1 = one hour of 50 km/h wind over loose snow` },
      ],
    };
  }
  const diff = s.compare === "diff";
  const cross = s.comp === 1;
  const k = diff ? s.scale / 2 : s.scale;
  const ramp = diff
    ? "linear-gradient(90deg, #0d8c4d, #cccccc 50%, #7338c7)"
    : cross
      ? "linear-gradient(90deg, #00948c, #cccccc 50%, #ed7814)"
      : "linear-gradient(90deg, #1a63cc, #cccccc 50%, #db2b26)";
  const what = cross ? "cross-slope" : "uphill";
  const labels: [string, string, string] = diff
    ? [`B more ${what} −${k}`, "same", `+${k} A more ${what}`]
    : cross
      ? [`${k} from right`, "0", `${k} from left km/h`]
      : [`−${k} downhill`, "0", `+${k} uphill km/h`];
  const notes: LegendNote[] = [];
  if (!diff) notes.push({ text: `flat ground (< ${s.flatDeg}°): total wind`, swatch: "linear-gradient(90deg, #ccc, #fac200)", wide: true });
  if (s.filter && !diff) notes.push({ text: "outside kite filter", swatch: "#eee", opacity: 0.5 });
  if (s.filter && s.stripes && !diff) {
    notes.push({ text: "stripes: wind direction, point and dark end downwind", swatch: "linear-gradient(90deg, #11111100, #111) center / 18px 2px no-repeat #fac200", wide: true });
  }
  if (cross) notes.push({ text: "Left/right as you face uphill." });
  if (diff) notes.push({ text: `A = ${manifest?.models[s.a]?.label ?? s.a}, B = ${manifest?.models[s.b]?.label ?? s.b}` });
  return { ramp, labels, notes };
}
