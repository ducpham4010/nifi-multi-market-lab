"""The key browser: SCAN, one key's content page by page, and the edits the page offers for each type.

Keys, fields and members travel as rconn.enc() values (str, or {"b64"} when binary); functions here take bytes.
All functions take a raw client (rconn.Pools.client).
"""
import json
import math
import secrets
import time
from collections.abc import Iterator

import redis

from app.rconn import enc, kind_of, text

PAGE = 100                    # items of a hash, list, set, zset, stream or time series per page
SCAN_COUNT = 1000             # COUNT hint of each SCAN call: Redis looks at about this many keys per call
SCAN_BUDGET = 0.5             # seconds of SCAN calls per request (each call holds Redis ~0.3 ms per 1000 keys)
MAX_STRING = 512 * 1024       # bytes of a string value sent to the page; longer values are cut and read-only
RAW_CHUNK = 1024 * 1024       # bytes per GETRANGE when the whole value is sent (copy, download)
INFO_COMMANDS = {"bloom": "BF.INFO", "cuckoo": "CF.INFO", "topk": "TOPK.INFO", "cms": "CMS.INFO",
                 "tdigest": "TDIGEST.INFO", "vectorset": "VINFO"}
CREATABLE = ("string", "hash", "list", "set", "zset", "stream", "json", "timeseries")


class Missing(Exception):
    """The key does not exist (any more)."""


class Conflict(Exception):
    """The key changed under the edit, or the target already exists. Keyword arguments go into the JSON reply."""

    def __init__(self, message: str, **extra):
        super().__init__(message)
        self.extra = extra


class Invalid(ValueError):
    """The request does not make sense for this key."""


def _type(r: redis.Redis, key: bytes) -> str:
    t = text(r.execute_command("TYPE", key))
    if t == "none":
        raise Missing(key)
    return t


def _pairs(flat: list) -> list[tuple]:
    return list(zip(flat[::2], flat[1::2]))


def _info_map(flat) -> dict:
    """A flat [name, value, ...] reply (XINFO, TS.INFO, BF.INFO...) as a dict with str names and JSON values."""
    out = {}
    if not isinstance(flat, list):
        return out
    for name, value in _pairs(flat):
        out[text(name)] = _plain(value)
    return out


def _plain(value):
    if isinstance(value, bytes):
        return text(value)
    if isinstance(value, list):
        return [_plain(v) for v in value]
    if isinstance(value, Exception):
        return str(value)
    return value


def score_text(raw: bytes) -> str:
    return text(raw)


def check_score(score: str) -> str:
    s = score.strip().lower()
    if s in ("inf", "+inf", "-inf"):
        return s
    try:
        value = float(s)
    except ValueError:
        raise Invalid("Điểm (score) phải là số") from None
    if math.isnan(value):
        raise Invalid("Điểm (score) không được là NaN")
    return score.strip()


# ---- listing ------------------------------------------------------------------------------------------------
def scan(r: redis.Redis, cursor: str = "0", match: str | None = None, type_: str | None = None,
         want: int = 200, budget: float = SCAN_BUDGET, exact: bytes | None = None) -> dict:
    """SCAN from `cursor` until `want` keys, the end, or `budget` seconds of calls. Each call looks at about
    SCAN_COUNT keys whatever MATCH says, so a filter on a database of millions finds little per call: a time
    budget (not a call count) lets one request cover a large part of it. Returns the next cursor ("0" = done),
    `scanned` (keys looked at, about SCAN_COUNT per call) and each key with its type and TTL in milliseconds.

    `exact`: also look this name up directly (`exact` in the reply, None if absent). Finding one key by SCAN
    may take the whole database; asking for it by name is O(1)."""
    found: list[bytes] = []
    seen: set[bytes] = set()
    calls = 0
    cur = cursor or "0"
    deadline = time.monotonic() + budget
    while True:
        args = ["SCAN", cur, "COUNT", SCAN_COUNT]
        if match:
            args += ["MATCH", match]
        if type_:
            args += ["TYPE", type_]
        next_cur, batch = r.execute_command(*args)
        cur = text(next_cur)
        calls += 1
        for k in batch:
            if k not in seen:
                seen.add(k)
                found.append(k)
        if cur == "0" or len(found) >= want or time.monotonic() >= deadline:
            break
    lookup = found + ([exact] if exact is not None else [])
    pipe = r.pipeline(transaction=False)
    for k in lookup:
        pipe.execute_command("TYPE", k)
        pipe.execute_command("PTTL", k)
    replies = pipe.execute(raise_on_error=False) if lookup else []
    rows = []
    for i, k in enumerate(lookup):
        t, ttl = replies[2 * i], replies[2 * i + 1]
        t = text(t) if isinstance(t, bytes) else "?"
        if t == "none":
            rows.append(None)             # expired or deleted between SCAN and TYPE (or no such exact key)
            continue
        rows.append({"key": enc(k), "type": t, "kind": kind_of(t), "ttl": ttl if isinstance(ttl, int) else None})
    out = {"cursor": cur, "keys": [x for x in rows[:len(found)] if x], "calls": calls, "scanned": calls * SCAN_COUNT}
    if exact is not None:
        out["exact"] = rows[-1]
    return out


