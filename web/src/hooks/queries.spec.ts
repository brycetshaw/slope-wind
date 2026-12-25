import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearFiles, file, holdSpot, onStaleFile } from "../lib/data";
import { choiceOf } from "../lib/pipeline";
import { pointSeries } from "../lib/point";
import type { Manifest } from "../lib/types";
import { viewSeries, type Shown } from "./queries";

const MODELS = ["a", "b"];
const manifest = (updated: string) => ({
  updated, wind_scale: 100, series_block: 8, grid: { xmin: -13e6, xmax: -12.9e6, ymin: 6.5e6, ymax: 6.6e6, nx: 64, ny: 64 },
  models: Object.fromEntries(MODELS.map((k) => [k, {
    label: k, hours: {}, keys: ["h"], times: [0], gustKeys: ["h"], gustTimes: [0], metKeys: [], cloudKeys: [],
  }])),
}) as unknown as Manifest;
// a point in the middle of a block, so each model and kind is one file
const terrain = { de: 1, dn: 0, slope: 10, elev: 2000 }, choice = choiceOf(0, false);

let down: RegExp | null;
let asked: string[];
beforeEach(() => {
  down = null;
  asked = [];
  clearFiles();
  vi.useFakeTimers({ now: 0 });
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url.replace("data/series/", ""));
    return down?.test(url) ? new Response("", { status: 502 }) : new Response(new Int16Array(/\/g\d/.test(url) ? 64 : 256).fill(500));
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const view = (shown: Shown | null, updated: string) => viewSeries(shown, manifest(updated), choice,
  async (m) => (await pointSeries(m, 0.1765, 0.3371, terrain, choice, null)).series);
const after = (s: number) => vi.advanceTimersByTime(s * 1000);

it("asks only for the file that failed, and keeps the rest when everything is gone", async () => {
  down = /b\/g\d/;
  const first = await view(null, "1");
  expect(first.missing).toEqual({ wind: [], gust: ["b"], other: [] });
  asked = [];
  after(30);
  down = /./;
  const offline = await view(first, "1");
  expect(asked).toEqual([expect.stringMatching(/^b\/g/)]);
  expect(offline.series.map((s) => !!s.speed)).toEqual([true, true]);
  after(60);
  down = null;
  expect((await view(first, "1")).missing.gust).toEqual([]);
});

it("shows one manifest: the old one until the new one is whole, or has been waited for", async () => {
  const old = await view(null, "1");
  down = /b\/g\d/;
  const waiting = await view(old, "2");
  expect([waiting.manifest.updated, waiting.missing.gust]).toEqual(["1", []]);
  after(30);
  const switched = await view(waiting, "2");
  expect([switched.manifest.updated, switched.missing.gust]).toEqual(["2", ["b"]]);
});

it("stays on the old manifest while there is no wind from the new one, also with another choice of corrections", async () => {
  let shown = await view(null, "1");
  down = /./;
  for (const s of [0, 30, 120]) { after(s); shown = await view(shown, "2"); }
  asked = [];
  expect([shown.manifest.updated, shown.series.filter((s) => s.speed).length]).toEqual(["1", 2]);
  expect(asked).toEqual([]);
});

it("asks for a failing file at most four times in five minutes", async () => {
  down = /./;
  let shown = await view(null, "1");
  for (let s = 1; s <= 300; s++) { after(1); shown = await view(shown, "1"); }
  expect(asked.filter((u) => u.startsWith("a/g"))).toHaveLength(4);
});

it("never drops what the open view shows, however much else is read while a new manifest fails", async () => {
  let shown = await view(null, "1");
  const release = holdSpot(shown.manifest, 0.1765, 0.3371);
  // far more than the files kept: another tab's reading, then the new manifest's files failing
  vi.stubGlobal("fetch", async (url: string) => (url.includes("other") ? new Response(new Uint8Array(1e6)) : new Response("", { status: 502 })));
  for (let i = 0; i < 80; i++) await file("2", `series/other/${i}_0.bin`, 1e6);
  for (const s of [0, 30, 120]) { after(s); shown = await view(shown, "2"); }
  expect([shown.manifest.updated, shown.series.filter((s) => s.speed).length]).toEqual(["1", 2]);
  release();
});

it("asks for the manifest once per manifest and round, however many files have the wrong length", async () => {
  let reads = 0;
  onStaleFile(() => reads++);
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(2)));
  const all = () => Promise.all(Array.from({ length: 30 }, (_, i) => file("1", `series/a/${i}_0.bin`, 4).catch(() => {})));
  await all();
  await all(); // within the wait: nothing is read
  expect(reads).toBe(1);
  after(30);
  await all();
  expect(reads).toBe(2);
});
