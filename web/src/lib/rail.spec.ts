import { describe, expect, it } from "vitest";
import { railDots } from "./rail";

describe("railDots", () => {
  it("fills dots up to the force, caps at 10, and runs left to right under the centre", () => {
    const d = railDots(5, 36, 36, 33);
    expect(d).toHaveLength(10);
    expect(d.filter((x) => x.on)).toHaveLength(5);
    expect(railDots(12, 0, 0, 1).every((x) => x.on)).toBe(true);
    expect(d[0]!.x).toBeLessThan(d[9]!.x);
    expect(d.every((x) => x.y > 36)).toBe(true);
  });
});
