"""B5 step 1b: does correcting the first hours of a model's station forecast with the station's latest
reading beat the app's real station prediction? Gate (fixed in advance): at 1, 3 and 6 h the corrected forecast
beats the baseline by >= 0.3 km/h on windy hours with the 95 % interval below zero, no worse than 0.3 on all hours.

Input: the out-of-sample baseline from oof_baseline.py (<dir>/<model>.npz). The scoring is the shipped code
(ingest/slopewind/nowcast.py: iced readings left out, a(h) capped, rising-forecast damping fitted on training
weeks, whole-week folds). Windy hours = the app's definition (observed, fixed blend or plain 10 m >= 20 km/h;
calib.calibrate_model) and, beside it, "mine" (observed or baseline >= 20 km/h). One vote per station.
usage: python gate.py <oof dir> <app|mine> [age h = 1]"""
import sys
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ingest"))
from slopewind import nowcast as N  # noqa: E402

oof, defn = Path(sys.argv[1]), sys.argv[2]
if len(sys.argv) > 3:
    N.A_H = int(sys.argv[3])
MODELS = ["hrdps", "rdps", "gdps", "ecmwf"]
import sqlite3  # noqa: E402
co = {r[0]: (r[1], r[2]) for r in sqlite3.connect(str(oof / "v.sqlite")).execute("SELECT id, lat, lng FROM station")} if (oof / "v.sqlite").exists() else {}


def load(m):
    z = np.load(oof / f"{m}.npz", allow_pickle=True)
    ok = ~np.isnan(z["pred"])
    windy = (z["obs"] >= 20) | (z["raw"] >= 20) | (z["s10"] >= 20) if defn == "app" else (z["obs"] >= 20) | (z["pred"] >= 20)
    return z["station"][ok], z["t"][ok], z["obs"][ok], z["pred"][ok], z["fold"][ok], windy[ok]


if __name__ == "__main__":
    for m in MODELS:
        if not (oof / f"{m}.npz").exists():
            continue
        st, t, o, p, fold, windy = load(m)
        ids, sid, t, o2, windy = N.prepare(st, t, o, p, windy)
        blk = np.array([f"{int(np.floor(co[s][0]))}_{int(np.floor(co[s][1] / 1.5))}" if s in co else str(s) for s in ids])
        print(f"{m}: rows {len(o)}, iced readings left out {int(np.isnan(o2).sum() - np.isnan(o).sum())}", flush=True)
        rng = np.random.default_rng(0)
        for L in (1, 2, 3, 4, 5, 6):
            r = N.evaluate(L, sid, t, o2, p, fold, windy, blk, rng, detail=True)
            if r is None:
                continue
            ri = r["rise"]
            f = lambda k: " ".join(f"{ri[k][x]:.2f}" if x in ri[k] else "-" for x in ("base", "plain", "shipped"))  # noqa: E731
            print(f"{m:6s} L={L} stn={r['stations']:3d} a={r['a']:.2f} d={r['d']:.2f} u={r['u']:.2f} windy base {r['base']:.2f} pers {r['pers']:.2f} corr {r['corr']:.2f} "
                  f"d {r['windy']:+.2f} [{r['ci'][0]:+.2f},{r['ci'][1]:+.2f}] all {r['all']:+.2f} | median stn {r['median_station']:+.2f} worse {r['worse']}/{r['stations']} | "
                  f"rises (base/plain/shipped) down[{ri['down']['rows']}] {f('down')} up[{ri['up']['rows']}] {f('up')} all[{ri['all']['rows']}] {f('all')} | {'PASS' if r['passed'] else 'FAIL'}", flush=True)
