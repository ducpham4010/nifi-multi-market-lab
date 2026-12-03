"""Talking to the Redis servers configured on the page.

- Every client here is "raw": redis-py's response callbacks are switched off, so a reply is exactly what the server
  sent (bytes, int, None, lists). The app decodes what it shows itself, and binary data survives.
- Pages that browse and edit keys share one small pool per (connection, database). Editing a connection on the page
  changes its revision and the next request gets a fresh pool.
- The CLI and connection checks open one connection, use it, and close it (session()). SELECT, MULTI, CLIENT
  SETNAME... therefore never leak into a pooled connection.
"""
import base64
import contextlib
import threading

import redis
from redis._parsers import _RESP2Parser
from redis.backoff import NoBackoff
from redis.retry import Retry
from redis.utils import SENTINEL

CONNECT_TIMEOUT = 5
COMMAND_TIMEOUT = 15
CLIENT_NAME = "redis-ui"

# Type names from TYPE -> what the page calls them. Module types have odd names.
KINDS = {
    "string": "string", "hash": "hash", "list": "list", "set": "set", "zset": "zset", "stream": "stream",
    "ReJSON-RL": "json", "TSDB-TYPE": "timeseries", "vectorset": "vectorset", "MBbloom--": "bloom",
    "MBbloomCF": "cuckoo", "TopK-TYPE": "topk", "CMSk-TYPE": "cms", "TDIS-TYPE": "tdigest",
}


def kind_of(type_name: str) -> str:
    return KINDS.get(type_name, "other")


class Status(bytes):
    """A simple-string reply (+OK), told apart from a bulk string ($2 OK): redis-cli shows OK, not "OK"."""


class CliParser(_RESP2Parser):
    """RESP2 parser that marks simple strings as Status; anything else goes to redis-py's own code."""

    def _read_response(self, disable_decoding=False, timeout=SENTINEL):
        pos = self._buffer.get_pos()
        raw = self._buffer.readline(timeout=timeout)
        if raw[:1] == b"+":
            return Status(raw[1:])
        self._buffer.rewind(pos)
        return super()._read_response(disable_decoding=disable_decoding, timeout=timeout)


# ---- values on the wire -------------------------------------------------------------------------------------
def enc(data: bytes):
    """Bytes for JSON: a str when they are UTF-8, else {"b64": ..., "text": ...} (text with \\x escapes, for
    display). The page sends the same object back to name a binary key, field or member exactly."""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return {"b64": base64.b64encode(data).decode(), "text": data.decode("utf-8", "backslashreplace")}


def dec(value) -> bytes:
    if isinstance(value, str):
        return value.encode("utf-8")
    if isinstance(value, dict) and isinstance(value.get("b64"), str):
        return base64.b64decode(value["b64"], validate=True)
    raise ValueError("giá trị phải là chuỗi hoặc {\"b64\": ...}")


def text(data) -> str:
    if isinstance(data, bytes):
        return data.decode("utf-8", "replace")
    return "" if data is None else str(data)


# ---- errors -------------------------------------------------------------------------------------------------
class Unreachable(Exception):
    """Redis could not be reached or refused the login: the page shows the message (HTTP 502)."""


def describe(exc: Exception, conn: dict | None = None) -> str:
    where = f"{conn['host']}:{conn['port']}" if conn else "Redis"
    msg = str(exc)
    low = msg.lower()
    if isinstance(exc, redis.AuthenticationError) or "wrongpass" in low or "invalid username-password" in low:
        return "Sai tên đăng nhập hoặc mật khẩu Redis"
    if msg.startswith("NOAUTH") or "authentication required" in low:
        return "Redis yêu cầu mật khẩu (NOAUTH): điền mật khẩu trong cấu hình kết nối"
    if isinstance(exc, redis.TimeoutError):
        if "connect" in low:
            return f"Không kết nối được tới {where} trong {CONNECT_TIMEOUT} giây"
        return f"Redis không trả lời trong {COMMAND_TIMEOUT} giây"
    if any(s in low for s in ("name or service not known", "nodename nor servname", "name resolution",
                              "no address associated", "getaddrinfo failed")):
        return f"Không tìm thấy máy {conn['host'] if conn else ''} (DNS)".replace("  ", " ")
    if "connection refused" in low:
        return f"{where} từ chối kết nối: Redis có chạy ở cổng này không?"
    if "ssl" in low or "certificate" in low or "tls" in low:
        return f"Lỗi TLS với {where}: {msg}"
    if "connection reset" in low or "closed by server" in low or "connection closed" in low:
        return f"{where} đóng kết nối (máy chủ có bật TLS mà kết nối chưa bật?)"
    return f"Lỗi kết nối {where}: {msg}"


# ---- clients ------------------------------------------------------------------------------------------------
def connection_kwargs(conn: dict, db: int) -> dict:
    kw = {
        "host": conn["host"], "port": int(conn["port"]), "db": db,
        "username": conn.get("username") or None, "password": conn.get("password") or None,
        "socket_connect_timeout": CONNECT_TIMEOUT, "socket_timeout": COMMAND_TIMEOUT,
        "client_name": CLIENT_NAME,
        # RESP2 on purpose: redis-py 8 would otherwise negotiate RESP3 (maps, sets), and replies here are read raw.
        "protocol": 2,
    }
    if conn.get("tls"):
        verify = conn.get("tls_verify", True)
        kw.update(connection_class=redis.SSLConnection, ssl_cert_reqs="required" if verify else "none",
                  ssl_check_hostname=bool(verify))
    return kw


def _raw(client: redis.Redis) -> redis.Redis:
    client.response_callbacks = {}
    return client


class Pools:
    """One BlockingConnectionPool per (connection id, database), rebuilt when the connection is edited."""

    def __init__(self) -> None:
        self._pools: dict[tuple[str, int], tuple[tuple, redis.BlockingConnectionPool]] = {}
        self._lock = threading.Lock()

    def client(self, conn: dict, db: int) -> redis.Redis:
        key = (conn["id"], db)
        version = (conn.get("updated_at"), conn.get("revision", 0))
        with self._lock:
            found = self._pools.get(key)
            if found is None or found[0] != version:
                if found:
                    found[1].disconnect()
                # One retry on a dropped connection (Redis restarted), none on a timeout: the command may have run.
                pool = redis.BlockingConnectionPool(
                    max_connections=8, timeout=CONNECT_TIMEOUT, health_check_interval=30,
                    retry=Retry(NoBackoff(), 1, supported_errors=(redis.ConnectionError,)),
                    **connection_kwargs(conn, db))
                self._pools[key] = (version, pool)
            pool = self._pools[key][1]
        return _raw(redis.Redis(connection_pool=pool))

    def drop(self, cid: str) -> None:
        with self._lock:
            for key in [k for k in self._pools if k[0] == cid]:
                self._pools.pop(key)[1].disconnect()

    def close(self) -> None:
        with self._lock:
            for _, pool in self._pools.values():
                pool.disconnect()
            self._pools.clear()


@contextlib.contextmanager
def session(conn: dict, db: int, cli: bool = False):
    """One connection of its own, closed afterwards. cli=True marks simple-string replies (Status)."""
    kw = connection_kwargs(conn, db)
    if cli:
        kw["parser_class"] = CliParser
    pool = redis.ConnectionPool(max_connections=1, retry=Retry(NoBackoff(), 0), **kw)
    try:
        client = _raw(redis.Redis(connection_pool=pool, single_connection_client=True))
    except Exception:
        pool.disconnect()
        raise
    try:
        yield client
    finally:
        client.close()
        pool.disconnect()
