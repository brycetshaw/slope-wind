import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { fromFile, pinQuery, readKept, STORE_KEY, terrainVersion, writeKept, type PinFile } from "./pinterrain";
import type { Pin, TerrainMeta } from "./types";

const pin = (id: string, lng = -115.5, lat = 51.1): Pin => ({ id, name: id, lng, lat });
const t = { de: 0.6, dn: 0.8, slope: 33, elev: 2100 };
const mem = (init?: string) => {
  const m = new Map<string, string>(init ? [[STORE_KEY, init]] : []);
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m };
};
const meta = { grid: { xmin: 0 }, encoding: { elev_offset: 300 }, order: ["30"], levels: { 30: { nx: 5, ny: 5 } } } as unknown as TerrainMeta;

describe("kept pin terrain", () => {
  it("round-trips for one version, and only for pins still in the list", () => {
    const s = mem();
    writeKept("v1", new Map([["-115.5,51.1", t], ["-116,52", null], ["-117,53", t]]), [pin("a"), pin("b", -116, 52)], s);
    const got = readKept("v1", s);
    expect([...got.keys()].sort()).toEqual(["-115.5,51.1", "-116,52"]);
    expect(got.get("-116,52")).toBeNull(); // no DEM is remembered too
    expect(readKept("v2", s).size).toBe(0); // rebuilt terrain: look again
  });
  it("copes with corrupt, bad or blocked storage and a full one", () => {
    expect(readKept("v1", mem("{nope")).size).toBe(0);
    expect(readKept("v1", mem(JSON.stringify({ v: "v1", pins: { x: { slope: "steep" }, y: t } }))).size).toBe(1);
    expect(readKept("v1", null).size).toBe(0);
    const full = { setItem: () => { throw new Error("quota"); } };
    expect(() => writeKept("v1", new Map([["-115.5,51.1", t]]), [pin("a")], full)).not.toThrow();
  });
});

describe("pin file", () => {
  const file: PinFile = { version: "v1", pins: { a: { lng: -115.5, lat: 51.1, ...t }, n: null } };
  it("gives the terrain, null for no DEM, and unknown for a missing or moved pin", () => {
    expect(fromFile(file, pin("a"))).toEqual(t);
    expect(fromFile(file, pin("n"))).toBeNull();
    expect(fromFile(file, pin("z"))).toBeUndefined();
    expect(fromFile(file, pin("a", -115.4))).toBeUndefined();
    expect(fromFile(null, pin("a"))).toBeUndefined();
  });
});

describe("terrainVersion", () => {
  it("is the build time, else a hash that follows the terrain's description", () => {
    expect(terrainVersion({ ...meta, built: "2026-12-01T00:00:00Z" })).toBe("2026-12-01T00:00:00Z");
    expect(terrainVersion(meta)).toBe(terrainVersion({ ...meta }));
    expect(terrainVersion(meta)).not.toBe(terrainVersion({ ...meta, encoding: { elev_offset: 0, elev_step: 1 } }));
  });
});

describe("a pin's own tile", () => {
  it("is tried again after a failed read until the pin resolves, and one pin's failure leaves the others alone", async () => {
    const client = new QueryClient();
    let calls = 0;
    const flaky = async () => { if (++calls < 3) throw new Error("HTTP 503"); return t; };
    const run = (p: Pin, load: () => Promise<typeof t | null>) =>
      client.fetchQuery({ ...pinQuery("v1", meta, p, load as never), retryDelay: 0 });
    const [a, b] = await Promise.all([run(pin("a"), flaky), run(pin("b", -116, 52), async () => null)]);
    expect(a).toEqual(t);
    expect(b).toBeNull(); // no DEM is a result, not a failure
    expect(calls).toBe(3);
  });
});
