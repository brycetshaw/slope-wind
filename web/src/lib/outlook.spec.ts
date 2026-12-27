import { clearFiles } from "./data";
import { environmentManager, focusManager, QueriesObserver, QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Cell } from "../components/Outlook";
import { SpotSummary } from "../components/SpotSummary";
import { dayStart } from "./chart";
import { indexModels, toNorm } from "./data";
import { blockQuery, daylightLeft, limiter, outlookCells, outlookDays, rankOutlook, reader, spotFiles, spotSeries, type Block } from "./outlook";
import { choiceOf } from "./pipeline";
import { pointSeries, spotFits } from "./point";
import { mergeSpots } from "./spots";
import { dirsAt, judgeDay, spotVerdict } from "./spotsummary";
import type { ChartSeries, Manifest } from "./types";
import type { DayVerdict } from "./verdict";

const H = 3600e3;
const KEYS = ["2026122612", "2026122613", "2026122614"];
const hours = Object.fromEntries(KEYS.map((k) => [k, ["2026122600", 12]]));
const R = 6378137, lngOf = (x: number) => (x / R) * (180 / Math.PI), latOf = (y: number) => (Math.atan(Math.sinh(y / R)) * 180) / Math.PI;
const GRID = { nx: 16, ny: 16, xmin: -12900000, ymin: 6600000, xmax: -12868000, ymax: 6632000 };
const manifest = indexModels({
  updated: "u", wind_scale: 100, series_block: 8, grid: GRID,
  models: { hrdps: { label: "HRDPS", hours: { ...hours }, gust: { ...hours }, cloud: { ...hours }, met: { ...hours } }, rrfs: { label: "RRFS", hours: { ...hours } } },
} as unknown as Manifest);
/** A point in the middle of grid cell (cx + .5, cy + .5); cell 7 straddles the 8-cell blocks. */
const at = (cx: number, cy: number) => {
  const lng = lngOf(GRID.xmin + (cx + 0.9) * 2000), lat = latOf(GRID.ymax - (cy + 0.9) * 2000);
  return { lat, lng, n: toNorm(lng, lat) };
};
const terrain = { de: 1, dn: 0, slope: 10, elev: 2100 };

/** A block file whose values differ by hour, cell and channel; some gusts missing (-1). */
let file = (path: string): Uint8Array => {
  if (path.endsWith("hgt.bin")) return new Uint8Array(new Int16Array(GRID.nx * GRID.ny).fill(1800).buffer);
  const [, prefix, bx, by] = /\/([gcm]?)(\d+)_(\d+)\.bin$/.exec(path)!;
  const n = prefix === "g" ? 1 : 4, out = new Int16Array(KEYS.length * 64 * n);
  for (let i = 0; i < out.length; i++) {
    const t = Math.floor(i / (64 * n)), c = Math.floor(i / n) % 64, x = +bx * 8 + (c % 8), y = +by * 8 + Math.floor(c / 8);
    out[i] = prefix === "g" ? (x === 3 && t === 2 ? -1 : 900 + x * 20 + y + t * 100) : prefix === "c" ? (x + y + t) % 100 : 200 + x * 17 + y * 5 + t * 40 + (i % n) * 90;
  }
  return new Uint8Array(out.buffer);
};
/** Files that answer HTTP 500, for both the point view and the outlook. */
let broken: (path: string) => boolean = () => false;
beforeAll(() => vi.stubGlobal("fetch", async (url: string) => (broken(url) ? new Response(null, { status: 500 }) : new Response(file(url) as BodyInit))));
afterAll(() => vi.unstubAllGlobals());