def databases(r: redis.Redis) -> dict:
    """How many databases the server has (CONFIG GET databases; 16 if that is not allowed) and the keys in each."""
    count = 16
    try:
        reply = r.execute_command("CONFIG", "GET", "databases")
        if len(reply) == 2:
            count = int(reply[1])
    except redis.ResponseError:
        pass
    keyspace = {}
    for line in text(r.execute_command("INFO", "keyspace")).splitlines():
        if line.startswith("db") and ":" in line:
            name, _, fields = line.partition(":")
            values = dict(f.split("=", 1) for f in fields.split(",") if "=" in f)
            keyspace[int(name[2:])] = {"keys": int(values.get("keys", 0)), "expires": int(values.get("expires", 0))}
    return {"databases": count, "keyspace": keyspace}


# ---- one key ------------------------------------------------------------------------------------------------
def detail(r: redis.Redis, key: bytes) -> dict:
    t = _type(r, key)
    kind = kind_of(t)
    pipe = r.pipeline(transaction=False)
    pipe.execute_command("PTTL", key)
    pipe.execute_command("OBJECT", "ENCODING", key)
    pipe.execute_command("MEMORY", "USAGE", key)
    ttl, encoding, memory = pipe.execute(raise_on_error=False)
    out = {
        "key": enc(key), "type": t, "kind": kind,
        "ttl": ttl if isinstance(ttl, int) else None,
        "encoding": text(encoding) if isinstance(encoding, bytes) else None,
        "memory": memory if isinstance(memory, int) else None,
    }
    out.update(_content(r, key, kind))
    return out


def _whole_chars(data: bytes) -> bytes:
    """A cut UTF-8 text without the character the cut split (up to 3 bytes), so it still reads as text."""
    for drop in range(4):
        try:
            (data[:-drop] if drop else data).decode("utf-8")
            return data[:-drop] if drop else data
        except UnicodeDecodeError:
            continue
    return data


def string_chunks(r: redis.Redis, key: bytes) -> tuple[int, Iterator[bytes]]:
    """The whole value of a string key, for copy and download: its length, and the bytes RAW_CHUNK at a time
    (GETRANGE) so a value of hundreds of MB never sits whole in the app's memory. The length is read first: a value
    that shrinks while it is being sent ends the response short, and the client sees a broken download."""
    if kind_of(_type(r, key)) != "string":
        raise Invalid("Chỉ lấy được toàn bộ giá trị của key kiểu string")
    length = r.execute_command("STRLEN", key)

    def chunks():
        for start in range(0, length, RAW_CHUNK):
            yield r.execute_command("GETRANGE", key, start, min(start + RAW_CHUNK, length) - 1)
    return length, chunks()


def _content(r: redis.Redis, key: bytes, kind: str) -> dict:
    if kind == "string":
        length = r.execute_command("STRLEN", key)
        if length > MAX_STRING:
            value = _whole_chars(r.execute_command("GETRANGE", key, 0, MAX_STRING - 1))
        else:
            value = r.execute_command("GET", key) or b""
        return {"length": length, "value": enc(value), "truncated": length > MAX_STRING}
    if kind == "hash":
        return {"length": r.execute_command("HLEN", key), **items(r, key, kind)}
    if kind == "list":
        return {"length": r.execute_command("LLEN", key), **items(r, key, kind)}
    if kind == "set":
        return {"length": r.execute_command("SCARD", key), **items(r, key, kind)}
    if kind == "zset":
        return {"length": r.execute_command("ZCARD", key), **items(r, key, kind)}
    if kind == "stream":
        info = {}
        try:
            info = _info_map(r.execute_command("XINFO", "STREAM", key))
        except redis.ResponseError:
            pass
        summary = {k: info.get(k) for k in ("groups", "last-generated-id", "entries-added", "max-deleted-entry-id")}
        return {"length": r.execute_command("XLEN", key), "stream": summary, **items(r, key, kind)}
    if kind == "json":
        root = r.execute_command("JSON.TYPE", key)
        value = r.execute_command("JSON.GET", key)
        root = root[0] if isinstance(root, list) else root
        return {"json_type": text(root), "value": text(value)}
    if kind == "timeseries":
        info = _info_map(r.execute_command("TS.INFO", key))
        return {"length": info.get("totalSamples"), "info": info, **items(r, key, kind)}
    if kind in INFO_COMMANDS:
        out = {"info": _info_map(r.execute_command(INFO_COMMANDS[kind], key))}
        if kind == "vectorset":
            out["length"] = r.execute_command("VCARD", key)
            members = r.execute_command("VRANDMEMBER", key, PAGE) or []
            out["items"] = [{"member": enc(m)} for m in members]
        return out
    return {}


