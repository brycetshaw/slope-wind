import { describe, expect, it } from "vitest";
import { modelLabel, showLabels } from "./models";

describe("model labels", () => {
  it("show the grid size, and ingest labels in text get the same form", () => {
    expect(modelLabel("rrfs")).toBe("RRFS (3km)");
    expect(modelLabel("zzz", "Zed 1 km")).toBe("Zed 1 km");
    expect(showLabels("HRDPS 2.5 km forecasts, ECMWF IFS 25 km")).toBe("HRDPS (2.5km) forecasts, ECMWF (25km)");
    expect(showLabels("AIFS 25 km, GFS 25 km")).toBe(`${modelLabel("aifs")}, ${modelLabel("gfs")}`);
  });
});
