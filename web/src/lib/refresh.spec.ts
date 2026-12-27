import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { refreshAll, refreshText } from "./refresh";

const NOW = Date.parse("2026-12-27T18:00:00Z"), MIN = 60e3;
const stops: (() => void)[] = [];
afterEach(() => { stops.splice(0).forEach((f) => f()); onlineManager.setOnline(true); });

const manifest = (run: string, updated: string) => ({ updated, models: { hrdps: { label: "HRDPS", hours: { "2026122718": [run, 6] } } } });
const stations = (at: number, updated: string) => ({ updated, stations: [{ id: "a", times: [at - 60 * MIN, at] }] });
const AGES = "Newest model run 6 h ago (HRDPS), newest station reading 60 min ago.";

/** The app with its manifest and stations loaded, retrying as it does, from a server whose files can change or fail. */
async function app() {
  const server: Record<string, () => unknown> = {
    manifest: () => manifest("2026122712", "17:30"),
    stations: () => stations(NOW - 60 * MIN, "17:30"),
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 20, staleTime: Infinity } } });
  for (const k of Object.keys(server)) {
    const o = new QueryObserver(client, { queryKey: [k], queryFn: async () => server[k]() });
    stops.push(o.subscribe(() => {}));
    await o.refetch();
  }
  return { client, server, press: async (wait?: number) => refreshText(await refreshAll(client, wait), NOW) };
}
const down = () => { throw new Error("HTTP 502"); };

it("brings in a new run and new readings at once and says so", async () => {
  const { client, server, press } = await app();
  server.manifest = () => manifest("2026122718", "17:59");
  expect(await press()).toBe("Found a newer forecast. Newest model run just now (HRDPS), newest station reading 60 min ago.");
  expect(client.getQueryData(["manifest"])).toEqual(manifest("2026122718", "17:59"));
  server.stations = () => stations(NOW - 5 * MIN, "17:59");
  expect(await press()).toBe("Found newer station readings. Newest model run just now (HRDPS), newest station reading 5 min ago.");
});

it("does not call files that were only written again new", async () => {
  const { server, press } = await app();
  server.manifest = () => manifest("2026122712", "17:59");
  server.stations = () => stations(NOW - 60 * MIN, "17:59");
  expect(await press()).toBe(`Already up to date. ${AGES}`);
});

it("never calls data up to date that it could not check, and still tells what did arrive", async () => {
  const { server, press } = await app();
  server.manifest = down;
  expect(await press()).toBe(`Couldn't check for a newer forecast. ${AGES}`);
  server.stations = () => stations(NOW - 5 * MIN, "17:59");
  expect(await press()).toMatch(/^Found newer station readings\. Couldn't check for a newer forecast\./);
});

it("gives up at once when offline, when the signal drops midway, and on a server that never answers", async () => {
  const both = `Couldn't check for a newer forecast or newer station readings. ${AGES}`;
  const { server, press } = await app();
  onlineManager.setOnline(false);
  expect(await press()).toBe(both);
  onlineManager.setOnline(true);
  server.manifest = server.stations = () => { onlineManager.setOnline(false); return down(); };
  expect(await press()).toBe(both);
  onlineManager.setOnline(true);
  server.manifest = server.stations = () => new Promise(() => {});
  expect(await press(50)).toBe(both);
});

it("does not call an old reading or an older run new", async () => {
  const { client, server, press } = await app();
  // a station that had dropped out of the file comes back with the reading already on screen from another one
  server.stations = () => ({ updated: "17:59", stations: [...stations(NOW - 60 * MIN, "").stations, { id: "b", times: [NOW - 120 * MIN] }] });
  expect(await press()).toBe(`Already up to date. ${AGES}`);
  // an hour falls back to an earlier run
  server.manifest = () => manifest("2026122706", "17:59");
  expect(await press()).toMatch(/^Already up to date\./);
  // an hour appears that only an already shown run covers
  server.manifest = () => ({ updated: "18:00", models: { hrdps: { label: "HRDPS", hours: { "2026122718": ["2026122706", 12], "2026122719": ["2026122706", 13] } } } });
  expect(await press()).toMatch(/^Already up to date\./);
  expect(client.getQueryData(["manifest"])).toBeTruthy();
});

it("has nothing to call newer while the first load is still under way", async () => {
  const client = new QueryClient();
  const later = <T,>(v: T) => () => new Promise<T>((done) => setTimeout(() => done(v), 20));
  stops.push(new QueryObserver(client, { queryKey: ["manifest"], queryFn: later(manifest("2026122712", "17:30")) }).subscribe(() => {}));
  stops.push(new QueryObserver(client, { queryKey: ["stations"], queryFn: later(stations(NOW - 60 * MIN, "17:30")) }).subscribe(() => {}));
  expect(refreshText(await refreshAll(client), NOW)).toBe(`Already up to date. ${AGES}`);
});
