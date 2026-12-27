"""End-to-end test of the pins API against a temporary database. Run: python3 test_server.py"""

import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

os.environ["PINS_DB"] = os.path.join(tempfile.mkdtemp(), "pins.db")
os.environ["PINS_WRITES_PER_HOUR"] = "12"
import server  # noqa: E402

server.DB = server.connect()
server.SALT = "test"
httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
threading.Thread(target=httpd.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{httpd.server_port}"


def call(method, path, body=None, ctype="application/json", ip="1.1.1.1", base=BASE):
    data = body if isinstance(body, bytes) else None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"Content-Type": ctype, "X-Client-IP": ip})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


assert call("GET", "/api/pins") == (200, [])
s, p = call("POST", "/api/pins", {"name": "  Test   ridge ", "lat": 51.1, "lng": -115.3})
assert s == 201 and p["name"] == "Test ridge", (s, p)
assert call("POST", "/api/pins", {"name": "Test ridge", "lat": 51.1, "lng": -115.3})[1]["id"] == p["id"]  # dedupe
assert call("POST", "/api/pins", {"name": "x", "lat": 40, "lng": -115})[0] == 400          # outside area
assert call("POST", "/api/pins", {"name": "", "lat": 51, "lng": -115})[0] == 400           # empty name
assert call("POST", "/api/pins", {"name": "a\x00b", "lat": 51, "lng": -115})[0] == 400     # control chars
assert call("POST", "/api/pins", {"name": "x" * 61, "lat": 51, "lng": -115})[0] == 400     # too long
assert call("POST", "/api/pins", {"name": "x", "lat": 51, "lng": -115}, ctype="text/plain")[0] == 400
assert call("POST", "/api/pins", {"name": "x", "lat": True, "lng": -115})[0] == 400
s, r = call("PATCH", f"/api/pins/{p['id']}", {"name": "Renamed"})
assert s == 200 and r["name"] == "Renamed"
assert call("DELETE", f"/api/pins/{p['id']}")[0] == 200
assert call("GET", "/api/pins") == (200, [])
assert call("PATCH", f"/api/pins/{p['id']}", {"name": "Gone"})[0] == 404
assert call("DELETE", "/api/pins/../etc")[0] == 404
# rate limit: 12 writes/hour per IP, rejected attempts count too
codes = [call("POST", "/api/pins", {"name": f"n{i}", "lat": 51, "lng": -115})[0] for i in range(4)]
assert 429 in codes, codes
assert call("POST", "/api/pins", {"name": "other ip", "lat": 51, "lng": -115}, ip="2.2.2.2")[0] == 201
# soft delete + log kept
db = server.DB
assert db.execute("SELECT deleted FROM pins WHERE id = ?", (p["id"],)).fetchone()[0] is not None
actions = [r[0] for r in db.execute("SELECT action FROM log ORDER BY rowid")]
assert actions[:3] == ["create", "rename", "delete"], actions
assert "1.1.1.1" not in json.dumps([tuple(r) for r in db.execute("SELECT * FROM log")])
# directions, description, approved (never settable or shown through the API)
s, q = call("POST", "/api/pins", {"name": "Lake", "lat": 51.2, "lng": -115.5, "acceptable": ["W", "N"], "preferred": ["E"],
                                  "description": "Open ice", "approved": 1}, ip="3.3.3.3")
assert s == 201 and q["acceptable"] == ["N", "W"] and q["preferred"] == ["E"] and "approved" not in q, (s, q)
assert db.execute("SELECT approved FROM pins WHERE id = ?", (q["id"],)).fetchone()[0] == 0
assert call("POST", "/api/pins", {"name": "B", "lat": 51, "lng": -115, "acceptable": ["X"]}, ip="3.3.3.3")[0] == 400
s, r = call("PATCH", f"/api/pins/{q['id']}", {"preferred": ["E", "NE"], "approved": 1}, ip="3.3.3.3")
assert s == 200 and r["preferred"] == ["NE", "E"] and r["name"] == "Lake", (s, r)
assert db.execute("SELECT approved FROM pins WHERE id = ?", (q["id"],)).fetchone()[0] == 0
assert call("PATCH", f"/api/pins/{q['id']}", {}, ip="3.3.3.3")[0] == 400
assert call("PATCH", f"/api/pins/{q['id']}", {"description": "x" * 501}, ip="3.3.3.3")[0] == 400
assert db.execute("SELECT action FROM log WHERE pin_id = ? ORDER BY rowid", (q["id"],)).fetchall()[-1][0] == "edit"