const get = async (path: string) => {
  if (broken(`data/${path}`)) throw new Error("HTTP 500");
  return file(`data/${path}`);
};
/** A spot's files read as the hooks read them: a block query each, until none is waited for. */
async function load(models: string[], s: ReturnType<typeof at>, client = new QueryClient(), read = get, limit = limiter(6)) {
  for (;;) {
    const f = spotFiles(manifest, models, s.n[0], s.n[1], true, reader(client, "u"));
    if (f.state !== "waiting") return f;
    await Promise.all(f.want.map((b) => client.fetchQuery(blockQuery("u", b, read, limit, () => {})).catch(() => {})));
  }
}
const choice = choiceOf(3, true);
const fitsAt = (s: ReturnType<typeof at>) =>
  spotFits(manifest, { lat: s.lat, lng: s.lng, terrain, pinId: "p", stationId: null }, null, [], null, null, null, null);
/** The outlook's series and the point view's, for the same spot. */
async function both(s: ReturnType<typeof at>, client?: QueryClient, read = get, limit?: ReturnType<typeof limiter>) {
  const f = await load(["hrdps", "rrfs"], s, client, read, limit), fits = fitsAt(s);
  return {
    failed: f.build().failed,
    mine: spotSeries(manifest, f.build(), terrain, choice, null, fits),
    view: (await pointSeries(manifest, s.n[0], s.n[1], terrain, choice, null, null, fits)).series,
  };
}
const FIELDS = ["times", "speed", "from", "gust", "ctimes", "cloud"] as const;

it("gives a spot the same series as the point view, reading each block file once for the spots in it", async () => {
  const client = new QueryClient(), limit = limiter(3), read: string[] = [];
  let running = 0, most = 0;
  const counted = async (path: string) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 1));
    read.push(path);
    running--;
    return file(`data/${path}`);
  };
  const spots = [at(2, 2), at(4, 3), at(7, 7)];
  await Promise.all(spots.map((s) => load(["hrdps", "rrfs"], s, client, counted, limit)));
  // two spots share a block; the third needs that one and the three around it: 4 blocks x (3 HRDPS + 1 RRFS files)
  expect(read.length).toBe(16);
  expect(new Set(read).size).toBe(16);
  expect(most).toBe(3);

  for (const s of spots) {
    const { mine, view } = await both(s, client, counted, limit);
    for (const k of ["hrdps", "rrfs"]) {
      const a = mine.find((x) => x.key === k)!, b = view.find((x) => x.key === k)!;
      for (const f of FIELDS) expect(a[f], `${k} ${f}`).toEqual(b[f]);
    }
    expect(mine[1]!.gust).toBeUndefined(); // no gusts: unknown, not calm
  }
});

it("keeps what the point view keeps when a file fails: the sky of a model without wind, if its weather loaded", async () => {
  broken = (p) => /hrdps\/\d+_\d+\.bin$/.test(p);
  clearFiles(); // the point view keeps what it read
  const sky = await both(at(10, 9));
  const a = sky.mine.find((x) => x.key === "hrdps")!, b = sky.view.find((x) => x.key === "hrdps")!;
  expect(sky.failed).toBe(true);
  for (const f of FIELDS) expect(a[f] ?? [], f).toEqual(b[f] ?? []);
  expect(a.cloud!.length).toBe(KEYS.length);
  // with the weather gone too, the point view has no HRDPS at all
  broken = (p) => /hrdps\/m?\d+_\d+\.bin$/.test(p);
  clearFiles();
  const none = await both(at(10, 5));
  expect([none.mine, none.view].map((s) => s.map((x) => x.key))).toEqual([["rrfs"], ["rrfs"]]);
  broken = () => false;
});

