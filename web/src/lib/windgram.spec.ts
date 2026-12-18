import { describe, expect, it } from "vitest";
import { arrowLen, cloudKind, cloudLayers, iconY, pairSlices, thinArrows, cloudLook, column, hasCloud, summarise, freezingAt, gramModel, indexAt, parseProfile, overRed, profileUrl, speedColor } from "./windgram";

const t0 = Date.UTC(2026, 11, 10) / 1000;
// Three hours over a 1400 m valley: 875 hPa is under the ground (filled), 750 crosses 0 °C.
// ECMWF-style gaps: 800 hPa missing entirely; the last hour has no data at all.
function sample() {
  const lv = (z: number, speed: number, temp: number) => ({ z: [z, z, z, null], speed: [speed, speed, speed, null], temp: [temp, temp, temp, null] });
  const L: Record<number, ReturnType<typeof lv>> = { 875: lv(1250, 6, 4), 850: lv(1500, 8, 3), 750: lv(2500, 40, -3), 700: lv(3000, 58, -8), 500: lv(5600, 110, -30) };
  const hourly: Record<string, (number | null)[] | number[]> = { time: [0, 1, 2, 3].map((h) => t0 + h * 3600) };
  for (const l of [1000, 975, 950, 925, 900, 875, 850, 800, 750, 700, 650, 600, 550, 500]) {
    const d = L[l];
    hourly[`geopotential_height_${l}hPa`] = d ? d.z : [null, null, null, null];
    hourly[`wind_speed_${l}hPa`] = d ? d.speed : [null, null, null, null];
    hourly[`wind_direction_${l}hPa`] = d ? [250, 250, 250, null] : [null, null, null, null];
    hourly[`temperature_${l}hPa`] = d ? d.temp : [null, null, null, null];
    hourly[`relative_humidity_${l}hPa`] = d ? [60, 60, 60, null] : [null, null, null, null];
    hourly[`cloud_cover_${l}hPa`] = d ? [10, 10, 10, null] : [null, null, null, null];
  }
  return parseProfile({ hourly: hourly as never });
}

describe("windgram", () => {
  it("asks Open-Meteo for the map's model, or HRDPS when it has no profile", () => {
    expect(profileUrl("ecmwf", 51, -115)).toContain("models=ecmwf_ifs025");
    expect(gramModel("rrfs")).toBe("hrdps");
    expect(profileUrl("rrfs", 51, -115)).toContain("models=gem_hrdps_continental");
  });

  it("keeps only the levels and hours the model has", () => {
    const g = sample();
    expect(g.levels.map((l) => l.hpa)).toEqual([875, 850, 750, 700, 500]);
    expect(g.times).toHaveLength(3);
    expect(indexAt(g, (t0 + 3600) * 1000)).toBe(1);
  });

  it("draws the column above the spot only, up to the top of the axis", () => {
    const cells = column(sample(), 0, 1400);
    expect(cells.map((c) => c.level.hpa)).toEqual([850, 750, 700, 500]);
    expect(cells[0].lo).toBe(1400);
    expect(cells[cells.length - 1].hi).toBe(5000);
    // a ridge-top spot starts higher
    const ridge = column(sample(), 0, 2700);
    expect(ridge.map((c) => c.level.hpa)).toEqual([700, 500]);
    expect(ridge[0].lo).toBe(2700);
  });

  it("finds the freezing level above the spot", () => {
    const g = sample();
    expect(freezingAt(g, 0, 1400) as number).toBeCloseTo(1500 + (3 / 6) * 1000, 6);
    expect(freezingAt(g, 0, 2700)).toBe("below");
  });

  it("colours the kite range differently from lighter and stronger wind", () => {
    const band: [number, number] = [15, 35];
    const [calm, kite, strong] = [5, 25, 50].map((v) => speedColor(v, band));
    expect(new Set([calm, kite, strong]).size).toBe(3);
    expect(speedColor(15, band)).toBe(speedColor(15.0, band));
  });
});

