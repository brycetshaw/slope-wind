import { describe, expect, it } from "vitest";
import {
  DIRS, DISMISSED_KEY, SITES, distanceM, groupSites, mapSites, matchPin, pinName, readDismissed, setDismissed, slug, windText, worksFor, writeDismissed,
  type ProvSite,
} from "./provisional";
import type { Pin } from "./types";

const site = (over: Partial<ProvSite> = {}): ProvSite => ({
  id: "spray", name: "Spray Lakes Reservoir", category: "day", lat: 50.9117, lng: -115.3394, elev_m: 1700,
  winds: ["SW", "N", "NE"], aspects: "", terrain: "", access: "", hut: null, why: "", cautions: "", sources: [], ...over,
});

const store = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
};

describe("the bundled survey", () => {
  it("has unique ids that are slugs of the names", () => {
    expect(SITES.length).toBeGreaterThan(30);
    expect(new Set(SITES.map((s) => s.id)).size).toBe(SITES.length);
    for (const s of SITES) expect(s.id).toBe(slug(s.name));
  });

  it("has valid categories, winds, positions and pin names, with no HTML entities", () => {
    for (const s of SITES) {
      expect(["day", "hut", "lofty"]).toContain(s.category);
      expect(s.winds.length).toBeGreaterThan(0);
      for (const w of s.winds) expect(DIRS).toContain(w);
      expect(s.lat).toBeGreaterThan(47.5); expect(s.lat).toBeLessThan(61); // the pin server's area
      expect(s.lng).toBeGreaterThan(-140.5); expect(s.lng).toBeLessThan(-108.5);
      expect(pinName(s).length).toBeLessThanOrEqual(60);
      expect(JSON.stringify(s)).not.toMatch(/&(amp|lt|gt|quot|#\d+);/);
    }
  });
});

it("slugs names", () => {
  expect(slug("Peyto Lake & Bow Summit meadows")).toBe("peyto-lake-bow-summit-meadows");
  expect(slug("Bow–Yoho traverse by kite (Wapta → Yoho)")).toBe("bow-yoho-traverse-by-kite-wapta-yoho");
  expect(slug("Lac Café")).toBe("lac-cafe");
});

it("lists winds in compass order and filters by wind", () => {
  const s = site();
  expect(windText(s)).toBe("N NE SW");
  expect(worksFor(s, null)).toBe(true);
  expect(worksFor(s, "NE")).toBe(true);
  expect(worksFor(s, "E")).toBe(false);
});

it("uses the short pin name when there is one", () => {
  expect(pinName(site())).toBe("Spray Lakes Reservoir");
  expect(pinName(site({ name: "A very long name (with a list)", pin: "A very long name" }))).toBe("A very long name");
});

it("measures distance", () => {
  expect(distanceM({ lat: 51, lng: -115 }, { lat: 51.001, lng: -115 })).toBeCloseTo(111.2, 0);
});

describe("matchPin", () => {
  const s = site();
  it("matches a pin within 300 m", () => {
    const near: Pin = { id: "a", name: "Somewhere", lat: 50.9137, lng: -115.3394 }; // ~220 m north
    expect(matchPin(s, [near])).toBe(near);
  });
  it("doesn't match a pin farther away with another name", () => {
    expect(matchPin(s, [{ id: "a", name: "Somewhere", lat: 50.9157, lng: -115.3394 }])).toBeNull(); // ~440 m
  });
  it("matches by name anywhere, ignoring case and spaces", () => {
    const p: Pin = { id: "b", name: " spray lakes reservoir ", lat: 51.5, lng: -116 };
    expect(matchPin(s, [p])).toBe(p);
    const short = site({ name: "Long name (details)", pin: "Long name" });
    expect(matchPin(short, [{ ...p, name: "Long name" }])).not.toBeNull();
  });
});

describe("grouping and the map", () => {
  const a = site({ id: "a", category: "day", winds: ["NE"] });
  const b = site({ id: "b", category: "lofty", winds: ["W"], lat: 52, lng: -117 });
  const c = site({ id: "c", category: "day", winds: ["NE", "W"], lat: 51, lng: -116 });
  const d = site({ id: "d", category: "day", base: "Golden", winds: ["NE"], lat: 51.3, lng: -117 });

  it("groups by category in order, filtered by wind and dismissed", () => {
    expect(groupSites([b, a, c], null, new Set()).map((g) => [g.title, g.sites.map((s) => s.id)]))
      .toEqual([["Day trips from Canmore", ["c", "a"]], ["Big objectives", ["b"]]]); // c works in W
    expect(groupSites([d, a], null, new Set()).map((g) => [g.title, g.sites.map((s) => s.id)]))
      .toEqual([["Day trips from Canmore", ["a"]], ["Day trips from Golden", ["d"]]]);
    const e = site({ id: "e", category: "day", winds: ["SW"], lat: 51.2, lng: -116.5 });
    expect(groupSites([a, e], null, new Set())[0].sites.map((s) => s.id)).toEqual(["e", "a"]); // SW/W first
    expect(groupSites([a, b, c], "NE", new Set(["c"])).map((g) => g.sites.map((s) => s.id))).toEqual([["a"]]);
    expect(groupSites([a, b, c], "S", new Set())).toEqual([]);
  });

  it("leaves dismissed and already-added sites off the map", () => {
    const pin: Pin = { id: "p", name: "x", lat: 52, lng: -117 };
    expect(mapSites([a, b, c], new Set(["a"]), [pin]).map((s) => s.id)).toEqual(["c"]);
  });
});

describe("dismissed", () => {
  it("round-trips through storage and clears the key when empty", () => {
    const st = store();
    expect(readDismissed(st).size).toBe(0);
    const ids = setDismissed(new Set(), "b", true);
    writeDismissed(st, ids);
    expect([...readDismissed(st)]).toEqual(["b"]);
    writeDismissed(st, setDismissed(ids, "b", false));
    expect(st.m.has(DISMISSED_KEY)).toBe(false);
  });

  it("ignores junk in storage", () => {
    const st = store();
    st.setItem(DISMISSED_KEY, "{nope");
    expect(readDismissed(st).size).toBe(0);
    st.setItem(DISMISSED_KEY, JSON.stringify(["a", 3, null]));
    expect([...readDismissed(st)]).toEqual(["a"]);
  });

  it("doesn't change the set it was given", () => {
    const ids = new Set(["a"]);
    setDismissed(ids, "b", true);
    expect([...ids]).toEqual(["a"]);
  });
});