it("leaves a damaged wind or weather hour out, for the point view and the outlook alike, before interpolating", async () => {
  const s = at(3, 3), whole = await both(s);
  const want = whole.view[0]!;
  // the second hour is damaged in one of the four cells around the spot, in the wind and in the weather
  const sound = file;
  file = (path) => {
    const b = sound(path);
    if (/hrdps\/m?0_0\.bin$/.test(path)) new Int16Array(b.buffer).fill(-32768, (64 + 3 * 8 + 4) * 4, (64 + 3 * 8 + 5) * 4);
    return b;
  };
  clearFiles();
  const holed = await both(s);
  file = sound;
  const times = [want.times[0]!, want.times[2]!];
  for (const series of [holed.view[0]!, holed.mine[0]!]) {
    expect(series.times).toEqual(times);
    expect(series.speed).toEqual([want.speed![0], want.speed![2]]);
  }
  // the list's answer at the missing hour comes from its neighbours, as the point view's does, not from a calm
  const spot = { lat: s.lat, lng: s.lng, ...dirsAt(null, s.lat, s.lng) }, when = want.times[1]!;
  const answer = spotVerdict(holed.mine, spot, when, when);
  expect(answer).toEqual(spotVerdict(holed.view, spot, when, when));
  expect(answer!.speed).toBeGreaterThan(0);
  expect(holed.view[0]!.wtimes).toEqual(times);
  expect(holed.view[0]!.temp).toEqual([want.temp![0], want.temp![2]]);
  clearFiles();
});

/** Block queries watched as the hooks watch them, noting when (s) each file was read. */
function watch(read: (path: string) => Uint8Array, limit = limiter(6)) {
  environmentManager.setIsServer(() => false); // otherwise react-query runs no timers in node
  vi.useFakeTimers({ now: 0 });
  const client = new QueryClient(), seen: Record<string, number[]> = {};
  const queries = (updated: string, paths: string[]) => paths.map((path) => blockQuery(updated, { path, length: 2 } as Block,
    async (p) => {
      (seen[`${updated} ${p}`] ??= []).push(Date.now() / 1000);
      await new Promise((r) => setTimeout(r, 1000));
      return read(p);
    }, limit, () => {}));
  return { client, seen, queries };
}

it("reads a failed or wrong-length file again, ever later, while asked for and the page is visible", async () => {
  let right = false;
  const { client, seen, queries } = watch((p) => new Uint8Array(p === "bad" && !right ? 4 : 2));
  const observer = new QueriesObserver(client, queries("u", ["good", "bad"]));
  const stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(300e3);
  expect(reader(client, "u")("bad")).toBeNull(); // the wrong length is never kept
  expect(seen["u bad"]).toEqual([0, 31, 92, 213]);
  focusManager.setFocused(false);
  await vi.advanceTimersByTimeAsync(600e3);
  expect(seen["u bad"]!.length).toBe(4);
  focusManager.setFocused(undefined);
  right = true;
  await vi.advanceTimersByTimeAsync(600e3);
  expect(reader(client, "u")("bad")).toHaveLength(2);
  expect([seen["u good"]!.length, seen["u bad"]!.length]).toEqual([1, 5]);
  stop();
  vi.useRealTimers();
});

it("drops queued reads when nothing asks for them any more, or a new manifest does instead", async () => {
  const { client, seen, queries } = watch(() => new Uint8Array(2), limiter(1));
  const observer = new QueriesObserver(client, queries("u", ["a", "b", "c"]));
  const stop = observer.subscribe(() => {});
  observer.setQueries(queries("v", ["a", "b"]));
  await vi.advanceTimersByTimeAsync(2500);
  expect(Object.keys(seen)).toEqual(["u a", "v a", "v b"]);
  stop();
  await vi.advanceTimersByTimeAsync(10e3);
  const again = new QueriesObserver(client, queries("w", ["a", "b"]));
  const done = again.subscribe(() => {});
  done();
  await vi.advanceTimersByTimeAsync(10e3);
  expect(Object.keys(seen)).toEqual(["u a", "v a", "v b", "w a"]); // only what was already being read
  vi.useRealTimers();
});

it("counts local days across a clock change", () => {
  // a past spring: Alberta's clocks stopped changing in 2026
  const days = outlookDays(Date.parse("2025-03-08T20:00:00Z"), 3);
  expect(days.map((d) => (d.t1 - d.t0) / H)).toEqual([24, 23, 24]);
  expect(new Date(days[0]!.t0).toISOString()).toBe("2025-03-08T07:00:00.000Z");
});

