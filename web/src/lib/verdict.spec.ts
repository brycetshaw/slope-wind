import { describe, expect, it } from "vitest";
import type { Dir } from "./provisional";
import { tierOf } from "./spots";
import type { ChartSeries } from "./types";
import { dayVerdict, skyOf, verdict, windWord } from "./verdict";

const m = (speed: number, gust: number | null = null, from = 250) => ({ speed, gust, from });
const WEST = { acceptable: ["W"] as Dir[], preferred: [] as Dir[] };

describe("windWord", () => {
  it("follows the Beaufort forces, and gusts only ever raise it", () => {
    expect([11, 12, 20, 38, 39, 45].map((s) => windWord(s, null))).toEqual(["Too light", "Light", "Good", "Good", "Strong", "Blown out"]);
    expect([null, 20, 37, 39, 44, 45].map((g) => windWord(20, g))).toEqual(["Good", "Good", "Good", "Strong", "Strong", "Blown out"]);
    expect(windWord(5, 40)).toBe("Too light"); // gusts over a near calm
    expect(windWord(5, 50)).toBe("Blown out");
  });
});

describe("verdict, 23 December 2026", () => {
  // HRDPS, RRFS (no gust), ECMWF, RDPS, GDPS
  const lac = [m(22, 41), m(27), m(14, 47), m(8, 29), m(8, 20)];

  it("reads Lac des Arcs as blown out, with the range and the disagreement", () => {
    const v = verdict(lac, WEST, "sunny")!;
    expect(v).toMatchObject({ word: "Blown out", lo: 8, hi: 27, gust: 47, gustLo: 20, suits: "acceptable", models: 5, gustModels: 4, confidence: "disagree", great: false });
    expect(v.confidenceText).toBe("5 models disagree: 8–27 km/h, gusts 20–47 km/h");
    // still strong without the one model over the line
    expect(verdict(lac.filter((x) => x.gust !== 47), WEST)!.word).toBe("Strong");
  });

  it("leaves Vermillion too light, but the lone big gust lowers the confidence", () => {
    const v = verdict([m(8, 25), m(5), m(6, 26), m(3, 8), m(2, 4)], WEST)!;
    expect(v).toMatchObject({ word: "Too light", confidence: "disagree", confidenceText: "Models disagree on gusts 4–26 km/h" });
    // what was measured there, which Bryce called excellent
    expect(windWord(20, 37)).toBe("Good");
  });
});

describe("verdict", () => {
  it("keeps missing gusts, directions and a second opinion unknown", () => {
    expect(verdict([m(25)], { acceptable: [], preferred: [] })).toMatchObject({ word: "Good", gust: null, gustModels: 0, suits: "unknown", confidence: "unknown", sky: "unknown", great: false });
    expect(verdict([], WEST)).toBeNull();
  });

  it("is great only with good wind, a suiting direction and sun; cloud never lowers the word", () => {
    const at = (speed: number, from: number, sky: "sunny" | "overcast") => verdict([m(speed, null, from)], WEST, sky)!;
    expect(at(25, 270, "sunny").great).toBe(true);
    expect(at(25, 270, "overcast")).toMatchObject({ word: "Good", great: false });
    expect(at(25, 90, "sunny")).toMatchObject({ suits: "not", great: false });
    expect(at(8, 270, "sunny")).toMatchObject({ word: "Too light", great: false });
  });

  it("agrees with the spot list for one model", () => {
    for (const w of [m(8), m(15), m(25, 30), m(25, 41), m(25, 50), m(60)]) {
      expect(tierOf(WEST, w) < 2).toBe(["Light", "Good", "Strong"].includes(verdict([w], WEST)!.word));
    }
  });
});

describe("a day", () => {
  const H = 3600e3, T0 = Date.parse("2026-12-23T07:00:00Z"), T1 = T0 + 24 * H; // midnight to midnight MST
  const spot = { ...WEST, lat: 51.05, lng: -115.2 }; // sun up about 08:45 to 16:35
  const times = Array.from({ length: 24 }, (_, i) => T0 + i * H);
  const series = (speed: (h: number) => number, cloud: (h: number) => number | null = () => null): ChartSeries =>
    ({ key: "hrdps", label: "HRDPS", color: "", times, speed: times.map((_, h) => speed(h)), from: times.map(() => 270), ctimes: times, cloud: times.map((_, h) => cloud(h)) });
  const hour = (t: number) => (t - T0) / H;

  it("takes the best daylight stretch, ignoring good wind at night", () => {
    const d = dayVerdict([series((h) => (h < 8 ? 30 : h >= 11 && h < 14 ? 25 : 5), () => 10)], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Good", great: true, blownOutHours: 0 });
    expect([d.start, d.at, d.end].map(hour)).toEqual([11, 12, 14]);
    expect(dayVerdict([series((h) => (h < 8 ? 30 : 5))], spot, T0, T1)!.word).toBe("Too light");
  });

  it("does not let one good hour stand for a blown-out day, and counts the blown-out hours of a mixed one", () => {
    expect(dayVerdict([series((h) => (h === 12 ? 25 : 50))], spot, T0, T1)!.word).toBe("Blown out");
    expect(dayVerdict([series((h) => (h < 12 ? 25 : 50))], spot, T0, T1)).toMatchObject({ word: "Good", blownOutHours: 5 });
  });

  it("reads the sky from daylight cloud only, unknown when missing", () => {
    const sky = (c: (h: number) => number | null) => skyOf([series(() => 5, c)], spot, T0, T1);
    expect(sky((h) => (h >= 9 && h <= 16 ? 5 : 100))).toBe("sunny");
    expect(sky(() => 60)).toBe("mixed");
    expect(sky(() => 95)).toBe("overcast");
    expect(sky(() => null)).toBe("unknown");
    expect(dayVerdict([], spot, T0, T1)).toBeNull();
  });
});
