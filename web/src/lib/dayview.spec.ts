import { describe, expect, it } from "vitest";
import { aloftSentence, cloudModels, cloudSentence, dayRows, directionSentence, gustSentence, judgedRows, levelsSentence, windSentence } from "./dayview";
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
    expect(gustSentence(r)).toBe("Gusts to 14 km/h in the middle model. The gustiest model reaches 48 km/h at 3 pm.");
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
    expect(cloudSentence(r, "sunny", cloudModels([clear, clear, thick], r))).toBe("Uncertain: most models sunny, rrfs overcast. The day’s rating goes by the middle model: sunny. rrfs, the only one with layers, has mostly low cloud.");
  });
});

describe("daily view never says more than it knows", () => {
  const aloft = (s: ReturnType<typeof model>) => aloftSentence(rows(s));

  it("says reaching, partly in gusts or not reaching by the verdict's words", () => {
    expect(aloft(model({ wind: () => 30, gust: () => 40 }))).toContain("Strong aloft and reaching the ground");
    expect(aloft(model({ wind: () => 8, gust: () => 34 }))).toContain("partly reaching the ground in gusts (to 34 km/h)");
    expect(aloft(model({ wind: () => 8, gust: () => 75 }))).toContain("partly reaching the ground in gusts (to 75 km/h)");
    expect(aloft(model({ wind: () => 8, gust: () => 19 }))).toContain("not reaching the ground");
  });

  it("names both ends of a gap", () => {
    const s = model({ wind: () => 10, gust: (h) => (h >= 12 && h <= 14 ? 30 : NaN) });
    const some = { ...s, gust: s.gust!.map((g) => (Number.isNaN(g) ? null : g)) };
    expect(gustSentence(rows(some))).toContain("No gust forecast before noon or after 2 pm.");
  });

  it("is never not gusty with a gust too big for a great day", () => {
    expect(gustSentence(rows(model({ wind: () => 14, gust: () => 19 })))).toBe("Not especially gusty: gusts to 19 km/h.");
    expect(gustSentence(rows(model({ wind: () => 40, gust: () => 46 })))).toBe("Gusts to 46 km/h.");
  });

  it("says which hours have no gusts", () => {
    const s = model({ wind: () => 10, gust: (h) => (h < 8 ? 30 : NaN) });
    const some = { ...s, gust: s.gust!.map((g) => (Number.isNaN(g) ? null : g)) };
    expect(gustSentence(rows(some))).toBe("Gusty most of the time: gusts to 30 km/h. No gust forecast after 7 am.");
  });

  it("does not say all day for hours that were near calm", () => {
    expect(directionSentence(rows(model({ wind: (h) => (h < 14 ? 3 : 20), from: () => 315 })))).toBe("From the NW when there is wind.");
  });

  it("speaks on today for the hours left", () => {
    const r = judgedRows(rows(model({ wind: (h) => (h < 12 ? 40 : 14) })), DAY + 13 * HOUR);
    expect(windSentence(r)).toBe("Little change through the rest of the day: 14 km/h.");
  });
});

