import { expect, it } from "vitest";
import { latestOnly } from "./latestOnly";

it("drops a slow open's answer once something else was opened or the view was closed", async () => {
  const opens = latestOnly();
  let shown: string | null = null;
  const open = async (name: string, answer: Promise<void>) => { const current = opens(); await answer; if (current()) shown = name; };
  let release!: () => void;
  const slow = open("map click", new Promise((r) => { release = r; }));
  await open("station", Promise.resolve());
  release(); await slow;
  expect(shown).toBe("station");

  const late = open("pin", new Promise((r) => { release = r; }));
  opens(); shown = null; // closed
  release(); await late;
  expect(shown).toBeNull();
});
