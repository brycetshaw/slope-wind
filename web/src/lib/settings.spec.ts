import { expect, it } from "vitest";
import { parseSettings, settingsQuery } from "./settings";

it("round-trips settings through the URL", () => {
  const s = { ...parseSettings("?m=gdps&cmp=swipe&b=rrfs&lev=1&comp=1&arr=1&smin=12"), t: Date.UTC(2026, 11, 8, 18) };
  expect(parseSettings(`?${settingsQuery(s)}`)).toEqual(s);
});

it("falls back to defaults on bad values", () => {
  expect(parseSettings("?cmp=bogus&lev=7&comp=3&cv=nope&smin=abc&smax=")).toMatchObject({
    compare: "off", level: 0, comp: 0, chartView: "wind", smin: 15, smax: 35,
  });
});
