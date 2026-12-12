import { describe, expect, it } from "vitest";
import { defaultKey, num, pct, stationRows, winterLabel, type SnowFile } from "./snowscore";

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
    expect(winterLabel(file, "2025-26")).toBe("2025-26 (partial)");
    expect(winterLabel(file, "2026-27")).toBe("2026-27 (to date, no scores)");
  });
  it("formats missing numbers as a dash", () => {
    expect([pct(0.624), pct(null), num(-0.94, true), num(undefined)]).toEqual(["62%", "–", "-0.9", "–"]);
  });
});
