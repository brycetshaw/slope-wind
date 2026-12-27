import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RETRY_AFTER_MS } from "./data";
import { closeSteps, cloudFor, dayEntry, detailEntry, metFor, popped, weatherAt, type ViewEntry } from "./point";
import type { Manifest } from "./types";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** A 2 x 2 grid in one block, every stored value 10; files whose address holds `down` fail, `short` come cut off. */
function site(model: string) {
  const manifest = {
    updated: "u", series_block: 2, grid: { xmin: -1, ymin: -1, xmax: 1, ymax: 1, nx: 2, ny: 2 },
    models: { [model]: { keys: [], metKeys: ["a"], metTimes: [0], metPrecipOk: [true], cloudKeys: ["a"], cloudTimes: [0] } },
  } as unknown as Manifest;
  const s = { manifest, down: "none", short: "none", read: vi.fn(async (url: string) => (url.includes(s.down) ? new Response("", { status: 502 })
    : new Response(new Int16Array(url.includes(s.short) ? 1 : url.includes("hgt") ? 4 : 16).fill(10)))) };
  vi.stubGlobal("fetch", s.read);
  return s;
}

it("reads weather, ground height and cloud again a minute after a failed read, and keeps what it has", async () => {
  const s = site("m"), at = [s.manifest, "m", 0.5, 0.5] as const;
  s.down = "c0_0";
  expect(await cloudFor(...at)).toBeNull();
  s.down = "hgt";
  expect(await metFor(...at)).toBeNull();
  vi.advanceTimersByTime(RETRY_AFTER_MS);
  expect((await cloudFor(...at))?.total).toEqual([10]);
  s.down = "none";
  s.short = "hgt"; // a file of another length is a failure too
  expect(await metFor(...at)).toBeNull();
  s.short = "none";
  vi.advanceTimersByTime(RETRY_AFTER_MS);
  expect((await metFor(...at))?.hgt).toBe(10);
  const n = s.read.mock.calls.length;
  vi.advanceTimersByTime(10 * RETRY_AFTER_MS);
  await Promise.all([metFor(...at), cloudFor(...at)]);
  expect(s.read).toHaveBeenCalledTimes(n);
});

it("does not repeat a failed read at every time step", async () => {
  const s = site("n"), step = (t: number) => weatherAt(s.manifest, "n", 0.5, 0.5, 1500, t);
  s.down = "0_0"; // weather and cloud
  for (let t = 0; t < 30; t++) { await step(t); vi.advanceTimersByTime(1000); }
  const first = s.read.mock.calls.length;
  expect(first).toBe(3); // weather, cloud and the ground height
  vi.advanceTimersByTime(RETRY_AFTER_MS);
  for (let t = 0; t < 30; t++) { await step(t); vi.advanceTimersByTime(1000); }
  expect(s.read).toHaveBeenCalledTimes(first + 2); // one more try each; the ground height is kept
});

/** A browser history with the point view on it, as the app drives it. */
function view(phone: boolean) {
  const entries: ViewEntry[] = [null];
  let at = 0, open = false, day = false;
  const push = (e: ViewEntry) => { if (e) entries.splice(++at, entries.length, e); };
  const go = (n: number) => {
    at -= n;
    if (!open) return;
    const to = popped(entries[at], phone);
    if (to === "close") open = day = false;
    else if (to === "spot") day = false;
  };
  return {
    open: () => { push(detailEntry(entries[at], phone, open)); open = true; },
    openDay: () => { push(dayEntry(entries[at], phone)); day = true; },
    back: () => go(1),
    close: () => { const n = closeSteps(entries[at]); if (n) go(n); else open = day = false; },
    seen: () => ({ open, day, at }),
  };
}

it("goes back from the daily view to the spot view and then to the map; closing from the daily view does both", () => {
  const v = view(true);
  v.open(); v.openDay();
  expect(v.seen()).toEqual({ open: true, day: true, at: 2 });
  v.back();
  expect(v.seen()).toEqual({ open: true, day: false, at: 1 });
  v.back();
  expect(v.seen()).toEqual({ open: false, day: false, at: 0 });
  v.open(); v.open(); v.openDay(); v.openDay(); // another spot or day adds no entry
  v.close();
  expect(v.seen()).toEqual({ open: false, day: false, at: 0 });
  const wide = view(false); // beside the map: no entries, so nothing to go back through
  wide.open(); wide.openDay(); wide.close();
  expect(wide.seen()).toEqual({ open: false, day: false, at: 0 });
});
