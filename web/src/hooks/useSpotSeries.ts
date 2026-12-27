// Every model's series at many spots, as the point view would build them (lib/outlook), for the outlook, the spot
// list and the pin cards. Each block file is one query (blockQuery), shared between the spots and tabs that need it, a few read
// at a time and only while asked for (`on`); each spot is there as soon as its own files are.

import { useIsFetching, useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { file, forgetFile, toNorm } from "../lib/data";
import { blockQuery, limiter, reader, spotFiles, spotSeries, type Block, type RawSpot } from "../lib/outlook";
import type { Choice } from "../lib/pipeline";
import { fromFile, loadPinFile, pinQuery, terrainVersion } from "../lib/pinterrain";
import type { AxisFile, CalibFile, Tune } from "../lib/calib";
import { spotFits } from "../lib/point";
import type { Spot } from "../lib/spots";
import type { ChartSeries, Manifest, Station, Terrain } from "../lib/types";
import { wnTablesFor, type WnFile } from "../lib/windninja";
import { keys, useAxis, useCalib, useStations, useTune, useWindNinja } from "./queries";

const limit = limiter(6);
/** What a spot's fits come from: nothing is built before each has answered, so that no number changes under a reader. */
const SETUP: readonly (readonly string[])[] = [["calib"], ["axis"], ["windninja"], keys.stations];

export interface SpotLoad {
  /** Null: no terrain there (outside the area), so no series. */
  terrain: Terrain | null;
  series: ChartSeries[];
  /** Part of the forecast couldn't be read. */
  failed: boolean;
}

/** undefined: loading. */
export type SpotState = SpotLoad | "error" | undefined;

type TerrainOf = (id: string) => Terrain | null | undefined;

/** The 30 m terrain of a spot the map has none for: the same file or tile it would read (lib/pinterrain). */
async function terrainFor(client: QueryClient, manifest: Manifest, p: Spot): Promise<Terrain | null> {
  const meta = manifest.terrain;
  if (!meta) return null;
  const v = terrainVersion(meta);
  const file = await client.ensureQueryData({ queryKey: ["pinFile", v], queryFn: () => loadPinFile(v) }).catch(() => null);
  const t = fromFile(file, p);
  return t !== undefined ? t : client.ensureQueryData({ ...pinQuery(v, meta, p), retry: 2 });
}

/** What a spot's fits come from. */
export interface Setup { stations: Station[]; calib: CalibFile | null; tune: Tune; axes: AxisFile | null; wnFile: WnFile | null }

/**
 * The series of a spot from its files, corrected as the point view corrects that spot (lib/point spotFits): what the
 * list, the pinned times, the pin cards and the outlook read. Pure, so that the spec can hold it to the point view.
 */
export function builtSeries(manifest: Manifest, raw: RawSpot, p: Pick<Spot, "lat" | "lng" | "pin">, terrain: Terrain, choice: Choice,
  { stations, calib, tune, axes, wnFile }: Setup): ChartSeries[] {
  const pinId = p.pin?.id ?? null;
  const wn = wnTablesFor(wnFile, pinId, null, Object.keys(manifest.models));
  const fits = spotFits(manifest, { lat: p.lat, lng: p.lng, terrain, pinId, stationId: null }, p.pin, stations, calib, tune, axes, wn);
  return spotSeries(manifest, raw, terrain, choice, wn, fits);
}

/** A spot's data as last read, and under which manifest. */
interface Held { updated: string; at: string; sig: string; raw: RawSpot }

export function useSpotSeries(manifest: Manifest | null, spots: readonly Spot[], terrainOf: TerrainOf, choice: Choice, on: boolean,
  { cloud }: { cloud: boolean }) {
  const client = useQueryClient();
  const version = manifest?.terrain ? terrainVersion(manifest.terrain) : null;
  const found = useQueries({
    queries: spots.map((p) => ({
      queryKey: ["spotTerrain", version, p.id, p.lat, p.lng],
      queryFn: () => terrainFor(client, manifest!, p),
      enabled: on && !!manifest && terrainOf(p.id) === undefined,
      staleTime: Infinity,
      retry: 2,
    })),
  });

  // which files the spots not yet read in full need; a spot's data stays until a newer pass has replaced all of it
  const held = useRef(new Map<string, Held>());
  const wanted = useRef(new Map<string, Block[]>());
  const want = new Map<string, Block>();
  const noWind = new Set<string>();
  if (on && manifest) {
    const models = Object.keys(manifest.models).filter((k) => manifest.models[k]!.keys.length);
    const read = reader(client, manifest.updated);
    spots.forEach((p, i) => {
      const h = held.current.get(p.id), at = `${p.lat},${p.lng}`;
      if (h?.updated === manifest.updated && h.at === at && !h.raw.failed) return; // read in full
      if (terrainOf(p.id) === null || found[i]!.data === null) return;
      const [nx, ny] = toNorm(p.lng, p.lat);
      const f = spotFiles(manifest, models, nx, ny, cloud, read);
      wanted.current.set(p.id, f.want);
      for (const b of f.want) want.set(b.path, b);
      if (f.state === "none") noWind.add(p.id);
      if (f.state !== "ready") return;
      const sig = [manifest.updated, at, ...f.want.map((b) => client.getQueryState(["block", manifest.updated, b.path])?.dataUpdatedAt ?? 0)].join();
      if (h?.sig !== sig) held.current.set(p.id, { updated: manifest.updated, at, sig, raw: f.build() });
    });
  }
  // leaving a file out of this list, or the whole list when not `on`, drops it from the queue
  useQueries({
    // the files the point view reads, and shares (lib/data), which also sees to a new manifest when a length is wrong
    queries: [...want.values()].map((b) => blockQuery(manifest!.updated, b, () => file(manifest!.updated, b.path, b.length), limit, () => {})),
  });

  const calib = useCalib(), tune = useTune(), axes = useAxis(), stations = useStations(), wnFile = useWindNinja();
  useIsFetching({ predicate: (q) => SETUP.some((k) => k[0] === q.queryKey[0]) }); // look again when one answers or gives up
  const ready = SETUP.every((queryKey) => (client.getQueryState(queryKey)?.status ?? "pending") !== "pending");
  // series are only rebuilt when something they use changes
  const built = useRef(new Map<string, { deps: unknown[]; load: SpotLoad }>());
  const states = new Map<string, SpotState>();
  if (on && manifest) spots.forEach((p, i) => {
    const data = held.current.get(p.id), known = terrainOf(p.id);
    const terrain = known !== undefined ? known : found[i]!.data;
    if (terrain === null) { states.set(p.id, { terrain, series: [], failed: false }); return; }
    if (!data || terrain === undefined || !ready) { states.set(p.id, noWind.has(p.id) || found[i]!.isError ? "error" : undefined); return; }
    const failed = data.raw.failed || noWind.has(p.id);
    const deps = [data.raw, terrain, failed, manifest, choice, calib, tune, axes, stations, wnFile, p.pin];
    let hit = built.current.get(p.id);
    if (!hit || hit.deps.some((d, j) => d !== deps[j])) {
      const setup = { stations: stations?.stations ?? [], calib, tune, axes, wnFile };
      hit = { deps, load: { terrain, series: builtSeries(manifest, data.raw, p, terrain, choice, setup), failed } };
      built.current.set(p.id, hit);
    }
    states.set(p.id, hit.load);
  });

  /** Read again, now, what failed for this spot. */
  const updated = manifest?.updated;
  const retry = useCallback((id: string) => {
    for (const b of wanted.current.get(id) ?? []) {
      const queryKey = ["block", updated, b.path];
      if (client.getQueryState(queryKey)?.data !== undefined) continue;
      forgetFile(updated!, b.path);
      void client.refetchQueries({ queryKey, exact: true });
    }
    void client.refetchQueries({ queryKey: ["spotTerrain"], predicate: (q) => q.queryKey[2] === id && q.state.status === "error" });
    void client.invalidateQueries({ queryKey: keys.manifest }, { cancelRefetch: false });
  }, [client, updated]);
  return { states, retry };
}
