import { describe, expect, it } from "vitest";
import { glyphText } from "./glyph";
import type { GlyphInfo } from "./types";

describe("glyphText", () => {
  it("gives speed with Beaufort name, then direction and slope, without up/cross numbers", () => {
    const info = { slope: 25, elev: 1200, flat: false, aspect: 0, wind: { speed: 22, from: 270, up: 5, cross: -3 } } as unknown as GlyphInfo;
    expect(glyphText(info).slice(0, 2)).toEqual(["22 km/h · Fresh breeze (5)", "from W · 25° N-facing"]);
  });
});
