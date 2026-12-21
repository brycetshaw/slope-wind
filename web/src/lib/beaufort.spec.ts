import { describe, expect, it } from "vitest";
import { BEAUFORT_COLOR, BEAUFORT_NAME, beaufort, kiteable } from "./beaufort";

describe("beaufort", () => {
  it("steps at the km/h thresholds", () => {
    const edges: [number, number][] = [[0, 0], [0.4, 0], [1, 1], [5, 1], [6, 2], [11, 2], [12, 3], [19, 3], [20, 4], [28, 4], [29, 5], [38, 5], [39, 6], [49, 6], [50, 7], [61, 7], [62, 8], [74, 8], [75, 9], [88, 9], [89, 10], [102, 10], [103, 11], [117, 11], [118, 12], [200, 12]];
    for (const [kmh, n] of edges) expect(beaufort(kmh), `${kmh} km/h`).toBe(n);
  });
  it("classifies the rounded speed, as displayed", () => {
    expect(beaufort(5.5)).toBe(2);
    expect(beaufort(11.4)).toBe(2);
    expect(beaufort(11.6)).toBe(3);
  });
  it("has a name and colour for every force", () => {
    expect(BEAUFORT_NAME).toHaveLength(13);
    expect(BEAUFORT_COLOR).toHaveLength(13);
  });
  it("kiteable is force 3 to 8", () => {
    expect(kiteable(11)).toBe(false);
    expect(kiteable(12)).toBe(true);
    expect(kiteable(74)).toBe(true);
    expect(kiteable(75)).toBe(false);
  });
});
