"""Against a real Redis 7+ (8.x with the JSON and time-series modules for every test): the key browser, edits, the CLI,
command docs, the overview, and the HTTP API end to end.

Skipped unless REDIS_UI_TEST_URL is set. It must name an EMPTY database: the tests write to it and FLUSHDB it at the
end. For example the lab's staging Redis, database 15:

    REDIS_UI_TEST_URL='redis://:PASSWORD@192.168.102.4:31379/15' pytest -q tests/test_redis.py
"""
import os
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pytest
import redis
from fastapi.testclient import TestClient

from app import cli, info, keys, main, rconn, sample

URL = os.getenv("REDIS_UI_TEST_URL")
pytestmark = pytest.mark.skipif(not URL, reason="REDIS_UI_TEST_URL not set")


def conn_from_url(url: str) -> dict:
    u = urlsplit(url)
    return {"id": "test", "name": "test", "host": u.hostname, "port": u.port or 6379,
            "db": int(u.path.lstrip("/") or 0), "username": unquote(u.username) if u.username else None,
            "password": unquote(u.password) if u.password else None, "tls": u.scheme == "rediss", "readonly": False}


@pytest.fixture(scope="module")
def conn():
    return conn_from_url(URL)


@pytest.fixture(scope="module")
def r(conn):
    pools = rconn.Pools()
    client = pools.client(conn, conn["db"])
    assert client.execute_command("DBSIZE") == 0, "REDIS_UI_TEST_URL must point at an empty database"
    yield client
    client.execute_command("FLUSHDB")
    pools.close()


@pytest.fixture()
def clean(r):
    yield
    r.execute_command("FLUSHDB")


def test_sample_scan_and_detail_every_type(r, clean):
    written = sample.write(r)
    assert written["json"] and written["timeseries"]
    found = keys.scan(r)
    assert found["cursor"] == "0" and len(found["keys"]) == written["keys"]
    kinds = {k["kind"] for k in found["keys"]}
    assert kinds == {"string", "hash", "list", "set", "zset", "stream", "json", "timeseries"}
    for k in found["keys"]:
        d = keys.detail(r, rconn.dec(k["key"]))
        assert d["kind"] == k["kind"]
    geo = keys.detail(r, b"demo:drivers:geo")
    assert geo["geo"] and abs(geo["items"][0]["geo"][1] - 21.0) < 0.1                # latitude around Hà Nội
    assert "geo" not in keys.detail(r, b"demo:drivers:rating")
    ts = keys.detail(r, b"demo:ts:ride_requests")
    assert ts["length"] == 48 and ts["info"]["labels"]
    assert keys.detail(r, b"demo:poi:1")["json_type"] == "object"
    assert keys.scan(r, match="demo:driver:*", type_="hash")["keys"].__len__() == 12
    assert sample.write(r)["keys"] == written["keys"]                                 # again: same keys, replaced


def test_paging(r, clean):
    r.execute_command("RPUSH", "l", *[str(i) for i in range(250)])
    page = keys.items(r, b"l", "list")
    assert len(page["items"]) == keys.PAGE and page["cursor"] == "100"
    last = keys.items(r, b"l", "list", cursor="200")
    assert [x["index"] for x in last["items"]][:2] == [200, 201] and last["cursor"] == ""
    r.execute_command("HSET", "h", *[x for i in range(300) for x in (f"f{i}", str(i))])   # hashtable, HSCAN pages
    seen, cursor = set(), "0"
    while True:
        page = keys.items(r, b"h", "hash", cursor=cursor)
        seen |= {x["field"] for x in page["items"]}
        if not page["cursor"]:
            break
        cursor = page["cursor"]
    assert len(seen) == 300
    assert {x["field"] for x in keys.items(r, b"h", "hash", match="f29*")["items"]} == {"f29", *{f"f29{i}" for i in range(10)}}
    for i in range(130):
        r.execute_command("XADD", "s", f"{i + 1}-0", "n", str(i))
    first = keys.items(r, b"s", "stream")
    assert first["items"][0]["id"] == "130-0" and first["cursor"] == "31-0"
    rest = keys.items(r, b"s", "stream", cursor=first["cursor"])
    assert rest["items"][0]["id"] == "30-0" and len(rest["items"]) == 30 and rest["cursor"] == ""
    r.execute_command("ZADD", "z", *[x for i in range(150) for x in (i, f"m{i}")])
    rev = keys.items(r, b"z", "zset", rev=True)
    assert rev["items"][0] == {"rank": 0, "member": "m149", "score": "149"}