it("puts the most great days first, then good ones, then good wind with no directions saved, then the soonest", () => {
  const day = (kind: "great" | "good" | "open" | "none" | "wrong"): DayVerdict =>
    ({ word: kind === "none" ? "Too light" : "Good light", suits: kind === "wrong" ? "not" : kind === "open" ? "unknown" : "acceptable", great: kind === "great" }) as DayVerdict;
  const rows = {
    wrong: [day("wrong"), day("wrong")], open: [day("open"), day("open")], late: [day("none"), day("good")],
    soon: [day("good"), day("none")], two: [day("good"), day("good")], great: [day("none"), day("great")],
    both: [day("open"), day("good")],
  };
  const order = rankOutlook(Object.entries(rows).map(([id, days]) => ({ id, days }))).map((r) => r.id);
  expect(order).toEqual(["great", "two", "both", "soon", "late", "open", "wrong"]);
});

it("gives each day the word, gust warning, time and great mark of the spot view's day strip, today from now on", () => {
  const today = dayStart(Date.parse("2026-12-26T19:00:00Z")), now = today + 13 * H;
  const spot = mergeSpots([{ id: "p", name: "Test pin", lat: 51.05, lng: -115.18, acceptable: ["W"] }])[0]!;
  // by day: a good morning that is over, then by 2nd model: a great day, a very gusty one, a wrong
  // direction, and a day the forecast ends in
  const model = (key: string, step: number, hoursOut: number, at: (day: number, h: number) => [number, number, number]): ChartSeries => {
    const times = Array.from({ length: Math.floor(hoursOut / step) + 1 }, (_, i) => today + i * step * H);
    const v = times.map((t) => at(Math.floor((t - today) / (24 * H)), ((t - today) / H) % 24));
    return { key, label: key, color: "", times, speed: v.map((x) => x[0]), gust: v.map((x) => x[1]), from: v.map((x) => x[2]), ctimes: times, cloud: times.map(() => 5) };
  };
  const series = [
    model("a", 1, 30, (d, h) => (d === 0 && h < 12 ? [28, 32, 270] : [15, 18, 270])),
    model("b", 3, 4 * 24 + 12, (d) => [d === 1 || d === 2 ? 25 : 14, [20, 42, 60, 25, 20][d]!, d === 3 ? 90 : 270]),
  ];

  const days = outlookDays(now, 6), cells = outlookCells(series, spot, days, now);
  const chipsCall = days.map((d) => judgeDay(series, { lat: spot.lat, lng: spot.lng, ...dirsAt(spot.pin, spot.lat, spot.lng) }, d.t0, d.t1, now));
  expect(cells.map((c) => c?.at)).toEqual(chipsCall.map((c) => c?.at));

  // both drawn: the word and the sun as they read on screen
  vi.useFakeTimers({ now });
  const view = renderToStaticMarkup(createElement(SpotSummary, { lat: spot.lat, lng: spot.lng, pin: spot.pin, series, t: now, setTime: () => {}, loading: false, failed: false, wx: null, labels: {} }));
  vi.useRealTimers();
  const BADGE = /gust-badge[^>]*>(.*?)</;
  const chips = [...view.slice(view.indexOf('class="ss-days"')).matchAll(/<button.*?<\/button>/g)]
    .map(([chip]) => ({ word: /<b>(.*?)<\/b>/.exec(chip)![1], gusty: BADGE.exec(chip)?.[1], great: chip.includes("ss-sun") }));
  const drawn = cells.flatMap((d, i) => {
    if (!d) return [];
    const html = renderToStaticMarkup(createElement(Cell, { d, day: String(i), oneModel: false, over: false, onOpen: () => {} }));
    const words = [...html.matchAll(/<span class="ol-word">(.*?)<\/span>/g)].map((w) => w[1]!.replace(/<svg.*<\/svg>/, ""));
    const great = html.includes("ol-cell great");
    return [{ word: great ? /<span class="ol-sub">(.*?)</.exec(html)![1] : words[0], gusty: BADGE.exec(html)?.[1], great }];
  });
  expect(drawn).toEqual(chips);
  expect(chips).toEqual([
    { word: "Light", great: false }, { word: "Good light", great: true }, { word: "Good light", gusty: "Very gusty", great: false },
    { word: "Light", great: false }, { word: "Light", great: false },
  ]);
});

