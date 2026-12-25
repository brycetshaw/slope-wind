import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Cell } from "../components/Outlook";
import { SpotSummary } from "../components/SpotSummary";
import { dayStart } from "./chart";
import { indexModels, toNorm } from "./data";
import { daylightLeft, limiter, loadSpot, outlookCells, outlookDays, rankOutlook, spotSeries } from "./outlook";
import { choiceOf } from "./pipeline";
import { pointSeries, spotFits } from "./point";
import { mergeSpots } from "./spots";
import { dirsAt, judgeDay } from "./spotsummary";
import type { ChartSeries, Manifest } from "./types";
import type { DayVerdict } from "./verdict";

const H = 3600e3;
const KEYS = ["2026122612", "2026122613", "2026122614"];
const hours = Object.fromEntries(KEYS.map((k) => [k, ["2026122600", 12]]));
const R = 6378137, lngOf = (x: number) => (x / R) * (180 / Math.PI), latOf = (y: number) => (Math.atan(Math.sinh(y / R)) * 180) / Math.PI;
const GRID = { nx: 16, ny: 16, xmin: -12900000, ymin: 6600000, xmax: -12868000, ymax: 6632000 };
const manifest = indexModels({
  updated: "u", wind_scale: 100, series_block: 8, grid: GRID,
  models: { hrdps: { label: "HRDPS", hours: { ...hours }, gust: { ...hours }, cloud: { ...hours } }, rrfs: { label: "RRFS", hours: { ...hours } } },
} as unknown as Manifest);
/** A point in the middle of grid cell (cx + .5, cy + .5); cell 7 straddles the 8-cell blocks. */
const at = (cx: number, cy: number) => {
  const lng = lngOf(GRID.xmin + (cx + 0.9) * 2000), lat = latOf(GRID.ymax - (cy + 0.9) * 2000);
  return { lat, lng, n: toNorm(lng, lat) };
};
const terrain = { de: 1, dn: 0, slope: 10, elev: 2100 };

/** A block file whose values differ by hour, cell and channel; some gusts missing (-1). */
function file(path: string): Uint8Array {
  const [, prefix, bx, by] = /\/([gc]?)(\d+)_(\d+)\.bin$/.exec(path)!;
  const n = prefix === "g" ? 1 : 4, out = new Int16Array(KEYS.length * 64 * n);
  for (let i = 0; i < out.length; i++) {
    const t = Math.floor(i / (64 * n)), c = Math.floor(i / n) % 64, x = +bx * 8 + (c % 8), y = +by * 8 + Math.floor(c / 8);
    out[i] = prefix === "g" ? (x === 3 && t === 2 ? -1 : 900 + x * 20 + y + t * 100) : prefix === "c" ? (x + y + t) % 100 : 200 + x * 17 + y * 5 + t * 40 + (i % n) * 90;
  }
  return new Uint8Array(out.buffer);
}
const read: string[] = [];
beforeAll(() => vi.stubGlobal("fetch", async (url: string) => new Response(file(url) as BodyInit)));
afterAll(() => vi.unstubAllGlobals());

it("gives a spot the same series as the point view, reading each block file once for the spots in it", async () => {
  const cache = new Map<string, Promise<Uint8Array>>();
  let running = 0, most = 0;
  const limit = limiter(3);
  const get = (path: string) => {
    let p = cache.get(path);
    if (!p) {
      p = limit(async () => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 1));
        read.push(path);
        running--;
        return file(`data/${path}`);
      });
      cache.set(path, p);
    }
    return p;
  };
  const spots = [at(2, 2), at(4, 3), at(7, 7)];
  const raws = await Promise.all(spots.map((s) => loadSpot(manifest, get, ["hrdps", "rrfs"], s.n[0], s.n[1], true)));
  // two spots share a block; the third needs that one and the three around it: 4 blocks x (3 HRDPS + 1 RRFS files)
  expect(read.length).toBe(16);
  expect(new Set(read).size).toBe(16);
  expect(most).toBe(3);

  const choice = choiceOf(3, true);
  for (const [i, s] of spots.entries()) {
    const fits = spotFits(manifest, { lat: s.lat, lng: s.lng, terrain, pinId: "p", stationId: null }, null, [], null, null, null, null);
    const mine = spotSeries(manifest, raws[i]!, terrain, choice, null, fits);
    const view = (await pointSeries(manifest, s.n[0], s.n[1], terrain, choice, null, null, fits)).series;
    for (const k of ["hrdps", "rrfs"]) {
      const a = mine.find((x) => x.key === k)!, b = view.find((x) => x.key === k)!;
      for (const f of ["times", "speed", "from", "gust", "ctimes", "cloud"] as const) expect(a[f], `${k} ${f}`).toEqual(b[f]);
    }
    expect(mine[1]!.gust).toBeUndefined(); // no gusts: unknown, not calm
  }
});

