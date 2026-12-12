import { describe, expect, it } from "vitest";
import { defaultKey, isEmpty, num, pct, ratioText, stallText, stationRows, winterLabel, type SnowFile } from "./snowscore";

const st = (id: string, name: string, ratio: number | null) => ({
  id, name, region: "north", elev: 1000, lat: 0, lng: 0,
  scores: { "2025-26": { hrdps: { days: 50, bias: 0, mae: 1, model_mm: 10, pillow_mm: 10, ratio } } },
});
const win = (id: string, o: object) => ({ id, to_date: false, partial: false, reason: null, scored_days: 10, ...o });
const file = { winters: [win("2025-26", { partial: true }), win("2026-27", { to_date: true, reason: "no model has 80% of the 20 days expected so far", scored_days: 0 })], stations: [st("a", "Alpha", null), st("b", "Bravo", 0.8), st("c", "Charlie", 1.1)] } as unknown as SnowFile;

describe("snowscore", () => {
  it("sorts by ratio with missing values last, either way round", () => {
    expect(stationRows(file, "2025-26", "hrdps", "ratio").map((r) => r.s.id)).toEqual(["b", "c", "a"]);
    expect(stationRows(file, "2025-26", "hrdps", "ratio", -1).map((r) => r.s.id)).toEqual(["c", "b", "a"]);
  });
  it("skips stations the model has no score for", () => {
    expect(stationRows(file, "2025-26", "ecmwf", "name")).toEqual([]);
  });
  it("opens on the newest winter that has scores, and labels partial, to-date and empty winters", () => {
    expect(defaultKey(file)).toBe("2025-26");
    const big = { winters: [win("2025-26", { scored_days: 40000 }), win("2026-27", { scored_days: 300 })] } as unknown as SnowFile;
    expect(defaultKey(big)).toBe("2025-26");                                                       // the new winter is just beginning
    expect(defaultKey({ winters: [win("2025-26", { scored_days: 40000 }), win("2026-27", { scored_days: 2000 })] } as unknown as SnowFile)).toBe("2026-27");
    expect(winterLabel(file, "2025-26")).toBe("2025-26 (partial)");
    expect(winterLabel(file, "2026-27")).toBe("2026-27 (to date, no scores)");
  });
  it("formats missing numbers as a dash", () => {
    expect([pct(0.624), pct(null), num(-0.94, true), num(undefined)]).toEqual(["62%", "–", "-0.9", "–"]);
  });
  it("never words a season ratio from fewer than 10 pillows as a number, even if an older file carries one", () => {
    expect(ratioText({ n: 1, median: null, q1: null, q3: null })).toBe("too few pillows yet (1)");
    expect(ratioText({ n: 1, median: 1.07, q1: 0.5, q3: 1.2 })).toBe("too few pillows yet (1)");
    expect(ratioText({ n: 12, median: 0.9, q1: 0.7, q3: 1.1 })).toBe("0.90 (0.70–1.10, 12 pillows)");
    expect(ratioText({ n: 0 })).toBe("–");
  });
  it("says what has stalled and since when, and spots a file with no winters", () => {
    const f = { winters: [], freshness: { stalled: [{ what: "pillows", label: "pillow readings", since: "2026-12-01" }, { what: "hrdps", label: "HRDPS forecasts", since: "2026-12-01" }] } } as unknown as SnowFile;
    expect(stallText(f)).toBe("No new data since 2026-12-01: pillow readings, HRDPS forecasts");
    expect(stallText({ winters: [], freshness: { stalled: [] } } as unknown as SnowFile)).toBeNull();
    expect(isEmpty(f)).toBe(true);
  });
});