it("says big gusts on the chip and in the cell, whether or not the verdict's own hour has them", () => {
  const today = dayStart(Date.parse("2026-12-26T19:00:00Z")), now = today + 7 * H;
  const spot = mergeSpots([{ id: "p", name: "Test pin", lat: 51.05, lng: -115.18 }])[0]!;
  const times = Array.from({ length: 24 }, (_, h) => today + h * H);
  // mean 9 all day, gusts of 52 from `from` o'clock: the verdict speaks for 14:00
  const drawn = (from: number) => {
    const series: ChartSeries[] = [{ key: "a", label: "A", color: "", times, speed: times.map(() => 9), from: times.map(() => 270),
      gust: times.map((_, h) => (h >= from ? 52 : 30)) }];
    const d = outlookCells(series, spot, outlookDays(now, 1), now)[0]!;
    vi.useFakeTimers({ now });
    const chip = renderToStaticMarkup(createElement(SpotSummary, { lat: spot.lat, lng: spot.lng, pin: spot.pin, series, t: now, setTime: () => {}, loading: false, failed: false, wx: null, labels: {} }));
    vi.useRealTimers();
    return { d, chip: chip.slice(chip.indexOf('class="ss-days"')), cell: renderToStaticMarkup(createElement(Cell, { d, day: "Today", oneModel: false, over: false, onOpen: () => {} })) };
  };
  const own = drawn(14);
  expect(own.chip).toContain("<span>gusts 52</span>");
  expect(own.cell).toContain("<span>g52</span>");
  const later = drawn(15);
  expect(later.d).toMatchObject({ word: "Too light", gust: 30, peakGust: 52, peakGustAt: today + 15 * H });
  expect(later.chip).toContain("<span>peak gust 52</span>");
  expect(later.cell).toContain(">peak 52</span>");
  expect(later.cell).toContain("Gusts to 52 km/h around 3");
});

it("knows when today has no daylight left", () => {
  const day = outlookDays(Date.parse("2026-12-26T19:00:00Z"), 1)[0]!;
  expect([10, 16, 20].map((h) => daylightLeft(day.t0 + h * H, day.t1, 51.05, -115.18))).toEqual([true, true, false]);
});

it("shows a far windier model or hour in the cell and on the chip, not only in the label", () => {
  const today = dayStart(Date.parse("2026-12-26T19:00:00Z")), now = today + 7 * H;
  const spot = mergeSpots([{ id: "p", name: "Test pin", lat: 51.05, lng: -115.18, acceptable: ["W"] }])[0]!;
  const times = Array.from({ length: 24 }, (_, h) => today + h * H);
  const one = (key: string, at: (h: number) => number): ChartSeries => ({ key, label: key, color: "", times, speed: times.map((_, h) => at(h)), from: times.map(() => 270) });
  const shown = (series: ChartSeries[]) => {
    vi.useFakeTimers({ now });
    const view = renderToStaticMarkup(createElement(SpotSummary, { lat: spot.lat, lng: spot.lng, pin: spot.pin, series, t: now, setTime: () => {}, loading: false, failed: false, wx: null, labels: {} }));
    vi.useRealTimers();
    const cell = renderToStaticMarkup(createElement(Cell, { d: outlookCells(series, spot, outlookDays(now, 1), now)[0]!, day: "Today", oneModel: false, over: false, onOpen: () => {} }));
    return [view.slice(view.indexOf('class="ss-days"')), cell.replace(/(title|aria-label)="[^"]*"/g, "")];
  };
  for (const html of shown([one("a", () => 25), one("b", () => 25), one("c", () => 80)])) expect(html).toContain(">up to 80<");
  for (const html of shown([one("a", (h) => (h < 12 ? 25 : 80))])) expect(html).toContain(">wind to 80<");
});
