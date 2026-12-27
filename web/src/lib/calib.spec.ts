import { describe, expect, it } from "vitest";
import { activeFit, activeStationFit, borrowedTurn, DEFAULT_FIT, emptyTune, fitUse, fitW, pinFitUse, withPinTurn, type CalibFile, errorRange, decoupledAt, suspectAt, valleyTurn } from "./calib";
import { choiceOf, corrected, trace } from "./pipeline";
import { fitStation, maeScale, stats, type StationPairs } from "./skill";

const calib = (ready: boolean, stReady: boolean): CalibFile => ({
  generated: "", days: 30, n0: 72, default: DEFAULT_FIT, min_station_h: 48, min_global_h: 240, sources: {},
  models: { hrdps: { n: 500, global: { lo: 1000, hi: 3000, wmax: 0.5, scale: 1.2, ready, n: 500 }, stations: {
    s1: { w: 0.9, scale: 0.6, n: 300, elev: 2600, first: 0, last: 0, w_fit: 0.9, scale_fit: 0.6, weight: 0.8, ready: stReady, obs_mean: 20, mae: {}, bias: {} },
  } } },
});

describe("calibration in use", () => {
  it("keeps the app default until the global fit is ready", () => {
    expect(activeFit(calib(false, false), null, "hrdps").source).toBe("default");
    expect(activeFit(calib(true, false), null, "hrdps").fit.scale).toBe(1.2);
  });
  it("your tuning wins only when switched on", () => {
    const t = { ...emptyTune(), global: { hrdps: { lo: 0, hi: 100, wmax: 1, scale: 2 } } };
    expect(activeFit(calib(true, false), t, "hrdps").source).toBe("fitted");
    expect(activeFit(calib(true, false), { ...t, on: true }, "hrdps").source).toBe("tuned");
  });
  it("uses a station's own fit only where it is ready", () => {
    expect(activeStationFit(calib(true, false), null, "hrdps", "s1")).toBeNull();
    expect(activeStationFit(calib(true, true), null, "hrdps", "s1")?.fit.w).toBe(0.9);
  });
  it("fitted wind = scale x the blend toward 700 hPa", () => {
    const fu = fitUse(calib(true, true), null, "hrdps", "s1", null);
    const uv = [10, 0, 20, 0]; // m/s east, 10 m and 700 hPa
    const r = corrected(uv, { elev: 1500, wn: null, fit: fu }, { base: "10m", on: new Set(["fit"]) });
    expect(Math.hypot(r.u, r.v) * 3.6).toBeCloseTo(0.6 * (10 + 0.9 * 10) * 3.6, 6);
  });
  it("the global rule mixes in more 700 hPa wind higher up, up to its max share", () => {
    const fu = fitUse(calib(true, false), null, "hrdps", null, null);
    expect(fitW(fu, 800)).toBe(0);
    expect(fitW(fu, 2000)).toBeCloseTo(0.25, 6);
    expect(fitW(fu, 3500)).toBeCloseTo(0.5, 6);
  });
});

describe("station fit on the skill page", () => {
  it("recovers a station that sees 70% of the 700 hPa wind", () => {
    const uv: [number, number, number, number][] = Array.from({ length: 50 }, (_, i) => [1 + (i % 5), 0, 5 + (i % 7) * 2, 1]);
    const obs = uv.map(([u10, v10, u7, v7]) => Math.hypot(u10 + 0.7 * (u7 - u10), v10 + 0.7 * (v7 - v10)) * 3.6);
    const sp: StationPairs = { id: "x", elev: 2500, t: uv.map((_, i) => i), own: uv.map(() => true), uv, obs, ogust: [], odir: [] };
    const f = fitStation(sp);
    expect(f.w).toBeCloseTo(0.7, 2);
    expect(f.scale).toBeCloseTo(1, 2);
    expect(f.mae).toBeLessThan(0.01);
  });
  it("picks the scale with the lowest mean error, which one gusty outlier can't drag up", () => {
    expect(maeScale([10, 10, 10, 10], [5, 8, 9, 40])).toBeCloseTo(0.8);
  });
  it("scores bias as forecast minus observed", () => {
    expect(stats([12, 8], [10, 10])).toMatchObject({ n: 2, mae: 2, bias: 0 });
  });
});

describe("a model without a fit", () => {
  it("falls back to the plain 10 m wind and says why", () => {
    const c = calib(false, false);
    const fu = fitUse(c, null, "hrdps", null, null);
    expect(fu.source).toBe("default");
    expect(fitW(fu, 3000)).toBe(0);
    expect(fu.blend[3]).toBe(1);
    expect(fu.how).toContain("plain 10 m wind");
  });
});

