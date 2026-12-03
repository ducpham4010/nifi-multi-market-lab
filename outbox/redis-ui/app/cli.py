"""The CLI page: lines typed like redis-cli, run in order on one connection of their own (rconn.session).

- split_args() follows redis-cli's quoting: "double quotes" with \\n \\t \\xHH escapes, 'single quotes' with only
  \\' escaped, a closing quote must end the argument.
- Before anything runs, every line is checked: commands that need a connection kept open (SUBSCRIBE, MONITOR) or
  that would break the session (AUTH, HELLO, QUIT) are refused; commands that wipe data or stop the server need
  a confirmation from the page; a read-only connection refuses writes (COMMAND INFO flags).
- Replies are returned as a small typed tree, which the page draws the way redis-cli does.
"""
import re
import time

import redis

from app.rconn import Status, describe, enc

MAX_LINES = 100
MAX_ITEMS = 2000              # array elements sent to the page, per array
MAX_TEXT = 256 * 1024         # characters of one string reply sent to the page

# Commands whose subcommand matters ("CONFIG SET" vs "CONFIG GET").
CONTAINERS = {"ACL", "CLIENT", "CLUSTER", "COMMAND", "CONFIG", "FUNCTION", "LATENCY", "MEMORY", "MODULE", "OBJECT",
              "PUBSUB", "SCRIPT", "SLOWLOG", "XGROUP", "XINFO"}

BLOCKED = {
    **dict.fromkeys(["SUBSCRIBE", "PSUBSCRIBE", "SSUBSCRIBE", "UNSUBSCRIBE", "PUNSUBSCRIBE", "SUNSUBSCRIBE",
                     "MONITOR"], "cần giữ kết nối mở để nhận tin liên tục; trang này chạy lệnh rồi đóng kết nối"),
    **dict.fromkeys(["SYNC", "PSYNC", "REPLCONF"], "là lệnh nội bộ của replica"),
    "AUTH": "đổi tài khoản Redis trong cấu hình kết nối",
    "HELLO": "trang này nói chuyện với Redis bằng RESP2",
    "QUIT": "trang tự đóng kết nối sau mỗi lần chạy",
    "RESET": "trang tự đóng kết nối sau mỗi lần chạy",
    "CLIENT REPLY": "tắt trả lời thì trang không đọc được kết quả",
}

CONFIRM = {
    "FLUSHALL": "xoá toàn bộ dữ liệu của mọi database",
    "FLUSHDB": "xoá toàn bộ key của database đang chọn",
    "SHUTDOWN": "tắt Redis server",
    "DEBUG": "lệnh gỡ lỗi, có thể làm treo hoặc sập server",
    "KEYS": "duyệt mọi key trong một lệnh, chặn server khi database lớn (nên dùng SCAN)",
    "SWAPDB": "hoán đổi toàn bộ dữ liệu của hai database",
    "MIGRATE": "chuyển key sang server khác",
    "REPLICAOF": "biến server thành replica: dữ liệu hiện có bị thay",
    "SLAVEOF": "biến server thành replica: dữ liệu hiện có bị thay",
    "FAILOVER": "đổi vai master/replica",
    "SAVE": "ghi RDB đồng bộ, chặn server tới khi xong",
    "CONFIG SET": "đổi cấu hình đang chạy của server",
    "CONFIG REWRITE": "ghi đè file cấu hình của server",
    "CONFIG RESETSTAT": "xoá số liệu thống kê của server",
    "SCRIPT FLUSH": "xoá mọi script Lua đã nạp",
    "FUNCTION FLUSH": "xoá mọi function",
    "FUNCTION DELETE": "xoá một thư viện function",
    "FUNCTION RESTORE": "thay thư viện function",
    "ACL SETUSER": "đổi quyền người dùng Redis",
    "ACL DELUSER": "xoá người dùng Redis",
    "ACL LOAD": "nạp lại toàn bộ người dùng Redis từ file",
    "MODULE LOAD": "nạp module vào server",
    "MODULE LOADEX": "nạp module vào server",
    "MODULE UNLOAD": "gỡ module khỏi server",
    "CLIENT KILL": "ngắt kết nối của client khác",
    "CLIENT PAUSE": "tạm dừng mọi client",
    "CLUSTER RESET": "đặt lại node cluster",
    "CLUSTER FAILOVER": "đổi vai trong cluster",
    "CLUSTER FORGET": "bỏ một node khỏi cluster",
}

