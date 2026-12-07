import { expect, it } from "vitest";
import { mergeShareLink } from "./pins";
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
