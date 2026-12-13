"""B5 step 1a: the app's real station prediction, out of sample, for the nowcast test.

For each model and each of 4 outer folds (whole epoch weeks dealt like calib.py does), run the app's own
calibrate_model() on the other three folds only (QC as in calib._load; open stations from those folds),
then predict the held-out rows with what the app would have used at each station: its own fit (scale,
power law or arrow) where the station is "ready", else the global fit, else the plain 10 m / fixed blend.
Also predicts our own forecast runs (table fc) at every lead, each with the fit that left out its week.

Not in the replica: WindNinja tables (not available off the server; ~10 % of ready stations use one on
cube), pin_turn / valley_turn (never touch speed), terrain exposure (off by default).

usage: python oof_baseline.py <verify.sqlite> <out dir> [model ...]
"""
import os, sys, time, sqlite3, shutil
from pathlib import Path

db, out = Path(sys.argv[1]), Path(sys.argv[2])
models = sys.argv[3:] or ["hrdps", "rdps", "gdps", "ecmwf"]
out.mkdir(parents=True, exist_ok=True)
data = out / "data"
(data / "state").mkdir(parents=True, exist_ok=True)
if not (data / "state" / "verify.sqlite").exists():
    shutil.copy(db, data / "state" / "verify.sqlite")
os.environ["SW_DATA"] = str(data)
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ingest"))
import numpy as np
from slopewind import calib, verify

calib.pin_turn = lambda *a, **k: None       # not needed for speed, and slow
calib.valley_turn = lambda *a, **k: None
WEEK, NF = calib.WEEK, 4
WK0 = 1792972800 // WEEK                    # archive start (26 Oct 2026)
fold_of = lambda t: ((np.asarray(t) // WEEK) - WK0) % NF  # noqa: E731


def predict(d, o):
    """What the app shows at a station, for the rows of Data d, given calibrate_model's output o."""
    g = o["global"]
    n = len(d.t)
    allm = ~np.isnan(d.elev)
    ones = np.ones(n, bool)
    if g.get("ready"):
        base = np.full(n, np.nan)
        base[allm] = calib.global_pred(d, allm, g)
    elif g.get("score", {}).get("fallback") == "blend":
        base = d.at(calib.smooth(np.nan_to_num(d.elev, nan=0.0), calib.DEFAULT["lo"], calib.DEFAULT["hi"], 1.0), ones)
    else:
        base = d.S[0].copy()
    # the app's own windy-hour test also looks at the fixed blend and the plain 10 m wind (calib.calibrate_model)
    raw = d.at(calib.smooth(np.nan_to_num(d.elev, nan=0.0), calib.DEFAULT['lo'], calib.DEFAULT['hi'], 1.0), ones)
    pred, kind = base.copy(), np.zeros(n, np.int8)   # kind: 0 global/default, 1 scale, 2 pow, 3 arrow
    for sid in np.unique(d.station):
        st = o["stations"].get(str(sid))
        if not st or not st.get("ready"):
            continue
        m = d.station == sid
        sp = st.get("speed")
        if sp == "pow":
            pred[m] = calib.pow_pred(d, m, {"w": st["w"], "a": st["scale"], "b": st["b"]}); kind[m] = 2
        elif sp == "arrow" and st.get("z"):
            z = np.array(st["z"]).reshape(5, 2); z = z[:, 0] + 1j * z[:, 1]
            V = calib.station_vec(d, m, st["w"])
            pred[m] = np.abs(calib.arrow_apply(z, V)) * 3.6; kind[m] = 3
        else:
            pred[m] = calib.station_pred(d, m, {"w": st["w"], "scale": st["scale"], "wn": False}); kind[m] = 1
    return pred, kind, raw, d.S[0].copy()


with calib.closing(verify.connect()) as c:
    meta = {sid: (name, elev, lat, lng, net) for sid, name, lat, lng, elev, net in
            c.execute("SELECT id, name, lat, lng, elev, network FROM station")}
    rows_all, _, _ = calib._load(60)
    own = {}
    for m in models:
        own[m] = [r for r in c.execute("SELECT run, lead, station, u10, v10, u7, v7 FROM fc WHERE model=? "
                                       "AND u10 IS NOT NULL AND u7 IS NOT NULL AND lead <= 48", (m,))]
elev = {k: v[1] for k, v in meta.items() if v[1] is not None}
coords = {k: (v[2], v[3]) for k, v in meta.items() if v[2] is not None}
print("rows", len(rows_all), flush=True)
open_all = None
for m in models:
    t0 = time.time()
    rs = [r for r in rows_all if r[0] == m]
    t = np.array([r[2] for r in rs])
    f = fold_of(t)
    pred = np.full(len(rs), np.nan); kind = np.zeros(len(rs), np.int8); raw = np.full(len(rs), np.nan); s10 = raw.copy()
    ow = own[m]
    orun = np.array([r[0] for r in ow]); olead = np.array([r[1] for r in ow]); ost = np.array([r[2] for r in ow], object)
    ot = orun + olead * 3600
    opred = np.full(len(ow), np.nan); okind = np.zeros(len(ow), np.int8)
    orows = [(m, r[2], r[0] + r[1] * 3600, r[1], r[3], r[4], r[5], r[6], None, None, None, None) for r in ow]
    for k in range(NF):
        tr = [r for r, ff in zip(rs, f) if ff != k]
        te = np.flatnonzero(f == k)
        dtr = calib.Data(tr, elev, {}, m, {}, {}, coords)
        o = calib.calibrate_model(dtr, None, None, calib.open_stations(tr))
        del dtr
        if len(te):
            dte = calib.Data([rs[i] for i in te], elev, {}, m, {}, {}, coords)
            pred[te], kind[te], raw[te], s10[te] = predict(dte, o)
            del dte
        oi = np.flatnonzero(fold_of(ot) == k)
        if len(oi):
            do = calib.Data([orows[i] for i in oi], elev, {}, m, {}, {}, coords)
            opred[oi], okind[oi], _, _ = predict(do, o)
            del do
        print(m, "fold", k, "global ready", o["global"].get("ready"), "stations ready",
              sum(s["ready"] for s in o["stations"].values()), round(time.time() - t0), "s", flush=True)
    st = np.array([r[1] for r in rs], object)
    np.savez_compressed(out / f"{m}.npz", station=st, t=t, lead=np.array([r[3] for r in rs]),
                        obs=np.array([np.nan if r[9] is None else r[9] for r in rs], float), pred=pred, kind=kind, fold=f, raw=raw, s10=s10,
                        o_station=ost, o_run=orun, o_lead=olead, o_t=ot, o_pred=opred, o_kind=okind)
    print(m, "done", round(time.time() - t0), "s", flush=True)
