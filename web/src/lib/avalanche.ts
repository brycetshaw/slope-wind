// The avalanche forecast for a place, from Avalanche Canada's public API, read for showing and nothing else. It is
// safety information: ratings, highlights and times are passed through as published (one standing notice is left out: STANDING). Nothing here rates, summarises
// or softens them, and none of it reaches the kiting verdict.

import { TZ } from "./format";

/**
 * What the daily view shows of it: "full" (what is on) their ratings, dates, issuer, any special public warning, and
 * their message and highlights; "ratings" all but the last two; "link" a link to their map and no request at all.
 * Their terms allow no reproduction without written consent: turning this back to "link" is the way out.
 */
export type AvalancheShow = "link" | "ratings" | "full";
export const AVALANCHE_SHOW = "full" as AvalancheShow;

export const avalancheUrl = (lat: number, lng: number): string =>
  `https://api.avalanche.ca/forecasts/en/products/point?lat=${lat.toFixed(4)}&long=${lng.toFixed(4)}`;
/** Their forecast map. A forecast's own page has a new address with each issue, so without asking only this one holds. */
export const AVALANCHE_SITE = "https://avalanche.ca/map";

/** Alpine first, as avalanche.ca lists them. */
export const BANDS = [["alp", "Alpine"], ["tln", "Treeline"], ["btl", "Below treeline"]] as const;

export interface Rating {
  band: string;
  /** Their machine value ("considerable"), for the colour only; "none" when they give no rating. */
  value: string;
  /** Their words ("3 - Considerable"), or "not given". */
  text: string;
}

export type Para = (string | { text: string; url: string })[];

export interface Forecast {
  region: string;
  issuer: string;
  url: string;
  /** ms; null when not given. */
  issued: number | null;
  validUntil: number | null;
  timezone: string;
  /** Paragraphs of plain text and safe links. */
  highlights: Para[];
  /** Any special public avalanche warning: its words and where it leads. */
  warnings: { text: string; url: string }[];
  /** Their other notices (closures and the like), their words and links, but for STANDING ones. */
  notices: Para[][];
  /** Their own message, the same way. */
  message: Para[];
  /** One per calendar date of the forecast's own time zone (YYYY-MM-DD). */
  days: { date: string; ratings: Rating[] }[];
}

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", deg: "°", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…" };

/** HTML to plain-text paragraphs: no tag, attribute or script survives. The result is only ever rendered as text. */
export function plainText(html: unknown): string[] {
  if (typeof html !== "string") return [];
  return html
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .replace(/<(script|style)\b[\s\S]*?(<\/\1\s*>|$)/gi, "")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<\/(p|li|ul|ol|div|h\d)\s*>|<br\s*\/?>/gi, "\n")
    .replace(/<[a-z/!?][^>]*>?/gi, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1);
      return n <= 0x10ffff ? String.fromCodePoint(n) : m;
    })
    .split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** The address if it is plain https, with no name or password in it; else null. */
function httpsUrl(href: string | undefined): URL | null {
  try {
    const u = new URL((href ?? "").replace(/&amp;/gi, "&"));
    return u.protocol === "https:" && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

/** plainText, keeping each https link as its words and address. Any other link stays as words only. */
export function richText(html: unknown): Para[] {
  if (typeof html !== "string") return [];
  const urls: string[] = [];
  // links are marked with control characters, which the text itself may not bring
  const marked = html.replace(/[\x01-\x03]/g, "").replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_, attrs: string, inner: string) => {
    const u = httpsUrl(attrs.match(/(?:^|\s)href\s*=\s*["']([^"']*)["']/i)?.[1]);
    return u ? `\x01${urls.push(u.href) - 1}\x02${inner}\x03` : inner;
  });
  return plainText(marked).map((line) => line.split(/\x01(\d+)\x02([^\x01-\x03]*)\x03/).reduce<Para>((out, part, i, all) => {
    const clean = part.replace(/\x01\d*\x02?|[\x02\x03]/g, "");
    if (i % 3 === 0) { if (clean) out.push(clean); }
    else if (i % 3 === 2) { const url = urls[+all[i - 1]!]; if (clean) out.push(url ? { text: clean, url } : clean); }
    return out;
  }, []));
}

/** Hosts a warning's link may lead to: Avalanche Canada and the agencies that issue its forecasts. */
const ISSUERS = ["avalanche.ca", "parks.canada.ca", "pc.gc.ca", "alberta.ca", "avalanchequebec.ca"];

