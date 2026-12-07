import { describe, expect, it } from "vitest";
import { agreement, agreementAt, agreementText, gustiness, spreadBand } from "./spread";
import type { ChartSeries } from "./types";

const H = 3600e3;
const model = (key: string, times: number[], speed: number[], from: number[]): ChartSeries =>
  ({ key, label: key, color: "#000", times, speed, from });

describe("agreement", () => {
  it("agrees when speeds and directions are close", () => {
    const a = agreement([{ speed: 25, from: 270 }, { speed: 30, from: 280 }, { speed: 28, from: 260 }])!;
    expect(a.agree).toBe(true);
    expect(agreementText(a)).toBe("3 models agree: 25–30 km/h W");
  });
  it("disagrees when one model is far stronger", () => {
    expect(agreement([{ speed: 12, from: 270 }, { speed: 40, from: 270 }])!.agree).toBe(false);
  });
  it("disagrees when directions are far apart in real wind, across north too", () => {
    expect(agreement([{ speed: 25, from: 10 }, { speed: 25, from: 350 }])!.agree).toBe(true);
    expect(agreement([{ speed: 25, from: 270 }, { speed: 25, from: 180 }])!.agree).toBe(false);
  });
  it("ignores direction in light wind", () => {
    expect(agreement([{ speed: 4, from: 0 }, { speed: 6, from: 180 }])!.agree).toBe(true);
  });
  it("needs two models", () => {
    expect(agreement([{ speed: 20, from: 0 }])).toBeNull();
  });
});

describe("spreadBand", () => {
  it("spans the models only where at least two have a value, leaving out observations", () => {
    const b = spreadBand([
      model("hrdps", [0, H, 2 * H, 3 * H], [10, 11, 12, 20], [0, 0, 0, 0]),
      model("rrfs", [0, 3 * H], [16, 14], [0, 0]),
      model("obs", [0, H], [50, 50], [0, 0]),
    ]);
    expect(b).toEqual({ times: [0, 3 * H], lo: [10, 14], hi: [16, 20] });
  });
});

describe("agreementAt", () => {
  it("counts a 6-hourly model between its steps", () => {
    const a = agreementAt([
      model("hrdps", [0, H, 2 * H], [20, 22, 24], [270, 270, 270]),
      model("ecmwf", [0, 6 * H], [20, 26], [270, 270]),
    ], 2 * H)!;
    expect(a.n).toBe(2);
    expect(Math.round(a.lo)).toBe(22);
  });
  it("leaves a model out past its last step", () => {
    expect(agreementAt([model("a", [0], [20], [0]), model("b", [0, 9 * H], [20, 20], [0, 0])], 9 * H)).toBeNull();
  });
});

describe("gustiness", () => {
  it("names the gust factor", () => {
    expect([gustiness(1.2), gustiness(1.6), gustiness(2), gustiness(null)]).toEqual(["steady", "gusty", "very gusty", null]);
  });
});