it("switches from orange to red 25 km/h above the band top, for tops of 35 and 70", () => {
  const red = (c: string) => Number(c.match(/\d+/g)![0]);
  for (const hi of [35, 70]) {
    const band: [number, number] = [15, hi];
    expect(overRed(hi)).toBe(hi + 25);
    const [top, justBelow, atRed] = [hi + 1, overRed(hi) - 0.01, overRed(hi)].map((v) => speedColor(v, band));
    expect(justBelow).not.toBe(atRed);
    // orange (r ~226-239, g > 80) before the switch, deep red (r <= 204, g < 50) at it
    expect(top).toMatch(/^rgb\(2[23]\d,/);
    expect(red(atRed)).toBeLessThanOrEqual(204);
  }
});

describe("cloud icons", () => {
  const cell = (hpa: number, lo: number, hi: number, cloud: number | null, speed = 10) =>
    ({ level: { hpa } as never, z: (lo + hi) / 2, lo, hi, speed, from: 270, temp: null, rh: null, cloud });

  it("draws nothing when clear or missing, more cloud as cover grows", () => {
    expect(cloudLook(0)).toBeNull();
    expect(cloudLook(null)).toBeNull();
    const [few, over] = [30, 100].map((c) => cloudLook(c)!);
    expect(over.size).toBeGreaterThan(few.size);
    expect(over.opacity).toBe(1);
    expect(few.opacity).toBeLessThan(0.7);
  });

  it("tells missing cloud data from clear sky", () => {
    const g = sample();
    expect(hasCloud(g)).toBe(true);
    const none = { ...g, levels: g.levels.map((l) => ({ ...l, cloud: l.cloud.map(() => null) })) };
    expect(hasCloud(none)).toBe(false);
    expect(cloudLayers([cell(850, 0, 100, null)], 1)[0].cover).toBeNull();
    expect(cloudLayers([cell(850, 0, 100, 0)], 1)[0].cover).toBe(0);
  });

  it("picks puffy, stretched or streaks by fixed wind steps", () => {
    expect([5, 14.9, 15, 29.9, 30, 59.9, 60, 90].map(cloudKind)).toEqual(["puffy", "puffy", "stretched", "stretched", "torn", "torn", "shredded", "shredded"]);
    expect(cloudKind(40)).not.toBe(cloudKind(90));
  });

  it("keeps a short cloudy spell and merges thin levels", () => {
    const sum = summarise([[cell(850, 0, 100, 0)], [cell(850, 0, 100, 100)], [cell(850, 0, 100, 0)]]);
    expect(sum[0].cloud).toBeGreaterThanOrEqual(30);
    expect(sum[0].cloud).toBeLessThan(60);
    const layers = cloudLayers([cell(900, 0, 100, 20), cell(850, 100, 200, 80), cell(800, 200, 600, 5)], 0.1, 18);
    expect(layers).toHaveLength(2);
    expect(layers[0].cover).toBe(80);
  });

  it("puts an icon at the height of its cloud, clearly inside its band", () => {
    // valley fog in the lower of two merged levels: the layer's centre is in the lower one
    const [layer] = cloudLayers([cell(925, 0, 100, 100), cell(900, 100, 200, 0)], 0.1, 18);
    expect(layer.z).toBeLessThan(60);
    // pixel y grows downward: band 100..120, icon half-height 6 sits 3 px in from either edge
    expect(iconY(101, 100, 120, 6)).toBe(109);
    expect(iconY(119, 100, 120, 6)).toBe(111);
    expect(iconY(150, 100, 200, 6)).toBe(150);
    expect(iconY(101, 100, 200, 6)).toBe(109);
  });

  it("keeps each pair's arrow and icon inside the hours they stand for, side by side", () => {
    const edgesFor = (n: number, w: number): [number, number][] => Array.from({ length: n }, (_, i) => [40 + w * i, 40 + w * (i + 1)]);
    // hourly (4.4 px), 3-hourly on a phone (14 px), ECMWF wide (50 and 120 px per column)
    for (const [n, w] of [[78, 4.4], [26, 14], [24, 50], [24, 120]] as const) {
      const edges = edgesFor(n, w), pairs = pairSlices(edges);
      expect(pairs.flatMap((p) => p.cols)).toEqual(edges.map((_, i) => i));
      for (const p of pairs) {
        const first = edges[p.cols[0]][0], last = edges[p.cols[p.cols.length - 1]][1];
        expect(p.iconX).toBeGreaterThanOrEqual(first);
        expect(p.iconX).toBeLessThanOrEqual(last);
        expect(p.cols).toContain(p.arrowCol);
        // the longest arrow (13 px each way) ends before the icon's slot starts
        expect(p.arrowX - 13).toBeGreaterThanOrEqual(first);
        expect(p.iconX - p.iconW / 2).toBeGreaterThan(p.arrowX + 13);
      }
      if (w >= 48) expect(pairs.every((p) => p.cols.length === 1)).toBe(true);
    }
  });

  it("thins crowded arrow levels instead of shortening any arrow", () => {
    // three vertical 13 px arrows 14 px apart cannot all fit: the middle one goes
    expect(thinArrows([{ y: 100, half: 13 }, { y: 114, half: 13 }, { y: 128, half: 13 }])).toEqual([0, 2]);
    // flat arrows fit side by side at any spacing
    expect(thinArrows([{ y: 100, half: 0 }, { y: 104, half: 0 }])).toEqual([0, 1]);
  });

  it("grows arrows on to 120 km/h without changing 0-60", () => {
    expect(arrowLen(60)).toBe(9);
    expect(arrowLen(30)).toBe(6);
    expect(arrowLen(90)).toBeGreaterThan(9);
    expect(arrowLen(120)).toBeGreaterThan(arrowLen(90));
    expect(arrowLen(200)).toBe(arrowLen(120));
    expect(arrowLen(120)).toBe(13);
  });
});
