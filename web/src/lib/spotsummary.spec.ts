import { describe, expect, it } from "vitest";
import { dayStart, hoursOfDay } from "./chart";
import { dayRows, gustSentence } from "./dayview";
import { SITES } from "./provisional";
import { dayCounts, dirsAt, gustWords, judgeDay, speedBehind } from "./spotsummary";
import { agreementAt, counting, gustsText, modelValuesAt } from "./spread";
import type { ChartSeries } from "./types";
import { verdict } from "./verdict";

const m = (speed: number, gust: number, from: number) => ({ speed, gust, from });
const ANY = { acceptable: [], preferred: [] };
const HOUR = 3600e3;

describe("speedBehind", () => {
  const speed = (vals: ReturnType<typeof m>[]) => speedBehind(vals, verdict(vals, ANY)!);

  it("is the middle model's wind for an ordinary day", () => {
    expect(speed([m(30, 35, 250), m(14, 20, 260), m(22, 30, 270)])).toBe(22);
  });

  it("is the windiest model's wind when its gusts set the word", () => {
    expect(speed([m(8, 20, 200), m(22, 41, 250), m(14, 47, 280)])).toBe(14);
  });
});

describe("dirsAt", () => {
  const site = SITES.find((s) => s.name === "Spray Lakes Reservoir")!;

  it("gives a provisional site its winds, and any other unpinned point none", () => {
    expect(dirsAt(null, site.lat, site.lng)).toEqual({ acceptable: ["N", "SE", "S", "SW", "NW"], preferred: [] });
    expect(dirsAt(null, site.lat + 0.001, site.lng)).toEqual(ANY);
  });

  it("keeps a pin's own directions", () => {
    const pin = { id: "p", name: site.name, lat: site.lat, lng: site.lng, acceptable: ["E" as const] };
    expect(dirsAt(pin, site.lat, site.lng).acceptable).toEqual(["E"]);
  });
});

describe("judgeDay", () => {
  // 26 December: a windy morning, calm from 1 p.m.
  const day = dayStart(Date.parse("2026-12-26T19:00:00Z")), next = day + 24 * HOUR;
  const times = Array.from({ length: 24 }, (_, i) => day + i * HOUR);
  const series = [{ key: "a", label: "A", color: "", times, speed: times.map((_, i) => (i < 13 ? 26 : 3)), from: times.map(() => 270) }] as ChartSeries[];
  const at = (hour: number) => judgeDay(series, { lat: 51.05, lng: -115.18, ...ANY }, day, next, day + hour * HOUR)?.word ?? null;

  it("judges today from now on and leaves a past day whole", () => {
    expect([at(8), at(14), at(20), at(30)]).toEqual(["Good", "Too light", null, "Good"]);
  });

  it("still warns of blown-out gusts a model had earlier today and no longer has", () => {
    // sunny and 26 km/h from the west all day; gusts of 60 until 10:00, then none
    const lost = [{ ...series[0]!, speed: times.map(() => 26), gust: times.map((_, i) => (i < 10 ? 60 : null)), ctimes: times, cloud: times.map(() => 5) }];
    for (const hour of [8, 11, 14]) {
      const v = judgeDay(lost, { lat: 51.05, lng: -115.18, acceptable: ["W"], preferred: [] }, day, next, day + hour * HOUR)!;
      expect(v).toMatchObject({ word: "Good", gustsLost: true, great: false });
      expect(v.confidenceText).toContain("60 km/h earlier");
    }
  });
});

