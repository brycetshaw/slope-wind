// Time and number formatting. Times are shown in the Rockies' time zone wherever the viewer is.

export const TZ = "America/Edmonton";
const HOUR = 3600e3;

const time = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const tick = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", day: "numeric" });
const hour = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", hourCycle: "h23" });
const clock = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
const date = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, month: "short", day: "numeric" });

/** "Mon, Dec 7, 1:00 p.m." */
export const fmtTime = (t: number): string => time.format(t);
/** "1:00 p.m." */
export const fmtClock = (t: number): string => clock.format(t);
/** "Dec 7" */
export const fmtDate = (t: number): string => date.format(t);
/** "Mon 7" */
export const fmtTick = (t: number): string => tick.format(t);
/** Local hour of day, 0–23. */
export const hourOf = (t: number): number => +hour.format(t);
/** Model run "2026120712" -> "07/12 12Z". */
export const fmtRun = (k: string): string => `${k.slice(6, 8)}/${k.slice(4, 6)} ${k.slice(8, 10)}Z`;
/** "+12", "-3", "0". */
export const signed = (v: number): string => `${v > 0 ? "+" : ""}${Math.round(v)}`;
/** How long before the selected time a report was: "now", "5 h earlier", "3 d earlier". */
export const fmtAgo = (ms: number): string => {
  const h = ms / HOUR;
  return h < 1.5 ? "now" : h < 48 ? `${Math.round(h)} h earlier` : `${Math.round(h / 24)} d earlier`;
};
/** The current hour, floored. */
export const thisHour = (now = Date.now()): number => Math.floor(now / HOUR) * HOUR;
