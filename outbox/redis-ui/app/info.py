"""Server overview: INFO parsed into sections, modules, slow log, clients, and the few numbers the live charts poll."""
import re
import time

import redis

from app.rconn import text

NUM = re.compile(r"^-?\d+$")
DEC = re.compile(r"^-?\d+\.\d+$")


def typed(value: str):
    if NUM.match(value):
        return int(value)
    if DEC.match(value):
        return float(value)
    return value


def parse_info(raw) -> dict[str, dict]:
    """INFO text -> {"server": {"redis_version": "8.2.1", ...}, "keyspace": {"db0": {"keys": 3, ...}}, ...}.
    Lines "a=1,b=2" (keyspace, commandstats, errorstats...) become dicts."""
    sections: dict[str, dict] = {}
    current = None
    for line in text(raw).splitlines():
        line = line.strip()
        if line.startswith("#"):
            current = sections.setdefault(line.lstrip("# ").strip().lower(), {})
        elif ":" in line and current is not None:
            name, _, value = line.partition(":")
            if "=" in value and "," in value or re.fullmatch(r"[a-z_]+=[^,]*", value):
                current[name] = {k: typed(v) for k, _, v in (p.partition("=") for p in value.split(","))}
            else:
                current[name] = typed(value)
    return sections


def _try(fn):
    try:
        return fn()
    except redis.ResponseError as e:
        return {"error": str(e)}


def modules(r: redis.Redis) -> list[dict]:
    out = []
    for item in r.execute_command("MODULE", "LIST") or []:
        m = {text(k): v for k, v in zip(item[::2], item[1::2])}
        out.append({"name": text(m.get("name")), "ver": m.get("ver")})
    return sorted(out, key=lambda m: m["name"])


def slowlog(r: redis.Redis, count: int = 25) -> list[dict]:
    out = []
    for entry in r.execute_command("SLOWLOG", "GET", count) or []:
        args = [text(a) for a in entry[3]] if len(entry) > 3 else []
        out.append({"id": entry[0], "time": entry[1], "us": entry[2], "args": args,
                    "client": text(entry[4]) if len(entry) > 4 else "", "name": text(entry[5]) if len(entry) > 5 else ""})
    return out


def clients(r: redis.Redis, limit: int = 200) -> list[dict]:
    out = []
    for line in text(r.execute_command("CLIENT", "LIST")).splitlines()[:limit]:
        fields = dict(p.split("=", 1) for p in line.split(" ") if "=" in p)
        out.append({k: typed(fields.get(k, "")) for k in
                    ("id", "addr", "name", "age", "idle", "db", "cmd", "lib-name", "lib-ver", "user")})
    return out


def top_commands(stats: dict, limit: int = 12) -> list[dict]:
    rows = []
    for name, v in stats.items():
        if isinstance(v, dict) and name.startswith("cmdstat_"):
            rows.append({"name": name[8:].replace("|", " ").upper(), "calls": v.get("calls", 0),
                         "usec_per_call": v.get("usec_per_call", 0), "failed": v.get("failed_calls", 0),
                         "rejected": v.get("rejected_calls", 0)})
    return sorted(rows, key=lambda r: -r["calls"])[:limit]


def overview(r: redis.Redis) -> dict:
    info = parse_info(r.execute_command("INFO"))
    stats = _try(lambda: parse_info(r.execute_command("INFO", "commandstats")).get("commandstats", {}))
    return {
        "info": info,
        "commands": top_commands(stats) if "error" not in stats else stats,
        "modules": _try(lambda: modules(r)),
        "slowlog": _try(lambda: slowlog(r)),
        "clients": _try(lambda: clients(r)),
    }


def metrics(r: redis.Redis) -> dict:
    """What the live charts poll every few seconds."""
    info = parse_info(r.execute_command("INFO"))
    stats, memory, cl = info.get("stats", {}), info.get("memory", {}), info.get("clients", {})
    return {
        "t": int(time.time() * 1000),
        "ops": stats.get("instantaneous_ops_per_sec"),
        "in_kbps": stats.get("instantaneous_input_kbps"),
        "out_kbps": stats.get("instantaneous_output_kbps"),
        "hits": stats.get("keyspace_hits"),
        "misses": stats.get("keyspace_misses"),
        "commands": stats.get("total_commands_processed"),
        "memory": memory.get("used_memory"),
        "maxmemory": memory.get("maxmemory"),
        "clients": cl.get("connected_clients"),
        "keys": sum(v.get("keys", 0) for v in info.get("keyspace", {}).values() if isinstance(v, dict)),
    }


def probe(r: redis.Redis) -> dict:
    """Connection check: best of three PINGs, then the facts a connection card shows."""
    best = None
    for _ in range(3):
        started = time.perf_counter()
        r.execute_command("PING")
        took = (time.perf_counter() - started) * 1000
        best = took if best is None else min(best, took)
    info = parse_info(r.execute_command("INFO"))
    server, memory = info.get("server", {}), info.get("memory", {})
    return {
        "ok": True,
        "latency_ms": round(best, 2),
        "version": server.get("redis_version"),
        "mode": server.get("redis_mode"),
        "role": info.get("replication", {}).get("role"),
        "memory": memory.get("used_memory_human"),
        "keys": sum(v.get("keys", 0) for v in info.get("keyspace", {}).values() if isinstance(v, dict)),
        "uptime": server.get("uptime_in_seconds"),
    }
