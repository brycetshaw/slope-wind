import { describe, expect, it } from "vitest";
import { forDay, freshFor, nextRead, parseAvalanche, plainText, richText } from "./avalanche";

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
    expect(f.warnings).toEqual([{ text: "SPAW In Effect", url: "https://avalanche.ca/forecasts/abc" }]);
  });

  it("says when a day is past what it covers, and when it has expired", () => {
    expect(forDay(f, at("2026-12-29T00:00:00-07:00"), at("2026-12-25T09:00:00-07:00"))).toEqual({ state: "ahead" });
    expect(forDay(f, at("2026-12-26T00:00:00-07:00"), at("2026-12-26T09:00:00-07:00"))).toEqual({ state: "expired" });
  });

  it("does not call today too far ahead when the region has no current ratings", () => {
    const old = parseAvalanche({ ...answer, report: { ...answer.report, validUntil: "2027-03-01T23:00:00Z", dangerRatings: [day("2026-12-12T23:00:00Z", "No Rating")] } })!;
    expect(forDay(old, at("2026-12-25T00:00:00-07:00"), at("2026-12-25T09:00:00-07:00"))).toEqual({ state: "none-current" });
  });

  it("links a warning only over https to avalanche.ca or an issuer", () => {
    const link = (href: string) => parseAvalanche({ ...answer, notifications: [{ type: "spaw", content: `<a href="${href}">SPAW</a>` }] })!.warnings[0]!.url;
    expect(link("https://parks.canada.ca/spaw")).toBe("https://parks.canada.ca/spaw");
    for (const bad of ["http://avalanche.ca/spaw", "javascript:alert(1)", "https://avalanche.ca.evil.com/x"]) expect(link(bad)).toBe("https://avalanche.ca/forecasts/abc");
  });

  it("keeps https links in highlights and only the words of others", () => {
    expect(richText('<p>See <a class="x" href="https://avalanche.ca/a?b=1&amp;c=2">the <b>page</b></a>, <a href="javascript:x">not this</a>.</p>'))
      .toEqual([["See ", { text: "the page", url: "https://avalanche.ca/a?b=1&c=2" }, ", not this."]]);
  });

  it("is not kept past the time it is valid until", () => {
    expect(freshFor(f, at("2026-12-25T15:40:00-07:00"))).toBe(20 * 60e3);
    expect(freshFor(f, at("2026-12-25T09:00:00-07:00"))).toBe(3600e3);
  });

  it("counts from the read, and waits longer after each failure", () => {
    const read = at("2026-12-25T15:59:00-07:00");
    expect(nextRead(f, read, 0, 0, read + 20e3)).toBe(40e3);
    const failed = read + 60e3;
    expect([1, 2, 9].map((n) => nextRead(f, read, failed, n, failed))).toEqual([3 * 60e3, 6 * 60e3, 3600e3]);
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
