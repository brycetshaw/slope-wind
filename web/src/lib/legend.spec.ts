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