GEO_MIN, GEO_MAX = 10**12, 2**52


def looks_geo(scores: list[bytes]) -> bool:
    """GEOADD stores members in a sorted set whose scores are 52-bit geohashes: whole numbers near 2^52."""
    return bool(scores) and all(s.isdigit() and GEO_MIN <= int(s) < GEO_MAX for s in scores)


def _with_geo(r: redis.Redis, key: bytes, rows: list[dict], members: list[bytes]) -> None:
    for row, pos in zip(rows, r.execute_command("GEOPOS", key, *members) if members else []):
        row["geo"] = [float(pos[0]), float(pos[1])] if pos else None


def items(r: redis.Redis, key: bytes, kind: str, cursor: str = "0", match: str | None = None,
          rev: bool = False, geo: bool | None = None) -> dict:
    """One page of a key's content. `cursor` is what the previous page returned: a SCAN cursor (hash, set, zset
    with a filter), an offset (list, zset), the last stream id or the last time-series timestamp. The returned
    cursor is "" when there is nothing more. geo (zset): add GEOPOS coordinates; None = when the scores look like
    geohashes."""
    if kind in ("hash", "set") or (kind == "zset" and match):
        cmd = {"hash": "HSCAN", "set": "SSCAN", "zset": "ZSCAN"}[kind]
        cur, got, calls = cursor or "0", [], 0
        while True:
            args = [cmd, key, cur, "COUNT", 200] + (["MATCH", match] if match else [])
            next_cur, batch = r.execute_command(*args)
            cur, calls = text(next_cur), calls + 1
            got.extend(batch)
            if cur == "0" or len(got) >= PAGE * (2 if kind != "set" else 1) or calls >= 20:
                break
        out = {"cursor": "" if cur == "0" else cur}
        if kind == "hash":
            rows = [{"field": enc(f), "value": enc(v)} for f, v in _pairs(got)]
        elif kind == "zset":
            pairs = _pairs(got)
            rows = [{"member": enc(m), "score": score_text(s)} for m, s in pairs]
            if geo or (geo is None and looks_geo([s for _, s in pairs])):
                _with_geo(r, key, rows, [m for m, _ in pairs])
                out["geo"] = True
        else:
            rows = [{"member": enc(m)} for m in got]
        return {"items": rows, **out}
    if kind == "list":
        start = int(cursor or 0)
        got = r.execute_command("LRANGE", key, start, start + PAGE - 1)
        rows = [{"index": start + i, "value": enc(v)} for i, v in enumerate(got)]
        return {"items": rows, "cursor": str(start + PAGE) if len(got) == PAGE else ""}
    if kind == "zset":
        start = int(cursor or 0)
        args = ["ZRANGE", key, start, start + PAGE - 1] + (["REV"] if rev else []) + ["WITHSCORES"]
        pairs = _pairs(r.execute_command(*args))
        rows = [{"rank": start + i, "member": enc(m), "score": score_text(s)} for i, (m, s) in enumerate(pairs)]
        out = {"items": rows, "cursor": str(start + PAGE) if len(rows) == PAGE else ""}
        if geo or (geo is None and looks_geo([s for _, s in pairs])):
            _with_geo(r, key, rows, [m for m, _ in pairs])
            out["geo"] = True
        return out
    if kind == "stream":
        end = f"({cursor}" if cursor and cursor != "0" else "+"
        got = r.execute_command("XREVRANGE", key, end, "-", "COUNT", PAGE)
        rows = [{"id": text(eid), "fields": [{"field": enc(f), "value": enc(v)} for f, v in _pairs(fields or [])]}
                for eid, fields in got]
        return {"items": rows, "cursor": rows[-1]["id"] if len(rows) == PAGE else ""}
    if kind == "timeseries":
        end = str(int(cursor) - 1) if cursor and cursor != "0" else "+"
        got = r.execute_command("TS.REVRANGE", key, "-", end, "COUNT", PAGE)
        rows = [{"ts": ts, "value": text(v)} for ts, v in got]
        return {"items": rows, "cursor": str(rows[-1]["ts"]) if len(rows) == PAGE else ""}
    raise Invalid(f"Không đọc từng trang được kiểu {kind}")


