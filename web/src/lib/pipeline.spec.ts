import { describe, expect, it, vi } from "vitest";
import { choiceOf, corrected, iceSuspect, latestReading, nowWeight, correctedGust, mapShaderChain, mapUniforms, mapWind, shownStep, toggle, towardAxis, trace, type Spot } from "./pipeline";
import type { FitUse, NowcastFit } from "./calib";

// WindNinja: ×1.5 for a wind from the west (270°), ×0.5 from everywhere else
const wn = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [String(i * 22.5), [i === 12 ? 1.5 : 0.5, 0] as [number, number]]));
const fit: FitUse = { blend: [1000, 3000, 0.5, 1.2], wn: null, source: "fitted", station: false, n: 500, about: "fitted on 20 open weather stations", how: "global rule" };
// 10 m: 5 m/s from the west; 700 hPa: 20 m/s from the west
const uv = [5, 0, 20, 0];
const spd = (c: { u: number; v: number }) => Math.hypot(c.u, c.v) * 3.6;

describe("correction pipeline", () => {
  it("applies WindNinja to the 10 m wind, in place of the height blend", () => {
    const spot: Spot = { elev: 2600, wn, fit: null };
    const s = trace(uv, spot, choiceOf(2, true), "HRDPS");
    expect(s.map((x) => [x.key, !x.off])).toEqual([["model", true], ["height", false], ["wn", true]]);
    expect(s[1].speed).toBeCloseTo(72); // what the blend would give if switched on
    expect(shownStep(s).speed).toBeCloseTo(27); // 18 × 1.5, not 72 × 1.5
    expect(shownStep(trace(uv, spot, choiceOf(2, false), "HRDPS")).key).toBe("height");
  });

  it("shows what an off correction would give, and the wind before it", () => {
    const s = trace(uv, { elev: 1000, wn, fit }, choiceOf(0, false), "HRDPS");
    expect(s.map((x) => x.key)).toEqual(["model", "wn", "fit"]); // below the blend: no height step
    expect(s[1].off).toBeTruthy();
    expect(s[1].speed).toBeCloseTo(27);
    expect(shownStep(s).speed).toBeCloseTo(18);
  });

  it("on the fitted level, leaves WindNinja off when the fit was made without it, and says why", () => {
    const s = trace(uv, { elev: 2000, wn, fit }, choiceOf(3, true), "HRDPS");
    expect(s.map((x) => [x.key, !x.off])).toEqual([["model", true], ["height", false], ["wn", false], ["fit", true]]);
    expect(s.find((x) => x.key === "wn")!.off).toMatch(/twice/);
    expect(shownStep(s).speed).toBeCloseTo(1.2 * (5 + 0.25 * 15) * 3.6, 6);
  });

  it("uses WindNinja under a station fit that was made on it", () => {
    const sfit: FitUse = { ...fit, blend: [-1e6, -1e6 + 1, 0, 0.8], wn, station: true };
    const r = corrected(uv, { elev: 2000, wn, fit: sfit }, choiceOf(3, false));
    expect(spd(r)).toBeCloseTo(18 * 1.5 * 0.8, 6);
    expect(r.gk).toBeCloseTo(1.5 * 0.8, 6);
  });

  it("changes nothing on the fitted level by its own switch, whatever the fit (what WN_IDLE says)", () => {
    const own: FitUse = { ...fit, wn, station: true }, none: FitUse = { ...fit, source: "default", blend: [1600, 2600, 0, 1] };
    for (const f of [fit, own, none])
      expect(corrected(uv, { elev: 2000, wn, fit: f }, choiceOf(3, true))).toEqual(corrected(uv, { elev: 2000, wn, fit: f }, choiceOf(3, false)));
  });

  it("scales the gust with the surface corrections, never below the wind", () => {
    const r = corrected(uv, { elev: 1000, wn, fit: null }, choiceOf(0, true));
    expect(correctedGust(30, r)).toBeCloseTo(45);
    const b = corrected(uv, { elev: 2600, wn: null, fit: null }, choiceOf(2, false));
    expect(correctedGust(30, b)).toBeCloseTo(72); // blend at 72 km/h: the gust can't be lower
  });

  it("700 hPa is the free wind with no corrections", () => {
    const s = trace(uv, { elev: 2600, wn, fit }, choiceOf(1, true), "HRDPS");
    expect(s).toHaveLength(1);
    expect(s[0].speed).toBeCloseTo(72);
  });

  it("height and fit share the wind level when toggled", () => {
    expect(toggle("height", true, 3)).toEqual({ level: 2 });
    expect(toggle("fit", false, 3)).toEqual({ level: 0 });
    expect(toggle("fit", false, 2)).toEqual({ level: 2 });
    expect(toggle("wn", false, 2)).toEqual({ wn: false });
  });
});