it("leaves a failed or mismatched file's part out and says so, as the point view does", async () => {
  const s = at(2, 2);
  const noGust = await loadSpot(manifest, async (p) => { if (p.includes("/g")) throw new Error("HTTP 500"); return file(`data/${p}`); }, ["hrdps"], s.n[0], s.n[1], true);
  expect(noGust).toMatchObject({ failed: true, models: { hrdps: { gust: null } } });
  // the ingest has rewritten one model's files and not yet the manifest: the other models still stand
  const half = await loadSpot(manifest, async (p) => (p.includes("hrdps") ? new Uint8Array(2) : file(`data/${p}`)), ["hrdps", "rrfs"], s.n[0], s.n[1], false);
  expect(half).toMatchObject({ failed: true, stale: true });
  expect(Object.keys(half.models)).toEqual(["rrfs"]);
  await expect(loadSpot(manifest, async () => new Uint8Array(2), ["hrdps"], s.n[0], s.n[1], false)).rejects.toThrow("stale");
});

it("counts local days across a clock change", () => {
  // a past spring: Alberta's clocks stopped changing in 2026
  const days = outlookDays(Date.parse("2025-03-08T20:00:00Z"), 3);
  expect(days.map((d) => (d.t1 - d.t0) / H)).toEqual([24, 23, 24]);
  expect(new Date(days[0]!.t0).toISOString()).toBe("2025-03-08T07:00:00.000Z");
});

it("puts the most great days first, then good ones, then good wind with no directions saved, then the soonest", () => {
  const day = (kind: "great" | "good" | "open" | "none" | "wrong"): DayVerdict =>
    ({ word: kind === "none" ? "Too light" : "Good", suits: kind === "wrong" ? "not" : kind === "open" ? "unknown" : "acceptable", great: kind === "great" }) as DayVerdict;
  const rows = {
    wrong: [day("wrong"), day("wrong")], open: [day("open"), day("open")], late: [day("none"), day("good")],
    soon: [day("good"), day("none")], two: [day("good"), day("good")], great: [day("none"), day("great")],
    both: [day("open"), day("good")],
  };
  const order = rankOutlook(Object.entries(rows).map(([id, days]) => ({ id, days }))).map((r) => r.id);
  expect(order).toEqual(["great", "two", "both", "soon", "late", "open", "wrong"]);
});

it("gives each day the word, time and great mark of the spot view's day strip, today from now on", () => {
  const today = dayStart(Date.parse("2026-12-26T19:00:00Z")), now = today + 13 * H;
  const spot = mergeSpots([{ id: "p", name: "Test pin", lat: 51.05, lng: -115.18, acceptable: ["W"] }])[0]!;
  // by day: a good morning that is over, then by 2nd model: gusts make it strong, then blow it out, a wrong
  // direction, and a day the forecast ends in
  const model = (key: string, step: number, hoursOut: number, at: (day: number, h: number) => [number, number, number]): ChartSeries => {
    const times = Array.from({ length: Math.floor(hoursOut / step) + 1 }, (_, i) => today + i * step * H);
    const v = times.map((t) => at(Math.floor((t - today) / (24 * H)), ((t - today) / H) % 24));
    return { key, label: key, color: "", times, speed: v.map((x) => x[0]), gust: v.map((x) => x[1]), from: v.map((x) => x[2]), ctimes: times, cloud: times.map(() => 5) };
  };
  const series = [
    model("a", 1, 30, (d, h) => (d === 0 && h < 12 ? [28, 32, 270] : [15, 18, 270])),
    model("b", 3, 4 * 24 + 12, (d) => [14, [20, 42, 60, 25, 20][d]!, d === 3 ? 90 : 270]),
  ];

  const days = outlookDays(now, 6), cells = outlookCells(series, spot, days, now);
  const chipsCall = days.map((d) => judgeDay(series, { lat: spot.lat, lng: spot.lng, ...dirsAt(spot.pin, spot.lat, spot.lng) }, d.t0, d.t1, now));
  expect(cells.map((c) => c?.at)).toEqual(chipsCall.map((c) => c?.at));

  // both drawn: the word and the sun as they read on screen
  vi.useFakeTimers({ now });
  const view = renderToStaticMarkup(createElement(SpotSummary, { lat: spot.lat, lng: spot.lng, pin: spot.pin, series, t: now, setTime: () => {}, loading: false, failed: false, wx: null, labels: {} }));
  vi.useRealTimers();
  const chips = [...view.slice(view.indexOf('class="ss-days"')).matchAll(/<button.*?<\/button>/g)]
    .map(([chip]) => ({ word: /<b>(.*?)<\/b>/.exec(chip)![1], great: chip.includes("ss-sun") }));
  const drawn = cells.flatMap((d, i) => {
    if (!d) return [];
    const html = renderToStaticMarkup(createElement(Cell, { d, day: String(i), oneModel: false, over: false, onOpen: () => {} }));
    const words = [...html.matchAll(/<span class="ol-word">(.*?)<\/span>/g)].map((w) => w[1]!.replace(/<svg.*<\/svg>/, ""));
    const great = html.includes("ol-cell great");
    return [{ word: great ? words[1] ?? "Good" : words[0], great }];
  });
  expect(drawn).toEqual(chips);
  expect(chips).toEqual([
    { word: "Light", great: false }, { word: "Strong gusts", great: true }, { word: "Gusted out", great: false },
    { word: "Light", great: false }, { word: "Light", great: false },
  ]);
});

it("knows when today has no daylight left", () => {
  const day = outlookDays(Date.parse("2026-12-26T19:00:00Z"), 1)[0]!;
  expect([10, 16, 20].map((h) => daylightLeft(day.t0 + h * H, day.t1, 51.05, -115.18))).toEqual([true, true, false]);
});
