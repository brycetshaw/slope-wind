import { expect, it } from "vitest";
import { legendModel } from "./legend";
import { parseSettings } from "./settings";

it("explains the wind stripes only where the map draws them", () => {
  const line = (q: string) => legendModel(parseSettings(q), null).notes.some((n) => n.text.startsWith("stripes:"));
  expect(line("")).toBe(true);
  expect(line("?comp=1")).toBe(true);
  expect(line("?cmp=swipe")).toBe(true);
  expect(line("?str=0")).toBe(false);
  expect(line("?f=0")).toBe(false);
  expect(line("?cmp=diff")).toBe(false);
  expect(line("?comp=2")).toBe(false);
});

it("marks the minimum wind on the strength strip only where it has room, and not a minimum of 0", () => {
  const fade = (q: string) => legendModel(parseSettings(q), null).fade!;
  expect(fade("").min?.label).toBe("15");
  for (const q of ["?smin=30&sc=10", "?smin=20&sc=25", "?smin=0&sc=40"]) expect(fade(q).min).toBeNull();
  expect(fade("?smin=30&sc=10").text).toContain("below 30 km/h, then more solid and darker up to 35");
  expect(fade("?smin=0&sc=40").text).not.toContain("below");
});
