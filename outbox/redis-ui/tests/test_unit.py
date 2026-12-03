"""Tests that need no Redis: parsing, replies, the store, login, and HTTP behaviour up to the point of connecting."""
import base64
import os
import socket
import stat

import pytest
from fastapi.testclient import TestClient

from app import auth, cli, info, keys, main, rconn
from app.store import Exists, Store


def basic(user: str, password: str) -> dict:
    return {"Authorization": "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()}


def closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ---- CLI parsing --------------------------------------------------------------------------------------------
@pytest.mark.parametrize("line, args", [
    ("GET a", [b"GET", b"a"]),
    ("  SET   k   v  ", [b"SET", b"k", b"v"]),
    ('SET k "hello world"', [b"SET", b"k", b"hello world"]),
    ('SET k "a\\nb\\t\\x41\\"q\\\\"', [b"SET", b"k", b"a\nb\tA\"q\\"]),
    ("SET k 'it\\'s \\n raw'", [b"SET", b"k", b"it's \\n raw"]),
    ('SET k ""', [b"SET", b"k", b""]),
    ("SET khoá 'Hà Nội'", [b"SET", "khoá".encode(), "Hà Nội".encode()]),
    ('SET k"x" v', [b"SET", b"kx", b"v"]),
    ("", []),
])
def test_split_args(line, args):
    assert cli.split_args(line) == args


@pytest.mark.parametrize("line, message", [
    ('SET k "open', "thiếu dấu \" đóng"),
    ("SET k 'open", "thiếu dấu ' đóng"),
    ('SET k "a"b', "phải là khoảng trắng"),
])
def test_split_args_errors(line, message):
    with pytest.raises(ValueError, match=message):
        cli.split_args(line)


def test_parse_lines_skips_comments_and_numbers_lines():
    out = cli.parse_lines(["# comment", "", "PING", "// note", "GET a"])
    assert [(no, line) for no, line, _ in out] == [(3, "PING"), (5, "GET a")]
    with pytest.raises(cli.LineError) as e:
        cli.parse_lines(["PING", 'SET "x'])
    assert e.value.line_no == 2 and str(e.value).startswith("Dòng 2:")
    with pytest.raises(cli.LineError, match="tối đa"):
        cli.parse_lines(["PING"] * (cli.MAX_LINES + 1))


def test_command_classification():
    assert cli.command_name([b"config", b"set", b"x"]) == "CONFIG SET"
    assert cli.command_name([b"get", b"config"]) == "GET"
    assert cli.blocked_reason([b"subscribe", b"ch"])
    assert cli.blocked_reason([b"CLIENT", b"REPLY", b"OFF"])
    assert cli.blocked_reason([b"CLIENT", b"LIST"]) is None
    assert cli.confirm_reason([b"flushdb"])
    assert cli.confirm_reason([b"CONFIG", b"SET", b"maxmemory", b"1"])
    assert cli.confirm_reason([b"CONFIG", b"GET", b"*"]) is None
    assert cli.confirm_reason([b"KEYS", b"*"])


def test_write_reason():
    assert cli.write_reason({"write", "denyoom"}, [b"SET", b"a", b"1"]) == "lệnh ghi dữ liệu"
    assert cli.write_reason({"readonly", "fast"}, [b"GET", b"a"]) is None
    assert cli.write_reason({"noscript"}, [b"EVAL", b"return 1", b"0"]) == "lệnh quản trị hoặc chạy script"
    assert cli.write_reason({"admin"}, [b"CONFIG", b"SET", b"x", b"y"]) == "lệnh quản trị hoặc chạy script"
    assert cli.write_reason(None, [b"GET", b"a"]).startswith("không đọc được")


def test_render_replies():
    assert cli.render(rconn.Status(b"OK")) == {"t": "status", "v": "OK"}
    assert cli.render(b"OK") == {"t": "str", "v": "OK"}
    assert cli.render(None) == {"t": "nil"}
    assert cli.render(3) == {"t": "int", "v": 3}
    assert cli.render(b"\xff\x00") == {"t": "str", "v": "\\xff\x00", "bin": True}
    nested = cli.render([b"a", [1, None], Exception("WRONGTYPE x")])
    assert nested == {"t": "arr", "v": [{"t": "str", "v": "a"}, {"t": "arr", "v": [{"t": "int", "v": 1}, {"t": "nil"}]},
                                        {"t": "error", "v": "WRONGTYPE x"}]}
    big = cli.render([b"x"] * (cli.MAX_ITEMS + 5))
    assert len(big["v"]) == cli.MAX_ITEMS and big["more"] == 5
    long = cli.render(b"a" * (cli.MAX_TEXT + 10))
    assert len(long["v"]) == cli.MAX_TEXT and long["cut"] == 10


def flat(**kw) -> list:
    """A COMMAND DOCS map the way RESP2 sends it: [b"name", b"value", ...]."""
    return [x for k, v in kw.items() for x in (k.encode(), v)]


def test_syntax_from_command_docs():
    doc = {"arguments": [
        flat(name=b"key", type=b"key"),
        flat(name=b"value", type=b"string"),
        flat(name=b"condition", type=b"oneof", flags=[b"optional"], arguments=[
            flat(name=b"nx", type=b"pure-token", token=b"NX"), flat(name=b"xx", type=b"pure-token", token=b"XX")]),
        flat(name=b"expiration", type=b"oneof", flags=[b"optional"], arguments=[
            flat(name=b"seconds", type=b"integer", token=b"EX"), flat(name=b"keepttl", type=b"pure-token", token=b"KEEPTTL")]),
    ]}
    assert cli.syntax("SET", doc) == "SET key value [NX | XX] [EX seconds | KEEPTTL]"
    multi = {"arguments": [flat(name=b"key", type=b"key", flags=[b"multiple"])]}
    assert cli.syntax("DEL", multi) == "DEL key [key ...]"
    block = {"arguments": [flat(name=b"data", type=b"block", flags=[b"multiple"], arguments=[
        flat(name=b"field", type=b"string"), flat(name=b"value", type=b"string")])]}
    assert cli.syntax("HSET key", block) == "HSET key field value [field value ...]"
    required = {"arguments": [flat(name=b"id", type=b"oneof", arguments=[
        flat(name=b"auto", type=b"pure-token", token=b"*"), flat(name=b"id", type=b"string")])]}
    assert cli.syntax("XADD", required) == "XADD <* | id>"
    repeat = {"arguments": [flat(name=b"pattern", type=b"pattern", token=b"GET", flags=[b"optional", b"multiple", b"multiple_token"])]}
    assert cli.syntax("SORT", repeat) == "SORT [GET pattern [GET pattern ...]]"


# ---- values and INFO ----------------------------------------------------------------------------------------
def test_enc_dec_round_trip():
    assert rconn.enc("Hà Nội".encode()) == "Hà Nội"
    raw = b"\xff\x00ab"
    shown = rconn.enc(raw)
    assert shown["text"] == "\\xff\x00ab" and rconn.dec(shown) == raw
    assert rconn.dec("x") == b"x"
    with pytest.raises(ValueError):
        rconn.dec({"nope": 1})


def test_parse_info():
    text = (b"# Server\r\nredis_version:8.12.0\r\nuptime_in_seconds:42\r\nos:Linux 5.14 x86_64\r\n\r\n"
            b"# Memory\r\nmem_fragmentation_ratio:1.25\r\n\r\n# Keyspace\r\ndb0:keys=3,expires=1,avg_ttl=0\r\n"
            b"# Errorstats\r\nerrorstat_ERR:count=2\r\n")
    parsed = info.parse_info(text)
    assert parsed["server"] == {"redis_version": "8.12.0", "uptime_in_seconds": 42, "os": "Linux 5.14 x86_64"}
    assert parsed["memory"]["mem_fragmentation_ratio"] == 1.25
    assert parsed["keyspace"]["db0"] == {"keys": 3, "expires": 1, "avg_ttl": 0}
    assert parsed["errorstats"]["errorstat_ERR"] == {"count": 2}


def test_top_commands():
    stats = {"cmdstat_get": {"calls": 5, "usec_per_call": 1.5}, "cmdstat_config|get": {"calls": 9}, "other": 1}
    assert [c["name"] for c in info.top_commands(stats)] == ["CONFIG GET", "GET"]


def test_looks_geo():
    assert keys.looks_geo([b"3973587421890866", b"3973592409894486"])
    assert not keys.looks_geo([b"4.51", b"3973587421890866"])
    assert not keys.looks_geo([])
    assert keys.check_score(" 1.5 ") == "1.5" and keys.check_score("-inf") == "-inf"
    with pytest.raises(keys.Invalid):
        keys.check_score("abc")


# ---- store and accounts -------------------------------------------------------------------------------------
def test_store_persists_privately(tmp_path):
    s = Store(tmp_path)
    assert stat.S_IMODE(os.stat(tmp_path / "redis-ui.json").st_mode) == 0o600
    s.add_user("an", "h1", by=None, only_if_none=True)
    with pytest.raises(Exists):
        s.add_user("binh", "h2", by=None, only_if_none=True)       # setup only while no account exists
    s.add_user("binh", "h2", by="an")
    c = s.add_connection({"name": "Lab", "host": "redis", "port": 6379, "db": 0, "password": "pw"}, by="an")
    updated = s.update_connection(c["id"], {"name": "Lab 2"}, by="binh")
    assert updated["password"] == "pw" and updated["revision"] == 1 and updated["updated_by"] == "binh"
    again = Store(tmp_path)
    assert again.users() == {"an": "h1", "binh": "h2"} and again.secret == s.secret
    assert [x["name"] for x in again.connections()] == ["Lab 2"]
    assert again.delete_connection(c["id"]) and not again.delete_connection(c["id"])
    assert stat.S_IMODE(os.stat(tmp_path / "redis-ui.json").st_mode) == 0o600
    assert not list(tmp_path.glob(".redis-ui-*"))                   # no temp file left behind


def test_password_hash_and_session():
    h = auth.hash_password("mật khẩu dài")
    assert auth.verify_password("mật khẩu dài", h) and not auth.verify_password("sai", h)
    assert not auth.verify_password("x", "garbage")
    users = {"an": h}
    cookie = auth.make_session(b"k", "an", h, 60, now=1000)
    assert auth.user_from_session(b"k", cookie, users, now=1030) == "an"
    assert auth.user_from_session(b"k", cookie, users, now=1061) is None                 # expired
    assert auth.user_from_session(b"other", cookie, users, now=1030) is None              # other secret
    assert auth.user_from_session(b"k", cookie, {"an": auth.hash_password("new pw!")}, now=1030) is None
    assert auth.user_from_session(b"k", "x.y.z", users) is None


def test_throttle():
    t = auth.Throttle(limit=2, window=10)
    t.fail("an", now=0)
    assert t.wait("an", now=1) == 0
    t.fail("an", now=1)
    assert t.wait("an", now=2) == 9
    assert t.wait("an", now=11) == 0


# ---- HTTP ---------------------------------------------------------------------------------------------------
@pytest.fixture()
def client(tmp_path):
    app = main.make_app(tmp_path)
    with TestClient(app) as c:
        yield c


@pytest.fixture()
def admin(client):
    r = client.post("/api/setup", json={"username": "admin", "password": "admin@123"})
    assert r.status_code == 200
    return client


def test_setup_once_then_login(client):
    assert client.get("/api/setup").json() == {"needed": True}
    assert client.get("/api/me").status_code == 401
    r = client.get("/", follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"] == "/login?next=/"
    assert client.post("/api/setup", json={"username": "Admin!", "password": "admin@123"}).status_code == 422
    assert client.post("/api/setup", json={"username": "admin", "password": "short"}).status_code == 422
    r = client.post("/api/setup", json={"username": "admin", "password": "admin@123"})
    assert r.status_code == 200 and "ru_session" in r.cookies
    assert client.get("/api/me").json()["user"] == "admin"                  # setup logs in
    assert client.get("/api/setup").json() == {"needed": False}
    assert client.post("/api/setup", json={"username": "eve", "password": "eve@12345"}).status_code == 409
    client.post("/api/logout")
    client.cookies.clear()
    assert client.post("/api/login", json={"username": "admin", "password": "sai mật khẩu"}).status_code == 401
    assert client.post("/api/login", json={"username": "admin", "password": "admin@123"}).status_code == 200
    assert client.get("/api/me").status_code == 200


def test_basic_auth_and_throttle(admin):
    admin.cookies.clear()
    assert admin.get("/api/me", headers=basic("admin", "admin@123")).json()["user"] == "admin"
    assert admin.get("/api/me", headers=basic("admin", "x")).status_code == 401
    for _ in range(5):
        admin.post("/api/login", json={"username": "admin", "password": "x"})
    r = admin.post("/api/login", json={"username": "admin", "password": "admin@123"})
    assert r.status_code == 429 and "thử lại sau" in r.json()["detail"]


def test_cross_site_post_refused(admin):
    r = admin.post("/api/connections", json={"name": "x", "host": "h"}, headers={"Origin": "http://evil.example"})
    assert r.status_code == 403
    r = admin.post("/api/connections", json={"name": "x", "host": "h"}, headers={"Origin": "http://testserver"})
    assert r.status_code == 201


def test_password_change_ends_old_sessions(admin):
    old = admin.cookies.get("ru_session")
    r = admin.post("/api/account/password", json={"current": "admin@123", "new": "mới hơn 123"})
    assert r.status_code == 200
    assert admin.get("/api/me").status_code == 200                           # new cookie set by the response
    new = admin.cookies.get("ru_session")
    admin.cookies.clear()
    admin.cookies.set("ru_session", old)
    assert admin.get("/api/me").status_code == 401
    admin.cookies.clear()
    admin.cookies.set("ru_session", new)
    assert admin.post("/api/account/password", json={"current": "sai", "new": "abcdefgh1"}).status_code == 422


def test_users(admin):
    assert admin.post("/api/users", json={"username": "an", "password": "an@12345"}).status_code == 201
    assert admin.post("/api/users", json={"username": "an", "password": "an@12345"}).status_code == 409
    assert [u["name"] for u in admin.get("/api/users").json()["items"]] == ["admin", "an"]
    assert admin.delete("/api/users/admin").status_code == 422               # not yourself
    assert admin.delete("/api/users/an").status_code == 200
    assert admin.delete("/api/users/an").status_code == 404


def test_connections_never_return_passwords(admin):
    r = admin.post("/api/connections", json={"name": " Lab ", "host": " redis.staging.svc ", "password": "bí mật", "color": "nope"})
    assert r.status_code == 201
    c = r.json()
    assert "password" not in c and c["has_password"] and c["name"] == "Lab" and c["host"] == "redis.staging.svc"
    assert c["color"] == "blue" and c["port"] == 6379 and c["db"] == 0
    cid = c["id"]
    kept = admin.put(f"/api/connections/{cid}", json={"name": "Lab", "host": "redis", "readonly": True}).json()
    assert kept["has_password"] and kept["readonly"]
    cleared = admin.put(f"/api/connections/{cid}", json={"name": "Lab", "host": "redis", "password": ""}).json()
    assert not cleared["has_password"]
    listed = admin.get("/api/connections").json()
    assert [x["id"] for x in listed["items"]] == [cid] and "password" not in listed["items"][0]
    assert "bí mật" not in admin.get(f"/api/connections/{cid}").text
    assert admin.post("/api/connections", json={"name": "x", "host": "redis://h:6379"}).status_code == 422
    assert admin.delete(f"/api/connections/{cid}").status_code == 200
    assert admin.get(f"/api/connections/{cid}").status_code == 404


def test_connection_errors_are_readable(admin):
    port = closed_port()
    r = admin.post("/api/connections/test", json={"host": "127.0.0.1", "port": port})
    assert r.status_code == 200 and r.json()["ok"] is False
    assert "từ chối kết nối" in r.json()["error"]
    cid = admin.post("/api/connections", json={"name": "Đóng", "host": "127.0.0.1", "port": port}).json()["id"]
    r = admin.get(f"/api/c/{cid}/keys", params={"db": 0})
    assert r.status_code == 502 and "từ chối kết nối" in r.json()["detail"]
    assert admin.get("/api/c/nope/keys").status_code == 404


def test_readonly_and_cli_checks_before_connecting(admin):
    port = closed_port()
    cid = admin.post("/api/connections", json={"name": "RO", "host": "127.0.0.1", "port": port, "readonly": True}).json()["id"]
    for path, body in [("/key/value", {"db": 0, "key": "k", "kind": "string", "value": "v"}),
                       ("/key/edit", {"db": 0, "key": "k", "kind": "hash", "op": "hdel", "args": {"field": "f"}}),
                       ("/key/create", {"db": 0, "key": "k", "kind": "string", "value": "v"}),
                       ("/key/rename", {"db": 0, "key": "k", "new": "k2"}),
                       ("/key/ttl", {"db": 0, "key": "k", "ttl": 5}),
                       ("/key/delete", {"db": 0, "keys": ["k"]}),
                       ("/sample", {"db": 0})]:
        method = admin.put if path == "/key/value" else admin.post
        r = method(f"/api/c/{cid}{path}", json=body)
        assert r.status_code == 403 and "chỉ đọc" in r.json()["detail"], path
    r = admin.post(f"/api/c/{cid}/cli", json={"db": 0, "lines": ["PING", "SUBSCRIBE news"]})
    assert r.status_code == 422 and r.json()["detail"].startswith("Dòng 2: SUBSCRIBE")
    r = admin.post(f"/api/c/{cid}/cli", json={"db": 0, "lines": ['SET "x']})
    assert r.status_code == 422 and "Dòng 1" in r.json()["detail"]
    r = admin.post(f"/api/c/{cid}/cli", json={"db": 0, "lines": ["DBSIZE", "FLUSHDB"]})
    assert r.status_code == 409 and r.json()["confirm"][0]["command"] == "FLUSHDB"
    assert admin.post(f"/api/c/{cid}/cli", json={"db": 0, "lines": ["# nothing", ""]}).json() == {"results": [], "db": 0}


def test_pages_revalidate(admin):
    assert admin.get("/").headers["cache-control"] == "no-cache"
    assert admin.get("/static/js/app.js").headers["cache-control"] == "no-cache"
    assert admin.get("/healthz").json()["status"] == "ok"


def test_guide_is_well_formed():
    """app/static/guide.json: every example parses, runs without a confirmation and is not refused by the CLI page,
    and has the reply printed next to it (filled from a real Redis by tests/test_redis.py)."""
    import json
    from pathlib import Path
    guide = json.loads((Path(__file__).resolve().parents[1] / "app" / "static" / "guide.json").read_text("utf-8"))
    ids = [lesson["id"] for lesson in guide["lessons"]]
    assert len(ids) == len(set(ids))
    for lesson in guide["lessons"]:
        assert lesson["title"] and lesson["summary"]
        assert lesson.get("sections") or lesson.get("cheatsheet"), lesson["id"]
        steps = [st for s in lesson.get("sections", []) for st in s["steps"]]
        if lesson.get("cleanup"):
            steps.append({"cmd": lesson["cleanup"], "out": ["cleanup"]})
        for st in steps:
            commands = cli.parse_lines(st["cmd"].split("\n"))
            assert commands, st["cmd"]
            for _, _, args in commands:
                assert not cli.blocked_reason(args) and not cli.confirm_reason(args), st["cmd"]
            if not st.get("edit"):
                assert st.get("out"), f"{lesson['id']}: no reply printed for {st['cmd']!r}"
