import { afterEach, expect, it, vi } from "vitest";
import { cloudFor, metFor } from "./point";
import type { Manifest } from "./types";

afterEach(() => vi.unstubAllGlobals());

it("reads weather, ground height and cloud again after a failed read, and only then", async () => {
  // a 2 x 2 grid in one block, every stored value 10
  const manifest = {
    updated: "u", series_block: 2, grid: { xmin: -1, ymin: -1, xmax: 1, ymax: 1, nx: 2, ny: 2 },
    models: { m: { keys: [], metKeys: ["a"], metTimes: [0], metPrecipOk: [true], cloudKeys: ["a"], cloudTimes: [0] } },
  } as unknown as Manifest;
  let down = "c0_0";
  const read = vi.fn(async (url: string) => (url.includes(down) ? new Response("", { status: 502 })
    : new Response(new Int16Array(url.includes("hgt") ? 4 : 16).fill(10))));
  vi.stubGlobal("fetch", read);
  expect(await cloudFor(manifest, "m", 0.5, 0.5)).toBeNull();
  down = "hgt";
  expect((await cloudFor(manifest, "m", 0.5, 0.5))?.total).toEqual([10]);
  expect(await metFor(manifest, "m", 0.5, 0.5)).toBeNull();
  down = "nothing";
  expect((await metFor(manifest, "m", 0.5, 0.5))?.hgt).toBe(10);
  const n = read.mock.calls.length;
  await Promise.all([metFor(manifest, "m", 0.5, 0.5), cloudFor(manifest, "m", 0.5, 0.5)]);
  expect(read).toHaveBeenCalledTimes(n);
});
