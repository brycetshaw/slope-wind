import { describe, expect, it } from "vitest";
import { dayStart } from "./chart";
import { SITES } from "./provisional";
import { dirsAt, gustWords, judgeDay, speedBehind } from "./spotsummary";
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
