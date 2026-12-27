import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { refreshAll, refreshText } from "./refresh";

const NOW = Date.parse("2026-12-27T18:00:00Z");
const stops: (() => void)[] = [];
afterEach(() => { stops.splice(0).forEach((f) => f()); onlineManager.setOnline(true); });

/** The app with its manifest and stations loaded from a server whose files can change or fail. */
async function app() {
  const server: Record<string, string | null> = { manifest: "2026-12-27T17:30:00Z", stations: "2026-12-27T17:50:00Z" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const k of Object.keys(server)) {
    const o = new QueryObserver(client, {
      queryKey: [k],
      queryFn: async () => { if (!server[k]) throw new Error("HTTP 502"); return { updated: server[k] }; },
    });
    stops.push(o.subscribe(() => {}));
    await o.refetch();
  }
  return { client, server };
}

it("brings in a new forecast at once and says so", async () => {
  const { client, server } = await app();
  server.manifest = "2026-12-27T17:59:00Z";
  const r = await refreshAll(client);
  expect(client.getQueryData(["manifest"])).toEqual({ updated: server.manifest });
  expect(refreshText(r, NOW)).toBe("New data loaded. Last updated: forecast 1 min ago, stations 10 min ago.");
});

it("says how old the data is when there is nothing newer", async () => {
  const { client } = await app();
  expect(refreshText(await refreshAll(client), NOW)).toBe("Already up to date. Last updated: forecast 30 min ago, stations 10 min ago.");
});

it("never calls data up to date that it could not check, and keeps it", async () => {
  const { client, server } = await app();
  server.manifest = null;
  expect(refreshText(await refreshAll(client), NOW)).toBe("Couldn't check the forecast for new data. Last updated: forecast 30 min ago, stations 10 min ago.");
  onlineManager.setOnline(false);
  expect(refreshText(await refreshAll(client), NOW)).toMatch(/^Couldn't check the forecast or the stations for new data\./);
});
