import { describe, expect, it } from "vitest";
import { cloudModels, cloudSentence, dayRows, directionSentence, gustSentence, levelsSentence, windSentence } from "./dayview";
import type { ChartSeries } from "./types";

const HOUR = 3600e3;
const BANFF = { lat: 51.18, lng: -115.57 };
const DAY = Date.parse("2026-06-20T00:00:00-06:00");

/** u, v (m/s) of a wind from `from` at `kmh`. */
const uv = (from: number, kmh: number) => [-Math.sin((from * Math.PI) / 180) * (kmh / 3.6), -Math.cos((from * Math.PI) / 180) * (kmh / 3.6)];

/** One model over the day: wind, direction, gust, 700 mb direction and cloud as functions of the local hour. */
function model(o: { wind: (h: number) => number; from?: (h: number) => number; gust?: (h: number) => number; aloft?: (h: number) => number; low?: (h: number) => number; step?: number }): ChartSeries {
  const step = o.step ?? 1;
  const hs = Array.from({ length: Math.floor(24 / step) + 1 }, (_, i) => i * step);
  const times = hs.map((h) => DAY + h * HOUR);
  const from = o.from ?? (() => 270);
  return {
    key: "hrdps", label: "HRDPS", color: "", times,
    speed: hs.map(o.wind), from: hs.map(from), gust: o.gust ? hs.map(o.gust) : undefined,
    uv: hs.map((h) => [...uv(from(h), o.wind(h)), ...uv((o.aloft ?? from)(h), 40)]),
    ctimes: times, cloud: hs.map((h) => o.low?.(h) ?? 0), clow: hs.map((h) => o.low?.(h) ?? 0), cmid: hs.map(() => 0), chigh: hs.map(() => 0),
  };
}
const rows = (s: ChartSeries) => dayRows([s], BANFF, DAY);
const hump = (h: number) => (h >= 13 && h <= 16 ? 28 : h >= 10 && h < 13 ? 8 + (h - 9) * 5 : h > 16 && h <= 18 ? 18 : 8);

describe("daily view sentences", () => {
  it("says when the wind builds, is strongest and drops", () => {
    const r = rows(model({ wind: hump, gust: (h) => hump(h) + (h >= 13 && h <= 16 ? 16 : 4) }));
    expect(windSentence(r)).toBe("Builds from 10 am, strongest 1 to 4 pm (28 km/h, gusts 44), dropping after 5 pm.");
    expect(gustSentence(r)).toBe("Gusty 1 to 4 pm, gusts to 44 km/h.");
  });

  it("says little change when that is so, and names no hour for a 6-hourly model", () => {
    expect(windSentence(rows(model({ wind: (h) => 12 + (h % 3) })))).toBe("Little change through the day: 12 to 14 km/h.");
    const coarse = windSentence(rows(model({ wind: (h) => (h === 12 ? 30 : 8), step: 6 })));
    expect(coarse).not.toMatch(/\d (am|pm)/);
    expect(coarse).toContain("midday");
  });

  it("names a gust of 45 or more that only one model sees, on a light day too", () => {
    const calm = model({ wind: () => 8, gust: () => 14 });
    const wild = { ...model({ wind: () => 8, gust: (h) => (h === 15 ? 48 : 14) }), key: "ecmwf" };
    const r = dayRows([calm, { ...calm, key: "rdps" }, wild], BANFF, DAY);
    expect(gustSentence(r)).toBe("Not especially gusty: gusts to 14 km/h. The gustiest model reaches 48 km/h at 3 pm.");
  });

  it("says when the direction turns and whether the levels agree", () => {
    const r = rows(model({ wind: () => 20, from: (h) => (h < 14 ? 180 : 270), aloft: () => 270 }));
    expect(directionSentence(r)).toBe("Turns from S to W by 2 pm.");
    expect(levelsSentence(r)).toContain("part of the day");
    expect(levelsSentence(rows(model({ wind: () => 20, from: () => 90, aloft: () => 270 })))).toBe("The levels differ: E at 10 m, W at 700 mb.");
  });

  it("describes the cloud, and does not read missing cloud as clear", () => {
    const s = model({ wind: () => 20, low: (h) => Math.min(100, h * 5) });
    const r = rows(s);
    expect(cloudSentence(r, "mixed", cloudModels([s], r))).toBe("Mixed sun and cloud, increasing. Mostly low cloud.");
    const none = r.map((x) => ({ ...x, cloud: { total: null, low: null, mid: null, high: null } }));
    expect(cloudSentence(none, "unknown", cloudModels([], none))).toBe("No cloud forecast for this day.");
  });

  it("names the one model with layers when it sees a different sky", () => {
    const clear = { ...model({ wind: () => 20, low: () => 0 }), key: "gdps", clow: undefined, cmid: undefined, chigh: undefined };
    const thick = { ...model({ wind: () => 20, low: () => 100 }), key: "rrfs" };
    const r = dayRows([clear, { ...clear, key: "rdps" }, thick], BANFF, DAY);
    expect(cloudSentence(r, "sunny", cloudModels([clear, clear, thick], r))).toBe("Sunny, steady. Models disagree: 0 to 100 % cloud. rrfs, with layers, has mostly low cloud.");
  });
});