/** Wilcox Pass, Sat 26 Dec 2026, as the point view had it on the 25th: 10 am to 7 pm in Alberta, corrected 10 m, raw 700 mb. */
describe("Wilcox Pass, 26 Dec", () => {
  const ten = Date.parse("2026-12-26T10:00:00-06:00");
  const times = Array.from({ length: 10 }, (_, i) => ten + i * HOUR);
  const real = (key: string, speed: number[], from: number[], gust: number[] | null, uv700: number[][], cloud: number[], layers?: number[][]): ChartSeries => ({
    key, label: key, color: "", times, speed, from, gust: gust ?? undefined, uv: uv700.map(([u, v]) => [0, 0, u!, v!]),
    ctimes: times, cloud, clow: layers?.[0], cmid: layers?.[1], chigh: layers?.[2],
  });
  const series = [
    real("HRDPS", [10, 13, 15, 16, 14, 13, 14, 13, 11, 11], [138, 147, 155, 163, 167, 177, 180, 184, 191, 194], [11, 13, 15, 16, 14, 13, 14, 13, 11, 11],
      [[1.6, 8], [1.7, 10.3], [2, 11.1], [3.1, 13.2], [4.4, 13.4], [5.4, 14.3], [5.8, 14.5], [6.4, 13.4], [6.9, 11.5], [7, 10.8]], [50, 49, 32, 6, 5, 0, 0, 1, 0, 0]),
    real("RRFS", [20, 21, 23, 24, 24, 25, 21, 17, 12, 13], [136, 134, 134, 134, 177, 177, 177, 126, 126, 126], null,
      [[4.6, 13.2], [2.7, 14.9], [0.9, 16.6], [3.1, 19.4], [5.3, 22.2], [7.5, 25], [7.5, 22.4], [7.5, 19.9], [7.4, 17.3], [7.9, 16.1]], [98, 98, 98, 98, 100, 100, 100, 96, 96, 96],
      [[78, 14, 14, 14, 98, 98, 98, 96, 96, 96], [14, 86, 86, 86, 99, 99, 99, 92, 92, 92], [98, 98, 98, 98, 100, 100, 100, 0, 0, 0]]),
    real("RDPS", [13, 16, 18, 20, 22, 23, 21, 19, 17, 17], [146, 144, 144, 144, 146, 146, 146, 149, 149, 149], [11, 18, 18, 18, 44, 44, 44, 33, 33, 33],
      [[3.3, 9.3], [3.1, 11.4], [3, 13.5], [3.9, 13.9], [4.8, 14.2], [5.8, 14.6], [5.9, 12.9], [6, 11.2], [6.1, 9.5], [6.4, 9.3]], [11, 20, 20, 20, 15, 15, 15, 35, 35, 35]),
    real("GDPS", [11, 13, 16, 17, 19, 21, 19, 17, 15, 15], [147, 144, 144, 144, 146, 146, 146, 148, 148, 148], [9, 16, 16, 16, 21, 21, 21, 15, 15, 15],
      [[2.8, 7.4], [2.7, 9.5], [2.5, 11.6], [3.4, 12.4], [4.3, 13.1], [5.1, 13.9], [5.3, 12.3], [5.5, 10.7], [5.6, 9.1], [6.2, 8.6]], [39, 36, 36, 36, 17, 17, 17, 19, 19, 19]),
    real("ECMWF", [17, 18, 20, 19, 19, 19, 18, 18, 18, 17], [137, 137, 137, 137, 137, 142, 142, 142, 142, 142], [45, 45, 45, 45, 45, 46, 46, 46, 46, 46],
      [[0.4, 10.6], [-1, 11.7], [-2.4, 12.9], [-0.7, 12.7], [1, 12.4], [2.8, 12.2], [4.5, 11.9], [6.2, 11.7], [7.9, 11.4], [8, 10.5]], [95, 95, 95, 95, 95, 95, 98, 98, 98, 98]),
  ];
  const place = { lat: 52.25494, lng: -117.24102 };
  const r = dayRows(series, place, Date.parse("2026-12-26T00:00:00-06:00"));
  const at2 = ten + 4 * HOUR;

  it("puts one ground wind on the page: the corrected one, at 10 m and in the sentences", () => {
    const row = r.find((x) => x.t === at2)!;
    expect(row.low!.speed).toBe(row.wind!.mid);
    expect(row.low!.speed).toBe(19);
  });

  it("says when a day that goes from Light to Good builds and peaks", () => {
    expect(windSentence(r)).toBe("Builds from 11 am, strongest from noon to dark (21 km/h, gusts 44).");
  });

  it("lets the gusts carry the wind aloft to the ground", () => {
    expect(aloftSentence(r)).toBe("Strong aloft, partly reaching the ground in gusts (to 46 km/h), rising aloft: 13 to 21 km/h at 10 m, 36 to 55 km/h at 700 mb.");
  });

  it("explains a heading direction that isn't the day's", () => {
    expect(directionSentence(r, { speed: 19, from: 137, at: at2 })).toBe("From the SSE all day. The heading’s 19 km/h SE is from one model at 2 pm, the one behind the day’s word.");
  });

  it("is uncertain about a sky the models split on", () => {
    expect(cloudSentence(r, "sunny", cloudModels(series, r))).toBe("Uncertain: most models sunny, RRFS and ECMWF overcast. The day’s rating goes by the middle model: sunny. RRFS, the only one with layers, has cloud at several levels.");
  });
});
