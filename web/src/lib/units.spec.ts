import { describe, expect, it } from "vitest";
import { fmtSpeed, speedText, uText } from "./units";

describe("units", () => {
  it("converts and rounds each unit as it is shown", () => {
    expect(speedText(22.2, "kmh")).toBe("22 km/h");
    expect(speedText(22.2, "kt")).toBe("12 kt");
    expect(speedText(22.2, "ms")).toBe("6.2 m/s");
    expect(fmtSpeed(54, "ms")).toBe("15");           // 10 m/s and over: whole numbers
    expect(uText("Total wind, km/h (dashed: gusts)", "kt")).toBe("Total wind, kt (dashed: gusts)");
  });
});