describe("the map's wind", () => {
  it("is the pipeline's wind without the spot-only corrections, at every level and elevation", () => {
    for (const level of [0, 1, 2, 3] as const)
      for (const elev of [800, 1800, 2200, 3200]) {
        const c = corrected(uv, { elev, wn: null, fit }, choiceOf(level, true)); // WindNinja exists only at pins
        const [u, v] = mapWind(uv, elev, choiceOf(level, true), fit);
        expect(u).toBeCloseTo(c.u);
        expect(v).toBeCloseTo(c.v);
      }
  });
  it("switches on in the shader what is on, and carries the fit's numbers", () => {
    const m = mapUniforms(choiceOf(3, true), fit);
    expect(m.ints).toMatchObject({ u_base: 0, u_on_fit: 1, u_on_height: 0 });
    expect(m.floats.u_fit_rule).toEqual([1000, 3000, 0.5, 1.2]);
    expect(mapUniforms(choiceOf(1, false), fit).ints.u_base).toBe(1);
    for (const n of Object.keys(m.floats)) expect(mapShaderChain()).toContain(` ${n};`);
    expect(mapShaderChain()).toContain("St chain(vec4 uv, float elev)");
  });
  it("leaves the speed scale out of snow transport", () => {
    const [u] = mapWind(uv, 3200, choiceOf(3, false), fit, false);
    expect(u).toBeCloseTo(5 + (20 - 5) * 0.5);
  });
});

describe("0.32 station turn, power law and arrow", () => {
  const sfit: FitUse = { ...fit, blend: [-1e6, -1e6 + 1, 0, 1], station: true };
  const uv = [0, -5, 0, -5]; // 5 m/s from the north (toward the south)
  const spot = (f: FitUse): Spot => ({ elev: 1500, wn: null, fit: f });
  const sp = (r: { u: number; v: number }) => Math.hypot(r.u, r.v);
  it("a turn rotates the direction and keeps the speed", () => {
    const z = [Math.cos(0.5), Math.sin(0.5), 0, 0, 0, 0, 0, 0, 0, 0]; // c = e^{0.5 i}: 0.5 rad anticlockwise everywhere
    const r = corrected(uv, spot({ ...sfit, turnZ: z }), choiceOf(3, false));
    expect(sp(r)).toBeCloseTo(5, 6);
    expect(Math.atan2(r.v, r.u)).toBeCloseTo(Math.atan2(-5, 0) + 0.5, 6);
  });
  it("a power law gives its scale at 25 km/h and grows more slowly above", () => {
    const at = (ms: number) => sp(corrected([0, -ms, 0, -ms], spot({ ...sfit, blend: [-1e6, -1e6 + 1, 0, 1.2], b: 0.8 }), choiceOf(3, false))) * 3.6;
    expect(at(25 / 3.6)).toBeCloseTo(30, 6);
    expect(at(50 / 3.6)).toBeLessThan(60);
  });
  it("an arrow sets speed and direction together, and the gust follows its speed", () => {
    const z = [0, 2, 0, 0, 0, 0, 0, 0, 0, 0]; // c = 2i: doubled and turned a quarter
    const r = corrected(uv, spot({ ...sfit, arrowZ: z }), choiceOf(3, false));
    expect(sp(r)).toBeCloseTo(10, 6);
    expect(r.u).toBeCloseTo(10, 6);
    expect(correctedGust(8 / 3.6 * 3.6, r)).toBeGreaterThanOrEqual(sp(r) * 3.6);
  });
});

