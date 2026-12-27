import { describe, expect, it } from "vitest";
import type { ProvSite } from "./provisional";
import { mergeSpots, rankAcross, rankSpots, tierOf } from "./spots";
import type { Pin } from "./types";

const spot = (id: string, acceptable: Pin["acceptable"], preferred: Pin["preferred"] = []) => ({ id, acceptable: acceptable!, preferred: preferred! });
// Lake Minnewanka works on W but is really good on E
const minnewanka = spot("minnewanka", ["W"], ["E"]);
const FRESH = 30; // km/h, force 4

describe("tierOf", () => {
  it("ranks a kiteable preferred direction above an acceptable one, above the rest", () => {
    expect(tierOf(minnewanka, { from: 90, speed: FRESH })).toBe(0); // E: really good
    expect(tierOf(minnewanka, { from: 270, speed: FRESH })).toBe(1); // W: works
    expect(tierOf(minnewanka, { from: 0, speed: FRESH })).toBe(2); // N: neither
  });

  it("promotes the directions 45 degrees either side, and no further", () => {
    expect(tierOf(minnewanka, { from: 315, speed: FRESH })).toBe(1); // NW
    expect(tierOf(minnewanka, { from: 225, speed: FRESH })).toBe(1); // SW
    expect(tierOf(minnewanka, { from: 45, speed: FRESH })).toBe(0); // NE, near E
    expect(tierOf(minnewanka, { from: 180, speed: FRESH })).toBe(2); // S, 90 from W
    expect(tierOf(spot("n", ["N"]), { from: 330, speed: FRESH })).toBe(1); // wraps round north
  });

  it("needs a good wind (20 km/h, Light is not, up to Very strong) and some wind data", () => {
    expect(tierOf(minnewanka, { from: 90, speed: 8 })).toBe(2); // force 2
    expect(tierOf(minnewanka, { from: 90, speed: 90 })).toBe(2); // force 10
    expect(tierOf(minnewanka, { from: 90, speed: 19 })).toBe(2); // Light
    expect(tierOf(minnewanka, { from: 90, speed: 20 })).toBe(0); // Good light
    expect(tierOf(minnewanka, null)).toBe(2);
  });

  it("does not call wind only experts ride good, and treats missing gusts as unknown", () => {
    expect(tierOf(minnewanka, { from: 90, speed: 65 })).toBe(2);
    expect(tierOf(minnewanka, { from: 90, speed: 22, gust: 55 })).toBe(1); // gusts warn, the wind decides
    expect([55, 65].map((speed) => tierOf(minnewanka, { from: 90, speed, gust: null }))).toEqual([1, 2]); // Very strong is good, not great
    expect([[55, 89], [55, 90], [50, 75], [62, 70]].map(([speed, gust]) => tierOf(minnewanka, { from: 90, speed: speed!, gust }))).toEqual([1, 2, 2, 2]);
    expect(tierOf(minnewanka, { from: 90, speed: 22, gust: 75 })).toBe(2); // until they are blown out themselves
    expect(tierOf(minnewanka, { from: 90, speed: 22, gust: 41 })).toBe(0); // strong, still kiteable
    expect(tierOf(minnewanka, { from: 90, speed: 22, gust: null })).toBe(0);
    // tier 0 is the Great badge and the ★: not with gusts too big for a great day
    expect([44, 45, 50].map((gust) => tierOf(minnewanka, { from: 90, speed: 22, gust }))).toEqual([0, 1, 1]);
  });
});

describe("rankSpots", () => {
  it("orders by tier, keeping the given order within a tier", () => {
    const list = [spot("none", ["S"]), spot("ok", ["W"]), spot("best", ["S"], ["E"])];
    expect(rankSpots(list, () => ({ from: 270, speed: FRESH })).map((r) => [r.spot.id, r.tier]))
      .toEqual([["ok", 1], ["none", 2], ["best", 2]]);
    expect(rankSpots(list, () => ({ from: 90, speed: FRESH })).map((r) => [r.spot.id, r.tier]))
      .toEqual([["best", 0], ["none", 2], ["ok", 2]]);
  });
});

describe("mergeSpots", () => {
  const site = (id: string, name: string, lat: number, lng: number, winds: ProvSite["winds"]) => ({ id, name, category: "day", lat, lng, winds }) as ProvSite;
  const pins: Pin[] = [{ id: "p1", name: "Lake Minnewanka", lat: 51.25, lng: -115.5, preferred: ["E"] }];
  const sites = [
    site("minnewanka-site", "Lake Minnewanka", 51.6, -116, ["W", "SW"]), // same name as a pin, far away
    site("near", "Somewhere else", 51.255, -115.505, ["E"]), // within 1 km of the pin
    site("far", "Far ridge", 51.9, -116.5, ["S", "N"]),
    site("gone", "Dismissed", 52, -117, ["N"]),
  ];

  it("lists pins first, then sites that are neither dismissed nor duplicates of a pin", () => {
    const out = mergeSpots(pins, sites, new Set(["gone"]));
    expect(out.map((s) => s.id)).toEqual(["p1", "far"]);
  });

  it("uses a site's winds as its acceptable directions, in compass order, and lends them to the duplicate pin", () => {
    const out = mergeSpots(pins, sites);
    expect(out.find((s) => s.id === "far")!.acceptable).toEqual(["N", "S"]);
    expect(out[0]!.acceptable).toEqual(["E"]); // the nearer of the two sites it duplicates
    expect(out[0]!.preferred).toEqual(["E"]);
  });
});

describe("mergeSpots directions", () => {
  const mk = (id: string, name: string, lat: number, winds: ProvSite["winds"]) => ({ id, name, category: "day", lat, lng: -115, winds }) as ProvSite;
  const sites = [mk("far", "Far", 51.005, ["N"]), mk("close", "Close", 51.001, ["S"])];
  it("borrows the nearest site's winds when never set, but not when saved empty", () => {
    const out = mergeSpots([{ id: "a", name: "A", lat: 51, lng: -115 }, { id: "b", name: "B", lat: 51, lng: -115, acceptable: [] }], sites);
    expect(out.map((s) => s.acceptable)).toEqual([["S"], []]);
  });
});

describe("rankAcross", () => {
  it("puts spots good at more pinned times first; a time with no data is neither good nor bad", () => {
    const SAT = 1, SUN = 2;
    const w = spot("w", ["W"]);
    // all work on W; the wind decides which day each is good; null: no data for the model that day
    const winds: Record<string, Record<number, number | null>> = {
      neither: { [SAT]: 0, [SUN]: 0 }, sun: { [SAT]: 0, [SUN]: 270 }, sat: { [SAT]: 270, [SUN]: 0 },
      satUnknownSun: { [SAT]: 270, [SUN]: null }, both: { [SAT]: 270, [SUN]: 270 },
    };
    const spots = ["neither", "sun", "sat", "satUnknownSun", "both"].map((id) => ({ ...w, id }));
    const ranked = rankAcross(spots, [SAT, SUN], (id, t) => (winds[id][t] == null ? null : { from: winds[id][t]!, speed: FRESH }), () => null);
    expect(ranked.map((r) => r.spot.id)).toEqual(["both", "satUnknownSun", "sun", "sat", "neither"]);
    expect(ranked.map((r) => r.good)).toEqual([2, 1, 1, 1, 0]);
    expect(ranked[1].tiers).toEqual([1, null]);
  });
});
