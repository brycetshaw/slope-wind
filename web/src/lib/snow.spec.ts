import { describe, expect, it } from "vitest";
import { classify, snowText } from "./snow";

// an east-facing 30° slope: downslope points east
const eastFace = { de: 1, dn: 0, slope: 30 };

describe("classify", () => {
  it("loads the lee: snow blown east onto an east-facing slope", () => {
    expect(classify([5, 0], [0, 0], eastFace)).toMatchObject({ kind: "loading", strength: "moderate", reverse: false });
  });
  it("scours the windward side", () => {
    expect(classify([-5, 0], [0, 0], eastFace).kind).toBe("scouring");
  });
  it("cross-loads when the snow moves along the slope", () => {
    expect(classify([0, 3], [0, 0], eastFace).kind).toBe("cross-loading");
  });
  it("flags reverse loading when last week's wind scoured the slope now being loaded", () => {
    const h = classify([4, 0], [-6, 0], eastFace);
    expect(h.reverse).toBe(true);
    expect(snowText(h)).toContain("reverse loading");
  });
  it("ignores gentle slopes and calm", () => {
    expect(classify([5, 0], [0, 0], { ...eastFace, slope: 5 }).kind).toBe("flat");
    expect(classify([0.01, 0], [0, 0], eastFace).kind).toBe("none");
  });
});
