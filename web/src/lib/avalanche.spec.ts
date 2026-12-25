import { describe, expect, it } from "vitest";
import { forDay, parseAvalanche, plainText } from "./avalanche";

const band = (value: string, display: string) => ({ rating: { value, display } });
const day = (date: string, alp: string) => ({ date: { value: date }, ratings: { alp: band("x", alp), tln: band("moderate", "2 - Moderate"), btl: band("low", "1 - Low") } });
const answer = {
  url: "https://avalanche.ca/forecasts/abc",
  owner: { display: "Parks Canada" },
  report: {
    timezone: "America/Edmonton", title: "Banff", forecaster: "Parks Canada",
    dateIssued: "2026-12-24T23:00:00.000Z", validUntil: "2026-12-25T23:00:00.000Z",
    highlights: "<p>Wind slabs&nbsp;likely.</p>",
    // late in the UTC day: still the local date
    dangerRatings: [day("2026-12-25T23:00:00Z", "3 - Considerable"), day("2026-12-26T23:00:00Z", "4 - High")],
  },
  notifications: [{ type: "spaw", content: "<a href=\"x\">SPAW In Effect</a>" }, { type: "info", content: "closures" }],
};
const at = (s: string) => Date.parse(s);

describe("avalanche forecast", () => {
  const f = parseAvalanche(answer)!;

  it("gives the rating for the local date, as published", () => {
    const got = forDay(f, at("2026-12-26T00:00:00-07:00"), at("2026-12-25T09:00:00-07:00"));
    expect(got).toMatchObject({ state: "rated", ratings: [{ band: "Alpine", text: "4 - High" }, { text: "2 - Moderate" }, { text: "1 - Low" }] });
    expect(f.warnings).toEqual(["SPAW In Effect"]);
  });

  it("says when a day is past what it covers, and when it has expired", () => {
    expect(forDay(f, at("2026-12-29T00:00:00-07:00"), at("2026-12-25T09:00:00-07:00"))).toEqual({ state: "ahead" });
    expect(forDay(f, at("2026-12-26T00:00:00-07:00"), at("2026-12-26T09:00:00-07:00"))).toEqual({ state: "expired" });
  });

  it("is none where the API has no forecast, and an error on an unreadable answer", () => {
    expect(parseAvalanche({ url: "", report: { dangerRatings: null, highlights: "", validUntil: null } })).toBeNull();
    expect(() => parseAvalanche({ error: "nope" })).toThrow();
  });

  it("turns HTML into text with no markup left", () => {
    expect(plainText('<p onclick="x()">A &amp; B</p><script>alert(1)</script><img src=x onerror=alert(1)><ul><li>one</li></ul><a href="javascript:x">two</a><b'))
      .toEqual(["A & B", "• one", "two"]);
    expect(parseAvalanche({ ...answer, url: "javascript:alert(1)" })!.url).toBe("https://avalanche.ca/map");
  });
});
