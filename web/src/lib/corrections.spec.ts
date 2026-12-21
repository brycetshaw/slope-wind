import { describe, expect, it } from "vitest";
import { correctionSeries, short } from "./corrections";
import { toggle } from "./pipeline";
import type { ChartSeries } from "./types";

const v = (x: number) => ({ speed: [x], from: [270], up: [0], cross: [0] });
const model: ChartSeries = { key: "hrdps", label: "HRDPS", color: "#000", times: [0], speed: [10], variants: { "10m": v(10), blend: v(40), "700": v(70), wn: v(15) } };
const obs: ChartSeries = { key: "obs", label: "Observed", color: "#fff", times: [0], speed: [12] };

describe("corrections view", () => {
  it("shows the observations, then the model at every level, then gap flow", () => {
    const gap: ChartSeries = { key: "gap", label: "Gap", color: "#fff", times: [0], speed: [20], extra: true, dash: true };
    const out = correctionSeries([obs, model], "hrdps", 2100, gap)!;
    expect(out.map((s) => s.key)).toEqual(["obs", "v-10m", "v-wn", "v-blend", "v-700", "gap"]);
    expect(out.find((s) => s.key === "v-blend")!.label).toMatch(/50% 700 hPa/);
    expect(out.filter((s) => s.key.startsWith("v-")).every((s) => s.extra)).toBe(true); // not counted as models
  });

  it("leaves out WindNinja where there is no table, and a blend that equals 10 m or 700 hPa", () => {
    const { wn: _, ...rest } = model.variants!;
    expect(correctionSeries([{ ...model, variants: rest }], "hrdps", 1000, null)!.map((s) => s.key)).toEqual(["v-10m", "v-700"]);
    expect(correctionSeries([model], "hrdps", 2700, null)!.map((s) => s.key)).toEqual(["v-10m", "v-wn", "v-700"]);
  });
});

describe("corrections list shared by the map panel and the point view", () => {
  it("one switch, one setting: ticking in either place gives the same level, and unticking returns to plain 10 m", () => {
    expect(toggle("fit", true, 0)).toEqual({ level: 3 });
    expect(toggle("fit", false, 3)).toEqual({ level: 0 });
    expect(toggle("height", false, 3)).toEqual({ level: 3 }); // unticking another level leaves this one
    expect(toggle("free", true, 2)).toEqual({ level: 1 });
  });
  it("labels drop the resolution", () => { expect(short("HRDPS (2.5km)")).toBe("HRDPS"); });
});