# never-set directions come back null, an explicit empty list stays empty
s, n = call("POST", "/api/pins", {"name": "Plain", "lat": 51.3, "lng": -115.6}, ip="3.3.3.3")
assert s == 201 and n["acceptable"] is None and n["preferred"] is None, n
s, n = call("PATCH", f"/api/pins/{n['id']}", {"acceptable": []}, ip="3.3.3.3")
assert n["acceptable"] == [] and n["preferred"] is None, n
s, n = call("PATCH", f"/api/pins/{n['id']}", {"acceptable": ["W"], "preferred": ["E"]}, ip="3.3.3.3")
s, n = call("PATCH", f"/api/pins/{n['id']}", {"acceptable": None, "preferred": None}, ip="3.3.3.3")
assert s == 200 and n["acceptable"] is None and n["preferred"] is None, (s, n)

# reference station: null until named, kept by other edits, cleared with null, in the audit log
assert n["station"] is None, n
s, w = call("POST", "/api/pins", {"name": "Ref", "lat": 51.4, "lng": -115.7, "station": "eccc-WXA"}, ip="4.4.4.4")
assert s == 201 and w["station"] == "eccc-WXA", (s, w)
s, w = call("PATCH", f"/api/pins/{w['id']}", {"station": "eccc-WZG"}, ip="4.4.4.4")
assert s == 200 and w["station"] == "eccc-WZG", (s, w)
before, after = db.execute("SELECT before, after FROM log WHERE pin_id = ? ORDER BY rowid DESC", (w["id"],)).fetchone()
assert (json.loads(before)["station"], json.loads(after)["station"]) == ("eccc-WXA", "eccc-WZG")
assert call("PATCH", f"/api/pins/{w['id']}", {"name": "Ref 2"}, ip="4.4.4.4")[1]["station"] == "eccc-WZG"
for bad in ("", "a b", "eccc-WZG\n", "../x", "x" * 41, 7, ["eccc-WZG"]):
    assert call("PATCH", f"/api/pins/{w['id']}", {"station": bad}, ip="5.5.5.5")[0] == 400, bad
assert call("POST", "/api/pins", {"name": "C", "lat": 51, "lng": -115, "station": "a b"}, ip="5.5.5.5")[0] == 400
assert call("PATCH", f"/api/pins/{w['id']}", {"station": None}, ip="4.4.4.4")[1]["station"] is None
assert {x["id"]: x["station"] for x in call("GET", "/api/pins")[1]}[w["id"]] is None

# text that can't be UTF-8 (a lone surrogate) and bad JSON get a 400, not a dropped connection
lone = "a\ud800b"
unsaveable = "contains characters that can't be saved."
for bad, what in (({"name": lone}, "Name"), ({"name": "x", "description": lone}, "Description")):
    got = call("POST", "/api/pins", {"lat": 51, "lng": -115, **bad}, ip="6.6.6.6")
    assert got == (400, {"error": f"{what} {unsaveable}"}), got
for bad, what in (({"name": lone}, "Name"), ({"description": lone}, "Description")):
    got = call("PATCH", f"/api/pins/{w['id']}", bad, ip="6.6.6.6")
    assert got == (400, {"error": f"{what} {unsaveable}"}), got
for bad in (b"{", b"[1]", b"\xff"):
    assert call("POST", "/api/pins", bad, ip="6.6.6.6")[0] == 400, bad
# 500 characters are fine, accented or outside the 16-bit range
for text in ("\u00e9" * 500, "\U0001F600" * 500):
    s, w = call("PATCH", f"/api/pins/{w['id']}", {"description": text}, ip="7.7.7.7")
    assert s == 200 and w["description"] == text, (s, w)

# a full list refuses another pin
full, server.MAX_PINS = server.MAX_PINS, len(call("GET", "/api/pins")[1])
assert call("POST", "/api/pins", {"name": "one more", "lat": 51, "lng": -115}, ip="8.8.8.8")[0] == 409
server.MAX_PINS = full

# deleting again is fine, and changes neither the time of deletion nor the log
assert call("DELETE", f"/api/pins/{w['id']}", ip="8.8.8.8")[0] == 200
db.execute("UPDATE pins SET deleted = 1 WHERE id = ?", (w["id"],))
assert call("DELETE", f"/api/pins/{w['id']}", ip="8.8.8.8")[0] == 200
assert db.execute("SELECT deleted FROM pins WHERE id = ?", (w["id"],)).fetchone()[0] == 1
assert db.execute("SELECT COUNT(*) FROM log WHERE pin_id = ? AND action = 'delete'", (w["id"],)).fetchone()[0] == 1

