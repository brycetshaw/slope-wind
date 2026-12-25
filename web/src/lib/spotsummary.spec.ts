import { describe, expect, it } from "vitest";
import { speedBehind } from "./spotsummary";
import { verdict } from "./verdict";

const m = (speed: number, gust: number, from: number) => ({ speed, gust, from });
const ANY = { acceptable: [], preferred: [] };

describe("speedBehind", () => {
  const speed = (vals: ReturnType<typeof m>[]) => speedBehind(vals, verdict(vals, ANY)!);

  it("is the middle model's wind for an ordinary day", () => {
    expect(speed([m(30, 35, 250), m(14, 20, 260), m(22, 30, 270)])).toBe(22);
  });

  it("is the windiest model's wind when its gusts set the word", () => {
    expect(speed([m(8, 20, 200), m(22, 41, 250), m(14, 47, 280)])).toBe(14);
  });
});
