import { describe, expect, it } from "vitest";
import { readSeries } from "./queries";
import type { ChartSeries, Manifest } from "../lib/types";

const MODELS = ["a", "b", "c", "d", "e"];
const model = { keys: ["2026122500"], gustKeys: ["2026122500"] };
const manifest = (updated: string) => ({
  updated, series_block: 8, grid: { xmin: -13e6, xmax: -12.9e6, ymin: 6.5e6, ymax: 6.6e6, nx: 64, ny: 64 },
  models: Object.fromEntries(MODELS.map((k) => [k, model])),
}) as unknown as Manifest;
const full = (key: string): ChartSeries => ({ key, label: key, color: "", times: [0], speed: [10], from: [270], gust: [20] });
const answer = (series: ChartSeries[]) => () => Promise.resolve({ series });
const choice = { base: "10m" as const, on: new Set<never>() };
const offline = () => Promise.reject(new Error("offline"));
// a point in the middle of a block, so each model and kind is one file
const [NX, NY] = [0.1765, 0.3371];
const gustless = (k: string) => (k === "b" ? { ...full(k), gust: undefined } : full(k));

describe("re-reading a spot's series", () => {
  it("keeps all five models when the network is gone at the re-read", async () => {
    const first = await readSeries(undefined, "q", manifest("1"), NX, NY, choice, answer(MODELS.map(gustless)));
    const again = await readSeries(first, "q", manifest("1"), NX, NY, choice, answer([]), offline);
    expect(again.series).toBe(first.series);
    // nor does a new manifest whose files can't be read
    const next = await readSeries(first, "q2", manifest("2"), NX, NY, choice, answer([]));
    expect(next.series.map((s) => s.speed)).toEqual(MODELS.map(() => [10]));
  });

  it("asks only for the file that failed, then fills it in", async () => {
    const asked: string[] = [];
    let held = await readSeries(undefined, "q", manifest("1"), NX, NY, choice, answer(MODELS.map(gustless)));
    const length = held.missing[0]![0]!.length;
    expect(held.missing.flat()).toHaveLength(1);
    held = await readSeries(held, "q", manifest("1"), NX, NY, choice, answer([]), (p) => { asked.push(p); return offline(); });
    expect(asked).toEqual([expect.stringMatching(/^series\/b\/g/)]);
    held = await readSeries(held, "q", manifest("1"), NX, NY, choice, answer(MODELS.map(full)), () => Promise.resolve(new Uint8Array(length)));
    expect(held.series[1]!.gust).toEqual([20]);
    expect(held.missing).toEqual([]);
  });
});
