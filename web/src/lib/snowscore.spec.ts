import { describe, expect, it } from "vitest";
import { num, pct, stationRows, type SnowFile } from "./snowscore";

const st = (id: string, name: string, ratio: number | null) => ({
  id, name, region: "north", elev: 1000, lat: 0, lng: 0,
  models: { hrdps: { days: 50, bias: 0, mae: 1, model_mm: 10, pillow_mm: 10, ratio } },
});
const file = { stations: [st("a", "Alpha", null), st("b", "Bravo", 0.8), st("c", "Charlie", 1.1)] } as unknown as SnowFile;

describe("snowscore", () => {
  it("sorts by ratio with missing values last, either way round", () => {
    expect(stationRows(file, "hrdps", "ratio").map((r) => r.s.id)).toEqual(["b", "c", "a"]);
    expect(stationRows(file, "hrdps", "ratio", -1).map((r) => r.s.id)).toEqual(["c", "b", "a"]);
  });
  it("skips stations the model has no score for", () => {
    expect(stationRows(file, "ecmwf", "name")).toEqual([]);
  });
  it("formats missing numbers as a dash", () => {
    expect([pct(0.624), pct(null), num(-0.94, true), num(undefined)]).toEqual(["62%", "–", "-0.9", "–"]);
  });
});
