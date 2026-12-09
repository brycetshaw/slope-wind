import { describe, expect, it } from "vitest";
import { PIN_CARD_ZOOM, mergeShareLink, pinsOnMap } from "./pins";
import type { Pin } from "./types";

// old ?pins= share links: base64url JSON of [name, lat, lng]
const link = (triples: unknown[]) => btoa(unescape(encodeURIComponent(JSON.stringify(triples)))).replace(/\+/g, "-").replace(/\//g, "_");

it("imports old share links, skipping duplicates and malformed entries", () => {
  const have: Pin[] = [{ id: "x", name: "A", lat: 51, lng: -116 }];
  const out = mergeShareLink(link([["A", 51.00001, -116.00001], [5, 1, 2], ["Lac Café", 52, -117]]), have);
  expect(out.map((p) => [p.name, p.lat, p.lng])).toEqual([["A", 51, -116], ["Lac Café", 52, -117]]);
});

it("throws on an unreadable link", () => {
  expect(() => mergeShareLink("!!!", [])).toThrow();
});

describe("pinsOnMap", () => {
  const box = { west: -117, south: 50.5, east: -115, north: 51.5 };
  // a cluster around Canmore, a few km apart, and one far away
  const pins = [
    { id: "a", lat: 51.09, lng: -115.36 }, { id: "b", lat: 51.12, lng: -115.40 }, { id: "c", lat: 51.05, lng: -115.30 },
    { id: "far", lat: 56, lng: -122 },
  ];
  const ids = (xs: { id: string }[]) => xs.map((p) => p.id).sort();

  it("shows no cards when zoomed out, and one glyph for a pile of pins", () => {
    const r = pinsOnMap(pins, box, 4.6);
    expect(r.shown).toHaveLength(1);
    expect(r.cards.size).toBe(0);
  });
  it("keeps the open pin with its card at any zoom", () => {
    const r = pinsOnMap(pins, box, 4.6, "c");
    expect(ids(r.shown)).toEqual(["c"]);
    expect([...r.cards]).toEqual(["c"]);
  });
  it("shows every pin in view when zoomed in, with cards only where they don't overlap", () => {
    expect(ids(pinsOnMap(pins, box, 14).shown)).toEqual(["a", "b", "c"]);
    expect(pinsOnMap(pins, box, 14).cards.size).toBe(3);
    const mid = pinsOnMap(pins, box, PIN_CARD_ZOOM + 2); // ~5 km = ~100 px apart: glyphs fit, cards don't
    expect(ids(mid.shown)).toEqual(["a", "b", "c"]);
    expect(mid.cards.size).toBeGreaterThan(0);
    expect(mid.cards.size).toBeLessThan(3);
  });
});