def test_edits(r, clean):
    r.execute_command("HSET", "h", "a", "1", "b", "2")
    keys.edit(r, b"h", "hash", "hset", {"field": b"c", "value": b"3", "old": b"a"})          # rename + set
    assert r.execute_command("HGETALL", "h") == [b"b", b"2", b"c", b"3"]
    with pytest.raises(keys.Conflict):
        keys.edit(r, b"h", "hash", "hset", {"field": b"b", "value": b"x", "old": b"c"})
    with pytest.raises(keys.Conflict):
        keys.edit(r, b"h", "list", "lpush", {"values": [b"x"]})                             # wrong type
    r.execute_command("RPUSH", "l", "x", "y", "x")
    with pytest.raises(keys.Conflict):
        keys.edit(r, b"l", "list", "lset", {"index": 1, "value": b"Y", "expect": b"not y"})
    keys.edit(r, b"l", "list", "lset", {"index": 1, "value": b"Y", "expect": b"y"})
    keys.edit(r, b"l", "list", "ldel", {"index": 2, "expect": b"x"})                         # removes the right "x"
    assert r.execute_command("LRANGE", "l", 0, -1) == [b"x", b"Y"]
    r.execute_command("SADD", "s", "a")
    keys.edit(r, b"s", "set", "sreplace", {"old": b"a", "member": b"b"})
    assert r.execute_command("SMEMBERS", "s") == [b"b"]
    keys.edit(r, b"s", "set", "srem", {"member": b"b"})
    assert r.execute_command("EXISTS", "s") == 0
    r.execute_command("ZADD", "z", 1, "a")
    keys.edit(r, b"z", "zset", "zadd", {"member": b"b", "score": "2.5", "old": b"a"})
    assert r.execute_command("ZRANGE", "z", 0, -1, "WITHSCORES") == [b"b", b"2.5"]
    with pytest.raises(keys.Invalid):
        keys.edit(r, b"z", "zset", "zadd", {"member": b"b", "score": "nan"})
    r.execute_command("XADD", "x", "*", "a", "1")
    new_id = keys.edit(r, b"x", "stream", "xadd", {"fields": [(b"b", b"2")]})["id"]
    keys.edit(r, b"x", "stream", "xdel", {"id": new_id})
    assert r.execute_command("XLEN", "x") == 1
    r.execute_command("SET", "str", "old", "EX", 100)
    keys.set_value(r, b"str", "string", b"new")
    assert r.execute_command("GET", "str") == b"new" and r.execute_command("TTL", "str") > 0     # KEEPTTL
    r.execute_command("JSON.SET", "j", "$", '{"a":1}')
    with pytest.raises(keys.Invalid):
        keys.set_value(r, b"j", "json", b"{bad")
    keys.set_value(r, b"j", "json", b'{"a":2}')
    assert r.execute_command("JSON.GET", "j") == b'{"a":2}'
    r.execute_command("TS.CREATE", "t")
    keys.edit(r, b"t", "timeseries", "tsadd", {"ts": "1000", "value": "4.5"})
    assert keys.items(r, b"t", "timeseries")["items"] == [{"ts": 1000, "value": "4.5"}]
    with pytest.raises(keys.Missing):
        keys.edit(r, b"gone", "hash", "hset", {"field": b"f", "value": b"v", "old": b"x"})


