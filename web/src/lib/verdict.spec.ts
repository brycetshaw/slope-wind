import { describe, expect, it } from "vitest";
import type { Dir } from "./provisional";
import { tierOf } from "./spots";
import { gustWords } from "./spotsummary";
import type { ChartSeries } from "./types";
import { dayVerdict, skyOf, verdict, windWord } from "./verdict";

const m = (speed: number, gust: number | null = null, from = 250) => ({ speed, gust, from });
const WEST = { acceptable: ["W"] as Dir[], preferred: [] as Dir[] };

describe("windWord", () => {
  it("follows the Beaufort forces, and gusts only ever raise it", () => {
    expect([11, 12, 20, 38, 39, 45].map((s) => windWord(s, null))).toEqual(["Too light", "Light", "Good", "Good", "Strong", "Blown out"]);
    expect([null, 20, 37, 39, 54, 55].map((g) => windWord(20, g))).toEqual(["Good", "Good", "Good", "Strong", "Strong", "Blown out"]);
    expect(windWord(5, 40)).toBe("Too light"); // gusts over a near calm
    expect(windWord(5, 55)).toBe("Blown out");
  });
});

describe("verdict, 23 December 2026", () => {
  // HRDPS, RRFS (no gust), ECMWF, RDPS, GDPS
  const lac = [m(22, 41), m(27), m(14, 47), m(8, 29), m(8, 20)];

  it("reads Lac des Arcs at its worst hours as strong gusts, not light and not blown out", () => {
    // HRDPS, RRFS (no gust), RDPS, GDPS, ECMWF
    const v = verdict([m(24, 47), m(27), m(12, 23), m(10, 21), m(13, 45)], WEST, "sunny")!;
    expect(v).toMatchObject({ word: "Strong", gust: 47, suits: "acceptable", great: false });
    expect(gustWords(v).long).toBe("Strong gusts");
  });

  it("reads Lac des Arcs as strong, with the range and the disagreement", () => {
    const v = verdict(lac, WEST, "sunny")!;
    expect(v).toMatchObject({ word: "Strong", lo: 8, hi: 27, gust: 47, gustLo: 20, suits: "acceptable", models: 5, gustModels: 4, confidence: "disagree", great: false });
    expect(v.confidenceText).toBe("5 models disagree: 8–27 km/h, gusts 20–47 km/h");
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

  it("is not great from gusts of 45, in the hour or anywhere in the day's daylight", () => {
    expect([44, 45].map((g) => verdict([m(25, g)], WEST, "sunny")!.great)).toEqual([true, false]);
    const day = (gust: number) => {
      const times = Array.from({ length: 24 }, (_, h) => Date.parse("2026-12-23T07:00:00Z") + h * 3600e3);
      const s: ChartSeries = { key: "a", label: "a", color: "", times, speed: times.map(() => 25), from: times.map(() => 270),
        gust: times.map((_, h) => (h === 12 ? gust : 30)), ctimes: times, cloud: times.map(() => 5) };
      return dayVerdict([s], { ...WEST, lat: 51.05, lng: -115.2 }, times[0]!, times[0]! + 24 * 3600e3)!.great;
    };
    expect([day(44), day(45)]).toEqual([true, false]);
  });

  it("takes the direction from the model that set the word, and never calls one outlier great", () => {
    const EAST = { acceptable: ["E"] as Dir[], preferred: [] as Dir[] };
    expect(verdict([m(5, 8, 90), m(6, 9, 90), m(30, 42, 270)], EAST, "sunny")).toMatchObject({ word: "Strong", from: 270, suits: "not", great: false });
    expect(verdict([m(5), m(5), m(5), m(5), m(39)], WEST, "sunny")).toMatchObject({ word: "Strong", suits: "acceptable", great: false });
    expect(verdict([m(5), m(25)], WEST, "sunny")!.great).toBe(true); // half of them is enough
  });

  it("breaks an exact speed tie the same way in either order, to the direction that doesn't suit", () => {
    for (const tie of [[m(25, null, 90), m(25, null, 270)], [m(45, null, 270), m(45, null, 90)]]) {
      for (const vals of [tie, [...tie].reverse()]) {
        expect(verdict(vals, WEST, "sunny")).toMatchObject({ from: 90, suits: "not", great: false });
      }
    }
  });

  it("agrees with the spot list for one model", () => {
    for (const w of [m(8), m(15), m(25, 30), m(25, 41), m(25, 55), m(60)]) {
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
    expect([d.start!, d.at, d.end!].map(hour)).toEqual([11, 12, 14]);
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

  // a model with a value every `step` hours from midnight up to and including hour `until`
  const model = (key: string, step: number, until: number, speed: (h: number) => number, gust: (h: number) => number | null = () => null): ChartSeries => {
    const hs = Array.from({ length: 25 }, (_, h) => h).filter((h) => h % step === 0 && h <= until), ts = hs.map((h) => T0 + h * H);
    return { key, label: key, color: "", times: ts, speed: hs.map(speed), from: hs.map(() => 270), gust: hs.map(gust), ctimes: times, cloud: times.map(() => 5) };
  };

  it("gives a normal verdict from 3 h and 6 h steps, ending by sunset", () => {
    for (const s of [[model("a", 6, 24, () => 25)], [model("a", 3, 24, () => 25), model("b", 6, 24, () => 28)]]) {
      const d = dayVerdict(s, spot, T0, T1)!;
      expect(d).toMatchObject({ word: "Good", great: true, coverage: 1, partial: false, gustsLost: false });
      expect(hour(d.start!)).toBe(9);
      expect(hour(d.end!)).toBeGreaterThan(16.4);
      expect(hour(d.end!)).toBeLessThan(16.8);
      expect(d.at >= d.start! && d.at < d.end!).toBe(true);
    }
  });

  it("does not improve because a windier or gustier model ran out", () => {
    const rrfs = model("rrfs", 1, 24, () => 25);
    expect(dayVerdict([model("hrdps", 1, 12, () => 24, () => 60), rrfs], spot, T0, T1)).toMatchObject({ word: "Blown out", gust: 60, great: false });
    // the same calm wind, less one model: the stretch still runs on, and speaks with the gusts it had
    const d = dayVerdict([model("hrdps", 1, 12, () => 24, () => 30), rrfs], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Good", gust: 30, great: true });
    expect(hour(d.end!)).toBeGreaterThan(16);
  });

  it("counts an improvement the remaining models show themselves", () => {
    const rises = (key: string, until: number) => model(key, 1, until, (h) => (h < 12 ? 5 : 25), () => 28);
    for (const until of [11, 24]) {
      const d = dayVerdict([rises("a", until), rises("b", 24), rises("c", 24), rises("d", 24)], spot, T0, T1)!;
      expect(d).toMatchObject({ word: "Good", great: true });
      expect(hour(d.start!)).toBe(12);
    }
  });

  it("is not great after a gusty model ends, whatever the others show", () => {
    const day = (gust: number | null) => dayVerdict([model("hrdps", 1, 12, () => 24, () => 50),
      model("other", 1, 24, (h) => (h < 13 ? 15 : 25), () => gust)], spot, T0, T1)!;
    expect(day(null)).toMatchObject({ word: "Good", gust: null, gustsLost: true, great: false });
    expect(day(30)).toMatchObject({ word: "Good", gust: 30, gustsLost: true, great: false });
    expect(hour(day(null).start!)).toBe(13);
  });

  // a model with data only from hour `from`
  const joins = (s: ChartSeries, from: number): ChartSeries =>
    ({ ...s, times: s.times.slice(from), speed: s.speed!.slice(from), from: s.from!.slice(from), gust: s.gust!.slice(from) });

  it("treats a model joining mid-day the same way", () => {
    // it brings blown-out gusts: the morning was no better, only less well known
    const d = dayVerdict([model("rrfs", 1, 24, () => 25), joins(model("hrdps", 1, 24, () => 24, () => 60), 13)], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Blown out", great: false });
    expect(hour(d.start!)).toBe(13);
    // it brings wind, but the model there all day was windier in the morning
    const e = dayVerdict([model("rrfs", 1, 24, (h) => (h < 13 ? 15 : 5)), joins(model("hrdps", 1, 24, () => 25), 13)], spot, T0, T1)!;
    expect(e.word).toBe("Light");
    expect(hour(e.end!)).toBe(13);
  });

  it("goes by coverage when the hours share no model", () => {
    const early = [model("a", 1, 12, () => 14), model("b", 1, 12, () => 15)];
    const d = dayVerdict([...early, joins(model("c", 1, 24, () => 25), 13)], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Light", models: 2 });
  });

  it("gives one answer when the pairwise comparisons run in a circle", () => {
    // three pairs of hours, two models each: b prefers the second to the first, c the third to the second, a the first
    // to the third
    const gaps = (key: string, at: number[]): ChartSeries =>
      ({ key, label: key, color: "", times: at.map((_, i) => T0 + (9 + i) * H), speed: at, from: at.map(() => 270) });
    const a = gaps("a", [25, 25, NaN, NaN, 14, 14]), b = gaps("b", [5, 5, 14, 14, NaN, NaN]), c = gaps("c", [NaN, NaN, 5, 5, 40, 40]);
    const want = dayVerdict([a, b, c], spot, T0, T1)!;
    expect(want.word).toBe("Strong");
    expect(hour(want.start!)).toBe(13);
    for (const order of [[b, c, a], [c, b, a], [a, c, b]]) expect(dayVerdict(order, spot, T0, T1)).toEqual(want);
  });

  it("says when blown-out gusts earlier in the day are missing from the stretch", () => {
    const d = dayVerdict([model("hrdps", 1, 9, () => 24, () => 60), model("rrfs", 1, 24, () => 25)], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Good", gust: null, gustsLost: true, great: false });
    expect(d.confidenceText).toContain("60 km/h earlier");
  });

  it("marks a day whose forecast ends early as partial, and one hour as no stretch", () => {
    expect(dayVerdict([model("a", 1, 9, () => 25)], spot, T0, T1)).toMatchObject({ word: "Good", partial: true, coverage: 1 / 8, start: null, end: null, great: false });
    const noon = dayVerdict([model("a", 3, 12, () => 25)], spot, T0, T1)!;
    expect(noon).toMatchObject({ coverage: 0.5, partial: false });
    expect(hour(noon.end!)).toBe(13);
  });
});