# ---- edits --------------------------------------------------------------------------------------------------
def set_value(r: redis.Redis, key: bytes, kind: str, value: bytes) -> None:
    """Whole value of a string (TTL kept) or a JSON document."""
    actual = kind_of(_type(r, key))
    if actual != kind:
        raise Conflict(f"Key giờ là kiểu {actual}, không phải {kind}: tải lại")
    if kind == "string":
        r.execute_command("SET", key, value, "KEEPTTL")
    elif kind == "json":
        try:
            json.loads(value)
        except ValueError as e:
            raise Invalid(f"JSON không hợp lệ: {e}") from None
        r.execute_command("JSON.SET", key, "$", value)
    else:
        raise Invalid(f"Kiểu {kind} không sửa nguyên giá trị được")


def _watched(r: redis.Redis, key: bytes, kind: str, work) -> object:
    """Run work(pipe) under WATCH key: work reads (immediate mode), calls pipe.multi(), queues writes. A change to
    the key by anyone else in between makes EXEC fail: Conflict instead of a wrong edit."""
    with r.pipeline() as pipe:
        try:
            pipe.watch(key)
            actual = text(pipe.execute_command("TYPE", key))
            if actual == "none":
                raise Missing(key)
            if kind_of(actual) != kind:
                raise Conflict(f"Key giờ là kiểu {kind_of(actual)}: tải lại")
            result = work(pipe)
            pipe.execute()
            return result
        except redis.WatchError:
            raise Conflict("Key vừa bị thay đổi ở nơi khác: tải lại rồi thử lại") from None


def edit(r: redis.Redis, key: bytes, kind: str, op: str, a: dict) -> dict:
    """One change inside a hash/list/set/zset/stream/time series. `a` holds the op's arguments, values already bytes
    (field, value, member, old, expect...) or str (score, id, timestamp)."""
    if op == "hset":                                  # add or change a field; old = rename it at the same time
        old, field, value = a.get("old"), a["field"], a["value"]

        def work(p):
            if old is not None and old != field:
                if p.execute_command("HEXISTS", key, old) == 0:
                    raise Missing(key)
                if p.execute_command("HEXISTS", key, field):
                    raise Conflict("Trường đã có trong hash")
            p.multi()
            p.execute_command("HSET", key, field, value)
            if old is not None and old != field:
                p.execute_command("HDEL", key, old)
        if old is None and not r.execute_command("EXISTS", key):
            raise Missing(key)
        _watched(r, key, kind, work)
    elif op == "hdel":
        r.execute_command("HDEL", key, a["field"])
    elif op in ("lset", "ldel"):                      # by index, only if the element there is still `expect`
        index, expect = int(a["index"]), a["expect"]
        sentinel = b"__redis-ui-del-" + secrets.token_hex(8).encode()

        def work(p):
            if p.execute_command("LINDEX", key, index) != expect:
                raise Conflict("Phần tử ở vị trí này đã đổi: tải lại")
            p.multi()
            if op == "lset":
                p.execute_command("LSET", key, index, a["value"])
            else:
                p.execute_command("LSET", key, index, sentinel)
                p.execute_command("LREM", key, 1, sentinel)
        _watched(r, key, kind, work)
    elif op in ("lpush", "rpush"):
        _type_is(r, key, kind)
        r.execute_command(op.upper(), key, *a["values"])
    elif op == "sadd":
        _type_is(r, key, kind)
        r.execute_command("SADD", key, *a["members"])
    elif op == "srem":
        r.execute_command("SREM", key, a["member"])
    elif op == "sreplace":
        def work(p):
            if not p.execute_command("SISMEMBER", key, a["old"]):
                raise Conflict("Phần tử cũ không còn trong set: tải lại")
            p.multi()
            p.execute_command("SREM", key, a["old"])
            p.execute_command("SADD", key, a["member"])
        _watched(r, key, kind, work)
    elif op == "zadd":                                # add, or change the score; old = rename the member too
        score, member, old = check_score(a["score"]), a["member"], a.get("old")
        if old is not None and old != member:
            def work(p):
                if p.execute_command("ZSCORE", key, old) is None:
                    raise Conflict("Phần tử cũ không còn trong sorted set: tải lại")
                p.multi()
                p.execute_command("ZREM", key, old)
                p.execute_command("ZADD", key, score, member)
            _watched(r, key, kind, work)
        else:
            _type_is(r, key, kind)
            r.execute_command("ZADD", key, score, member)
    elif op == "zrem":
        r.execute_command("ZREM", key, a["member"])
    elif op == "xadd":
        _type_is(r, key, kind)
        flat = [x for pair in a["fields"] for x in pair]
        if not flat:
            raise Invalid("Bản ghi stream cần ít nhất một trường")
        new_id = r.execute_command("XADD", key, a.get("id") or "*", *flat)
        return {"id": text(new_id)}
    elif op == "xdel":
        r.execute_command("XDEL", key, a["id"])
    elif op == "tsadd":
        _type_is(r, key, kind)
        ts = r.execute_command("TS.ADD", key, a.get("ts") or "*", a["value"])
        return {"ts": ts}
    else:
        raise Invalid(f"Không có thao tác {op}")
    return {}


