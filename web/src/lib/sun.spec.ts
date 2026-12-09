import { describe, expect, it } from "vitest";
import { nights, sunAltitude } from "./sun";

// Banff, 2026-12-21: solar noon ~12:41 MST (115.6° W, equation of time +2 min), day 7 h 52 min: sunset ~16:37, sunrise ~08:45.
const BANFF = [51.18, -115.57] as const;
const at = (iso: string) => Date.parse(iso);

describe("day and night", () => {
  it("has the sun high at local noon in June and below the horizon at midnight", () => {
    expect(sunAltitude(at("2026-06-21T19:30:00Z"), ...BANFF)).toBeGreaterThan(60);
    expect(sunAltitude(at("2026-12-21T07:00:00Z"), ...BANFF)).toBeLessThan(-40);
  });

  it("finds sunset and sunrise to within a few minutes", () => {
    const n = nights(at("2026-12-21T19:00:00Z"), at("2026-12-22T22:00:00Z"), ...BANFF);
    expect(n).toHaveLength(1);
    const [set, rise] = n[0];
    expect(Math.abs(set - at("2026-12-21T23:37:00Z"))).toBeLessThan(8 * 60e3);
    expect(Math.abs(rise - at("2026-12-22T15:45:00Z"))).toBeLessThan(8 * 60e3);
  });

  it("clips a night at the ends of the range", () => {
    const n = nights(at("2026-12-21T06:00:00Z"), at("2026-12-21T10:00:00Z"), ...BANFF);
    expect(n).toEqual([[at("2026-12-21T06:00:00Z"), at("2026-12-21T10:00:00Z")]]);
  });
});
