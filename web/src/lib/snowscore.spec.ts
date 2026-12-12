import { describe, expect, it } from "vitest";
import { defaultKey, num, pct, stationRows, winterLabel, type SnowFile } from "./snowscore";

const st = (id: string, name: string, ratio: number | null) => ({
  id, name, region: "north", elev: 1000, lat: 0, lng: 0,
  scores: { "2025-26": { hrdps: { days: 50, bias: 0, mae: 1, model_mm: 10, pillow_mm: 10, ratio } } },
});
const file = { winters: [{ id: "2025-26", to_date: false }, { id: "2026-27", to_date: true }], stations: [st("a", "Alpha", null), st("b", "Bravo", 0.8), st("c", "Charlie", 1.1)] } as unknown as SnowFile;

describe("snowscore", () => {
  it("sorts by ratio with missing values last, either way round", () => {
    expect(stationRows(file, "2025-26", "hrdps", "ratio").map((r) => r.s.id)).toEqual(["b", "c", "a"]);
    expect(stationRows(file, "2025-26", "hrdps", "ratio", -1).map((r) => r.s.id)).toEqual(["c", "b", "a"]);
  });
  it("skips stations the model has no score for", () => {
    expect(stationRows(file, "2025-26", "ecmwf", "name")).toEqual([]);
  });
  it("opens on the latest finished winter and labels the current one to date", () => {
    expect(defaultKey(file)).toBe("2025-26");
    expect(winterLabel(file, "2026-27")).toBe("2026-27 (to date)");
    expect(winterLabel(file, "all")).toBe("All 2 winters pooled");
  });
  it("formats missing numbers as a dash", () => {
    expect([pct(0.624), pct(null), num(-0.94, true), num(undefined)]).toEqual(["62%", "–", "-0.9", "–"]);
  });
});