def test_scan_big_database(r, clean):
    """A filter on a big database: each SCAN call looks at ~SCAN_COUNT keys, the time budget sets how far one request
    goes, and an exact name is found at once wherever SCAN is."""
    pipe = r.pipeline(transaction=False)
    for i in range(20_000):
        pipe.execute_command("SET", f"order:{i}", "x")
    pipe.execute_command("SET", "driver:17", "x")
    pipe.execute()
    first = keys.scan(r, match="nothing:*", want=10, budget=0)                # one call only
    assert first["calls"] == 1 and first["scanned"] == keys.SCAN_COUNT and first["cursor"] != "0"
    assert "exact" not in first
    full = keys.scan(r, match="driver:*", want=10)                            # well within the budget
    assert full["cursor"] == "0" and full["calls"] >= 15
    assert [k["key"] for k in full["keys"]] == ["driver:17"]
    found = keys.scan(r, match="*driver:17*", want=10, budget=0, exact=b"driver:17")
    assert found["exact"] == {"key": "driver:17", "type": "string", "kind": "string", "ttl": -1}
    assert keys.scan(r, match="*driver:18*", budget=0, exact=b"driver:18")["exact"] is None


def test_create_rename_ttl_delete(r, clean):
    for kind, args in [("string", {"value": b"v"}), ("hash", {"fields": [(b"f", b"v")]}), ("list", {"values": [b"a", b"b"]}),
                       ("set", {"values": [b"a"]}), ("zset", {"members": [(b"a", "1")]}), ("stream", {"fields": [(b"f", b"v")]}),
                       ("json", {"value": b'{"x": [1, 2]}'}), ("timeseries", {})]:
        keys.create(r, f"new:{kind}".encode(), kind, 60 if kind == "hash" else None, args)
        assert rconn.kind_of(rconn.text(r.execute_command("TYPE", f"new:{kind}"))) == kind
    assert 0 < r.execute_command("TTL", "new:hash") <= 60
    with pytest.raises(keys.Conflict) as taken:
        keys.create(r, b"new:string", "string", None, {"value": b"again"})
    assert taken.value.extra == {"exists": {"type": "string", "kind": "string", "ttl": None}}
    with pytest.raises(keys.Conflict) as taken:
        keys.create(r, b"new:hash", "list", None, {"values": [b"a"]})
    assert taken.value.extra["exists"]["kind"] == "hash" and 0 < taken.value.extra["exists"]["ttl"] <= 60_000
    with pytest.raises(keys.Invalid):
        keys.create(r, b"new:empty", "hash", None, {"fields": []})
    assert r.execute_command("EXISTS", "new:empty") == 0
    with pytest.raises(keys.Conflict):
        keys.rename(r, b"new:list", b"new:set", overwrite=False)
    keys.rename(r, b"new:list", b"new:set", overwrite=True)
    assert rconn.text(r.execute_command("TYPE", "new:set")) == "list"
    keys.set_ttl(r, b"new:set", 30)
    assert r.execute_command("TTL", "new:set") > 0
    keys.set_ttl(r, b"new:set", None)
    assert r.execute_command("TTL", "new:set") == -1
    assert keys.delete(r, [b"new:set", b"new:zset", b"nope"]) == 2


def test_long_string(r, clean):
    """A value over MAX_STRING: the page gets whole characters of the start (not a cut UTF-8 sequence that would
    read as binary), copy and download get every byte in RAW_CHUNK pieces."""
    text = "Đường Nguyễn Trãi, Thanh Xuân, Hà Nội; " * 80_000                    # 4 MB, multi-byte characters
    value = next(v for v in (("x" * n + text).encode() for n in range(4))       # MAX_STRING splits a character
                 if v[:keys.MAX_STRING].decode("utf-8", "ignore").encode() != v[:keys.MAX_STRING])
    assert len(value) > 3 * keys.RAW_CHUNK
    r.execute_command("SET", "long:vi", value)
    d = keys.detail(r, b"long:vi")
    assert d["truncated"] and d["length"] == len(value) and isinstance(d["value"], str)
    assert value.startswith(d["value"].encode()) and keys.MAX_STRING - 3 <= len(d["value"].encode()) <= keys.MAX_STRING
    length, chunks = keys.string_chunks(r, b"long:vi")
    parts = list(chunks)
    assert length == len(value) and b"".join(parts) == value and max(map(len, parts)) == keys.RAW_CHUNK
    r.execute_command("SET", "empty", "")
    assert keys.string_chunks(r, b"empty")[0] == 0 and list(keys.string_chunks(r, b"empty")[1]) == []
    r.execute_command("RPUSH", "a:list", "x")
    with pytest.raises(keys.Invalid):
        keys.string_chunks(r, b"a:list")
    with pytest.raises(keys.Missing):
        keys.string_chunks(r, b"nope")


