"""End-to-end test of the pins API against a temporary database. Run: python3 test_server.py"""

import json
import os
import tempfile
import threading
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


def call(method, path, body=None, ctype="application/json", ip="1.1.1.1"):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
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
print("pins API: all tests passed")
