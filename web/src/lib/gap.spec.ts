import { describe, expect, it } from "vitest";
import { at16, gapAt, gapFileKey, gapModels, gapText, type GapFile } from "./gap";

const flat = Array(16).fill(1);
const file = (over: Partial<GapFile["site"]> = {}): GapFile => ({
  site: { axis: 67.5, kind: "basin", chan: "partly", outlet: 247.5, head: 67.5, walls: [300, 400], smooth16: flat, fetch16: Array(16).fill(0), ...over },
  params: { k: 0.17 },
  models: {
    hrdps: { t: [1000, 4600], dp: [1, 4], frm: [247.5, 247.5], est: [8, 16], along: [10, 40], fr: [null, 1], k: 0.2, method: "floor", ready: true },
    rdps: { t: [1000, 4600], dp: [1, 4], frm: [247.5, 247.5], est: [8, 16], along: [10, 40], fr: [null, 1], k: 0.17, method: "mslp", ready: false },
  },
});

describe("gap flow", () => {
  it("interpolates 16-direction values, wrapping at north", () => {
    const v = Array(16).fill(1); v[0] = 2; v[15] = 1.5;
    expect(at16(v, 0)).toBe(2);
    expect(at16(v, 348.75)).toBeCloseTo(1.75);
  });

  it("picks the nearest hour and applies the smooth-fetch factor for the flow direction", () => {
    const s = Array(16).fill(1); s[11] = 1.4; // from 247.5
    const g = gapAt(file({ smooth16: s }), "hrdps", 4600e3)!;
    expect(g.est).toBeCloseTo(16 * 1.4);
    expect(gapAt(file(), "hrdps", 4600e3 + 4 * 3600e3)).toBeNull();
  });

  it("flags flow from a basin's outlet toward its head, and wind far above the model's", () => {
    const g = gapAt(file(), "hrdps", 4600e3)!;
    const txt = gapText(file(), g, "hrdps", "HRDPS", 6).flags.join(" | ");
    expect(txt).toMatch(/toward the basin head \(ENE\)/);
    expect(txt).toMatch(/channelled wind likely/);
    expect(txt).toMatch(/Froude 1\.0/);
    expect(gapText(file(), g, "hrdps", "HRDPS", null).detail).toMatch(/k = 0\.20, pressure at the valley floor/);
    const pass = file({ kind: "pass", outlet: null, head: null });
    expect(gapText(pass, g, "hrdps", "HRDPS", 30).flags.join(" ")).toMatch(/through the pass/);
  });

  it("shows only models whose estimate passed verification", () => {
    expect(gapAt(file(), "rdps", 4600e3)).toBeNull();
    expect(gapModels(file())).toEqual(["hrdps"]);
  });

  it("names files like the ingest", () => {
    expect(gapFileKey("st:eccc-WXA")).toBe("st_eccc-WXA");
    expect(gapFileKey("pin:ae2fe9113ef0")).toBe("pin_ae2fe9113ef0");
  });
});
