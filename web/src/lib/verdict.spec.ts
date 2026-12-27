import { describe, expect, it } from "vitest";
import type { Dir } from "./provisional";
import { tierOf } from "./spots";
import type { ChartSeries } from "./types";
import { isGood } from "./outlook";
import { gustsBlownOut, isGoodWind, SCALE, dayVerdict, gustyOf, skyOf, verdict, windWord } from "./verdict";

const m = (speed: number, gust: number | null = null, from = 250) => ({ speed, gust, from });
const WEST = { acceptable: ["W"] as Dir[], preferred: [] as Dir[] };

describe("the word and the gust warning", () => {
  it("changes word at 12, 20, 30, 39, 51, 62 and 75 km/h, as displayed", () => {
    const edges = [[11, "Too light"], [12, "Light"], [19, "Light"], [20, "Good light"], [29, "Good light"], [30, "Good strong"], [38.4, "Good strong"], [38.5, "Strong"],
      [50, "Strong"], [51, "Very strong"], [61, "Very strong"], [62, "Extreme"], [74, "Extreme"], [75, "Blown out"], [140, "Blown out"]] as const;
    for (const [v, w] of edges) expect(windWord(v), String(v)).toBe(w);
    expect([windWord(0), windWord(-0.4)]).toEqual(["Too light", "Too light"]);
  });
  it("warns of gusts from 45 and 55, but not of those any strong wind brings", () => {
    expect([null, 44, 45, 54, 55, 80].map((g) => gustyOf(25, g))).toEqual([null, null, "Gusty", "Gusty", "Very gusty", "Very gusty"]);
    expect([gustyOf(38, 55), gustyOf(45, 60), gustyOf(45, 64)]).toEqual(["Very gusty", null, "Very gusty"]);
    expect([gustyOf(5, 60), gustyOf(60, 75)]).toEqual(["Very gusty", "Very gusty"]); // over a calm, and into blown out
  });
});

describe("verdict, 23 December 2026", () => {
  // HRDPS, RRFS (no gust), ECMWF, RDPS, GDPS
  const lac = [m(22, 41), m(27), m(14, 47), m(8, 29), m(8, 20)];

  it("reads Lac des Arcs at its worst hours as light and gusty, not blown out", () => {
    // HRDPS, RRFS (no gust), RDPS, GDPS, ECMWF
    const v = verdict([m(24, 47), m(27), m(12, 23), m(10, 21), m(13, 45)], WEST, "sunny")!;
    expect(v).toMatchObject({ word: "Light", speed: 13, gusty: "Gusty", gust: 47, suits: "acceptable", great: false });
  });

  it("reads Lac des Arcs with the range and the disagreement", () => {
    const v = verdict(lac, WEST, "sunny")!;
    expect(v).toMatchObject({ word: "Light", speed: 14, gusty: "Gusty", outlier: null, lo: 8, hi: 27, gust: 47, gustLo: 20, suits: "acceptable", models: 5, gustModels: 4, confidence: "disagree", great: false });
    expect(v.confidenceText).toBe("5 models disagree: 8–27 km/h, gusts 20–47 km/h");
  });

  it("leaves Vermillion too light, but the lone big gust lowers the confidence", () => {
    const v = verdict([m(8, 25), m(5), m(6, 26), m(3, 8), m(2, 4)], WEST)!;
    expect(v).toMatchObject({ word: "Too light", confidence: "disagree", confidenceText: "Models disagree on gusts 4–26 km/h" });
    // what was measured there, which Bryce called excellent
    expect(verdict([m(20, 37)], WEST)).toMatchObject({ word: "Good light", gusty: null });
  });
});

