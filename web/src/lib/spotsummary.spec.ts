import { afterAll, describe, expect, it, vi } from "vitest";
import { emptyTune, type AxisFile, type CalibFile } from "./calib";
import { indexModels, toNorm } from "./data";
import { cardInfo, glyphText } from "./glyph";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PinsTab } from "../components/PinsTab";
import type { PinsApi } from "../hooks/usePins";
import { builtSeries } from "../hooks/useSpotSeries";
import { spotFiles } from "./outlook";
import { choiceOf } from "./pipeline";
import { pointSeries, spotFits } from "./point";
import { parseSettings } from "./settings";
import { mergeSpots } from "./spots";
import { dayStart, hoursOfDay } from "./chart";
import { dayRows, gustSentence } from "./dayview";
import { SITES } from "./provisional";
import { dayCounts, dirsAt, gustsText, uncountedText, judgeDay, spotVerdict } from "./spotsummary";
import { agreementAt, counting, modelValuesAt } from "./spread";
import type { ChartSeries, Manifest, Station } from "./types";
import { verdict } from "./verdict";

const ANY = { acceptable: [], preferred: [] };
const HOUR = 3600e3;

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
    expect([at(8), at(14), at(20), at(30)]).toEqual(["Good light", "Too light", null, "Good light"]);
  });

  it("still warns of very high gusts a model had earlier today and no longer has", () => {
    // sunny and 26 km/h from the west all day; gusts of 60 until 10:00, then none
    const lost = [{ ...series[0]!, speed: times.map(() => 26), gust: times.map((_, i) => (i < 10 ? 60 : null)), ctimes: times, cloud: times.map(() => 5) }];
    for (const hour of [8, 11, 14]) {
      const v = judgeDay(lost, { lat: 51.05, lng: -115.18, acceptable: ["W"], preferred: [] }, day, next, day + hour * HOUR)!;
      expect(v).toMatchObject({ word: "Good light", gustsLost: true, great: false });
      expect(v.confidenceText).toContain("60 km/h earlier");
    }
  });
});

describe("AIFS and GFS stand in only from day 4, on days few other models reach", () => {
  const place = { lat: 51.05, lng: -115.18, acceptable: ["W" as const], preferred: [] };
  const day = dayStart(Date.parse("2026-12-26T19:00:00Z")), two = [day, hoursOfDay(day).at(-1)! + HOUR];
  const now = day - 72 * HOUR; // the two days are 3 and 4 from today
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
  const judge = (s: ChartSeries[], d: number) => judgeDay(s, place, two[d]!, two[d]! + 24 * HOUR, now);

  it("changes nothing on a day three others reach: word, sky, great, agreement", () => {
    expect(judge(series, 0)).toEqual(judge(usual, 0));
    expect(judge(series, 0)).toMatchObject({ word: "Good light", great: true, sky: "sunny", models: 3, confidence: "agree" });
  });

  it("counts them for the whole of a day fewer reach, its first hours included", () => {
    expect(judge(series, 1)).toMatchObject({ great: false, sky: "overcast", confidence: "disagree" });
    const skip = dayCounts(series, place, now);
    expect([...skip(noon(0))]).toEqual(["aifs", "gfs"]);
    // RDPS still has wind at 9 a.m., so five models then
    expect(agreementAt(counting(series, skip(noon(1) - 3 * HOUR)), noon(1) - 3 * HOUR)!.n).toBe(5);
  });

  it("shows GFS's gusts without counting them, and does not call them missing", () => {
    // GFS alone sees gusts of 60, on a day it counts
    const gfs = { ...model("gfs", 25, 5), gust: model("gfs", 60, 5).speed! };
    const v = judge([...usual.slice(1), gfs], 1)!;
    expect(v).toMatchObject({ word: "Good light", gust: 30, peakGust: 30, gustsLost: false, models: 3, gustModels: 2, confidence: "agree" });
    // no other model has gusts: said to be there and not counted, never "none"
    const alone = counting([{ ...usual[2]!, gust: undefined }, gfs], new Set()), at = noon(1);
    expect(gustsText(verdict(modelValuesAt(alone, at), place)!)).toBe("gusts 60, not counted");
    expect(gustSentence(dayRows(alone, place, two[1]!))).toMatch(/aren’t counted/);
  });

  it("leaves days 0 to 3 to the others, unless none of them has any wind", () => {
    const only = [usual[2]!, ...series.slice(3)];
    expect(judge(only, 0)).toEqual(judge([usual[2]!], 0));
    expect(judge(series.slice(3), 0)!.models).toBe(2);
  });

  it("never lets a stand-in without a fit of its own decide a day", () => {
    const raw = series.slice(3).map((s) => ({ ...s, unfitted: true, gust: model(s.key, 75, 5).speed! }));
    const usualOnly = judge([usual[2]!], 1)!;
    expect(judge([usual[2]!, ...raw], 1)).toEqual(usualOnly);
    expect(judge(raw, 1)).toBeNull();
  });

  it("lets an uncounted gust over the limit stop a great day, and says it", () => {
    const gfs = { ...model("gfs", 5, 95), gust: model("gfs", 75, 5).speed! }, calm = judge(usual, 0)!;
    const v = judge([...usual, gfs], 0)!;
    expect({ ...v, great: true, uncountedPeak: null }).toEqual(calm);
    expect([calm.great, v.great, uncountedText(v)]).toEqual([true, false, "GFS alone: gusts to 75"]);
    expect(judge([...usual, { ...gfs, gust: gfs.gust.map(() => 54) }], 0)).toEqual(calm);
  });
});

