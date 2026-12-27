"""Shared pins API for the slope-wind map. Standard library only, SQLite storage.

Anyone who can open the map can add, rename and delete pins (the site has no login),
so the guardrails are:
  - deletes are soft (a `deleted` timestamp); nothing is ever removed from the database
  - every change is appended to `log` with the old and new values and a salted IP hash
  - writes are rate limited per client IP (on top of nginx's limit_req)
  - names are 1-60 printable characters, positions must be inside the map area,
    bodies are at most 8 KB of JSON, and there's a cap on live pins

Routes (nginx proxies /api/ here):
  GET    /api/pins           -> [{id, name, lat, lng, created, updated, acceptable, preferred, description, station}]
  POST   /api/pins           {name, lat, lng, acceptable?, preferred?, description?, station?}  -> pin
  PATCH  /api/pins/<id>      {name?, acceptable?, preferred?, description?, station?}           -> pin
`acceptable` and `preferred` are lists of the wind directions (from) that work, from N NE E SE S SW W NW.
`null` resets either to never set.
`station` is the id of the weather station that stands for the pin ("eccc-WZG"), picked by hand; null: none. `approved` (0/1) is admin-only and never in the API: existing pins were set to 1 by the migration, new
ones start at 0; flip it with SQL: UPDATE pins SET approved = 1 WHERE id = '...';
  DELETE /api/pins/<id>                        -> {ok: true}
  GET    /api/healthz

Restore a deleted pin: UPDATE pins SET deleted = NULL WHERE id = '...';
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from collections import defaultdict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DB_PATH = os.environ.get("PINS_DB", "/pins/pins.db")
PORT = int(os.environ.get("PINS_PORT", "8080"))
MAX_PINS = int(os.environ.get("PINS_MAX", "500"))
WRITES_PER_HOUR = int(os.environ.get("PINS_WRITES_PER_HOUR", "60"))
# west, south, east, north: where pins may go. Default BC + Alberta, the floor of the map's maxBounds
# (web/src/lib/map.ts PIN_AREA); PINS_BOUNDS="w,s,e,n" for another area.
BOUNDS = tuple(float(v) for v in os.environ.get("PINS_BOUNDS", "-140.5,47.5,-108.5,61.0").split(","))
MAX_BODY = 8192
DIRS = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")
MAX_DESC = 500
NAME_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,60}$")
ID_RE = re.compile(r"^[a-z0-9]{6,32}$")
STATION_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,39}")  # the ids in data/stations.json

log = logging.getLogger("pins")
lock = threading.Lock()


NEW_COLUMNS = (
    ("acceptable", "TEXT"),  # NULL: never set (the web app may borrow a nearby site's winds); '[]': set empty
    ("preferred", "TEXT"),
    ("description", "TEXT NOT NULL DEFAULT ''"),
    ("approved", "INTEGER NOT NULL DEFAULT 0"),
    ("station", "TEXT"),  # NULL: no reference station
)


def columns(db: sqlite3.Connection) -> set[str]:
    return {r[1] for r in db.execute("PRAGMA table_info(pins)")}


def backup_before_migrating(db: sqlite3.Connection) -> None:
    """Copy an existing pre-migration database aside once (<db>.pre-spots.bak) before the first migration."""
    cols = columns(db)
    bak = DB_PATH + ".pre-spots.bak"
    if cols and "approved" not in cols and not os.path.exists(bak):
        out = sqlite3.connect(bak)
        db.backup(out)
        out.close()
        log.info("backed up %s to %s", DB_PATH, bak)


def migrate(db: sqlite3.Connection) -> None:
    """Idempotent. Pins that already exist are Bryce's own: approved = 1. New ones default to 0."""
    have = columns(db)
    db.execute("BEGIN IMMEDIATE")
    try:
        for name, decl in NEW_COLUMNS:
            if name in have:
                continue
            db.execute(f"ALTER TABLE pins ADD COLUMN {name} {decl}")
            if name == "approved":
                db.execute("UPDATE pins SET approved = 1")
        db.execute("COMMIT")
    except Exception:
        db.execute("ROLLBACK")
        raise


def clean_dirs(v) -> list[str] | None:
    """A list of compass directions in N..NW order without repeats, or None if it isn't one."""
    if not isinstance(v, list) or not all(isinstance(d, str) for d in v):
        return None
    if any(d not in DIRS for d in v):
        return None
    return [d for d in DIRS if d in v]


def utf8(v: str) -> bool:
    """False for text that can be neither stored nor sent, such as a lone surrogate from a "\\ud800" escape."""
    try:
        v.encode()
    except UnicodeEncodeError:
        return False
    return True


def refused(what: str, v, rule: str) -> dict:
    """The answer for a name or description that was not accepted."""
    unsaveable = isinstance(v, str) and not utf8(v)
    return {"error": f"{what} contains characters that can't be saved." if unsaveable else rule}


def clean_desc(v) -> str | None:
    if not isinstance(v, str):
        return None
    v = " ".join(v.split())
    return v if len(v) <= MAX_DESC and utf8(v) and not re.search(r"[\x00-\x1f\x7f]", v) else None