describe("0.33 turn share", () => {
  it("half a borrowed turn rotates by half the angle", () => {
    const z = [Math.cos(0.6), Math.sin(0.6), 0, 0, 0, 0, 0, 0, 0, 0];
    const r = corrected([0, -5, 0, -5], { elev: 1500, wn: null, fit: { ...fit, turnZ: z, turnFrac: 0.5 } }, choiceOf(3, false));
    expect(Math.atan2(r.v, r.u)).toBeCloseTo(Math.atan2(-5, 0) + 0.3, 6);
  });
});

describe("0.36 towardAxis", () => {
  const from = (u: number, v: number) => ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;
  const wind = (deg: number, sp = 10): [number, number] => [-sp * Math.sin((deg * Math.PI) / 180), -sp * Math.cos((deg * Math.PI) / 180)];
  it("turns toward the nearer end of the axis and keeps the speed", () => {
    const [u, v] = towardAxis(...wind(60), 90, 0.5);
    expect(from(u, v)).toBeCloseTo(75);
    expect(Math.hypot(u, v)).toBeCloseTo(10);
    const [u2, v2] = towardAxis(...wind(310), 90, 0.5);
    expect(from(u2, v2)).toBeCloseTo(290);
  });
  it("leaves a wind across the valley alone, whichever end is a degree nearer", () => {
    // Sunshine Meadows, 28 Dec 2026: axis 131°, models at 218–228° came out as SSE and WNW
    for (const deg of [218, 221, 222, 228]) expect(Math.abs(from(...towardAxis(...wind(deg), 131.3, 0.8)) - deg)).toBeLessThan(12);
    expect(from(...towardAxis(...wind(30), 90, 0.8))).toBeCloseTo(62);
  });
});

