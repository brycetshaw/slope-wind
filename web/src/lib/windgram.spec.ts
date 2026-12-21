import { describe, expect, it } from "vitest";
import { column, freezingAt, gramModel, indexAt, parseProfile, overRed, profileUrl, speedColor } from "./windgram";

const t0 = Date.UTC(2026, 11, 10) / 1000;
// Three hours over a 1400 m valley: 875 hPa is under the ground (filled), 750 crosses 0 °C.
// ECMWF-style gaps: 800 hPa missing entirely; the last hour has no data at all.
function sample() {
  const lv = (z: number, speed: number, temp: number) => ({ z: [z, z, z, null], speed: [speed, speed, speed, null], temp: [temp, temp, temp, null] });
  const L: Record<number, ReturnType<typeof lv>> = { 875: lv(1250, 6, 4), 850: lv(1500, 8, 3), 750: lv(2500, 40, -3), 700: lv(3000, 58, -8), 500: lv(5600, 110, -30) };
  const hourly: Record<string, (number | null)[] | number[]> = { time: [0, 1, 2, 3].map((h) => t0 + h * 3600) };
  for (const l of [1000, 975, 950, 925, 900, 875, 850, 800, 750, 700, 650, 600, 550, 500]) {
    const d = L[l];
    hourly[`geopotential_height_${l}hPa`] = d ? d.z : [null, null, null, null];
    hourly[`wind_speed_${l}hPa`] = d ? d.speed : [null, null, null, null];
    hourly[`wind_direction_${l}hPa`] = d ? [250, 250, 250, null] : [null, null, null, null];
    hourly[`temperature_${l}hPa`] = d ? d.temp : [null, null, null, null];
    hourly[`relative_humidity_${l}hPa`] = d ? [60, 60, 60, null] : [null, null, null, null];
    hourly[`cloud_cover_${l}hPa`] = d ? [10, 10, 10, null] : [null, null, null, null];
  }
  hourly.cloud_cover = [5, 50, 95, 100];
  return parseProfile({ hourly: hourly as never });
}

describe("windgram", () => {
  it("asks Open-Meteo for the map's model, or HRDPS when it has no profile", () => {
    expect(profileUrl("ecmwf", 51, -115)).toContain("models=ecmwf_ifs025");
    expect(gramModel("rrfs")).toBe("hrdps");
    expect(profileUrl("rrfs", 51, -115)).toContain("models=gem_hrdps_continental");
  });

  it("keeps only the levels and hours the model has", () => {
    const g = sample();
    expect(g.levels.map((l) => l.hpa)).toEqual([875, 850, 750, 700, 500]);
    expect(g.times).toHaveLength(3);
    expect(indexAt(g, (t0 + 3600) * 1000)).toBe(1);
  });

  it("keeps total cloud cover aligned with the kept hours", () => {
    const g = sample();
    expect(g.total).toEqual([5, 50, 95]);
    expect(g.total).toHaveLength(g.times.length);
  });

  it("draws the column above the spot only, up to the top of the axis", () => {
    const cells = column(sample(), 0, 1400);
    expect(cells.map((c) => c.level.hpa)).toEqual([850, 750, 700, 500]);
    expect(cells[0].lo).toBe(1400);
    expect(cells[cells.length - 1].hi).toBe(5000);
    // a ridge-top spot starts higher
    const ridge = column(sample(), 0, 2700);
    expect(ridge.map((c) => c.level.hpa)).toEqual([700, 500]);
    expect(ridge[0].lo).toBe(2700);
  });

  it("finds the freezing level above the spot", () => {
    const g = sample();
    expect(freezingAt(g, 0, 1400) as number).toBeCloseTo(1500 + (3 / 6) * 1000, 6);
    expect(freezingAt(g, 0, 2700)).toBe("below");
  });

  it("colours the kite range differently from lighter and stronger wind", () => {
    const band: [number, number] = [15, 35];
    const [calm, kite, strong] = [5, 25, 50].map((v) => speedColor(v, band));
    expect(new Set([calm, kite, strong]).size).toBe(3);
    expect(speedColor(15, band)).toBe(speedColor(15.0, band));
  });
});

it("switches from orange to red 25 km/h above the band top, for tops of 35 and 70", () => {
  const red = (c: string) => Number(c.match(/\d+/g)![0]);
  for (const hi of [35, 70]) {
    const band: [number, number] = [15, hi];
    expect(overRed(hi)).toBe(hi + 25);
    const [top, justBelow, atRed] = [hi + 1, overRed(hi) - 0.01, overRed(hi)].map((v) => speedColor(v, band));
    expect(justBelow).not.toBe(atRed);
    // orange (r ~226-239, g > 80) before the switch, deep red (r <= 204, g < 50) at it
    expect(top).toMatch(/^rgb\(2[23]\d,/);
    expect(red(atRed)).toBeLessThanOrEqual(204);
  }
});