# Refused on a read-only connection even though COMMAND INFO does not flag them "write".
ADMIN_WRITES = {
    "SHUTDOWN", "DEBUG", "SAVE", "BGSAVE", "BGREWRITEAOF", "REPLICAOF", "SLAVEOF", "FAILOVER", "MIGRATE",
    "PUBLISH", "SPUBLISH", "EVAL", "EVALSHA", "FCALL", "CONFIG SET", "CONFIG REWRITE", "CONFIG RESETSTAT",
    "ACL SETUSER", "ACL DELUSER", "ACL LOAD", "ACL SAVE", "CLIENT KILL", "CLIENT PAUSE", "CLIENT NO-EVICT",
    "SLOWLOG RESET", "LATENCY RESET", "MEMORY PURGE", "MODULE LOAD", "MODULE LOADEX", "MODULE UNLOAD",
    "SCRIPT FLUSH", "SCRIPT KILL", "SCRIPT LOAD", "FUNCTION LOAD", "FUNCTION DELETE", "FUNCTION FLUSH",
    "FUNCTION RESTORE", "FUNCTION KILL", "CLUSTER RESET", "CLUSTER FAILOVER", "CLUSTER FORGET",
}
WRITE_FLAGS = {"write", "may_replicate"}

ESCAPES = {ord("n"): b"\n", ord("r"): b"\r", ord("t"): b"\t", ord("b"): b"\b", ord("a"): b"\a"}
HEX = re.compile(rb"[0-9a-fA-F]{2}")


class LineError(ValueError):
    def __init__(self, line_no: int, message: str) -> None:
        super().__init__(f"Dòng {line_no}: {message}")
        self.line_no = line_no


def split_args(line: str) -> list[bytes]:
    """Arguments of one line, the way redis-cli splits them. ValueError on unbalanced quotes."""
    data = line.encode("utf-8")
    n, i, out = len(data), 0, []
    while True:
        while i < n and data[i] in b" \t\r\n\0":
            i += 1
        if i >= n:
            return out
        cur, quote = bytearray(), None
        while True:
            if quote is None:
                if i >= n or data[i] in b" \t\r\n\0":
                    break
                if data[i] in b"\"'":
                    quote = data[i]
                else:
                    cur.append(data[i])
                i += 1
                continue
            if i >= n:
                raise ValueError("thiếu dấu " + chr(quote) + " đóng")
            c = data[i]
            if quote == ord('"') and c == ord("\\") and i + 1 < n:
                if data[i + 1] == ord("x") and HEX.fullmatch(data[i + 2:i + 4]):
                    cur.append(int(data[i + 2:i + 4], 16))
                    i += 4
                else:
                    cur += ESCAPES.get(data[i + 1], bytes([data[i + 1]]))
                    i += 2
                continue
            if quote == ord("'") and c == ord("\\") and i + 1 < n and data[i + 1] == ord("'"):
                cur.append(ord("'"))
                i += 2
                continue
            if c == quote:
                if i + 1 < n and data[i + 1] not in b" \t\r\n\0":
                    raise ValueError("sau dấu " + chr(quote) + " đóng phải là khoảng trắng")
                i += 1
                quote = None
                break
            cur.append(c)
            i += 1
        out.append(bytes(cur))


