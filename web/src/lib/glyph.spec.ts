import { describe, expect, it } from "vitest";
import { GLYPH_SIZE, glyphShapes } from "./glyph";
import type { GlyphInfo } from "./types";

const at = (speed: number, from: number): GlyphInfo => ({
  slope: 45, elev: 2000, flat: false, aspect: from,
  wind: { speed, from, up: 1 } as GlyphInfo["wind"],
});
const span = (speed: number, from: number) => {
  const a = glyphShapes(at(speed, from)).arrow!;
  const nums = (a.head.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
  return { len: Math.hypot(a.line.x2 - a.line.x1, a.line.y2 - a.line.y1), nums };
};

describe("pin arrow size", () => {
  it("keeps growing to 120 km/h, stays inside the viewBox, and stops there", () => {
    const l = [60, 90, 120, 150].map((s) => span(s, 0).len);
    expect(l[1]).toBeGreaterThan(l[0]);
    expect(l[2]).toBeGreaterThan(l[1]);
    expect(l[3]).toBeCloseTo(l[2]);
    for (const from of [0, 90, 180, 270, 45]) {
      for (const n of span(150, from).nums) {
        expect(n).toBeGreaterThan(2);
        expect(n).toBeLessThan(GLYPH_SIZE - 2);
      }
    }
  });
});
