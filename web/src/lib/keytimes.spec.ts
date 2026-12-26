import { describe, expect, it } from "vitest";
import { hourOf } from "./format";
import { dayJumps, dayStep, dayStops, keyTimes, nearestKey, stepKey } from "./keytimes";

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

describe("dayJumps", () => {
  // hourly data from a local midnight, whatever the zone's offset is now
  const start = (from: string) => { const t0 = Date.parse(from); return t0 - (hourOf(t0)) * HOUR; };
  const times = hours(new Date(start("2026-12-18T12:00:00Z")).toISOString(), 6);
  const at = (day: number, h: number) => times.find((x, i) => hourOf(x) === h && Math.floor(i / 24) === day)!;
  const now = at(0, 13); // Fri 13:00
  it("names the next three days and keeps the selected local hour, key time or not", () => {
    const j = dayJumps(times, now, now);
    expect(j.map((x) => x.label)).toEqual(["Sat", "Sun", "Mon"]);
    expect(j.map((x) => x.t)).toEqual([at(1, 13), at(2, 13), at(3, 13)]);
    expect(j.map((x) => x.pressed)).toEqual([false, false, false]);
  });
  it("counts days from today, not from the selected day, and marks the selected day", () => {
    const j = dayJumps(times, at(2, 16), now);
    expect(j.map((x) => x.label)).toEqual(["Sat", "Sun", "Mon"]);
    expect(j.map((x) => x.t)).toEqual([at(1, 16), at(2, 16), at(3, 16)]);
    expect(j.map((x) => x.pressed)).toEqual([false, true, false]);
  });
  it("uses the first hour after the gap when a clock change skips the hour", () => {
    const spring = hours("2025-03-08T07:00:00Z", 4); // 2025-03-09 is spring-forward
    const sat2 = spring.find((x) => hourOf(x) === 2)!;
    const j = dayJumps(spring, sat2, sat2);
    expect(hourOf(j[0].t!)).toBe(3);
    expect(hourOf(j[1].t!)).toBe(2);
  });
  it("is null where the data has no such hour or day", () => {
    expect(dayJumps(times, now, at(4, 13)).map((x) => x.t)).toEqual([at(5, 13), null, null]);
    expect(dayJumps(times, now, at(5, 13)).map((x) => x.t)).toEqual([null, null, null]);
  });
});

describe("dayStep", () => {
  const spring = hours("2025-03-07T07:00:00Z", 5); // 2025-03-09 is spring-forward
  const at = (day: number, h: number) => spring.filter((x) => hourOf(x) === h)[day]!;
  it("keeps the clock hour either way, clock change or not, early or late in the day", () => {
    for (const h of [0, 1, 13, 23]) {
      for (let d = 0; d < 4; d++) {
        expect(dayStep(spring, at(d, h), 1)).toBe(at(d + 1, h));
        expect(dayStep(spring, at(d + 1, h), -1)).toBe(at(d, h));
      }
    }
  });
  it("is null past either end of the data, and with no time", () => {
    expect(dayStep(spring, at(0, 13), -1)).toBeNull();
    expect(dayStep(spring, at(4, 13), 1)).toBeNull();
    expect(dayStep(spring, NaN, 1)).toBeNull();
    expect(dayStep(spring.slice(5), at(1, 2), -1)).toBeNull(); // the first day starts at 05:00: no other hour stands in
  });
});
