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

it("keeps the base map through the URL, topo by default", () => {
  expect(parseSettings("").base).toBe("topo");
  expect(parseSettings("?base=satellite").base).toBe("satellite");
  expect(parseSettings("?base=nonsense").base).toBe("topo");
  expect(parseSettings("?" + settingsQuery(parseSettings("?base=satellite"))).base).toBe("satellite");
});

it("keeps the provisional pins switch, on by default", () => {
  expect(parseSettings("").prov).toBe(true);
  expect(parseSettings("?prov=0").prov).toBe(false);
  expect(settingsQuery(parseSettings(""))).not.toContain("prov");
  expect(parseSettings("?" + settingsQuery(parseSettings("?prov=0"))).prov).toBe(false);
});