def _type_is(r: redis.Redis, key: bytes, kind: str) -> None:
    actual = kind_of(_type(r, key))
    if actual != kind:
        raise Conflict(f"Key giờ là kiểu {actual}: tải lại")


def _absent(r: redis.Redis, key: bytes) -> None:
    """Conflict, with the existing key's type and TTL (the page offers to open it), if `key` exists."""
    t = text(r.execute_command("TYPE", key))
    if t != "none":
        ttl = r.execute_command("PTTL", key)
        raise Conflict("Key này đã có", exists={"type": t, "kind": kind_of(t), "ttl": ttl if isinstance(ttl, int) and ttl > 0 else None})


def create(r: redis.Redis, key: bytes, kind: str, ttl: int | None, a: dict) -> None:
    """A new key with its first content. Fails (Conflict) if the key exists."""
    if kind not in CREATABLE:
        raise Invalid(f"Không tạo được key kiểu {kind}")
    _absent(r, key)
    if kind == "string":
        args = ["SET", key, a.get("value", b""), "NX"] + (["EX", ttl] if ttl else [])
        if r.execute_command(*args) is None:
            _absent(r, key)
            raise Conflict("Key này đã có")
        return
    if kind == "json":
        value = a.get("value") or b"{}"
        try:
            json.loads(value)
        except ValueError as e:
            raise Invalid(f"JSON không hợp lệ: {e}") from None
    pipe = r.pipeline(transaction=True)
    if kind == "hash":
        pairs = a.get("fields") or []
        if not pairs:
            raise Invalid("Hash cần ít nhất một trường")
        pipe.execute_command("HSET", key, *[x for p in pairs for x in p])
    elif kind in ("list", "set"):
        values = a.get("values") or []
        if not values:
            raise Invalid("Cần ít nhất một phần tử")
        pipe.execute_command("RPUSH" if kind == "list" else "SADD", key, *values)
    elif kind == "zset":
        members = a.get("members") or []
        if not members:
            raise Invalid("Sorted set cần ít nhất một phần tử")
        pipe.execute_command("ZADD", key, *[x for m, s in members for x in (check_score(s), m)])
    elif kind == "stream":
        pairs = a.get("fields") or []
        if not pairs:
            raise Invalid("Bản ghi stream đầu tiên cần ít nhất một trường")
        pipe.execute_command("XADD", key, "*", *[x for p in pairs for x in p])
    elif kind == "json":
        pipe.execute_command("JSON.SET", key, "$", value, "NX")
    elif kind == "timeseries":
        pipe.execute_command("TS.CREATE", key)
    if ttl:
        pipe.execute_command("EXPIRE", key, ttl)
    pipe.execute()


def rename(r: redis.Redis, key: bytes, new: bytes, overwrite: bool) -> None:
    if key == new:
        return
    _type(r, key)
    if overwrite:
        r.execute_command("RENAME", key, new)
    elif r.execute_command("RENAMENX", key, new) == 0:
        raise Conflict("Đã có key mang tên mới")


def set_ttl(r: redis.Redis, key: bytes, seconds: int | None) -> None:
    _type(r, key)
    if seconds is None:
        r.execute_command("PERSIST", key)
    else:
        r.execute_command("EXPIRE", key, seconds)


def delete(r: redis.Redis, keys: list[bytes]) -> int:
    return r.execute_command("UNLINK", *keys) if keys else 0