describe("0.31 error range and station QC", () => {
  const err = { elev_bands: [1000, 1500, 2000, 2500], dist_bands_km: [15, 40], windy_kmh: 20,
    cells: { "2:0": { p50: 9, p80: 15, n: 300, stations: 2 }, "2:*": { p50: 11, p80: 18, n: 900, stations: 6 }, "*:*": { p50: 8, p80: 14, n: 9000, stations: 150 } } };
  const cal = { models: { hrdps: { n: 1, global: { lo: 1, hi: 2, wmax: 1, scale: 1, ready: true, err }, stations: {} } } } as unknown as CalibFile;
  it("falls back to the elevation band when a cell rests on too few stations", () => {
    const r = errorRange(cal, "hrdps", 1700, 5)!;
    expect(r.p50).toBe(11);
    expect(r.label).toBe("fair");
  });
  it("flags readings inside a QC stretch only", () => {
    const qc = { generated: "", zero_kmh: 1.8, run_h: 12, flags: { "7": [[1000, 5000, "dead"]] as [number, number, string][] } };
    expect(suspectAt(qc, "7", 3000 * 1000)).toBe("dead");
    expect(suspectAt(qc, "7", 9000 * 1000)).toBeNull();
    expect(suspectAt(qc, "8", 3000 * 1000)).toBeNull();
  });
  it("marks a station's decoupled hours only", () => {
    const dc = { generated: "", rule: { text: "" }, flags: { "7": [[7200, 14400]] as [number, number][] } };
    expect(decoupledAt(dc, "7", 10800 * 1000)).toBe(true);
    expect(decoupledAt(dc, "7", 30000 * 1000)).toBe(false);
    expect(decoupledAt(null, "7", 10800 * 1000)).toBe(false);
  });
});

describe("0.32 station extras", () => {
  const z = [1, 0.2, 0, 0, 0, 0, 0, 0, 0, 0];
  const withSt = (extra: object): CalibFile => {
    const c = calib(true, true);
    Object.assign(c.models.hrdps.stations.s1, extra);
    return c;
  };
  it("a station's turn reaches the point view only when it passed", () => {
    expect(fitUse(withSt({ turn: true, z, dir: { n: 40, model: 30, turned: 10 } }), null, "hrdps", "s1", null).turnZ).toEqual(z);
    expect(fitUse(withSt({ turn: false, z }), null, "hrdps", "s1", null).turnZ).toBeUndefined();
  });
  it("the power law is used only when it was the chosen speed fit", () => {
    expect(fitUse(withSt({ speed: "pow", b: 0.85 }), null, "hrdps", "s1", null).b).toBe(0.85);
    expect(fitUse(withSt({ speed: "scale", b: 0.85 }), null, "hrdps", "s1", null).b).toBeUndefined();
  });
});

describe("0.33 borrowed turn at pins", () => {
  const z = [1, 0.2, 0, 0, 0, 0, 0, 0, 0, 0];
  const c = (rule: boolean): CalibFile => {
    const f = calib(true, true);
    Object.assign(f.models.hrdps.stations.s1, { turn: true, z });
    f.models.hrdps.pin_turn = { rule: rule ? { max_km: 10, max_dz: 400, frac: 0.5, n: 30, gain: 5, worse: 6 } : null, targets: 100, donors: 40, bands: [] };
    return f;
  };
  const sts = [{ id: "s1", name: "Ridge", lat: 50, lng: -120 }];
  it("borrows the nearby station's turn within the rule, at its share", () => {
    const bt = borrowedTurn(c(true), "hrdps", sts, 50.05, -120, 2400);
    expect(bt?.z).toEqual(z);
    expect(bt?.frac).toBe(0.5);
  });
  it("borrows nothing too far, too different in height, or with no rule", () => {
    expect(borrowedTurn(c(true), "hrdps", sts, 50.2, -120, 2600)).toBeNull();
    expect(borrowedTurn(c(true), "hrdps", sts, 50.05, -120, 1500)).toBeNull();
    expect(borrowedTurn(c(false), "hrdps", sts, 50.05, -120, 2600)).toBeNull();
  });
});

