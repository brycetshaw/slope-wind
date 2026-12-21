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
// Text that is cached or memoised (fit descriptions, why a reading was refused) must not carry a unit: it holds the
// raw km/h in a marker instead, and renderUnits() turns the markers into the chosen unit where the text is shown.
/** A speed with its label, "12 kt". */
export const tokSpeed = (kmh: number): string => `⟦v${kmh}⟧`;
/** A speed's number only, rounded like speeds. */
export const tokNum = (kmh: number): string => `⟦n${kmh}⟧`;
/** A speed with one decimal (error scores). */
export const tokDec = (kmh: number): string => `⟦d${kmh}⟧`;
/** The unit label. */
export const TOK_UNIT = "⟦u⟧";
export function renderUnits(text: string, u: Unit = current): string {
  return text.replace(/⟦([vnd])(-?[\d.e+-]+)⟧/g, (_, k: string, n: string) =>
    k === "v" ? speedText(+n, u) : k === "n" ? fmtSpeed(+n, u) : convert(+n, u).toFixed(1)).replace(/⟦u⟧/g, UNIT_LABEL[u]);
}

/** A speed field's text for the chosen unit (two decimals at most, no trailing zeros), from the stored km/h. */
export const toInput = (kmh: number, u: Unit = current): string => String(+convert(kmh, u).toFixed(2));
/** The km/h to store for a number typed in the chosen unit (two decimals, so the box shows what was typed). */
export const fromInput = (v: number, u: Unit = current): number => +(v / PER_KMH[u]).toFixed(2);
