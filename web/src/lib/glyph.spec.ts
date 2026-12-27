import { describe, expect, it } from "vitest";
import { glyphText, type CardInfo } from "./glyph";

describe("glyphText", () => {
  const info = { slope: 25, elev: 1200, flat: false, aspect: 0, wx: null, wind: { speed: 32, from: 270, up: 5, cross: -3 } };
  const answer = { word: "Good strong", speed: 32, gust: 50, gusty: "Gusty" } as CardInfo["answer"];

  it("gives the word, speed and gusts, then direction and slope, without up/cross numbers", () => {
    expect(glyphText({ ...info, answer, failed: false }).slice(0, 3)).toEqual(["Good strong · 32 km/h", "gusts 50 · gusty", "from W · 25° N-facing"]);
  });

  it("never reads a failed load as no wind, and marks a partial one", () => {
    const first = (a: CardInfo["answer"], failed: boolean) => glyphText({ ...info, wind: null, answer: a, failed })[0];
    expect([first(null, true), first(undefined, false), first(null, false)]).toEqual(["couldn’t load", "loading…", "no wind data"]);
    expect(glyphText({ ...info, answer, failed: true })).toContain("wind: middle of all models · data missing");
  });
});
