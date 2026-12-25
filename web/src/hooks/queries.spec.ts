import { describe, expect, it } from "vitest";
import { readSeries, type Held } from "./queries";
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

const run = (held: Held | undefined, m: string, series: ChartSeries[], at = 0, file?: (p: string) => Promise<Uint8Array>) =>
  readSeries(held, "p", `q${m}`, manifest(m), NX, NY, choice, answer(series), file, at);
/** Each model's wind tells which manifest it came from. */
const from = (m: number) => (k: string): ChartSeries => ({ ...full(k), speed: [m] });
const speeds = (h: Held) => h.series.map((s) => s.speed?.[0] ?? null);

describe("re-reading a spot's series", () => {
  it("keeps all five models when the network is gone at the re-read", async () => {
    const first = await run(undefined, "1", MODELS.map(gustless));
    const again = await run(first, "1", [], 30e3, offline);
    expect(again.series).toBe(first.series);
  });

  it("asks only for the file that failed, then fills it in", async () => {
    const asked: string[] = [];
    let held = await run(undefined, "1", MODELS.map(gustless));
    const length = held.missing[0]![0]!.length;
    expect(held.missing.flat()).toHaveLength(1);
    held = await run(held, "1", [], 30e3, (p) => { asked.push(p); return offline(); });
    expect(asked).toEqual([expect.stringMatching(/^series\/b\/g/)]);
    held = await run(held, "1", MODELS.map(full), 90e3, () => Promise.resolve(new Uint8Array(length)));
    expect(held.series[1]!.gust).toEqual([20]);
    expect(held.missing).toEqual([]);
  });

  it("never mixes two manifests when a file of the new one fails", async () => {
    const old = await run(undefined, "1", MODELS.map(from(1)));
    const partial = MODELS.map((k) => (k === "b" ? { ...from(2)(k), gust: undefined } : from(2)(k)));
    const waiting = await run(old, "2", partial, 0);
    expect(speeds(waiting)).toEqual([1, 1, 1, 1, 1]);
    expect(waiting.manifest.updated).toBe("1");
    const switched = await run(waiting, "2", partial, 30e3);
    expect(speeds(switched)).toEqual([2, 2, 2, 2, 2]);
    expect(switched.manifest.updated).toBe("2");
    expect(switched.series[1]!.gust).toBeUndefined();
    expect(switched.missing.flat()).toHaveLength(1);
    // and at once when nothing is missing
    expect(speeds(await run(old, "2", MODELS.map(from(2))))).toEqual([2, 2, 2, 2, 2]);
  });

  it("stays on the old manifest while nothing of the new one can be read", async () => {
    let held = await run(undefined, "1", MODELS.map(from(1)));
    for (const at of [0, 30e3, 90e3]) held = await run(held, "2", [], at);
    expect(speeds(held)).toEqual([1, 1, 1, 1, 1]);
    expect(held.manifest.updated).toBe("1");
  });

  it("keeps the order, observations first", async () => {
    const obs: ChartSeries = { key: "obs", label: "Station", color: "", times: [0], speed: [5] };
    const first = await run(undefined, "1", [obs, ...MODELS.map(full)]);
    const again = await readSeries(first, "p", "another reading", manifest("1"), NX, NY, choice, answer([obs, full("b")]), undefined, 0);
    expect(again.series.map((s) => s.key)).toEqual(["obs", ...MODELS]);
  });
});