# a negative Content-Length is refused at once (urllib can't send one)
c = http.client.HTTPConnection("127.0.0.1", httpd.server_port, timeout=5)
c.putrequest("POST", "/api/pins")
c.putheader("Content-Type", "application/json")
c.putheader("Content-Length", "-1")
c.putheader("X-Client-IP", "9.9.9.9")
c.endheaders()
assert c.getresponse().status == 400
c.close()

# deeply nested JSON is refused with a 400. In a child process started through server.main(), with the small (1 MB)
# thread stack of the Alpine image set first, so this fails on Python 3.13 if main() stops asking for more.
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
child = subprocess.Popen(
    [sys.executable, "-c", "import threading; threading.stack_size(1 << 20); import server; server.main()"],
    cwd=os.path.dirname(os.path.abspath(__file__)),
    env={**os.environ, "PINS_DB": os.path.join(tempfile.mkdtemp(), "pins.db"), "PINS_PORT": str(port),
         "PINS_WRITES_PER_HOUR": "1000"})
url = f"http://127.0.0.1:{port}"
deep = (b"[" * server.MAX_BODY, b'{"":' * (server.MAX_BODY // 4),
        b'{"name":' + b"[" * (server.MAX_BODY - 8))
answers = []
try:
    for _ in range(100):
        try:
            call("GET", "/api/healthz", base=url)
            break
        except OSError:
            time.sleep(0.1)
    for body in deep:
        try:
            answers.append(call("POST", "/api/pins", body, base=url)[0])
        except OSError:
            raise AssertionError(f"no answer to nested JSON; server exit code {child.wait(5)}") from None
    assert answers == [400, 400, 400], answers
    # many request threads alive at once (each request lacks its last byte until all are connected), then how much
    # memory the server ever held (Linux only; the container is small)
    held = []
    for i in range(48):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
        c.putrequest("POST", "/api/pins")
        c.putheader("Content-Type", "application/json")
        c.putheader("Content-Length", str(len(deep[i % 3])))
        c.endheaders(deep[i % 3][:-1])
        held.append((c, deep[i % 3][-1:]))
    for c, last in held:
        c.send(last)
    for c, _ in held:
        answers.append(c.getresponse().status)
        c.close()
    assert answers == [400] * 51, answers
    assert call("GET", "/api/healthz", base=url) == (200, {"ok": True})
    if os.path.exists(f"/proc/{child.pid}/status"):
        with open(f"/proc/{child.pid}/status") as f:
            peak = next(int(line.split()[1]) // 1024 for line in f if line.startswith("VmHWM"))
        print(f"nested JSON: 400, server up, peak memory {peak} MB")
        assert peak < 100, peak  # it varies by some 20 MB between runs; the container stops at 128
finally:
    child.kill()
    child.wait()

# migration: an old-schema WAL database gets backed up (including rows only in the -wal), the new columns,
# existing pins approved; running again changes nothing
import sqlite3  # noqa: E402
old = os.path.join(tempfile.mkdtemp(), "old.db")
o = sqlite3.connect(old)
o.execute("PRAGMA journal_mode=WAL")
o.execute("PRAGMA wal_autocheckpoint=0")
o.executescript("""CREATE TABLE pins (id TEXT PRIMARY KEY, name TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, deleted INTEGER);
    INSERT INTO pins VALUES ('abc123', 'Old pin', 51, -115, 1, 1, NULL);""")
o.commit()
assert os.path.getsize(old + "-wal") > 0  # the row lives only in the -wal
server.DB_PATH = old
m = server.connect()
o.close()
bak = sqlite3.connect(old + ".pre-spots.bak")
assert bak.execute("SELECT name FROM pins").fetchall() == [("Old pin",)]
assert "approved" not in {r[1] for r in bak.execute("PRAGMA table_info(pins)")}
bak.close()
r = m.execute("SELECT approved, acceptable, preferred, description, station FROM pins").fetchone()
assert tuple(r) == (1, None, None, "", None), tuple(r)
m.execute("INSERT INTO pins (id, name, lat, lng, created, updated) VALUES ('def456', 'New', 51, -115, 2, 2)")
m.close()
m = server.connect()  # idempotent: the new pin stays unapproved
assert [tuple(x) for x in m.execute("SELECT id, approved FROM pins ORDER BY id")] == [("abc123", 1), ("def456", 0)]
print("pins API: all tests passed")