def command_name(args: list[bytes]) -> str:
    """"GET", or "CONFIG SET" for a container command."""
    name = args[0].decode("utf-8", "replace").upper()
    if name in CONTAINERS and len(args) > 1:
        return f"{name} {args[1].decode('utf-8', 'replace').upper()}"
    return name


def parse_lines(lines: list[str]) -> list[tuple[int, str, list[bytes]]]:
    """(line number, source line, args) of every line that is a command: blank lines and # comments skipped."""
    out = []
    for no, line in enumerate(lines, 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or stripped.startswith("//"):
            continue
        try:
            args = split_args(stripped)
        except ValueError as e:
            raise LineError(no, str(e)) from None
        if args:
            out.append((no, stripped, args))
    if len(out) > MAX_LINES:
        raise LineError(out[MAX_LINES][0], f"chạy tối đa {MAX_LINES} lệnh một lần")
    return out


def blocked_reason(args: list[bytes]) -> str | None:
    name = command_name(args)
    return BLOCKED.get(name) or BLOCKED.get(name.split(" ")[0])


def confirm_reason(args: list[bytes]) -> str | None:
    name = command_name(args)
    return CONFIRM.get(name) or (CONFIRM.get(name.split(" ")[0]) if " " not in name else None)


class FlagCache:
    """COMMAND INFO flags per command, per server, kept for the life of the process."""

    def __init__(self) -> None:
        self._flags: dict[tuple, set[str] | None] = {}

    def flags(self, server: tuple, r: redis.Redis, args: list[bytes]) -> set[str] | None:
        name = command_name(args).lower().replace(" ", "|")
        key = (server, name)
        if key not in self._flags:
            try:
                reply = r.execute_command("COMMAND", "INFO", name)
                info = reply[0] if reply else None
                self._flags[key] = {f.decode().lower() for f in info[2]} if info else set()
            except (redis.ResponseError, IndexError, TypeError):
                return None
        return self._flags[key]


def write_reason(flags: set[str] | None, args: list[bytes]) -> str | None:
    """Why a read-only connection refuses this command, or None if it may run."""
    name = command_name(args)
    if name in ADMIN_WRITES or name.split(" ")[0] in ADMIN_WRITES:
        return "lệnh quản trị hoặc chạy script"
    if flags is None:
        return "không đọc được COMMAND INFO để biết lệnh có ghi hay không"
    if flags & WRITE_FLAGS:
        return "lệnh ghi dữ liệu"
    return None


# ---- replies ------------------------------------------------------------------------------------------------
def render(value, depth: int = 0) -> dict:
    if isinstance(value, Status):
        return {"t": "status", "v": value.decode("utf-8", "replace")}
    if isinstance(value, Exception):
        return {"t": "error", "v": str(value)}
    if value is None:
        return {"t": "nil"}
    if isinstance(value, bool):
        return {"t": "int", "v": int(value)}
    if isinstance(value, int):
        return {"t": "int", "v": value}
    if isinstance(value, float):
        return {"t": "str", "v": repr(value)}
    if isinstance(value, bytes):
        shown = enc(value)
        binary = not isinstance(shown, str)
        s = shown["text"] if binary else shown
        out = {"t": "str", "v": s[:MAX_TEXT]}
        if binary:
            out["bin"] = True
        if len(s) > MAX_TEXT:
            out["cut"] = len(s) - MAX_TEXT
        return out
    if isinstance(value, (list, tuple)):
        out = {"t": "arr", "v": [render(v, depth + 1) for v in value[:MAX_ITEMS]]}
        if len(value) > MAX_ITEMS:
            out["more"] = len(value) - MAX_ITEMS
        return out
    return {"t": "str", "v": str(value)}


def run(conn: dict, r: redis.Redis, db: int, commands: list[tuple[int, str, list[bytes]]]) -> dict:
    """Run checked commands in order on session `r`. A dropped connection stops the run (later lines skipped)."""
    results, current, in_multi = [], db, False
    for no, line, args in commands:
        name = command_name(args)
        cmd = args[0].decode() if args[0].isascii() else args[0]
        started = time.perf_counter()
        stop = False
        try:
            reply = render(r.execute_command(cmd, *args[1:]))
        except redis.ResponseError as e:
            reply = {"t": "error", "v": str(e)}
        except (redis.ConnectionError, redis.TimeoutError) as e:
            reply, stop = {"t": "error", "v": describe(e, conn)}, True
        ms = round((time.perf_counter() - started) * 1000, 2)
        ok = reply["t"] != "error"
        if ok and name == "SELECT":
            current = int(args[1])
        elif ok and name == "MULTI":
            in_multi = True
        elif name in ("EXEC", "DISCARD"):
            in_multi = False
        results.append({"line": no, "command": line, "reply": reply, "ms": ms})
        if stop:
            break
    if in_multi:
        try:
            r.execute_command("DISCARD")
            results.append({"line": None, "command": "DISCARD", "ms": 0,
                            "reply": {"t": "status", "v": "OK (trang tự huỷ MULTI chưa EXEC)"}})
        except redis.RedisError:
            pass
    return {"results": results, "db": current}


# ---- command docs (hints and completion) --------------------------------------------------------------------
def _map(flat) -> dict:
    if not isinstance(flat, list):
        return {}
    return {k.decode() if isinstance(k, bytes) else str(k): v for k, v in zip(flat[::2], flat[1::2])}


def _s(v) -> str:
    return v.decode("utf-8", "replace") if isinstance(v, bytes) else ("" if v is None else str(v))


def format_arg(arg: dict) -> str:
    """One argument of COMMAND DOCS as redis.io writes it: key [key ...], [EX seconds | PX milliseconds]..."""
    kind, token = _s(arg.get("type")), _s(arg.get("token"))
    flags = {_s(f) for f in arg.get("flags") or []}
    if kind == "pure-token":
        s = token
    elif kind in ("oneof", "block"):
        subs = [format_arg(_map(a)) for a in arg.get("arguments") or []]
        s = (" | " if kind == "oneof" else " ").join(subs)
        if token:
            s = f"{token} {s}"
        if kind == "oneof" and "optional" not in flags and len(subs) > 1:
            s = f"<{s}>"
    else:
        s = _s(arg.get("display_text") or arg.get("name"))
        if token:
            s = f"{token} {s}"
    if "multiple" in flags:
        s = f"{s} [{s} ...]" if "multiple_token" in flags or not token else f"{s} [{s.split(' ', 1)[-1]} ...]"
    if "optional" in flags:
        s = f"[{s}]"
    return s


def syntax(name: str, doc: dict) -> str:
    args = [format_arg(_map(a)) for a in doc.get("arguments") or []]
    return " ".join([name] + args)


def command_docs(r: redis.Redis) -> list[dict]:
    """Every command with summary and syntax (COMMAND DOCS, Redis 7+), plus names only from COMMAND LIST for
    commands without docs. Sorted by name."""
    out: dict[str, dict] = {}

    def add(name: str, doc: dict) -> None:
        out[name] = {"name": name, "summary": _s(doc.get("summary")), "since": _s(doc.get("since")),
                     "group": _s(doc.get("group")), "syntax": syntax(name, doc)}
        for sub, subdoc in _map(doc.get("subcommands")).items():
            add(sub.replace("|", " ").upper(), _map(subdoc))

    try:
        for name, doc in _map(r.execute_command("COMMAND", "DOCS")).items():
            add(name.upper(), _map(doc))
    except redis.ResponseError:
        pass
    try:
        for name in r.execute_command("COMMAND", "LIST"):
            n = _s(name).upper()
            out.setdefault(n, {"name": n, "summary": "", "since": "", "group": "", "syntax": n})
    except redis.ResponseError:
        pass
    return sorted(out.values(), key=lambda d: d["name"])
