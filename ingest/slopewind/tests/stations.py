"""What each station feed becomes."""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone

from .. import stations as S
from ..sources import NotAvailable
from ..stations import eccc_stations, has_wind, partner_stations, sane, series, update

GROUP = "stations: "


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks for `slopewind selftest`: what each feed's precipitation becomes, and that a partner
    station with no wind never reaches the wind consumers (stations list, observation archive)."""
    import sqlite3
    import tempfile
    import types
    from contextlib import closing
    from pathlib import Path

    H = 3600000
    t0 = int(time.time()) // 3600 * 3600 * 1000 - 40 * H
    iso = lambda k: datetime.fromtimestamp((t0 + k * H) / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731

    # avcan: the hour's amount where given, else the total's change over the hour; a gap, a reset, a jump or no
    # total is missing; a station reporting every 15 minutes gets pcp on the hour only
    isom = lambda m: datetime.fromtimestamp(t0 / 1000 + m * 60, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    rows = [{"measurementDateTime": isom(m), **r} for m, r in
            ((0, {"totalPrecip": 10.0}), (60, {"totalPrecip": 10.5}), (120, {"totalPrecip": 10.5, "hourlyPrecip": 0.2}),
             (240, {"totalPrecip": 11.0}), (300, {"totalPrecip": 2.0}), (360, {"totalPrecip": 2.4}),
             (420, {"totalPrecip": 97.4, "snowWaterEquivalent": 129}),
             (480, {"totalPrecip": -99.9}), (540, {"totalPrecip": -99.9}), (600, {"totalPrecip": -7.0}),
             (660, {"totalPrecip": 12.0}), (720, {"totalPrecip": 12.0}), (780, {"totalPrecip": 11.8}))]
    ser = series(rows)
    quarter = [{"measurementDateTime": isom(m), "hourlyPrecip": v} for m, v in
               ((0, 0.4), (15, 0.4), (30, 0.4), (45, 0.4), (60, 0.0), (75, 0.0), (90, 0.0), (105, 0.0), (120, -0.3),
                (135, -0.3), (180, 50.0), (195, 50.0), (240, -99.9))]
    qs = series(quarter)["pcp"]
    qt = series([{"measurementDateTime": isom(m), "totalPrecip": v} for m, v in
                 ((0, 10.0), (15, 10.2), (30, 10.4), (45, 10.5), (60, 10.6), (75, 10.9), (120, 10.6))])["pcp"]
    # feed values that cannot be: a negative or "no reading" code
    bad = sane({"pcp": [-99.9, -0.3, 0.0, 400.0, 2.4], "swe": [-9999, 130.0, None, 9e9, 5.0], "spd": [3.0]})
    # MSC: the all-weather gauge; a station with only the rainfall reading is marked rain-only
    feats = lambda **p: {"type": "Feature", "geometry": {"coordinates": [-115.5, 51.2, 1500]},  # noqa: E731
                         "properties": {"stn_nam-value": "TEST", "date_tm-value": iso(0), **p}}
    def eccc(props):
        got = []
        for i, p in enumerate(props):
            f = feats(**{"tc_id-value": f"T{i}", **p})
            got.append(f)
        fake = types.SimpleNamespace(requests=0, get=lambda url, **k: json.dumps({"features": got}).encode())
        return {s["id"]: s for s in eccc_stations(fake, datetime.now(timezone.utc))}
    ec = eccc([{"pcpn_amt_pst1hr": 0.6, "rnfl_amt_pst1hr": 0}, {"rnfl_amt_pst1hr": 0.3}, {"air_temp": -5},
                {"pcpn_amt_pst1hr": 0.0, "pcpn_amt_pst1hr-qa": -10}])
    # partners: rainfall only; one with no wind is kept but is not a wind station
    def partners(props):
        got = [feats(**{"stn_id-value": f"P{i}", "_is-minutely_obs-value": False, "date_tm-value": iso(0), **p})
               for i, p in enumerate(props)]
        fake = types.SimpleNamespace(requests=0, get=lambda url, **k: json.dumps({"features": got if "PC-NRMB" in url else []}).encode())
        return {s["id"]: s for s in partner_stations(fake, datetime.now(timezone.utc))}
    pt = partners([{"avg_wnd_spd_pst10mts": 12.0, "rnfl_amt_pst1hr": 0.0, "rnfl_amt_pst1hr-qa": -10},
                   {"air_temp": -3.0, "rnfl_amt_pst1hr": 1.2, "rnfl_amt_pst1hr-qa": 100}, {"foo": 1},
                   {"avg_wnd_spd_pst10mts": 9.0, "rnfl_amt_pst1hr": 0.0, "rnfl_amt_pst1hr-qa": 100}])

    # update(): the no-wind partner goes to no_wind only; the archive and `stations` hold wind stations alone
    from .. import verify as V
    mk = lambda sid, lat, spd, src, **x: {"id": sid, "name": sid, "lat": lat, "lng": -115.0, "elev": 1500,  # noqa: E731
                                          "network": "n", "src": src, "times": [t0 + k * H for k in range(3)],
                                          "spd": [spd] * 3, "gust": [None] * 3, "dir": [None] * 3, "temp": [-4.0] * 3,
                                          "hs": [None] * 3, "pcp": [0.3, None, 0.0], "swe": [None] * 3, **x}
    saved = (V.DB, S.OUT, S.STATE, S.avcan_stations, S.eccc_stations, S.partner_stations, S.windsmobi_stations)
    tmp = Path(tempfile.mkdtemp())
    g = vars(S)
    res, ids, arch, n2, nw2, st2 = {}, {}, set(), {}, [], []
    try:
        V.DB, g["OUT"], g["STATE"] = tmp / "v.sqlite", tmp / "stations.json", tmp / "state.json"
        g["avcan_stations"] = lambda http, start, end: ([mk("a1", 51.0, 10.0, "avcan")], 0)
        g["eccc_stations"] = lambda http, start: []
        g["partner_stations"] = lambda http, start: [mk("pc-w", 51.1, 8.0, "geomet", rain_only=True),
                                                     mk("pc-n", 51.5, None, "geomet", rain_only=True)]
        g["windsmobi_stations"] = lambda http, days: ([mk("wm-w", 51.5, 14.0, "windsmobi")], 0)   # same site as pc-n
        update(http=types.SimpleNamespace(requests=0), force=True)
        res = json.loads(S.OUT.read_text())
        ids = {"stations": [s["id"] for s in res["stations"]], "no_wind": [s["id"] for s in res["no_wind"]]}
        with closing(sqlite3.connect(V.DB)) as c:
            arch = {r[0] for r in c.execute("SELECT DISTINCT station FROM obs")} | {r[0] for r in c.execute("SELECT id FROM station")}
        def down(http, start):
            raise NotAvailable("down")
        g["partner_stations"] = down   # the partner feed fails next pass: both lists keep what they had
        update(http=types.SimpleNamespace(requests=0), force=True)
        n2 = json.loads(S.OUT.read_text())
        st2, nw2 = [s["id"] for s in n2["stations"]], [s["id"] for s in n2["no_wind"]]
    finally:
        V.DB, g["OUT"], g["STATE"], g["avcan_stations"], g["eccc_stations"], g["partner_stations"], g["windsmobi_stations"] = saved
    return [
        ("avcan precipitation: hourly amount, else the total's change; a gap, a reset, a jump, a sentinel or no total is missing; "
         "a total of -7 then 12 is not a 19; small negatives are kept; SWE is a level",
         ser["pcp"] == [None, 0.5, 0.2, None, None, 0.4, None, None, None, None, None, 0.0, -0.2]
         and ser["swe"][6] == 129 and len({len(v) for v in ser.values()}) == 1),
        ("a station reporting every 15 minutes: pcp on the hour only, so the day's sum is not counted four times; "
         "-0.3 noise kept, 50 mm in an hour and -99.9 are missing",
         qs == [0.4, None, None, None, 0.0, None, None, None, -0.3, None, None, None, None]
         and qt == [None, None, None, None, 0.6, None, 0.0]),
        ("impossible precipitation and SWE (negative, 'no reading' codes, absurd) are missing; wind is untouched",
         bad == {"pcp": [None, -0.3, 0.0, None, 2.4], "swe": [None, 130.0, None, None, 5.0], "spd": [3.0]}),
        ("MSC: the all-weather gauge is pcp; rainfall alone is pcp and marks the station rain-only; no gauge, or a suppressed one (qa -10), is null, not 0",
         ec["eccc-T0"]["pcp"] == [0.6] and "rain_only" not in ec["eccc-T0"] and ec["eccc-T1"]["pcp"] == [0.3]
         and ec["eccc-T1"].get("rain_only") and ec["eccc-T2"]["pcp"] == [None] and "rain_only" not in ec["eccc-T2"]
         and ec["eccc-T3"]["pcp"] == [None]),
        ("partners: rainfall is pcp on a rain-only station; a zero flagged suppressed (qa -10) is null, not a dry hour; "
         "a station with no wind but a reading is kept; nothing at all is not",
         pt["pc-P3"]["pcp"] == [0.0] and pt["pc-P3"].get("rain_only") and "pc-P1" in pt and not has_wind(pt["pc-P1"])
         and pt["pc-P1"]["pcp"] == [1.2] and "pc-P2" not in pt
         and pt["pc-P0"]["pcp"] == [None] and not pt["pc-P0"].get("rain_only")),
        ("a partner station with no wind is listed in no_wind only: not in stations, the archive or the stations count",
         ids == {"stations": ["a1", "pc-w", "wm-w"], "no_wind": ["pc-n"]} and arch == {"a1", "pc-w", "wm-w"}),
        ("a no-wind partner at the site of a paragliding station does not displace it",
         "wm-w" in ids.get("stations", [])),
        ("when the partner feed fails, stations and no_wind both keep their last entries, arrays still match times",
         st2 == ["a1", "pc-w", "wm-w"] and nw2 == ["pc-n"]
         and all(len(s[k]) == len(s["times"]) for s in n2.get("stations", []) for k in ("spd", "pcp", "swe"))),
        ("published units name pcp and swe", {"pcp", "swe"} <= set(res.get("units", {}))),
    ]
