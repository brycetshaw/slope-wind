import { describe, expect, it } from "vitest";
import {
  WEATHER_PANELS, WIND_PANELS, axisTicks, fmtCell, fmtVal, linePath, nearestIndex, niceStep, panelAxis, tableRows,
  tickLabel, valueAt, visiblePanels,
} from "./chart";
import type { ChartSeries } from "./types";

const H = 3600e3;
const t0 = Date.UTC(2026, 11, 7, 7); // midnight in Edmonton
const [speedP, upP] = WIND_PANELS;
const [tempP, precipP, fzlP] = WEATHER_PANELS;

const model: ChartSeries = {
  key: "rrfs", label: "RRFS", color: "#e76624",
  times: [t0, t0 + H, t0 + 2 * H], speed: [12, 25, 31], from: [180, 200, 225], up: [-5, 3, 14], cross: [1, -2, 0],
};

describe("niceStep", () => {
  it("splits a span into at most four parts", () => {
    expect(niceStep(3)).toBe(1);
    expect(niceStep(35)).toBe(10);
    expect(niceStep(1800)).toBe(500);
    expect(niceStep(50000)).toBe(5000);
  });
});

describe("panelAxis", () => {
  it("starts total wind at zero, with at least 10 km/h", () => {
    expect(panelAxis(speedP, [3, 4])).toEqual({ lo: 0, hi: 10, step: 5 });
    expect(panelAxis(speedP, [12, 31])).toEqual({ lo: 0, hi: 40, step: 10 });
  });
  it("is symmetric for up/down slope", () => {
    expect(panelAxis(upP, [-5, 14])).toEqual({ lo: -15, hi: 15, step: 5 });
  });
  it("pads temperature around zero and includes the reference line", () => {
    expect(panelAxis(tempP, [-7, -3])).toEqual({ lo: -8, hi: 0, step: 2 });
    expect(panelAxis(fzlP, [1500, 1900], 2400)).toEqual({ lo: 1500, hi: 2500, step: 250 });
  });
  it("lets dry precipitation charts go down to 1 mm", () => {
    expect(panelAxis(precipP, [0, 0.3])).toEqual({ lo: 0, hi: 1, step: 1 });
  });
  it("ignores missing values", () => {
    expect(panelAxis(speedP, [null, 12, NaN])).toEqual({ lo: 0, hi: 15, step: 5 });
  });
});

describe("axisTicks and tickLabel", () => {
  it("lists every grid value", () => {
    expect(axisTicks({ lo: -20, hi: 20, step: 10 })).toEqual([-20, -10, 0, 10, 20]);
  });
  it("signs symmetric axes and shortens thousands", () => {
    expect(tickLabel(upP, 10)).toBe("+10");
    expect(tickLabel(fzlP, 2500)).toBe("2.5k");
    expect(tickLabel(fzlP, 2000)).toBe("2k");
  });
});

describe("linePath", () => {
  const x = (t: number) => (t - t0) / H;
  const y = (v: number) => v;
  it("draws a line through the values", () => {
    expect(linePath([t0, t0 + H], [1, 2], x, y)).toBe("M0.0,1.0L1.0,2.0");
  });
  it("breaks at missing values and long gaps", () => {
    expect(linePath([t0, t0 + H, t0 + 2 * H], [1, null, 3], x, y)).toBe("M0.0,1.0M2.0,3.0");
    expect(linePath([t0, t0 + 9 * H], [1, 2], x, y)).toBe("M0.0,1.0M9.0,2.0");
    expect(linePath([t0, t0 + 2 * H], [1, 2], x, y, 1)).toBe("M0.0,1.0M2.0,2.0");
  });
});

describe("nearestIndex and valueAt", () => {
  it("finds the nearest time within 3 h", () => {
    expect(nearestIndex(model.times, t0 + 1.4 * H)).toBe(1);
    expect(nearestIndex(model.times, t0 + 6 * H)).toBe(-1);
  });
  it("formats the value nearest a time", () => {
    expect(valueAt(model, speedP, t0 + 2 * H, fmtVal)).toBe("31 km/h SW");
    expect(valueAt(model, speedP, t0 + 2 * H, fmtCell)).toBe("31 SW");
    expect(valueAt(model, tempP, t0, fmtVal)).toBeNull();
  });
});

describe("fmtVal", () => {
  it("adds gusts for observations", () => {
    expect(fmtVal("speed", 17, { ...model, gust: [37] }, 0)).toBe("17 km/h S, gust 37");
  });
  it("splits precipitation into snow and rain", () => {
    const s: ChartSeries = { ...model, psnow: [12.34], prain: [0.6] };
    expect(fmtVal("precip", 13, s, 0)).toBe("total 12 cm snow + 0.6 mm rain");
    expect(fmtVal("precip", 0.01, s, 0)).toBe("dry so far");
    expect(fmtCell("precip", 0.01, s, 0)).toBe("dry");
  });
  it("rounds the freezing level to 10 m", () => {
    expect(fmtVal("fzl", 1934, model, 0)).toBe("FZL 1930 m");
  });
});

describe("visiblePanels", () => {
  it("keeps panels with data and hides slope panels on flat ground", () => {
    expect(visiblePanels(WIND_PANELS, [model], false)).toHaveLength(3);
    expect(visiblePanels(WIND_PANELS, [model], true).map((P) => P.field)).toEqual(["speed"]);
    expect(visiblePanels(WEATHER_PANELS, [model], false)).toEqual([]);
  });
});

describe("tableRows", () => {
  it("has one row per time and a column per series and panel", () => {
    const { head, rows } = tableRows([model], [speedP, upP], model.times);
    expect(head).toEqual(["Time", "RRFS total wind", "RRFS up / down slope"]);
    expect(rows).toHaveLength(3);
    expect(rows[2].slice(1)).toEqual(["31 km/h SW", "up +14"]);
  });
});
