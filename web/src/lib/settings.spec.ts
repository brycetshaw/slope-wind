import { describe, expect, it } from "vitest";
import { BEST } from "./corrections";
import { parseSettings, settingsQuery } from "./settings";

it("round-trips settings through the URL", () => {
  const s = { ...parseSettings("?m=gdps&cmp=swipe&b=rrfs&lev=1&comp=1&arr=1&smin=12"), t: Date.UTC(2026, 11, 8, 18) };
  expect(parseSettings(`?${settingsQuery(s)}`)).toEqual(s);
});

it("falls back to defaults on bad values", () => {
  expect(parseSettings("?cmp=bogus&lev=7&comp=3&cv=nope&smin=abc&smax=")).toMatchObject({
    compare: "off", level: 3, comp: 0, chartView: "charts", smin: 15, smax: 70,
  });
});

it("maps the old chart pages (wind, weather, cloud) to the one charts page", () => {
  for (const cv of ["wind", "weather", "cloud", "nope"]) expect(parseSettings(`?cv=${cv}`).chartView).toBe("charts");
  expect(parseSettings("?cv=gram").chartView).toBe("gram");
});

it("keeps the open tab through the URL, the map by default and out of the URL", () => {
  expect(parseSettings("").tab).toBe("map");
  expect(settingsQuery(parseSettings(""))).not.toContain("tab=");
  expect(parseSettings("?tab=bogus").tab).toBe("map");
  expect(parseSettings("?" + settingsQuery(parseSettings("?tab=outlook"))).tab).toBe("outlook");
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

it("keeps the wind stripes switch, on by default", () => {
  expect(parseSettings("").stripes).toBe(true);
  expect(settingsQuery(parseSettings(""))).not.toContain("str=");
  expect(parseSettings("?" + settingsQuery(parseSettings("?str=0"))).stripes).toBe(false);
});

it("keeps the 3D terrain setting, auto by default", () => {
  expect(parseSettings("").relief).toBe("auto");
  expect(parseSettings("?3d=off").relief).toBe("off");
  expect(parseSettings("?3d=bogus").relief).toBe("auto");
  expect(settingsQuery(parseSettings(""))).not.toContain("3d=");
  expect(parseSettings("?" + settingsQuery(parseSettings("?3d=on"))).relief).toBe("on");
});

it("gives old smax=35 links and bare URLs the 15-70 default", () => {
  expect(parseSettings("?smax=35")).toMatchObject({ smin: 15, smax: 70 });
  expect(parseSettings("")).toMatchObject({ smin: 15, smax: 70 });
  expect(parseSettings("?wmax=50").smax).toBe(50);
});

it("keeps the upwind limit through the URL, 15 degrees against 25 km/h for links without it", () => {
  expect(parseSettings("?slmax=25&off=60")).toMatchObject({ upDeg: 15, upKmh: 25 });
  expect(parseSettings("?" + settingsQuery(parseSettings("?updeg=0&upkmh=30")))).toMatchObject({ upDeg: 0, upKmh: 30 });
});

it("keeps lev=0 from a link as 10 m; no lev gives the best default", () => {
  expect(parseSettings("?lev=0").level).toBe(0);
  expect(parseSettings("?m=hrdps").level).toBe(BEST.level);
});

it("keeps the wind unit through the URL, km/h by default and out of the URL", () => {
  expect(parseSettings("").units).toBe("kmh");
  expect(parseSettings("?u=bogus").units).toBe("kmh");
  expect(settingsQuery(parseSettings(""))).not.toContain("u=");
  expect(parseSettings("?" + settingsQuery(parseSettings("?u=kt"))).units).toBe("kt");
});

it("keeps up to three pinned times through the URL, none by default", () => {
  expect(parseSettings("").pt).toEqual([]);
  expect(settingsQuery(parseSettings(""))).not.toContain("pt=");
  const h = (d: number) => Date.UTC(2026, 11, d, 21);
  const s = { ...parseSettings(""), pt: [h(26), h(27)] };
  expect(parseSettings(`?${settingsQuery(s)}`).pt).toEqual([h(26), h(27)]);
  // a fourth replaces the oldest
  expect(parseSettings(`?pt=${[25, 26, 27, 28].map((d) => new Date(h(d)).toISOString()).join(",")}`).pt).toEqual([h(26), h(27), h(28)]);
});

describe("the model in a link", () => {
  const a = (q: string) => parseSettings(q).a;
  it("opens old links' default, m=rrfs, as Best available and keeps any other pick", () => {
    expect([a(""), a("?m=rrfs"), a("?m=gdps"), a("?model=rrfs"), a("?model=hrdps&m=gdps")]).toEqual(["auto", "auto", "gdps", "rrfs", "hrdps"]);
  });
});
