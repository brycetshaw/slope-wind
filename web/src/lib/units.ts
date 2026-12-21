// Wind speed units. Everything inside the app (beaufort(), kiteable(), the filter, the data) is km/h; this is the
// one place a speed is converted and labelled for display. The chosen unit is a setting (settings.ts); App hands it
// to setUnit() on every render, so the formatters here (and the lib code that builds display text) follow it.

export type Unit = "kmh" | "kt" | "ms";
export const UNITS: readonly Unit[] = ["kmh", "kt", "ms"];
export const UNIT_LABEL: Record<Unit, string> = { kmh: "km/h", kt: "kt", ms: "m/s" };
const PER_KMH: Record<Unit, number> = { kmh: 1, kt: 1 / 1.852, ms: 1 / 3.6 };

let current: Unit = "kmh";
export const setUnit = (u: Unit): void => { current = u; };
export const getUnit = (): Unit => current;

/** A speed in km/h as a number in the unit (unrounded). */
export const convert = (kmh: number, u: Unit = current): number => kmh * PER_KMH[u];
/** The factor from km/h to the unit, for chart axes. */
export const unitFactor = (u: Unit = current): number => PER_KMH[u];
export const unitLabel = (u: Unit = current): string => UNIT_LABEL[u];

/** The number only: km/h and kt whole, m/s to one decimal under 10. */
export function fmtSpeed(kmh: number, u: Unit = current): string {
  const v = convert(kmh, u);
  return u === "ms" && Math.abs(v) < 9.95 ? v.toFixed(1) : String(Math.round(v));
}
/** "12 kt". */
export const speedText = (kmh: number, u: Unit = current): string => `${fmtSpeed(kmh, u)} ${UNIT_LABEL[u]}`;
/** Swaps the "km/h" in a fixed piece of text (a chart title, a column head) for the chosen unit. */
export const uText = (text: string, u: Unit = current): string => text.replace(/km\/h/g, UNIT_LABEL[u]);
/** A signed difference, "+3" / "−3" (a unicode minus), rounded like speeds. */
export function fmtDelta(kmh: number, u: Unit = current): string {
  const s = fmtSpeed(Math.abs(kmh), u);
  return `${kmh < 0 ? "−" : "+"}${s}`;
}
