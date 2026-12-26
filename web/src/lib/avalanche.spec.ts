import { describe, expect, it, vi } from "vitest";
import { forDay, freshFor, issuerTime, pastValidDate, watchExpiry, nextRead, parseAvalanche, plainText, richText } from "./avalanche";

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

  it("redraws at valid-until and when the page comes back, until stopped", () => {
    vi.useFakeTimers({ now: at("2026-12-25T15:59:00-07:00") });
    const doc = new EventTarget(), win = new EventTarget(), again = vi.fn();
    const stop = watchExpiry(f.validUntil, again, doc, win);
    vi.advanceTimersByTime(60e3);
    expect(again).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(again).toHaveBeenCalledTimes(1);
    // a phone that slept: no timer ran, the page is shown again
    doc.dispatchEvent(new Event("visibilitychange"));
    win.dispatchEvent(new Event("pageshow"));
    expect(again).toHaveBeenCalledTimes(3);
    stop();
    win.dispatchEvent(new Event("pageshow"));
    expect(again).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("gives all three bands, saying which have no rating", () => {
    const gaps = { date: { value: "2026-12-25T23:00:00Z" }, ratings: { alp: band("high", "4 - High"), tln: band("x", "") } };
    const got = forDay(parseAvalanche({ ...answer, report: { ...answer.report, dangerRatings: [gaps] } })!, at("2026-12-25T00:00:00-07:00"), at("2026-12-25T09:00:00-07:00"));
    expect(got).toMatchObject({ ratings: [{ text: "4 - High" }, { band: "Treeline", text: "not given" }, { band: "Below treeline", text: "not given" }] });
  });

  it("takes nothing as current from a bulletin without a readable expiry, and reads it again", () => {
    for (const validUntil of [undefined, "soon"]) {
      const open = parseAvalanche({ ...answer, report: { ...answer.report, validUntil } })!;
      const now = at("2026-12-25T09:00:00-07:00");
      expect(forDay(open, at("2026-12-25T00:00:00-07:00"), now)).toEqual({ state: "unknown" });
      expect(nextRead(open, now, 0, 0, now)).toBe(3600e3);
    }
  });

  it("keeps the other notices, and names the bulletin's time zone", () => {
    expect(f.notices).toEqual([[["closures"]]]);
    // but for the one that never changes; with a word more it is news
    const standing = '<p>Area closures for avalanche control are in effect periodically from November to May. Click <a href="https://www.pc.gc.ca/x">here</a> for more information and maps.';
    const notices = (content: string) => parseAvalanche({ ...answer, notifications: [{ type: "info", content }] })!.notices;
    expect(notices(standing)).toEqual([]);
    expect(parseAvalanche({ report: { title: "Banff" }, notifications: [{ type: "info", content: standing }] })).toMatchObject({ region: "Banff", notices: [] });
    expect(notices(standing + " Mt Bourgeau is closed today.</p>")).toHaveLength(1);
    expect(issuerTime(at("2026-06-25T23:00:00Z"), "America/Vancouver")).toMatch(/4:00.*PDT/);
  });

  it("dates the text only on days after the date it is valid until, in its own zone", () => {
    // 23:30 on the 27th where the bulletin is from; already the 28th in Alberta
    const coast = parseAvalanche({ ...answer, report: { ...answer.report, timezone: "America/Vancouver", dateIssued: "2026-06-24T23:00:00Z", validUntil: "2026-06-28T06:30:00Z" } })!;
    expect([26, 27, 28].map((d) => pastValidDate(coast, at(`2026-06-${d}T00:00:00-06:00`)))).toEqual([false, false, true]);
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
