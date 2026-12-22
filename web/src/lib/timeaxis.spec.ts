import { describe, expect, it } from "vitest";
import { timeAxis } from "./timeaxis";

const H = 3600e3;

describe("timeAxis", () => {
  const night: [number, number][] = [[0, 10 * H], [18 * H, 34 * H], [42 * H, 48 * H]];
  const ax = timeAxis(0, 48 * H, night, 0.3);

  it("is monotonic and round-trips", () => {
    let prev = -1;
    for (let h = 0; h <= 48; h += 0.5) {
      const u = ax.pos(h * H);
      expect(u).toBeGreaterThan(prev);
      prev = u;
      expect(ax.time(u) / H).toBeCloseTo(h, 6);
    }
    expect(ax.pos(0)).toBe(0);
    expect(ax.pos(48 * H)).toBeCloseTo(1, 9);
  });

  it("gives night less width per hour than day", () => {
    const perDay = (ax.pos(18 * H) - ax.pos(10 * H)) / 8;
    const perNight = (ax.pos(34 * H) - ax.pos(18 * H)) / 16;
    expect(perNight / perDay).toBeCloseTo(0.3, 6);
  });
});
