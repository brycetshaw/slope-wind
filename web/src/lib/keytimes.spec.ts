import { describe, expect, it } from "vitest";
import { hourOf } from "./format";
import { dayStops, keyTimes, nearestKey, stepKey } from "./keytimes";

const HOUR = 3600e3;
const hours = (from: string, days: number) => {
  const t0 = Date.parse(from);
  return Array.from({ length: days * 24 + 1 }, (_, i) => t0 + i * HOUR);
};
const localHours = (ts: number[]) => ts.map(hourOf);

describe("keyTimes", () => {
  const perDay = (from: string, n: number) => {
    // from is local midnight; each day is read as a run of key hours
    const hrs = localHours(keyTimes(hours(from, n)));
    const days: number[][] = [];
    hrs.forEach((h, i) => { if (i === 0 || h < hrs[i - 1]) days.push([]); days[days.length - 1].push(h); });
    return days;
  };
  it("gives the same five stops each local day", () => {
    expect(perDay("2025-12-18T07:00:00Z", 2)[0]).toEqual([2, 9, 12, 16, 20]);
  });
  it("keeps five stops across a clock change, 03:00 standing in for the skipped 02:00", () => {
    const days = perDay("2025-03-08T07:00:00Z", 3); // 2025-03-09 is spring-forward
    expect(days[0]).toEqual([2, 9, 12, 16, 20]);
    expect(days[1]).toEqual([3, 9, 12, 16, 20]);
    expect(days[2]).toEqual([2, 9, 12, 16, 20]);
  });
  it("keeps five stops on the fall-back day", () => {
    expect(perDay("2025-11-01T06:00:00Z", 3)[1]).toEqual([2, 9, 12, 16, 20]);
  });
});

describe("stepping from an off-stop time", () => {
  const keys = keyTimes(hours("2025-12-18T07:00:00Z", 2)); // 00:00 local start
  const t = keys.find((k) => hourOf(k) === 9)! + 2 * HOUR; // 11:00
  it("goes to the adjacent key times", () => {
    expect(hourOf(stepKey(keys, t, 1))).toBe(12);
    expect(hourOf(stepKey(keys, t, -1))).toBe(9);
    expect(nearestKey(keys, t)).toBe(stepKey(keys, t, 1));
  });
  it("stays put at the ends", () => {
    expect(stepKey(keys, keys[keys.length - 1], 1)).toBe(keys[keys.length - 1]);
    expect(stepKey(keys, keys[0], -1)).toBe(keys[0]);
  });
});

describe("dayStops", () => {
  it("fills the five slots, with 03:00 for the skipped 02:00 and gaps outside the data", () => {
    const ts = hours("2025-03-09T07:00:00Z", 1); // from 00:00 MST on spring-forward day
    const stops = dayStops(keyTimes(ts), ts[10]);
    expect(stops.map((s) => s && hourOf(s))).toEqual([3, 9, 12, 16, 20]);
    const late = hours("2025-12-18T22:00:00Z", 1); // starts 15:00 local
    expect(dayStops(keyTimes(late), late[0]).map((s) => s && hourOf(s))).toEqual([null, null, null, 16, 20]);
  });
  it("falls back to every hour when the range holds no key time, leaving the slots empty", () => {
    const ts = [10, 11].map((h) => Date.parse("2025-12-18T00:00:00Z") + (h - 10) * HOUR + 17 * HOUR); // 10:00, 11:00 local
    expect(keyTimes(ts)).toEqual(ts);
    expect(dayStops(keyTimes(ts), ts[0]).every((s) => s === null)).toBe(true);
  });
});
