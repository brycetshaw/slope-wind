// What the colour legend says for the current settings.

import type { Settings } from "./settings";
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

export function legendModel(s: Pick<Settings, "compare" | "comp" | "scale" | "flatDeg" | "filter" | "a" | "b">, manifest: Manifest | null): LegendModel {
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
  if (cross) notes.push({ text: "Left/right as you face uphill." });
  if (diff) notes.push({ text: `A = ${manifest?.models[s.a]?.label ?? s.a}, B = ${manifest?.models[s.b]?.label ?? s.b}` });
  return { ramp, labels, notes };
}
