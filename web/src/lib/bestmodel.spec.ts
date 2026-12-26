import { describe, expect, it } from "vitest";
import { AUTO, modelAt } from "./bestmodel";
import type { Manifest } from "./types";

const HOUR = 3600e3, t0 = Date.UTC(2026, 11, 26);
/** A model with 3-hourly data for so many hours. */
const model = (hours: number, snow = 0) => {
  const times = Array.from({ length: hours / 3 + 1 }, (_, i) => t0 + i * 3 * HOUR);
  const keys = times.map((t) => new Date(t).toISOString().slice(0, 13).replace(/\D/g, ""));
  return { label: "", times, keys, hours: Object.fromEntries(keys.map((k) => [k, ["2026122600", 0]])), snow };
};
const m = { models: { ecmwf: model(360, 1), rrfs: model(72, 1), hrdps: model(48, 1), aifs: model(264) } } as unknown as Manifest;
const at = (wanted: string, h: number, opts = {}) => modelAt(m, wanted, t0 + h * HOUR, opts);

describe("modelAt", () => {
  it("on Best available goes to the next most accurate model as each one ends", () => {
    expect([10, 49, 100, 300].map((h) => at(AUTO, h))).toEqual(["hrdps", "aifs", "aifs", "ecmwf"]);
  });
  it("keeps a picked model while it has data, stands in for it after, and returns to it", () => {
    expect([10, 100, 10].map((h) => at("rrfs", h))).toEqual(["rrfs", "aifs", "rrfs"]);
  });
  it("in the snow view takes only a model with snow transport", () => {
    expect(at(AUTO, 100, { snow: true })).toBe("ecmwf");
    expect(at(AUTO, 50, { snow: true })).toBe("ecmwf"); // just past HRDPS's end, though its last snow hour is near
  });
  it("never resolves to the model it is compared with", () => {
    expect(at(AUTO, 10, { except: "hrdps" })).toBe("aifs");
    expect(at("rrfs", 100, { except: "aifs" })).toBe("ecmwf");
  });
  it("keeps the picked model when nothing reaches the time", () => {
    expect(at("rrfs", 999)).toBe("rrfs");
    expect(at("gone", 999)).toBe("hrdps");
  });
});
