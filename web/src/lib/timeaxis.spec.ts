import { describe, expect, it } from "vitest";
import { dayWindow, extendedTime, timeAxis } from "./timeaxis";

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

describe("dayWindow", () => {
  // anchor on a real local midnight (found via the zone rules, not hard-coded), so the test holds whatever
  // offset the zone has; DST lengths use 2024, whose rules are settled
  const dec20 = dayWindow([Date.UTC(2023, 11, 20, 12)], Date.UTC(2023, 11, 20, 12))[0];
  const times = Array.from({ length: 72 }, (_, i) => dec20 + i * H);

  it("picks the local day containing the cursor", () => {
    const [a, b] = dayWindow(times, dec20 + 30 * H);
    expect(a).toBe(dec20 + 24 * H);
    expect(b - a).toBe(24 * H);
  });

  it("uses the nearest day with data when the cursor is outside", () => {
    expect(dayWindow(times, dec20 - 100 * H)[0]).toBe(dec20);
    expect(dayWindow(times, dec20 + 500 * H)[0]).toBe(dec20 + 48 * H);
  });

  it("spans 23 h on the spring-forward day and 25 h on the fall-back day", () => {
    const spring = dayWindow([Date.UTC(2024, 2, 10, 18)], Date.UTC(2024, 2, 10, 18));
    expect(spring[1] - spring[0]).toBe(23 * H);
    const fall = dayWindow([Date.UTC(2024, 10, 3, 18)], Date.UTC(2024, 10, 3, 18));
    expect(fall[1] - fall[0]).toBe(25 * H);
  });

  it("extends a slide linearly past the day's edges", () => {
    const [a, b] = dayWindow(times, dec20 + 5 * H);
    const ax = timeAxis(a, b, [[a, a + 8 * H]], 0.3);
    expect(extendedTime(ax, a, b, 0.5)).toBe(ax.time(0.5));
    expect(extendedTime(ax, a, b, 1.25)).toBe(b + 6 * H);
    expect(extendedTime(ax, a, b, -0.25)).toBe(a - 6 * H);
  });
});