def clean_station(v) -> str | None:
    """A station id, or None if it isn't shaped like one (whether the station exists isn't known here)."""
    return v if isinstance(v, str) and STATION_RE.fullmatch(v) else None


def connect() -> sqlite3.Connection:
    os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
    db = sqlite3.connect(DB_PATH, check_same_thread=False, isolation_level=None)
    db.row_factory = sqlite3.Row
    backup_before_migrating(db)
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS pins (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
            created INTEGER NOT NULL, updated INTEGER NOT NULL, deleted INTEGER);
        CREATE TABLE IF NOT EXISTS log (
            ts INTEGER NOT NULL, action TEXT NOT NULL, pin_id TEXT NOT NULL,
            before TEXT, after TEXT, client TEXT);
        CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    """)
    migrate(db)
    if not db.execute("SELECT 1 FROM settings WHERE k = 'salt'").fetchone():
        db.execute("INSERT INTO settings VALUES ('salt', ?)", (secrets.token_hex(16),))
    return db


DB = None
SALT = ""
hits: dict[str, deque] = defaultdict(deque)


def clean_name(v) -> str | None:
    if not isinstance(v, str):
        return None
    v = " ".join(v.split())
    return v if NAME_RE.match(v) and utf8(v) else None


def in_area(lat, lng) -> bool:
    ok = all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in (lat, lng))
    return ok and BOUNDS[1] <= lat <= BOUNDS[3] and BOUNDS[0] <= lng <= BOUNDS[2]


def row(r: sqlite3.Row) -> dict:
    return {"id": r["id"], "name": r["name"], "lat": r["lat"], "lng": r["lng"],
            "created": r["created"], "updated": r["updated"],
            "acceptable": None if r["acceptable"] is None else json.loads(r["acceptable"]),
            "preferred": None if r["preferred"] is None else json.loads(r["preferred"]),
            "description": r["description"], "station": r["station"]}


def audit(action: str, pin_id: str, before, after, client: str) -> None:
    DB.execute("INSERT INTO log VALUES (?, ?, ?, ?, ?, ?)",
               (int(time.time()), action, pin_id,
                json.dumps(before) if before else None, json.dumps(after) if after else None, client))


class Handler(BaseHTTPRequestHandler):
    server_version = "pins"
    sys_version = ""

    def log_message(self, fmt, *args):  # one line per request, no client IPs
        log.info("%s %s", self.command, self.path)

    def client(self) -> str:
        ip = self.headers.get("X-Client-IP") or self.client_address[0]
        return hashlib.sha256(f"{SALT}{ip}".encode()).hexdigest()[:16]

    def send(self, code: int, body) -> None:
        data = json.dumps(body, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            raise ValueError("Content-Type must be application/json")
        n = int(self.headers.get("Content-Length") or 0)
        if n < 0:
            raise ValueError("invalid Content-Length")
        if n > MAX_BODY:
            raise ValueError("request too large")
        data = json.loads(self.rfile.read(n) or b"{}")
        if not isinstance(data, dict):
            raise ValueError("expected a JSON object")
        return data

    def limited(self, who: str) -> bool:
        now = time.time()
        q = hits[who]
        while q and q[0] < now - 3600:
            q.popleft()
        if len(q) >= WRITES_PER_HOUR:
            return True
        q.append(now)
        return False

    def route(self):
        p = self.path.split("?")[0].rstrip("/")
        if p == "/api/pins":
            return None
        if p.startswith("/api/pins/") and ID_RE.match(p[10:]):
            return p[10:]
        raise LookupError

    def do_GET(self):
        p = self.path.split("?")[0].rstrip("/")
        if p == "/api/healthz":
            return self.send(200, {"ok": True})
        if p != "/api/pins":
            return self.send(404, {"error": "not found"})
        with lock:
            rows = DB.execute("SELECT * FROM pins WHERE deleted IS NULL ORDER BY created").fetchall()
        self.send(200, [row(r) for r in rows])

    def write(self, fn):
        try:
            pin_id = self.route()
        except LookupError:
            return self.send(404, {"error": "not found"})
        who = self.client()
        if self.limited(who):
            return self.send(429, {"error": "Too many changes from here; try again in a while."})
        try:
            data = self.body() if self.command != "DELETE" else {}
        except (ValueError, json.JSONDecodeError) as e:
            return self.send(400, {"error": str(e)})
        except RecursionError:
            return self.send(400, {"error": "JSON is nested too deeply"})
        with lock:
            return fn(pin_id, data, who)

    def do_POST(self):
        def create(pin_id, d, who):
            if pin_id is not None:
                return self.send(405, {"error": "method not allowed"})
            name = clean_name(d.get("name"))
            lat, lng = d.get("lat"), d.get("lng")
            if not name:
                return self.send(400, refused("Name", d.get("name"), "Name must be 1-60 characters."))
            if not in_area(lat, lng):
                return self.send(400, {"error": "That spot is outside the map area."})
            if DB.execute("SELECT COUNT(*) FROM pins WHERE deleted IS NULL").fetchone()[0] >= MAX_PINS:
                return self.send(409, {"error": f"The shared list is full ({MAX_PINS} pins)."})
            acc = clean_dirs(d["acceptable"]) if d.get("acceptable") is not None else None
            pref = clean_dirs(d["preferred"]) if d.get("preferred") is not None else None
            desc = clean_desc(d.get("description", ""))
            if (acc is None and d.get("acceptable") is not None) or (pref is None and d.get("preferred") is not None):
                return self.send(400, {"error": "Directions must be a list of N, NE, E, SE, S, SW, W, NW."})
            if desc is None:
                rule = f"Description must be at most {MAX_DESC} characters."
                return self.send(400, refused("Description", d.get("description"), rule))
            station = clean_station(d.get("station"))
            if station is None and d.get("station") is not None:
                return self.send(400, {"error": "That isn't a station id."})
            lat, lng = round(float(lat), 5), round(float(lng), 5)
            dup = DB.execute("SELECT * FROM pins WHERE deleted IS NULL AND name = ? AND abs(lat - ?) < 1e-4 "
                             "AND abs(lng - ?) < 1e-4", (name, lat, lng)).fetchone()
            if dup:
                return self.send(200, row(dup))
            now = int(time.time())
            new = {"id": secrets.token_hex(6), "name": name, "lat": lat, "lng": lng, "created": now, "updated": now,
                   "acceptable": acc, "preferred": pref, "description": desc, "station": station}
            DB.execute("INSERT INTO pins (id, name, lat, lng, created, updated, deleted, acceptable, preferred, description, approved, station) "
                       "VALUES (:id, :name, :lat, :lng, :created, :updated, NULL, :acc, :pref, :desc, 0, :station)",
                       {**new, "acc": None if acc is None else json.dumps(acc), "pref": None if pref is None else json.dumps(pref), "desc": desc})
            audit("create", new["id"], None, new, who)
            return self.send(201, new)
        self.write(create)

    def do_PATCH(self):
        def edit(pin_id, d, who):
            if pin_id is None:
                return self.send(405, {"error": "method not allowed"})
            old = DB.execute("SELECT * FROM pins WHERE id = ? AND deleted IS NULL", (pin_id,)).fetchone()
            if not old:
                return self.send(404, {"error": "That pin no longer exists."})
            sets: dict = {}
            if "name" in d:
                name = clean_name(d["name"])
                if not name:
                    return self.send(400, refused("Name", d.get("name"), "Name must be 1-60 characters."))
                sets["name"] = name
            for key in ("acceptable", "preferred"):
                if key in d and d[key] is None:
                    sets[key] = None  # back to "never set"
                elif key in d:
                    dirs = clean_dirs(d[key])
                    if dirs is None:
                        return self.send(400, {"error": "Directions must be a list of N, NE, E, SE, S, SW, W, NW."})
                    sets[key] = json.dumps(dirs)
            if "description" in d:
                desc = clean_desc(d["description"])
                if desc is None:
                    rule = f"Description must be at most {MAX_DESC} characters."
                    return self.send(400, refused("Description", d.get("description"), rule))
                sets["description"] = desc
            if "station" in d:
                station = clean_station(d["station"])
                if station is None and d["station"] is not None:
                    return self.send(400, {"error": "That isn't a station id."})
                sets["station"] = station  # null: no reference station
            if not sets:
                return self.send(400, {"error": "Nothing to change."})
            sets["updated"] = int(time.time())
            DB.execute(f"UPDATE pins SET {', '.join(f'{k} = :{k}' for k in sets)} WHERE id = :id", {**sets, "id": pin_id})
            new = DB.execute("SELECT * FROM pins WHERE id = ?", (pin_id,)).fetchone()
            audit("rename" if set(sets) == {"name", "updated"} else "edit", pin_id, row(old), row(new), who)
            return self.send(200, row(new))
        self.write(edit)

    def do_DELETE(self):
        def delete(pin_id, d, who):
            if pin_id is None:
                return self.send(405, {"error": "method not allowed"})
            old = DB.execute("SELECT * FROM pins WHERE id = ? AND deleted IS NULL", (pin_id,)).fetchone()
            if old:
                DB.execute("UPDATE pins SET deleted = ? WHERE id = ?", (int(time.time()), pin_id))
                audit("delete", pin_id, row(old), None, who)
            return self.send(200, {"ok": True})
        self.write(delete)


def main():
    global DB, SALT
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    DB = connect()
    SALT = DB.execute("SELECT v FROM settings WHERE k = 'salt'").fetchone()[0]
    n = DB.execute("SELECT COUNT(*) FROM pins WHERE deleted IS NULL").fetchone()[0]
    log.info("pins API on :%d, db %s, %d live pins", PORT, DB_PATH, n)
    threading.stack_size(4 << 20)  # for request threads: Alpine's default is too small for nested JSON
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