describe("spotVerdict: the list row, the pin card and the spot view give one answer", () => {
  // a pin that names a reference station (two models take its fit; RDPS has none there, so takes the general fit and the
  // valley's turn); one model is a gusty outlier
  const R = 6378137, GRID = { nx: 4, ny: 4, xmin: -12880000, ymin: 6600000, xmax: -12872000, ymax: 6608000 };
  const lat = (Math.atan(Math.sinh((GRID.ymax - 3000) / R)) * 180) / Math.PI, lng = ((GRID.xmin + 3000) / R) * (180 / Math.PI);
  const KEYS = ["2026122619", "2026122620"], at = Date.parse("2026-12-26T19:00:00Z");
  const hours = Object.fromEntries(KEYS.map((k) => [k, ["2026122612", 7]]));
  const WINDS: Record<string, [u: number, gust: number]> = { hrdps: [500, 800], rdps: [700, 900], ecmwf: [1500, 2200] }; // cm/s, from the west
  const manifest = indexModels({ updated: "v", wind_scale: 100, series_block: 8, grid: GRID,
    models: Object.fromEntries(Object.keys(WINDS).map((k) => [k, { label: k, hours: { ...hours }, gust: { ...hours } }])) } as unknown as Manifest);
  const bytes = (path: string) => {
    const [, k, gust] = /series\/(\w+)\/(g?)/.exec(path)!, n = gust ? 1 : 4, out = new Int16Array(KEYS.length * 64 * n);
    for (let i = 0; i < out.length; i += n) out[i] = WINDS[k!]![gust ? 1 : 0];
    return new Uint8Array(out.buffer);
  };
  const terrain = { de: 0, dn: 1, slope: 10, elev: 1700 };
  const pin = { id: "p", name: "P", lat, lng, station: "ref", preferred: ["W" as const], acceptable: ["W" as const, "SW" as const] };
  const stations = [{ id: "ref", name: "Ref", lat, lng: lng + 0.02, elev: 1700, times: [], spd: [], dir: [], gust: [] }] as unknown as Station[];
  const calib = { models: Object.fromEntries(Object.keys(WINDS).map((k) => [k, {
    global: { ready: true, wmax: 0, lo: 1500, hi: 2500, scale: 1, n: 500, n_stations: 3 },
    stations: k === "rdps" ? {} : { ref: { use: true, ready: true, w: 0, scale: 1.2, w_fit: 0, scale_fit: 1.2, weight: 0.9, dir: 0, n: 500, mae: {} } },
    valley_turn: { ready: true, rule: { k: 0.5, hmin: null, s0: null, gain: 2, n: 40, worse: 5 } },
  }])) } as unknown as CalibFile;
  const axes = { r_km: 3, pins: { p: { axis: 45, amp: 1, hmean: 500 } } } as unknown as AxisFile;

  afterAll(() => vi.unstubAllGlobals());

  it("matches word, speed, direction and gust across the two ways the series are built", async () => {
    vi.stubGlobal("fetch", async (url: string) => new Response(bytes(url) as BodyInit));
    const [nx, ny] = toNorm(lng, lat), choice = choiceOf(3, false);
    const fits = spotFits(manifest, { lat, lng, terrain, pinId: "p", stationId: null }, pin, stations, calib, emptyTune(), axes, null);
    // the list and the cards: what hooks/useSpotSeries builds from the files, given only what the hook is given
    const f = spotFiles(manifest, Object.keys(WINDS), nx, ny, false, bytes);
    expect(f.state).toBe("ready");
    const spot = mergeSpots([pin])[0]!;
    const built = builtSeries(manifest, f.build(), spot, terrain, choice, { stations, calib, tune: emptyTune(), axes, wnFile: null });
    const list = spotVerdict(built, spot, at, at)!;
    // the spot view (lib/point pointSeries), which knows the directions through dirsAt
    const { series } = await pointSeries(manifest, nx, ny, terrain, choice, null, null, fits);
    const view = spotVerdict(series, { lat, lng, ...dirsAt(pin, lat, lng) }, at, at)!;
    const shown = (v: typeof list) => [v.word, Math.round(v.speed), Math.round(v.from), Math.round(v.gust!)];
    expect(shown(list)).toEqual(shown(view));
    // the card shows the same answer
    expect(glyphText(cardInfo(terrain, 4, list, null, false)).slice(0, 2))
      .toEqual([`${view.word} · ${Math.round(view.speed)} km/h`, expect.stringContaining(`gusts ${Math.round(view.gust!)}`)]);
    // the list row itself shows that speed, not another model's
    const info = cardInfo(terrain, 4, list, null, false);
    const row = renderToStaticMarkup(createElement(PinsTab, {
      hidden: false, api: { ok: true, local: [], uploading: false } as unknown as PinsApi, spots: [spot], views: new Map([[spot.id, { terrain, info }]]),
      states: new Map(), bearing: 0, range: [15, 40] as const, s: parseSettings(""), set: () => {}, dismissed: new Set<string>(),
      setDismissed: () => {}, onOpen: () => {}, onAdd: async () => true, toast: () => {},
    }));
    expect(row).toContain(`<b>${Math.round(view.speed)}</b> km/h`);
    // the middle model (RDPS, 25 km/h, turned toward the valley), and the outlier's gusts
    expect(fits.hrdps!.ref).toBeTruthy();
    expect(shown(list)).toEqual(["Good light", 25, 248, 95]);
    expect(list.outlier).toBeGreaterThan(60);
  });
});
