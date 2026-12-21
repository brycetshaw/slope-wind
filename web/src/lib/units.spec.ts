import { describe, expect, it } from "vitest";
import { fmtSpeed, fromInput, speedText, toInput, uText } from "./units";

describe("units", () => {
  it("converts and rounds each unit as it is shown", () => {
    expect(speedText(22.2, "kmh")).toBe("22 km/h");
    expect(speedText(22.2, "kt")).toBe("12 kt");
    expect(speedText(22.2, "ms")).toBe("6.2 m/s");
    expect(fmtSpeed(54, "ms")).toBe("15");           // 10 m/s and over: whole numbers
    expect(uText("Total wind, km/h (dashed: gusts)", "kt")).toBe("Total wind, kt (dashed: gusts)");
  });
});

it("a speed typed in the chosen unit is stored in km/h and shows as typed", () => {
  expect(fromInput(4, "ms")).toBe(14.4);
  expect(toInput(14.4, "ms")).toBe("4");
  expect(toInput(15, "kmh")).toBe("15");           // showing never rewrites the stored value
  expect(toInput(fromInput(8, "kt"), "kt")).toBe("8");
});
