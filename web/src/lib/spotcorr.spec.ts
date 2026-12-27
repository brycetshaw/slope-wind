import { describe, expect, it } from "vitest";
import type { FitUse } from "./calib";
import { choiceOf } from "./pipeline";
import { hereModels, hereOf, type HereCtx } from "./spotcorr";
import type { ChartSeries } from "./types";

// 10 m/s from 260° at 10 m and aloft, gusting to twice that
const u = 10 * Math.sin((80 * Math.PI) / 180), v = 10 * Math.cos((80 * Math.PI) / 180);
const ser = (key: string): ChartSeries => ({ key, label: `${key.toUpperCase()} (9km)`, color: "", times: [0], uv: [[u, v, u, v]], gust0: [72] }) as unknown as ChartSeries;
const fit = (x: Partial<FitUse>): FitUse => ({ blend: [1600, 2600, 0, 0.5], wn: null, source: "fitted", station: false, n: 1, about: "", how: "a fit", ...x }) as FitUse;
const ctx: HereCtx = {
  name: "P", elev: 1500, t: 0, kind: "pin", series: [ser("hrdps"), ser("ecmwf")], wnTables: null, gap: null, middle: "ecmwf", nowWhy: null,
  fits: { hrdps: fit({ noTurn: "it failed" }), ecmwf: fit({ axisTurn: { axis: 131, frac: 0.8 }, turnAbout: "part of the way" }) },
};

describe("what the corrections do at the open spot", () => {
  it("starts with the model the card shows", () => {
    expect(hereModels(ctx).map((m) => m.key)).toEqual(["ecmwf", "hrdps"]);
  });
  it("tells the speed fit and the direction turn apart, and they add up to the wind shown", () => {
    const h = hereOf(ctx, "ecmwf", choiceOf(3, true))!, f = h.effect("fit")!, t = h.effect("turn")!;
    expect(h.model.speed).toBeCloseTo(36);
    expect(f.after.speed).toBeCloseTo(18);
    expect(f.after.from).toBeCloseTo(260);
    expect(t.before).toEqual(f.after);
    expect(t.after.speed).toBeCloseTo(18);
    expect(t.after.from).toBeGreaterThan(290);
    expect(h.shown).toEqual(t.after);
    expect(h.gust!.before).toBeCloseTo(72);
    expect(h.gust!.after).toBeCloseTo(36);
  });
  it("takes the gust of the nearer step, as the card does, also in light wind", () => {
    const H = 3600e3, s = { ...ser("ecmwf"), times: [0, 3 * H], uv: [[u, v, u, v], [0.5, 0, 0.5, 0]], gust0: [90, 28] } as unknown as ChartSeries;
    const at = (t: number) => hereOf({ ...ctx, series: [s], t }, "ecmwf", choiceOf(0, false))!.gust!.before;
    expect(at(H)).toBe(90);
    expect(at(2 * H)).toBe(28);
    const h = hereOf({ ...ctx, series: [s], t: H }, "ecmwf", choiceOf(3, false))!, c = h.card ?? h.shown;
    expect(c.speed).toBeCloseTo((18 * 2 + 0.9) / 3); // between the steps' own corrected winds
  });
  it("says why the latest reading does nothing", () => {
    const st = (x: Partial<HereCtx>, lev: 0 | 3 = 3) => hereOf({ ...ctx, kind: "station", ...x }, "hrdps", choiceOf(lev, true))!.noNow;
    const fits = { hrdps: fit({ nowcast: {} as FitUse["nowcast"] }) };
    expect(st({ fits }, 0)).toContain("which is off");
    expect(st({})).toContain("passed its test");
    expect(st({ fits, series: [{ ...ser("hrdps"), nowWhy: "the sensor may be iced" }] })).toBe("the sensor may be iced");
    const read = (at: number) => st({ fits, series: [{ ...ser("hrdps"), now: { fit: { a: [1], age_h: 1, end_h: 6, taper_h: 9 }, reading: { at, name: "S", spd: 9, prev: [] }, fitted: 9 } } as unknown as ChartSeries] });
    expect(read(20 * 60e3)).toContain("before the newest reading");
    expect(read(-30 * 3600e3)).toContain("too long before this hour");
  });
  it("has no turn for a model that didn't earn it, and says what a switched-off fit would give", () => {
    expect(hereOf(ctx, "hrdps", choiceOf(3, true))!.effect("turn")).toBeNull();
    const h = hereOf(ctx, "ecmwf", choiceOf(0, false))!;
    expect(h.shown).toEqual(h.model);
    expect(h.effect("fit")!.off).toBe("off");
    expect(h.effect("fit")!.after.speed).toBeCloseTo(18);
    expect(h.effect("turn")!.off).toContain("Fitted to stations");
  });
});