/** The first link in their HTML, if it is https to one of those; else null. */
function issuerLink(html: unknown): string | null {
  const href = typeof html === "string" ? html.match(/<a\b[^>]*?\shref\s*=\s*["']([^"']*)["']/i)?.[1] : undefined;
  const u = httpsUrl(href);
  return u && ISSUERS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`)) ? u.href : null;
}

const dateIn = (t: number, tz: string): string => {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
  } catch {
    return dateIn(t, TZ); // a zone name we don't know
  }
};
const time = (s: unknown): number | null => {
  const t = typeof s === "string" ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : null;
};
const str = (s: unknown): string => (typeof s === "string" ? s : "");

/** Standing notices left out: sent with every Banff, Yoho and Kootenay forecast all winter, whatever is closed. Its
 * words are matched whole, so the notice with any word added or changed is shown. */
const STANDING = ["Area closures for avalanche control are in effect periodically from November to May. Click here for more information and maps."];

/** The API's answer; null when there is no forecast for the place. Throws on an answer we can't read. */
export function parseAvalanche(json: unknown): Forecast | null {
  const d = json as any;
  const r = d?.report;
  if (!r || typeof r !== "object") throw new Error("unreadable avalanche forecast");
  const timezone = str(r.timezone) || TZ;
  const days = (Array.isArray(r.dangerRatings) ? r.dangerRatings : []).flatMap((x: any) => {
    const t = time(x?.date?.value);
    if (t == null) return [];
    // all three bands, always: one left out would read as nothing to say about it
    const ratings = BANDS.map(([k, band]) => {
      const v = x.ratings?.[k]?.rating;
      return v && str(v.display) ? { band, value: str(v.value), text: str(v.display) } : { band, value: "none", text: "not given" };
    });
    return [{ date: dateIn(t, timezone), ratings }];
  });
  const highlights = richText(r.highlights);
  const message = richText(r.message);
  const url = str(d.url).startsWith("https://avalanche.ca/") ? str(d.url) : AVALANCHE_SITE;
  const warnings = (Array.isArray(d.notifications) ? d.notifications : []).filter((n: any) => n?.type === "spaw")
    .map((n: any) => ({ text: plainText(n.content).join(" ") || "Special public avalanche warning", url: issuerLink(n.content) ?? url }));
  const notices = (Array.isArray(d.notifications) ? d.notifications : []).filter((n: any) => n?.type === "info")
    .map((n: any) => richText(n.content)).filter((n: Para[]) => n.length);
  if (!days.length && !highlights.length && !message.length && !warnings.length && !notices.length) return null;
  return {
    region: str(r.title), issuer: str(r.forecaster) || str(d.owner?.display),
    url,
    issued: time(r.dateIssued), validUntil: time(r.validUntil), timezone, highlights, message, warnings, days,
    // left out only here: a bulletin with nothing else is still a bulletin
    notices: notices.filter((n: Para[]) => !STANDING.includes(n.flat().map((x) => (typeof x === "string" ? x : x.text)).join(""))),
  };
}

/** How long an answer read at `at` may be kept: an hour, and never past the time it is valid until. */
export function freshFor(f: Forecast | null | undefined, at: number): number {
  const left = f?.validUntil == null ? Infinity : f.validUntil - at;
  return left > 0 ? Math.min(3600e3, left) : 5 * 60e3; // already expired when read: ask again soon
}

/**
 * How long from `now` until it is read again (ms): counted from when it was read, so never past its valid-until time.
 * After failed reads, at least a few minutes, doubling up to an hour.
 */
export function nextRead(f: Forecast, readAt: number, failedAt: number, failures: number, now: number): number {
  if (failedAt > readAt && failures > 0) return Math.max(1000, failedAt + Math.min(3600e3, 3 * 60e3 * 2 ** (failures - 1)) - now);
  return Math.max(1000, readAt + freshFor(f, readAt) - now);
}

export async function fetchAvalanche(lat: number, lng: number): Promise<Forecast | null> {
  const r = await fetch(avalancheUrl(lat, lng), { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`avalanche.ca ${r.status}`);
  return parseAvalanche(await r.json());
}

export type ForDay =
  | { state: "expired" }
  | { state: "unknown" } // no time it is valid until: nothing in it can be taken as current
  | { state: "rated"; ratings: Rating[] }
  | { state: "ahead" } // later than the forecast reaches
  | { state: "unrated" } // nothing for this date
  | { state: "none-current" }; // no rating for today or later, though the forecast still stands

/** What the forecast says for the local day starting at `day` (ms). An expired one says nothing about any day. */
export function forDay(f: Forecast, day: number, now: number): ForDay {
  if (f.validUntil == null) return { state: "unknown" };
  if (now > f.validUntil) return { state: "expired" };
  const date = dateIn(day + 12 * 3600e3, TZ);
  const hit = f.days.find((d) => d.date === date);
  if (hit) return { state: "rated", ratings: hit.ratings };
  const last = f.days[f.days.length - 1]?.date;
  if (!last || last < dateIn(now, TZ)) return { state: "none-current" };
  return date > last ? { state: "ahead" } : { state: "unrated" };
}

/** Whether the local day starting at `day` is after the date, in the bulletin's zone, that it is valid until. */
export function pastValidDate(f: Forecast, day: number): boolean {
  return f.validUntil != null && dateIn(day + 12 * 3600e3, TZ) > dateIn(f.validUntil, f.timezone);
}

/** A time as the bulletin's own zone has it, with the zone named: "Thu, Dec 24 at 4:00 p.m. MST". */
export function issuerTime(t: number, tz: string): string {
  const opts: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" };
  try {
    return new Intl.DateTimeFormat("en-CA", { ...opts, timeZone: tz }).format(t);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { ...opts, timeZone: TZ }).format(t); // a zone name we don't know
  }
}

/**
 * Call `again` whenever what was shown may have gone out of date without anything else redrawing it: at validUntil,
 * and when the page comes back (a waking phone runs no timers while it slept). Returns what stops it.
 */
export function watchExpiry(validUntil: number | null, again: () => void, doc: EventTarget, win: EventTarget): () => void {
  const timer = validUntil != null && validUntil >= Date.now() ? setTimeout(again, Math.min(validUntil + 1 - Date.now(), 2 ** 31 - 1)) : undefined;
  doc.addEventListener("visibilitychange", again);
  win.addEventListener("pageshow", again);
  win.addEventListener("focus", again);
  return () => {
    clearTimeout(timer);
    doc.removeEventListener("visibilitychange", again);
    win.removeEventListener("pageshow", again);
    win.removeEventListener("focus", again);
  };
}