describe("AIFS and GFS stand in only on days few other models reach", () => {
  const place = { lat: 51.05, lng: -115.18, acceptable: ["W" as const], preferred: [] };
  const day = dayStart(Date.parse("2026-12-26T19:00:00Z")), two = [day, hoursOfDay(day).at(-1)! + HOUR];
  const noon = (d: number) => two[d]! + 12 * HOUR;
  /** Hourly to `end`: wind and sky the same throughout. */
  const model = (key: string, speed: number, cloud: number, end = noon(1) + 11 * HOUR): ChartSeries => {
    const times = Array.from({ length: (end - day) / HOUR + 1 }, (_, i) => day + i * HOUR);
    const all = (v: number) => times.map(() => v);
    return { key, label: key, color: "", times, speed: all(speed), from: all(270), gust: all(speed + 5), ctimes: times, cloud: all(cloud) };
  };
  // three of the usual models reach the first day; RDPS ends in the second morning, with under half its daylight
  const usual = [model("rdps", 25, 95, noon(1) - 2 * HOUR), model("gdps", 25, 5), model("ecmwf", 25, 5)];
  const series = [...usual, model("aifs", 5, 95), model("gfs", 5, 95)];
  const judge = (s: ChartSeries[], d: number) => judgeDay(s, place, two[d]!, two[d]! + 24 * HOUR, day);

  it("changes nothing on a day three others reach: word, sky, great, agreement", () => {
    expect(judge(series, 0)).toEqual(judge(usual, 0));
    expect(judge(series, 0)).toMatchObject({ word: "Good", great: true, sky: "sunny", models: 3, confidence: "agree" });
  });

  it("counts them for the whole of a day fewer reach, its first hours included", () => {
    expect(judge(series, 1)).toMatchObject({ great: false, sky: "overcast", confidence: "disagree" });
    const skip = dayCounts(series, place, day);
    expect([...skip(noon(0))]).toEqual(["aifs", "gfs"]);
    // RDPS still has wind at 9 a.m., so five models then
    expect(agreementAt(counting(series, skip(noon(1) - 3 * HOUR)), noon(1) - 3 * HOUR)!.n).toBe(5);
  });

  it("shows GFS's gusts without counting them, and does not call them missing", () => {
    // GFS alone sees gusts of 60, on a day it counts
    const gfs = { ...model("gfs", 25, 5), gust: model("gfs", 60, 5).speed! };
    const v = judge([...usual.slice(1), gfs], 1)!;
    expect(v).toMatchObject({ word: "Good", gust: 30, peakGust: 30, gustsLost: false, models: 3, gustModels: 2, confidence: "agree" });
    // no other model has gusts: said to be there and not counted, never "none"
    const alone = counting([{ ...usual[2]!, gust: undefined }, gfs], new Set()), at = noon(1);
    expect(gustsText(verdict(modelValuesAt(alone, at), place)!.gust, modelValuesAt(alone, at))).toBe("gusts 60, not counted");
    expect(gustSentence(dayRows(alone, place, two[1]!))).toMatch(/aren’t counted/);
  });

  it("decides today from the hours left, as today's verdict does", () => {
    const morning = [model("rdps", 25, 5, noon(0) - 1 * HOUR), ...series.slice(1)];
    expect(dayCounts(morning, place, day)(noon(0)).size).toBe(0);
    const early = [model("rdps", 25, 5, noon(0) + 1 * HOUR), ...series.slice(1)];
    expect(dayCounts(early, place, day)(noon(0)).size).toBe(2);
    expect(dayCounts(early, place, noon(0) + 2 * HOUR)(noon(0)).size).toBe(0);
    expect(judgeDay(early, place, two[0]!, two[1]!, noon(0) + 2 * HOUR)!.models).toBe(4);
  });
});

describe("gustWords", () => {
  const words = (speed: number, gust: number) => gustWords(verdict([m(speed, gust, 270)], ANY)!);

  it("says so when the gusts set the word, not the wind", () => {
    expect(words(10, 42)).toEqual({ long: "Too light", short: "Too light" }); // gusts over a near calm
    expect(words(14, 42)).toEqual({ long: "Strong gusts", short: "Strong gusts" });
    expect(words(8, 55)).toEqual({ long: "Blown out by gusts", short: "Gusted out" });
    expect(words(40, 56).long).toBe("Blown out by gusts");
    expect(words(40, 42).long).toBe("Strong");
    expect(words(46, 60).long).toBe("Blown out");
    expect(words(25, 30).long).toBe("Good");
  });
});
