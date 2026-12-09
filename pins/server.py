"""Shared pins API for the slope-wind map. Standard library only, SQLite storage.

Anyone who can open the map can add, rename and delete pins (the site has no login),
so the guardrails are:
  - deletes are soft (a `deleted` timestamp); nothing is ever removed from the database
  - every change is appended to `log` with the old and new values and a salted IP hash
  - writes are rate limited per client IP (on top of nginx's limit_req)
  - names are 1-60 printable characters, positions must be inside the map area,
    bodies are at most 1 KB of JSON, and there's a cap on live pins

Routes (nginx proxies /api/ here):
  GET    /api/pins           -> [{id, name, lat, lng, created, updated}]
  POST   /api/pins           {name, lat, lng}  -> pin
  PATCH  /api/pins/<id>      {name}            -> pin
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
MAX_BODY = 1024
NAME_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,60}$")
ID_RE = re.compile(r"^[a-z0-9]{6,32}$")

log = logging.getLogger("pins")
lock = threading.Lock()


def connect() -> sqlite3.Connection:
    os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
    db = sqlite3.connect(DB_PATH, check_same_thread=False, isolation_level=None)
    db.row_factory = sqlite3.Row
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
    return v if NAME_RE.match(v) else None


def in_area(lat, lng) -> bool:
    ok = all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in (lat, lng))
    return ok and BOUNDS[1] <= lat <= BOUNDS[3] and BOUNDS[0] <= lng <= BOUNDS[2]


def row(r: sqlite3.Row) -> dict:
    return {"id": r["id"], "name": r["name"], "lat": r["lat"], "lng": r["lng"],
            "created": r["created"], "updated": r["updated"]}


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
        with lock:
            return fn(pin_id, data, who)

    def do_POST(self):
        def create(pin_id, d, who):
            if pin_id is not None:
                return self.send(405, {"error": "method not allowed"})
            name = clean_name(d.get("name"))
            lat, lng = d.get("lat"), d.get("lng")
            if not name:
                return self.send(400, {"error": "Name must be 1-60 characters."})
            if not in_area(lat, lng):
                return self.send(400, {"error": "That spot is outside the map area."})
            if DB.execute("SELECT COUNT(*) FROM pins WHERE deleted IS NULL").fetchone()[0] >= MAX_PINS:
                return self.send(409, {"error": f"The shared list is full ({MAX_PINS} pins)."})
            lat, lng = round(float(lat), 5), round(float(lng), 5)
            dup = DB.execute("SELECT * FROM pins WHERE deleted IS NULL AND name = ? AND abs(lat - ?) < 1e-4 "
                             "AND abs(lng - ?) < 1e-4", (name, lat, lng)).fetchone()
            if dup:
                return self.send(200, row(dup))
            now = int(time.time())
            new = {"id": secrets.token_hex(6), "name": name, "lat": lat, "lng": lng, "created": now, "updated": now}
            DB.execute("INSERT INTO pins VALUES (:id, :name, :lat, :lng, :created, :updated, NULL)", new)
            audit("create", new["id"], None, new, who)
            return self.send(201, new)
        self.write(create)

    def do_PATCH(self):
        def rename(pin_id, d, who):
            if pin_id is None:
                return self.send(405, {"error": "method not allowed"})
            name = clean_name(d.get("name"))
            if not name:
                return self.send(400, {"error": "Name must be 1-60 characters."})
            old = DB.execute("SELECT * FROM pins WHERE id = ? AND deleted IS NULL", (pin_id,)).fetchone()
            if not old:
                return self.send(404, {"error": "That pin no longer exists."})
            DB.execute("UPDATE pins SET name = ?, updated = ? WHERE id = ?", (name, int(time.time()), pin_id))
            new = DB.execute("SELECT * FROM pins WHERE id = ?", (pin_id,)).fetchone()
            audit("rename", pin_id, row(old), row(new), who)
            return self.send(200, row(new))
        self.write(rename)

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
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