describe("verdict", () => {
  it("keeps missing gusts, directions and a second opinion unknown", () => {
    expect(verdict([m(25)], { acceptable: [], preferred: [] })).toMatchObject({ word: "Good light", gust: null, gustModels: 0, suits: "unknown", confidence: "unknown", sky: "unknown", great: false });
    expect(verdict([], WEST)).toBeNull();
  });

  it("is great only with good wind, a suiting direction and sun; cloud never lowers the word", () => {
    const at = (speed: number, from: number, sky: "sunny" | "overcast") => verdict([m(speed, null, from)], WEST, sky)!;
    expect(at(25, 270, "sunny").great).toBe(true);
    expect(at(25, 270, "overcast")).toMatchObject({ word: "Good light", great: false });
    expect(at(25, 90, "sunny")).toMatchObject({ suits: "not", great: false });
    expect(at(8, 270, "sunny")).toMatchObject({ word: "Too light", great: false });
  });

  it("is not great from gusts of 45", () => {
    expect([44, 45].map((g) => verdict([m(25, g)], WEST, "sunny")!.great)).toEqual([true, false]);
  });

  it("goes by the middle model, says when one sees far more, and never calls that day great", () => {
    expect(verdict([m(7), m(59, null, 90), m(29)], WEST, "sunny")).toMatchObject({ word: "Good light", speed: 29, outlier: 59, from: 250, suits: "acceptable", great: false });
    expect(verdict([m(25), m(26), m(38)], WEST, "sunny")).toMatchObject({ outlier: null, great: true });
    expect(verdict([m(40), m(41), m(55)], WEST, "sunny")).toMatchObject({ word: "Strong", outlier: null, great: false }); // one word above
    expect(verdict([m(5), m(25)], WEST, "sunny")!.great).toBe(true); // half of them is enough
  });

  it("breaks an exact speed tie the same way in either order, to the direction that doesn't suit", () => {
    for (const tie of [[m(25, null, 90), m(25, null, 270)], [m(45, null, 270), m(45, null, 90)]]) {
      for (const vals of [tie, [...tie].reverse()]) {
        expect(verdict(vals, WEST, "sunny")).toMatchObject({ from: 90, suits: "not", great: false });
      }
    }
  });

  it("agrees with the spot list for one model on what is good: 20 km/h to Very strong, gusts not blown out", () => {
    const winds = [m(8), m(11), m(12), m(19), m(20), m(25, 30), m(25, 55), m(25, 75), m(45), m(55, 89), m(55, 90), m(61), m(62), m(80)];
    for (const w of winds) {
      const v = verdict([w], WEST)!;
      expect(tierOf(WEST, w) < 2).toBe(isGoodWind(v.word) && !gustsBlownOut(v.gust, v.word));
    }
    expect(winds.map((w) => (tierOf(WEST, w) < 2 ? 1 : 0)).join("")).toBe("00001110110100");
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
    expect(d).toMatchObject({ word: "Good light", great: true, peakGust: null });
    expect([d.start!, d.at, d.end!].map(hour)).toEqual([11, 12, 14]);
    expect(dayVerdict([series((h) => (h < 8 ? 30 : 5))], spot, T0, T1)!.word).toBe("Too light");
  });

  it("does not let one good hour stand for a blown-out day", () => {
    expect(dayVerdict([series((h) => (h === 12 ? 25 : 80))], spot, T0, T1)!.word).toBe("Blown out");
    expect(dayVerdict([series((h) => (h < 12 ? 25 : 80))], spot, T0, T1)).toMatchObject({ word: "Good light" });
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
      expect(d).toMatchObject({ word: "Good light", great: true, coverage: 1, partial: false, gustsLost: false });
      expect(hour(d.start!)).toBe(9);
      expect(hour(d.end!)).toBeGreaterThan(16.4);
      expect(hour(d.end!)).toBeLessThan(16.8);
      expect(d.at >= d.start! && d.at < d.end!).toBe(true);
    }
  });

  it("does not improve because a windier or gustier model ran out", () => {
    const rrfs = model("rrfs", 1, 24, () => 25);
    expect(dayVerdict([model("hrdps", 1, 12, () => 24, () => 60), rrfs], spot, T0, T1)).toMatchObject({ word: "Good light", gusty: "Very gusty", gust: 60, great: false });
    // the same calm wind, less one model: the stretch still runs on, and speaks with the gusts it had
    const d = dayVerdict([model("hrdps", 1, 12, () => 24, () => 30), rrfs], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Good light", gust: 30, great: true });
    expect(hour(d.end!)).toBeGreaterThan(16);
  });

  it("counts an improvement the remaining models show themselves", () => {
    const rises = (key: string, until: number) => model(key, 1, until, (h) => (h < 12 ? 5 : 25), () => 28);
    for (const until of [11, 24]) {
      const d = dayVerdict([rises("a", until), rises("b", 24), rises("c", 24), rises("d", 24)], spot, T0, T1)!;
      expect(d).toMatchObject({ word: "Good light", great: true });
      expect(hour(d.start!)).toBe(12);
    }
  });

  it("is great beside an hour gusting 46, but not when the only stretch needs that hour", () => {
    const day = (speed: (h: number) => number) =>
      dayVerdict([model("a", 1, 24, speed, (h) => (h === 12 ? 46 : 30))], spot, T0, T1)!;
    const beside = day(() => 25);
    expect(beside).toMatchObject({ word: "Good light", great: true });
    expect(hour(beside.start!)).toBe(13);
    expect(day((h) => (h >= 11 && h <= 13 ? 25 : 5))).toMatchObject({ word: "Good light", gusty: "Gusty", gust: 46, great: false });
  });

  it("after a very gusty model ends, is great only if another model has gusts for the stretch", () => {
    const day = (gust: number | null) => dayVerdict([model("hrdps", 1, 12, () => 24, () => 50),
      model("other", 1, 24, (h) => (h < 13 ? 15 : 25), () => gust)], spot, T0, T1)!;
    expect(day(null)).toMatchObject({ word: "Good light", gust: null, gustsLost: true, great: false });
    expect(day(30)).toMatchObject({ word: "Good light", gust: 30, gustsLost: true, great: true });
    expect(hour(day(null).start!)).toBe(13);
  });

  // a model with data only from hour `from`
  const joins = (s: ChartSeries, from: number): ChartSeries =>
    ({ ...s, times: s.times.slice(from), speed: s.speed!.slice(from), from: s.from!.slice(from), gust: s.gust!.slice(from) });

  it("treats a model joining mid-day the same way", () => {
    // it brings very high gusts: the morning was no better, only less well known
    const d = dayVerdict([model("rrfs", 1, 24, () => 25), joins(model("hrdps", 1, 24, () => 24, () => 60), 13)], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Good light", gusty: "Very gusty", great: false });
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

  it("says when very high gusts earlier in the day are missing from the stretch", () => {
    const d = dayVerdict([model("hrdps", 1, 9, () => 24, () => 60), model("rrfs", 1, 24, () => 25)], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Good light", gust: null, gustsLost: true, great: false });
    expect(d.confidenceText).toContain("60 km/h earlier");
  });

  it("is not great, and says so, when one model blows up in any hour of the stretch", () => {
    const calm = ["hrdps", "rdps"].map((k) => model(k, 1, 24, () => 25, () => 32));
    const d = dayVerdict([...calm, model("rrfs", 1, 24, (h) => (h < 14 ? 25 : 80))], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Good light", outlier: 80, windier: null, great: false });
    expect(dayVerdict([...calm, model("rrfs", 1, 24, () => 25)], spot, T0, T1)).toMatchObject({ outlier: null, great: true });
  });

  it("says when another hour has far more wind than the stretch it speaks for", () => {
    const d = dayVerdict([model("a", 1, 24, (h) => (h < 12 ? 25 : 80))], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Good light", outlier: null, windier: { speed: 80 } });
    expect([hour(d.end!), hour(d.windier!.at)]).toEqual([12, 12]);
    expect(dayVerdict([model("a", 1, 24, (h) => (h < 12 ? 25 : 35))], spot, T0, T1)!.windier).toBeNull();
  });

  it("prefers any rideable hours to ones with blown-out gusts, and never runs through both", () => {
    const day = (speed: (h: number) => number, gust: (h: number) => number) => dayVerdict([model("a", 1, 24, speed, gust)], spot, T0, T1)!;
    const calmer = day((h) => (h < 13 ? 25 : 15), (h) => (h < 13 ? 90 : 20));
    expect([calmer.word, hour(calmer.start!), calmer.peakGust]).toEqual(["Light", 13, 90]);
    const worse = day(() => 25, (h) => (h < 14 ? 56 : 90));
    expect([worse.gust, hour(worse.end!), worse.peakGust]).toEqual([56, 14, 90]);
  });

  it("names a model above even the windiest hour, and not one that adds nothing to it", () => {
    const two = ["a", "b"].map((k) => model(k, 1, 24, (h) => (h < 13 ? 25 : 62)));
    expect(dayVerdict([...two, model("c", 1, 24, () => 80)], spot, T0, T1)).toMatchObject({ windier: { speed: 62 }, outlier: 80 });
    expect(dayVerdict([...two, model("c", 1, 24, (h) => (h < 13 ? 25 : 64))], spot, T0, T1)).toMatchObject({ windier: { speed: 62 }, outlier: null });
  });

  it("allows Very strong wind gusts under 90, still warning from 75", () => {
    const day = (gust: number) => dayVerdict([model("a", 1, 24, () => 55, () => gust)], spot, T0, T1)!;
    expect([75, 89, 90].map((g) => [day(g).gusty, isGood(day(g))])).toEqual([["Very gusty", true], ["Very gusty", true], ["Very gusty", false]]);
    // and the calmer hours don't speak for those
    const d = dayVerdict([model("a", 1, 24, () => 55, (h) => (h < 14 ? 60 : 88))], spot, T0, T1)!;
    expect([d.gust, hour(d.end!), d.peakGust]).toEqual([60, 14, 88]);
    // an hour of 75 or more in the stretch is badged even when a windier, less gusty one speaks for it
    const mixed = dayVerdict([model("a", 1, 24, (h) => (h === 10 ? 65 : h === 9 || h === 11 ? 55 : 5), (h) => (h === 10 ? 70 : h === 9 || h === 11 ? 85 : 8))], spot, T0, T1)!;
    expect(mixed).toMatchObject({ word: "Extreme", gust: 70, gusty: "Very gusty" });
  });

  it("counts Very strong as good wind but never great, and Extreme as neither", () => {
    const d = dayVerdict([model("a", 1, 24, () => 55)], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Very strong", sky: "sunny", great: false });
    expect(SCALE.map(([, w]) => w).filter(isGoodWind)).toEqual(["Good light", "Good strong", "Strong", "Very strong"]);
    expect(dayVerdict([...["a", "b"].map((k) => model(k, 1, 24, () => 45)), model("c", 1, 24, () => 55)], spot, T0, T1)!.great).toBe(false);
    // nor with one model there in only some hours of the stretch
    const calm = ["a", "b"].map((k) => model(k, 1, 24, () => 25));
    expect(dayVerdict([...calm, model("c", 1, 24, () => 25)], spot, T0, T1)!.great).toBe(true);
    expect(dayVerdict([...calm, model("c", 1, 24, (h) => (h < 14 ? 25 : 55))], spot, T0, T1)!.great).toBe(false);
    // and a day with both is named for its Light hours, with the wind to come said
    expect(dayVerdict([model("a", 1, 24, (h) => (h < 13 ? 15 : 55))], spot, T0, T1)).toMatchObject({ word: "Light", windier: { speed: 55 } });
  });

  it("does not run a light stretch on through strong and very gusty hours", () => {
    const d = dayVerdict([model("a", 1, 24, (h) => (h < 14 ? 15 : 45), (h) => (h < 14 ? 20 : 64))], spot, T0, T1)!;
    expect(d).toMatchObject({ word: "Light", peakGust: 64, windier: { speed: 45 } });
    expect(hour(d.end!)).toBe(14);
  });

  it("marks a day whose forecast ends early as partial, and one hour as no stretch", () => {
    expect(dayVerdict([model("a", 1, 9, () => 25)], spot, T0, T1)).toMatchObject({ word: "Good light", partial: true, coverage: 1 / 8, start: null, end: null, great: false });
    const noon = dayVerdict([model("a", 3, 12, () => 25)], spot, T0, T1)!;
    expect(noon).toMatchObject({ coverage: 0.5, partial: false });
    expect(hour(noon.end!)).toBe(13);
  });
});