def test_binary_keys_and_values(r, clean):
    r.execute_command("SET", b"bin:\xff", b"\x00\x80ok")
    found = keys.scan(r, match="bin:*")["keys"]
    assert found[0]["key"] == {"b64": "YmluOv8=", "text": "bin:\\xff"}
    d = keys.detail(r, rconn.dec(found[0]["key"]))
    assert d["value"]["text"] == "\x00\\x80ok" and rconn.dec(d["value"]) == b"\x00\x80ok"


def test_cli_session(conn, r, clean):
    db = conn["db"]
    lines = ["PING", "SET a 1", "GET a", "MULTI", "INCR a", "EXEC", "SELECT 0", "SELECT %d" % db, "nosuch", "MULTI", "INCR a"]
    with rconn.session(conn, db, cli=True) as s:
        out = cli.run(conn, s, db, cli.parse_lines(lines))
    replies = [x["reply"] for x in out["results"]]
    assert replies[0] == {"t": "status", "v": "PONG"} and replies[1] == {"t": "status", "v": "OK"}
    assert replies[2] == {"t": "str", "v": "1"}
    assert replies[5] == {"t": "arr", "v": [{"t": "int", "v": 2}]}
    assert replies[8]["t"] == "error"
    assert out["results"][-1]["command"] == "DISCARD"                    # the open MULTI was discarded
    assert out["db"] == db
    assert r.execute_command("GET", "a") == b"2"
    with rconn.session(conn, db, cli=True) as s:
        assert cli.run(conn, s, db, cli.parse_lines(["SELECT 3"]))["db"] == 3
        flags = cli.FlagCache()
        server = (conn["host"], conn["port"], None)
        assert cli.write_reason(flags.flags(server, s, [b"SET", b"a", b"1"]), [b"SET"]) == "lệnh ghi dữ liệu"
        assert cli.write_reason(flags.flags(server, s, [b"HGETALL", b"a"]), [b"HGETALL"]) is None
        assert cli.write_reason(flags.flags(server, s, [b"CONFIG", b"GET", b"*"]), [b"CONFIG", b"GET"]) is None
        docs = {d["name"]: d for d in cli.command_docs(s)}
    assert docs["SET"]["syntax"].startswith("SET key value [NX | XX")
    assert docs["CONFIG GET"]["syntax"].startswith("CONFIG GET parameter")
    assert "JSON.SET" in docs


def test_overview_metrics_probe(r):
    o = info.overview(r)
    assert o["info"]["server"]["redis_version"] and isinstance(o["modules"], list)
    assert isinstance(o["clients"], list) and any(c["name"] == rconn.CLIENT_NAME for c in o["clients"])
    m = info.metrics(r)
    assert m["memory"] > 0 and m["clients"] >= 1
    p = info.probe(r)
    assert p["ok"] and p["latency_ms"] >= 0
    assert keys.databases(r)["databases"] >= 1


