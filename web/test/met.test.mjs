// Run: node test/met.test.mjs (also run by the Dockerfile build).
import { accumulate, freezingLevel, pointWeather, snowFraction, tempAt, totals } from "../src/met.js";

let failed = 0;
const ok = (name, cond, detail = "") => {
  if (!cond) failed++;
  console.log(cond ? "PASS" : "FAIL", name, detail);
};
// model ground 1398 m (+2 m = 1400) at +4 °C; 700 hPa at 3000 m, -8 °C
ok("linear between ground and 700 hPa", Math.abs(tempAt(2200, 1398, 4, 3000, -8) + 2) < 1e-9);
ok("freezing level between", Math.abs(freezingLevel(1398, 4, 3000, -8).z - 1933.33) < 0.1);
ok("below model ground: 6.5 °C/km", Math.abs(tempAt(900, 1398, 4, 3000, -8) - (4 + 0.0065 * 500)) < 1e-9);
ok("above 700 hPa: 6.5 °C/km", Math.abs(tempAt(3500, 1398, 4, 3000, -8) - (-8 - 0.0065 * 500)) < 1e-9);
const inv = freezingLevel(1398, -6, 3000, 2);
ok("inversion: warm air aloft", inv.inversion && Math.abs(inv.z - (3000 + 2 / 0.0065)) < 0.1);
ok("freezing at all levels", freezingLevel(1398, -5, 3000, -15).z < 1400);
ok("snow fraction", snowFraction(-2) === 1 && snowFraction(3) === 0 && snowFraction(0.5) === 0.5);
const H = 3600e3, t0 = Date.UTC(2026, 11, 7);
const met = { times: [0, 3, 6, 9].map((h) => t0 + h * H), hgt: 1398, t2: [-3, -3, -3, -3],
  t700: [-12, -12, -12, -12], z700: [3000, 3000, 3000, 3000], prate: [0, 1, 2, 0] };
const tot = totals(pointWeather(met, 2000), t0, 6);
ok("3-hourly totals (rates over the step ending at each time)", Math.abs(tot.snow - 9) < 1e-9 && tot.rain === 0);
const acc = accumulate(pointWeather(met, 2000), t0 + 4 * H);
ok("running total from a time mid-step", acc.times[0] === t0 + 4 * H && acc.total[0] === 0
  && Math.abs(acc.total[1] - 4) < 1e-9 && Math.abs(acc.snow.at(-1) - 4) < 1e-9 && acc.total.length === 3);
if (failed) process.exit(1);
