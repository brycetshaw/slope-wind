import { describe, expect, it } from "vitest";
import { wnAdjust, wnLookup, wnTableFor, type WnFile, type WnTable } from "./windninja";

const table: WnTable = { 0: [1, 0], 90: [2, 10], 180: [1, 0], 270: [3, -10] };

describe("wnLookup", () => {
  it("interpolates between directions, across north too", () => {
    expect(wnLookup(table, 45)).toEqual([1.5, 5]);
    expect(wnLookup(table, 315)).toEqual([2, -5]);
    expect(wnLookup(table, -45)).toEqual([2, -5]);
  });
});

describe("wnAdjust", () => {
  it("speeds up and veers a west wind", () => {
    // from the west (270): ratio 3, turn -10 -> from 260, three times as fast
    const r = wnAdjust(10, 0, table);
    expect(Math.hypot(r.u, r.v)).toBeCloseTo(30);
    expect(((Math.atan2(-r.u, -r.v) * 180) / Math.PI + 360) % 360).toBeCloseTo(260);
  });
  it("leaves calm alone", () => {
    expect(wnAdjust(0, 0, table)).toEqual({ u: 0, v: 0, ratio: 1 });
  });
});

describe("wnTableFor", () => {
  it("finds a pin's or a station's table, only once it is complete", () => {
    const full = Object.fromEntries([...Array(16)].map((_, i) => [String(i * 22.5), [1, 0]])) as WnTable;
    const file: WnFile = { updated: "", sites: { "pin:a": { lat: 0, lon: 0, dem_elev: 0, table: full }, "st:9": { lat: 0, lon: 0, dem_elev: 0, table } } };
    expect(wnTableFor(file, "a", null, "hrdps")).toBe(full);
    expect(wnTableFor(file, null, "9", "hrdps")).toBeNull();
    expect(wnTableFor(file, "zz", null, "hrdps")).toBeNull();
  });
  it("measures a model's speed-up against its own grid cell, not the whole domain", () => {
    const full = Object.fromEntries([...Array(16)].map((_, i) => [String(i * 22.5), [1.5, 10]])) as WnTable;
    const box = Object.fromEntries([...Array(16)].map((_, i) => [String(i * 22.5), 1.2]));
    const file: WnFile = { updated: "", model_box: { hrdps: "2500", ecmwf: "domain" },
      sites: { "pin:a": { lat: 0, lon: 0, dem_elev: 0, table: full, box: { "2500": box } } } };
    expect(wnTableFor(file, "a", null, "hrdps")!["0"]).toEqual([1.25, 10]);
    expect(wnTableFor(file, "a", null, "ecmwf")!["0"]).toEqual([1.5, 10]); // no domain box stored: unchanged
  });
});