def test_http_end_to_end(conn, r, clean, tmp_path):
    with TestClient(main.make_app(tmp_path)) as c:
        c.post("/api/setup", json={"username": "admin", "password": "admin@123"})
        body = {k: conn[k] for k in ("host", "port", "db", "username", "password")}
        assert c.post("/api/connections/test", json=body).json()["ok"]
        cid = c.post("/api/connections", json={"name": "Test", **body}).json()["id"]
        db = conn["db"]
        assert c.post(f"/api/c/{cid}/sample", json={"db": db}).status_code == 200
        listed = c.get(f"/api/c/{cid}/keys", params={"db": db, "match": "demo:driver:*"}).json()
        assert len(listed["keys"]) == 12 and listed["scanned"] >= keys.SCAN_COUNT and "exact" not in listed
        exact = c.get(f"/api/c/{cid}/keys", params={"db": db, "match": "*demo:driver:d1001*", "exact": "demo:driver:d1001"})
        assert exact.json()["exact"]["kind"] == "hash"
        taken = c.post(f"/api/c/{cid}/key/create", json={"db": db, "key": "demo:driver:d1001", "kind": "string", "value": "x"})
        assert taken.status_code == 409 and taken.json()["exists"]["kind"] == "hash"
        d = c.get(f"/api/c/{cid}/key", params={"db": db, "k": "demo:driver:d1001"}).json()
        assert d["kind"] == "hash" and d["length"] == 7
        assert c.get(f"/api/c/{cid}/key", params={"db": db, "k": "nope"}).status_code == 404
        r.execute_command("SET", b"bin:\xff", b"x")
        assert c.get(f"/api/c/{cid}/key", params={"db": db, "kb": "YmluOv8="}).json()["value"] == "x"
        big = b"\x00\xffNUL and binary " * 60_000                                   # 1.2 MB, not UTF-8
        r.execute_command("SET", "big:bin", big)
        raw = c.get(f"/api/c/{cid}/key/raw", params={"db": db, "k": "big:bin"})
        assert raw.status_code == 200 and raw.content == big and raw.headers["content-length"] == str(len(big))
        assert raw.headers["content-type"] == "application/octet-stream" and raw.headers["cache-control"] == "no-store"
        assert c.get(f"/api/c/{cid}/key/raw", params={"db": db, "k": "demo:driver:d1001"}).status_code == 422
        assert c.get(f"/api/c/{cid}/key/raw", params={"db": db, "k": "nope"}).status_code == 404
        e = c.post(f"/api/c/{cid}/key/edit", json={"db": db, "key": "demo:driver:d1001", "kind": "hash", "op": "hset",
                                                    "args": {"field": "status", "value": "on_trip"}})
        assert e.status_code == 200 and r.execute_command("HGET", "demo:driver:d1001", "status") == b"on_trip"
        bad = c.post(f"/api/c/{cid}/key/edit", json={"db": db, "key": "demo:driver:d1001", "kind": "hash", "op": "hset", "args": {}})
        assert bad.status_code == 422
        wrong = c.post(f"/api/c/{cid}/cli", json={"db": db, "lines": ["HGET demo:driver:d1001"]}).json()
        assert wrong["results"][0]["reply"]["t"] == "error"
        assert c.post(f"/api/c/{cid}/cli", json={"db": db, "lines": ["FLUSHDB"]}).status_code == 409
        c.put(f"/api/connections/{cid}", json={"name": "Test", "host": conn["host"], "port": conn["port"], "db": db,
                                              "username": conn["username"], "readonly": True})
        ro = c.post(f"/api/c/{cid}/cli", json={"db": db, "lines": ["GET demo:counter:rides_today", "SET x 1"]})
        assert ro.status_code == 403 and "Dòng 2" in ro.json()["detail"]
        ok = c.post(f"/api/c/{cid}/cli", json={"db": db, "lines": ["GET demo:counter:rides_today"]}).json()
        assert ok["results"][0]["reply"] == {"t": "str", "v": "1284"}                  # password kept by the update
        assert len(c.get(f"/api/c/{cid}/commands").json()["items"]) > 200
        assert c.get(f"/api/c/{cid}/overview").json()["info"]["keyspace"]


# ---- the guide (app/static/guide.json) ----------------------------------------------------------------------
GUIDE = Path(__file__).resolve().parents[1] / "app" / "static" / "guide.json"