describe("0.36 valley turn at pins", () => {
  const cal = (rule: object | null) => ({ models: { rdps: { valley_turn: { rule, targets: 170, covered: 120, gain: 3.5, r_km: 15 } } } }) as unknown as CalibFile;
  const axes = { generated: "", r_km: 15, pins: { a: { axis: 90, amp: 4, hmean: 3 }, ridge: { axis: 0, amp: 4, hmean: -2 } } };
  const rule = { k: 0.8, s0: 2, hmin: 0, gain: 3.5, n: 120, worse: 40 };
  it("turns a pin in a valley, not one on a ridge or without a passing rule", () => {
    expect(valleyTurn(cal(rule), "rdps", axes, "a", 1500)?.frac).toBeCloseTo(0.8);
    expect(valleyTurn(cal(rule), "rdps", axes, "ridge", 1500)).toBeNull();
    expect(valleyTurn(cal(null), "rdps", axes, "a", 1500)).toBeNull();
    expect(valleyTurn(cal(rule), "rdps", axes, null, 1500)).toBeNull();
  });
  it("leaves pins on high ground alone, where it has not beaten the model", () => {
    expect(valleyTurn(cal(rule), "rdps", axes, "a", 1899)).not.toBeNull();
    expect(valleyTurn(cal(rule), "rdps", axes, "a", 2375)).toBeNull(); // Sunshine Meadows
  });
  it("weakens the turn where the valley is shallow", () => {
    const shallow = { ...axes, pins: { a: { axis: 90, amp: 1, hmean: 3 } } };
    expect(valleyTurn(cal(rule), "rdps", shallow, "a", 1500)?.frac).toBeCloseTo(0.4);
  });
});

describe("a pin's reference station", () => {
  const ref = { id: "s1", name: "Ridge", km: 3.8 };
  const nowcast = { ready: true } as CalibFile["models"][string]["nowcast"];
  it("lends the pin its own fit, named in the steps, without the latest-reading correction", () => {
    const c = calib(true, true);
    c.models.hrdps.nowcast = nowcast;
    const own = fitUse(c, null, "hrdps", "s1", null), fu = pinFitUse(c, null, "hrdps", ref, null);
    expect(fu.blend).toEqual(own.blend);
    expect(own.nowcast).toBeTruthy();
    expect(fu.nowcast).toBeNull();
    const step = trace([10, 0, 20, 0], { elev: 1500, wn: null, fit: fu }, choiceOf(3, false), "HRDPS").find((s) => s.key === "fit")!;
    expect(step.label).toBe("Fitted at Ridge, 4 km away");
    expect(step.detail + step.source).not.toContain("this station");
  });
  it("leaves the pin on the global fit where the station's isn't in use, or there is no station", () => {
    const today = fitUse(calib(true, false), null, "hrdps", null, null);
    expect(pinFitUse(calib(true, false), null, "hrdps", ref, null)).toEqual(today);
    expect(pinFitUse(calib(true, true), null, "hrdps", { ...ref, id: "gone" }, null)).toEqual(today);
    expect(pinFitUse(calib(true, true), null, "hrdps", null, null)).toEqual(today);
  });
  it("is never turned by the nearest station or the valley axis, which a pin without one still is", () => {
    const z = [1, 0.2, 0, 0, 0, 0, 0, 0, 0, 0], at = { lat: 50, lng: -120, elev: 1600, pinId: "a" };
    const axes = { generated: "", r_km: 15, pins: { a: { axis: 90, amp: 4, hmean: 3 } } };
    const c = calib(true, true), m = c.models.hrdps;
    m.stations.near = { ...m.stations.s1, elev: 1600, turn: true, z };
    m.valley_turn = { rule: { k: 0.8, s0: 2, hmin: 0, gain: 3, n: 100, worse: 30 }, targets: 1, covered: 1, gain: 3, r_km: 15 };
    const turned = (r: typeof ref | null, sts: { id: string; name: string; lat: number; lng: number }[]) => withPinTurn(pinFitUse(c, null, "hrdps", r, null), c, "hrdps", sts, axes, at);
    m.pin_turn = { rule: { max_km: 10, max_dz: 400, frac: 0.5, n: 30, gain: 5, worse: 6 }, targets: 1, donors: 1, bands: [] };
    const near = [{ id: "near", name: "Near", lat: 50.01, lng: -120 }];
    expect(turned(null, near).turnZ).toEqual(z);
    expect(turned(null, []).axisTurn).toBeTruthy();
    for (const sts of [near, []]) {
      expect(turned(ref, sts).turnZ).toBeUndefined();
      expect(turned(ref, sts).axisTurn).toBeUndefined();
    }
  });
  it("says an arrow fit moves the direction too", () => {
    const c = calib(true, true);
    Object.assign(c.models.hrdps.stations.s1, { speed: "arrow", turn: false, z: [1, 0.2, 0, 0, 0, 0, 0, 0, 0, 0] });
    const s = trace([10, 0, 20, 0], { elev: 1500, wn: null, fit: pinFitUse(c, null, "hrdps", ref, null) }, choiceOf(3, false), "HRDPS").find((x) => x.key === "fit")!;
    expect(s.detail).toContain("Speed and direction from Ridge's arrow fit");
  });
  it("needs the pin's own WindNinja table for a fit made on WindNinja's wind", () => {
    const c = calib(true, true);
    c.models.hrdps.stations.s1.wn = true;
    expect(pinFitUse(c, null, "hrdps", ref, null).station).toBe(false);
    expect(pinFitUse(c, null, "hrdps", ref, { "0": [1, 0] }).station).toBe(true);
  });
});