describe("latest reading at a station", () => {
  const nf: NowcastFit = { ready: true, a: [1, 0.9, 0.8, 0.7, 0.6, 0.5], rise_down: [0, 0, 0, 0, 0, 0], rise_up: [0, 0, 0, 0, 0, 0], rise_kmh: 10, end_h: 6, taper_h: 9, age_h: 1, max_age_h: 2,
    ice: { zero_kmh: 1.8, fit_now_kmh: 20, run_h: 3, fit_run_kmh: 15, part_kmh: 5, part_fit_kmh: 30 } };
  const H = 3600e3, t0 = 1e12;
  const rd = (spd: number, prev: (number | null)[] = [spd, spd]) => ({ station: "s", name: "Test", at: t0, spd, prev });
  const spot = (at: number, spd: number, fitted = 30, f: NowcastFit = nf, fp: FitUse = fit): Spot =>
    ({ elev: 2000, wn: null, fit: fp, now: { fit: f, reading: rd(spd), fitted }, at });

  it("carries the reading's miss forward, less with lead, to nothing by the taper", () => {
    expect(nowWeight(nf, 2)).toBeCloseTo(1);       // 1 h ahead (the reading is taken to be 1 h old)
    expect(nowWeight(nf, 4)).toBeCloseTo(0.8);     // 3 h ahead
    expect(nowWeight(nf, 7)).toBeCloseTo(0.5);     // 6 h ahead
    expect(nowWeight(nf, 8)).toBeCloseTo(0.5 * 2 / 3); // fading
    expect(nowWeight(nf, 10)).toBe(0);
    expect(nowWeight(nf, -1)).toBe(0);             // hours before the reading are left alone
    expect(nowWeight({ ...nf, ready: false }, 2)).toBe(0);
  });

  it("stops at the last lead that passed its test, with no fade after it", () => {
    const f = { ...nf, a: [1, 0.9, 0.8, 0, 0, 0], end_h: 3, taper_h: 3 };
    expect(nowWeight(f, 4)).toBeCloseTo(0.8);      // 3 h ahead
    expect(nowWeight(f, 4.01)).toBe(0);
  });

  it("adds a step after the fit, keeps the plain fit visible, and moves only the speed", () => {
    const plain = trace(uv, { elev: 2000, wn: null, fit }, choiceOf(3, false), "HRDPS");
    const s = trace(uv, spot(t0 + 2 * H, 40), choiceOf(3, false), "HRDPS");
    expect(s.map((x) => x.key)).toEqual([...plain.map((x) => x.key), "now"]);
    const fitted = s.find((x) => x.key === "fit")!, now = s.find((x) => x.key === "now")!;
    expect(fitted.speed).toBeCloseTo(plain.find((x) => x.key === "fit")!.speed);
    expect(now.speed).toBeCloseTo(fitted.speed + 1 * (40 - 30)); // a(1 h) = 1, reading 10 km/h above the fit
    expect(now.from).toBeCloseTo(fitted.from);
    expect(now.info.what).toMatch(/Test reported 40 km\/h/);
    expect(shownStep(s).key).toBe("now");
  });

  it("says when the reading was made in the Rockies' time, wherever the viewer is", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    const at = Date.parse("2026-12-27T20:30:00Z"), H1 = spot(at + 2 * H, 40);
    const now = trace(uv, { ...H1, now: { ...H1.now!, reading: { ...H1.now!.reading, at } } }, choiceOf(3, false), "HRDPS").find((x) => x.key === "now")!;
    vi.unstubAllEnvs();
    expect(now.info.what).toMatch(/at 0?2:30\sp/); // 2:30 p.m. in Alberta
  });

  it("is off below the fitted level, never goes below calm, and is absent without a reading", () => {
    expect(trace(uv, spot(t0 + 2 * H, 40), choiceOf(0, false), "HRDPS").find((x) => x.key === "now")!.off).toBeTruthy();
    expect(spd(corrected(uv, spot(t0 + 2 * H, 0), choiceOf(3, false)))).toBeGreaterThanOrEqual(0);
    expect(trace(uv, { elev: 2000, wn: null, fit }, choiceOf(3, false), "HRDPS").some((x) => x.key === "now")).toBe(false);
  });

  it("scales the gust with the correction for every kind of fit, never below the wind", () => {
    const plainFit = corrected(uv, { elev: 2000, wn: null, fit }, choiceOf(3, false)); // 36 km/h or so
    const sp0 = spd(plainFit);
    const down = corrected(uv, spot(t0 + 2 * H, 0, sp0), choiceOf(3, false));        // reading 0 against the fit: speed to ~0
    expect(spd(down)).toBeLessThan(1);
    expect(correctedGust(60, down)!).toBeLessThan(10);                                  // the gust follows, not 60
    const up = corrected(uv, spot(t0 + 2 * H, sp0 + 24, sp0), choiceOf(3, false));    // speed up by 24
    expect(correctedGust(60, up)!).toBeCloseTo(60 * 1.2 * spd(up) / sp0, 4)  // the fit's own ×1.2, then the ratio;
    expect(correctedGust(1, up)!).toBeGreaterThanOrEqual(spd(up));
    const sfit: FitUse = { ...fit, blend: [-1e6, -1e6 + 1, 0, 0.8], station: true, b: 1.2 }; // a power-law station fit
    const pw = corrected(uv, { elev: 2000, wn: null, fit: sfit }, choiceOf(3, false)), pwDown = corrected(uv, spot(t0 + 2 * H, 0, spd(pw), nf, sfit), choiceOf(3, false));
    expect(correctedGust(60, pwDown)!).toBeLessThan(10);
  });

  it("fades from 6 to 9 h without a NaN, in the number and in the words", () => {
    const f = { ...nf, rise_down: [0.5, 0.5, 0.5, 0.5, 0.5, 0.4], rise_up: [0.3, 0.3, 0.3, 0.3, 0.3, 0.2] };
    const plainSp = spd(corrected(uv, { elev: 2000, wn: null, fit }, choiceOf(3, false)));
    for (const [hours, share] of [[7, 0.5 * 2 / 3], [8, 0.5 / 3], [8.5, 0.5 * 0.5 / 3], [9, 0]] as const) {
      const sp = spot(t0 + (hours + 1) * H, plainSp - 10, plainSp, f);   // reading 10 below the fit, flat forecast
      const step = trace(uv, sp, choiceOf(3, false), "HRDPS").find((x) => x.key === "now");
      if (share === 0) { expect(step).toBeUndefined(); continue; }
      expect(Number.isFinite(step!.speed)).toBe(true);
      expect(step!.speed).toBeCloseTo(plainSp - 10 * share, 6);
      expect(step!.detail).not.toMatch(/NaN/);
      expect(step!.detail).toMatch(new RegExp(`${hours % 1 ? "" : `to ${hours} h ahead`}`));
      // and the same with the model rising by 20: the rising-wind share is read at the clamped lead, never past the table
      const up = trace(uv, spot(t0 + (hours + 1) * H, plainSp + 10, plainSp - 20, f), choiceOf(3, false), "HRDPS").find((x) => x.key === "now")!;
      expect(Number.isFinite(up.speed)).toBe(true);
      expect(up.detail).not.toMatch(/NaN/);
    }
  });

  it("cuts an upward correction too where the model itself ramps up", () => {
    const f = { ...nf, rise_down: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5], rise_up: [0.2, 0.2, 0.2, 0.2, 0.2, 0.2] };
    const plainSp = spd(corrected(uv, { elev: 2000, wn: null, fit }, choiceOf(3, false)));
    const up = trace(uv, spot(t0 + 2 * H, plainSp - 10, plainSp - 20, f), choiceOf(3, false), "HRDPS").find((x) => x.key === "now")!;
    expect(up.speed).toBeCloseTo(plainSp + 2);                        // reading 10 above the fit, a = 1, cut to 20 %
    expect(up.detail).toMatch(/upward correction is cut to 20%/);
  });

  it("cuts a downward correction where the model itself ramps up, but not on a flat forecast", () => {
    const f = { ...nf, rise_down: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5], rise_up: [0.2, 0.2, 0.2, 0.2, 0.2, 0.2] };
    const plainSp = spd(corrected(uv, { elev: 2000, wn: null, fit }, choiceOf(3, false)));
    const rising = spot(t0 + 2 * H, plainSp - 30, plainSp - 20, f);   // reading 10 below the fit at its hour; the fit then rises by 20
    const down = trace(uv, rising, choiceOf(3, false), "HRDPS").find((x) => x.key === "now")!;
    expect(down.speed).toBeCloseTo(plainSp - 5);                              // half of -10
    const flat = spot(t0 + 2 * H, plainSp - 10, plainSp, f);                // no rise: full correction
    expect(trace(uv, flat, choiceOf(3, false), "HRDPS").find((x) => x.key === "now")!.speed).toBeCloseTo(plainSp - 10);
    const upward = spot(t0 + 2 * H, plainSp + 10, plainSp, f);              // above the fit, no rise: full correction
    expect(trace(uv, upward, choiceOf(3, false), "HRDPS").find((x) => x.key === "now")!.speed).toBeCloseTo(plainSp + 10);
  });

  it("uses no reading that is too old or flagged by QC, and moves it to 10 m like training", () => {
    const st = { id: "s", name: "Test", lat: 0, lng: 0, elev: 1, network: "x", times: [t0 - H, t0], spd: [10, 20], gust: [null, null], dir: [0, 0] };
    expect(latestReading(st, null, 2, t0 + 1.5 * H)?.spd).toBe(20);
    expect(latestReading(st, null, 2, t0 + 2.5 * H)).toBeNull();
    const qc = { generated: "", zero_kmh: 1.8, run_h: 6, flags: { s: [[t0 / 1000 - 600, t0 / 1000 + 600, "stuck"] as [number, number, string]] } };
    expect(latestReading(st, qc, 2, t0 + H)).toBeNull();
    expect(latestReading({ ...st, sensor_m: 4 }, null, 2, t0 + H)!.spd).toBeCloseTo(20 * Math.log(10 / 0.03) / Math.log(4 / 0.03), 6);
  });

  it("treats a zero reading in a storm as a dead sensor, not a calm", () => {
    expect(iceSuspect(rd(0), [40, 40, 40], nf)).toBe(true);                      // zero now, fit 40
    expect(iceSuspect(rd(0, [0, 0]), [10, 16, 12], nf)).toBe(true);              // zero for 3 h while a fit said 16
    expect(iceSuspect(rd(0, [0, 3]), [10, 16, 12], nf)).toBe(false);            // not a run
    expect(iceSuspect(rd(0, [0, 0]), [8, 9, 12], nf)).toBe(false);               // a real calm
    expect(iceSuspect(rd(25), [40, 40, 40], nf)).toBe(false);                    // a working sensor
    expect(iceSuspect(rd(3, [3, 3]), [44, 40, 40], nf)).toBe(true);               // partly iced: 3 km/h while a model says 44
    expect(iceSuspect(rd(3, [3, 3]), [28, 28, 28], nf)).toBe(false);
  });
});