def as_text(r: dict) -> str:
    """A reply as text, the way the CLI page draws it (renderReply in static/js/views/cli.js)."""
    t = r["t"]
    if t == "status":
        return r["v"]
    if t == "error":
        return f"(error) {r['v']}"
    if t == "int":
        return f"(integer) {r['v']}"
    if t == "nil":
        return "(nil)"
    if t == "str":
        v = r["v"]
        if "\n" in v:
            v = v.replace("\r\n", "\n")
            return v[:-1] if v.endswith("\n") else v
        return '"' + v.replace("\\", "\\\\").replace('"', '\\"').replace("\r", "\\r").replace("\t", "\\t") + '"'
    if not r["v"]:
        return "(empty array)"
    width = len(str(len(r["v"])))
    lines = []
    for i, item in enumerate(r["v"]):
        head = f"{i + 1:>{width}}) "
        for j, line in enumerate(as_text(item).split("\n")):
            lines.append((head if j == 0 else " " * len(head)) + line)
    return "\n".join(lines)


def shorten(text: str, lines: int = 12, width: int = 200) -> str:
    """A sample reply (vary) as the guide prints it: INFO and CLIENT LIST cut down to a readable size."""
    rows = [r if len(r) <= width else r[:width] + "…" for r in text.split("\n")]
    return "\n".join(rows[:lines] + (["…"] if len(rows) > lines else []))


def run_step(conn: dict, db: int, text: str) -> list[dict]:
    """One guide step as the page runs it: its lines on one connection of their own."""
    with rconn.session(conn, db, cli=True) as s:
        return [x["reply"] for x in cli.run(conn, s, db, cli.parse_lines(text.split("\n")))["results"]]


def test_guide_examples(conn, r, clean):
    """Every lesson on an empty database, step by step: replies match the "out" printed in the guide (steps marked
    vary only must not fail), and the lesson's cleanup leaves no hoc: key behind.
    REDIS_UI_GUIDE_UPDATE=1 writes the replies of this server into guide.json instead of comparing."""
    import json
    update = os.getenv("REDIS_UI_GUIDE_UPDATE") == "1"
    guide = json.loads(GUIDE.read_text("utf-8"))
    problems = []
    for lesson in guide["lessons"]:
        db = lesson.get("db", conn["db"])
        if db == conn["db"]:
            r.execute_command("FLUSHDB")
        else:
            # Lessons pinned to another database (search: db0 only) run there without FLUSHDB: only on an empty one.
            other = rconn.Pools().client(conn, db)
            if other.execute_command("DBSIZE"):
                problems.append(f"{lesson['id']}: needs an empty db{db} on the test server, skipped")
                continue
        for section in lesson.get("sections", []):
            for st in section["steps"]:
                if st.get("edit"):
                    continue
                replies = run_step(conn, db, st["cmd"])
                texts = [as_text(x) for x in replies]
                failed = [x for x in replies if x["t"] == "error"]
                if bool(failed) != bool(st.get("error")):
                    problems.append(f"{lesson['id']}: {st['cmd']!r} -> {texts}")
                if update:
                    st["out"] = [shorten(x) for x in texts] if st.get("vary") else texts
                elif not st.get("vary") and st.get("out") != texts:
                    problems.append(f"{lesson['id']}: {st['cmd']!r}\n  guide: {st.get('out')}\n  redis: {texts}")
        if lesson.get("cleanup"):
            for reply in run_step(conn, db, lesson["cleanup"]):
                if reply["t"] == "error":
                    problems.append(f"{lesson['id']} cleanup: {reply}")
            here = r if db == conn["db"] else rconn.Pools().client(conn, db)
            left = here.execute_command("SCAN", 0, "MATCH", f"{guide['prefix']}*", "COUNT", 10000)[1]
            if left:
                problems.append(f"{lesson['id']} cleanup leaves {sorted(left)}")
    if update:
        GUIDE.write_text(json.dumps(guide, ensure_ascii=False, indent=1) + "\n", "utf-8")
    assert not problems, "\n".join(problems)
