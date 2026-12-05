"""redis-ui: browse and edit Redis keys, run commands, watch a server, from the browser.

Redis connections are added on the page (host, port, account, TLS, read-only...) and kept with redis-ui's own
accounts in DATA_DIR/redis-ui.json (app/store.py): nothing about Redis comes from environment variables.

The browser part is one page (static/index.html, hash routes #/ket-noi, #/c/<id>/keys, #/c/<id>/cli,
#/c/<id>/tong-quan, #/tai-khoan) behind the login page (static/login.html), which also creates the first account.
Every page and API needs a redis-ui account: a session cookie from the login page, or HTTP Basic for scripts.

Run with the factory: uvicorn --factory app.main:make_app (DATA_DIR defaults to ./data).
"""
import logging
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import quote, urlsplit

import redis
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

from app import auth, cli, info, keys, rconn, sample
from app.store import Exists, Store

SERVICE = "redis-ui"
STATIC = Path(__file__).parent / "static"
PUBLIC = ("/healthz", "/login", "/api/login", "/api/logout", "/api/setup")
SAFE_METHODS = ("GET", "HEAD", "OPTIONS")
NO_CACHE = ("/", "/login")                     # plus /static/: revalidate (ETag), so a new image shows at once
COLORS = ("blue", "teal", "green", "amber", "orange", "red", "pink", "violet", "gray")
BYTES_ARGS = ("field", "value", "member", "old", "expect")
DOCS_SECONDS = 600

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger(SERVICE)


# ---- request bodies -----------------------------------------------------------------------------------------
class LoginIn(BaseModel):
    username: str = Field(max_length=40)
    password: str = Field(max_length=200)
    remember: bool = False


class AccountIn(BaseModel):
    username: str = Field(max_length=40)
    password: str = Field(max_length=200)


class PasswordIn(BaseModel):
    current: str = Field(max_length=200)
    new: str = Field(max_length=200)


class ConnectionIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    host: str = Field(min_length=1, max_length=253)
    port: int = Field(6379, ge=1, le=65535)
    db: int = Field(0, ge=0, le=10000)
    username: str | None = Field(None, max_length=128)
    password: str | None = Field(None, max_length=1024)    # on update: None keeps the stored one, "" removes it
    tls: bool = False
    tls_verify: bool = True
    readonly: bool = False
    color: str = "blue"

    @field_validator("name", "host", "username")
    @classmethod
    def strip(cls, v):
        return v.strip() if isinstance(v, str) else v

    @field_validator("host")
    @classmethod
    def plain_host(cls, v):
        if not v or any(c in v for c in " /@?#") or "://" in v:
            raise ValueError("chỉ ghi tên máy hoặc IP, không kèm redis:// hay cổng")
        return v

    @field_validator("color")
    @classmethod
    def known_color(cls, v):
        return v if v in COLORS else "blue"


class TestIn(ConnectionIn):
    name: str = Field("", max_length=60)
    id: str | None = None                                   # editing a saved connection: its password if none typed


class Bin(BaseModel):
    b64: str
    text: str | None = None


Value = str | Bin


class KeyIn(BaseModel):
    db: int = Field(ge=0, le=10000)
    key: Value


class ValueIn(KeyIn):
    kind: Literal["string", "json"]
    value: Value


class EditIn(KeyIn):
    kind: str
    op: str
    args: dict[str, Any] = {}


class CreateIn(KeyIn):
    kind: str
    ttl: int | None = Field(None, ge=1, le=10**10)
    value: Value | None = None                             # string, json
    values: list[Value] = []                               # list, set
    fields: list[tuple[Value, Value]] = []                 # hash, stream (first entry)
    scored: list[tuple[Value, str]] = []                   # zset: (member, score)


class RenameIn(KeyIn):
    new: Value
    overwrite: bool = False


class TtlIn(KeyIn):
    ttl: int | None = Field(None, ge=1, le=10**10)          # seconds; None = no expiry


class DeleteIn(BaseModel):
    db: int = Field(ge=0, le=10000)
    keys: list[Value] = Field(min_length=1, max_length=1000)


class CliIn(BaseModel):
    db: int = Field(ge=0, le=10000)
    lines: list[str] = Field(max_length=500)
    confirm: bool = False


class DbIn(BaseModel):
    db: int = Field(ge=0, le=10000)


# ---- helpers ------------------------------------------------------------------------------------------------
def safe_next(target: str | None) -> str:
    """Where to go after logging in: a path of this site only (no //host, no scheme)."""
    if target and target.startswith("/") and not target.startswith("//") and "\\" not in target:
        return target
    return "/"


def same_origin(request: Request) -> bool:
    """Browsers send Origin with every POST/PUT/DELETE. A request carrying another site's Origin is refused
    (cross-site request forgery with the session cookie); scripts that send no Origin are fine."""
    origin = request.headers.get("origin")
    if origin is None:
        return True
    hosts = {request.headers.get("host"), request.headers.get("x-forwarded-host")} - {None}
    return urlsplit(origin).netloc in hosts


def public(conn: dict) -> dict:
    out = {k: v for k, v in conn.items() if k != "password"}
    out["has_password"] = bool(conn.get("password"))
    return out


def as_bytes(value) -> bytes:
    try:
        return rconn.dec(value.model_dump() if isinstance(value, Bin) else value)
    except (ValueError, UnicodeEncodeError) as e:
        raise HTTPException(422, f"Giá trị không hợp lệ: {e}") from None


def key_param(k: str | None, kb: str | None) -> bytes:
    if kb is not None:
        return as_bytes({"b64": kb})
    if k is None:
        raise HTTPException(422, "Thiếu tên key (k hoặc kb)")
    return as_bytes(k)


def edit_args(raw: dict) -> dict:
    out = {}
    for name, v in raw.items():
        if name in BYTES_ARGS:
            out[name] = None if v is None else as_bytes(v)
        elif name in ("values", "members"):
            out[name] = [as_bytes(x) for x in v]
        elif name == "fields":
            out[name] = [(as_bytes(f), as_bytes(x)) for f, x in v]
        elif name in ("score", "id", "ts"):
            out[name] = None if v is None else str(v)
        elif name == "index":
            out[name] = int(v)
    return out


def make_app(data_dir: str | os.PathLike | None = None) -> FastAPI:
    store = Store(data_dir or os.getenv("DATA_DIR", "data"))
    pools = rconn.Pools()
    throttle = auth.Throttle()
    flag_cache = cli.FlagCache()
    docs_cache: dict[tuple, tuple[float, list]] = {}

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        log.info("data in %s, %d account(s), %d connection(s)", store.path, len(store.users()),
                 len(store.connections()))
        yield
        pools.close()

    app = FastAPI(title=SERVICE, lifespan=lifespan)
    app.state.store = store
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    def current_user(request: Request, users: dict[str, str]) -> str | None:
        return (auth.user_from_session(store.secret, request.cookies.get(auth.COOKIE), users)
                or auth.user_from_header(request.headers.get("authorization"), users))

    @app.middleware("http")
    async def login_required(request: Request, call_next):
        path = request.url.path
        if request.method not in SAFE_METHODS and not same_origin(request):
            return JSONResponse({"detail": "Yêu cầu gửi từ trang khác bị chặn"}, status_code=403)
        if path not in PUBLIC and not path.startswith("/static/"):
            user = current_user(request, store.users())
            if user is None:
                if path.startswith("/api/"):
                    return JSONResponse({"detail": "Phiên đăng nhập đã hết hoặc chưa đăng nhập"}, status_code=401)
                return RedirectResponse(f"/login?next={quote(path)}", status_code=303)
            request.state.user = user
        response = await call_next(request)
        if path in NO_CACHE or path.startswith("/static/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    # ---- errors from Redis and from the key browser ---------------------------------------------------------
    def conn_of(request: Request) -> dict | None:
        return getattr(request.state, "conn", None)

    @app.exception_handler(redis.ConnectionError)
    @app.exception_handler(redis.TimeoutError)
    def unreachable(request: Request, exc: Exception):
        return JSONResponse({"detail": rconn.describe(exc, conn_of(request))}, status_code=502)

    @app.exception_handler(redis.ResponseError)
    def redis_error(request: Request, exc: redis.ResponseError):
        msg = str(exc)
        if msg.startswith(("NOAUTH", "WRONGPASS")):
            return JSONResponse({"detail": rconn.describe(exc, conn_of(request))}, status_code=502)
        return JSONResponse({"detail": f"Redis báo lỗi: {msg}"}, status_code=400)

    @app.exception_handler(keys.Missing)
    def missing(request: Request, exc: keys.Missing):
        return JSONResponse({"detail": "Key không còn: đã bị xoá hoặc hết hạn"}, status_code=404)

    @app.exception_handler(keys.Conflict)
    def conflict(request: Request, exc: keys.Conflict):
        return JSONResponse({"detail": str(exc), **exc.extra}, status_code=409)

    @app.exception_handler(keys.Invalid)
    def invalid(request: Request, exc: keys.Invalid):
        return JSONResponse({"detail": str(exc)}, status_code=422)

    # ---- pages ----------------------------------------------------------------------------------------------
    @app.get("/healthz")
    def healthz():
        return {"status": "ok", "service": SERVICE}

    @app.get("/", include_in_schema=False)
    def index():
        return FileResponse(STATIC / "index.html")

    @app.get("/login", include_in_schema=False)
    def login_page(request: Request):
        if current_user(request, store.users()):
            return RedirectResponse(safe_next(request.query_params.get("next")), status_code=303)
        return FileResponse(STATIC / "login.html")

    # ---- accounts -------------------------------------------------------------------------------------------
    def set_cookie(response: Response, user: str, remember: bool) -> None:
        seconds = auth.REMEMBER_SECONDS if remember else auth.SESSION_SECONDS
        value = auth.make_session(store.secret, user, store.users()[user], seconds)
        response.set_cookie(auth.COOKIE, value, max_age=seconds if remember else None, httponly=True,
                            samesite="lax", path="/")

    def check_account(body: AccountIn) -> None:
        if not auth.USER_RE.match(body.username):
            raise HTTPException(422, "Tên đăng nhập gồm chữ thường không dấu, số và . _ - (tối đa 40 ký tự)")
        if problem := auth.password_problem(body.password):
            raise HTTPException(422, problem)

    @app.get("/api/setup")
    def setup_needed():
        return {"needed": not store.users()}

    @app.post("/api/setup")
    def setup(body: AccountIn, response: Response):
        check_account(body)
        try:
            store.add_user(body.username, auth.hash_password(body.password), by=None, only_if_none=True)
        except Exists:
            raise HTTPException(409, "Đã có tài khoản: đăng nhập bằng tài khoản đó") from None
        log.info("first account %s created", body.username)
        set_cookie(response, body.username, remember=False)
        return {"user": body.username}

    @app.post("/api/login")
    def login(body: LoginIn, response: Response):
        user = body.username.strip().lower()
        wait = throttle.wait(user)
        if wait:
            raise HTTPException(429, f"Sai mật khẩu nhiều lần: thử lại sau {wait} giây")
        users = store.users()
        if not users:
            raise HTTPException(409, "Chưa có tài khoản nào: tải lại trang để tạo tài khoản đầu tiên")
        if not auth.check_login(user, body.password, users):
            throttle.fail(user)
            raise HTTPException(401, "Sai tên đăng nhập hoặc mật khẩu")
        throttle.reset(user)
        set_cookie(response, user, body.remember)
        return {"user": user}

    @app.post("/api/logout")
    def logout(response: Response):
        response.delete_cookie(auth.COOKIE, path="/")
        return {"ok": True}

    @app.get("/api/me")
    def me(request: Request):
        return {"user": request.state.user, "service": SERVICE,
                "version": os.getenv("APP_VERSION", "dev"), "revision": os.getenv("APP_REVISION", "")[:8]}

    @app.post("/api/account/password")
    def change_password(body: PasswordIn, request: Request, response: Response):
        user = request.state.user
        if not auth.verify_password(body.current, store.users()[user]):
            raise HTTPException(422, "Mật khẩu hiện tại không đúng")
        if problem := auth.password_problem(body.new):
            raise HTTPException(422, problem)
        store.set_password(user, auth.hash_password(body.new))
        set_cookie(response, user, remember=False)              # the old cookie no longer verifies
        return {"ok": True}

    @app.get("/api/users")
    def list_users():
        return {"items": store.user_list()}

    @app.post("/api/users", status_code=201)
    def add_user(body: AccountIn, request: Request):
        check_account(body)
        try:
            store.add_user(body.username, auth.hash_password(body.password), by=request.state.user)
        except Exists:
            raise HTTPException(409, "Đã có tài khoản tên này") from None
        return {"user": body.username}

    @app.delete("/api/users/{name}")
    def delete_user(name: str, request: Request):
        if name == request.state.user:
            raise HTTPException(422, "Không tự xoá tài khoản đang đăng nhập")
        if not store.delete_user(name):
            raise HTTPException(404, "Không có tài khoản này")
        return {"ok": True}

    # ---- connections ----------------------------------------------------------------------------------------
    def get_conn(cid: str, request: Request | None = None) -> dict:
        conn = store.connection(cid)
        if conn is None:
            raise HTTPException(404, "Không có kết nối này (đã bị xoá?)")
        if request is not None:
            request.state.conn = conn
        return conn

    def writable(conn: dict) -> None:
        if conn.get("readonly"):
            raise HTTPException(403, f"Kết nối \"{conn['name']}\" đang ở chế độ chỉ đọc")

    @app.get("/api/connections")
    def list_connections():
        return {"items": [public(c) for c in store.connections()], "colors": COLORS}

    @app.post("/api/connections", status_code=201)
    def add_connection(body: ConnectionIn, request: Request):
        return public(store.add_connection(body.model_dump(), by=request.state.user))

    @app.get("/api/connections/{cid}")
    def get_connection(cid: str):
        return public(get_conn(cid))

    @app.put("/api/connections/{cid}")
    def update_connection(cid: str, body: ConnectionIn, request: Request):
        get_conn(cid)
        fields = body.model_dump()
        if body.password is None:
            fields.pop("password")
        pools.drop(cid)
        return public(store.update_connection(cid, fields, by=request.state.user))

    @app.delete("/api/connections/{cid}")
    def delete_connection(cid: str):
        if not store.delete_connection(cid):
            raise HTTPException(404, "Không có kết nối này")
        pools.drop(cid)
        return {"ok": True}

    def probe(conn: dict) -> dict:
        try:
            with rconn.session(conn, conn.get("db") or 0) as r:
                return info.probe(r)
        except (redis.ConnectionError, redis.TimeoutError) as e:
            return {"ok": False, "error": rconn.describe(e, conn)}
        except redis.ResponseError as e:
            msg = str(e)
            if msg.startswith(("NOAUTH", "WRONGPASS")):
                return {"ok": False, "error": rconn.describe(e, conn)}
            return {"ok": False, "error": f"Redis báo lỗi: {msg}"}

    @app.post("/api/connections/test")
    def test_connection(body: TestIn):
        conn = body.model_dump()
        if body.id and body.password is None:
            saved = store.connection(body.id)
            conn["password"] = saved.get("password") if saved else None
        return probe(conn)

    @app.get("/api/connections/{cid}/probe")
    def probe_connection(cid: str):
        return probe(get_conn(cid))

    # ---- one connection: databases, keys --------------------------------------------------------------------
    Db = Annotated[int | None, Query(ge=0, le=10000)]

    def client(cid: str, db: int | None, request: Request) -> tuple[dict, redis.Redis]:
        conn = get_conn(cid, request)
        return conn, pools.client(conn, (conn.get("db") or 0) if db is None else db)

    @app.get("/api/c/{cid}/dbs")
    def dbs(cid: str, request: Request):
        _, r = client(cid, None, request)
        return keys.databases(r)

    @app.get("/api/c/{cid}/keys")
    def scan_keys(cid: str, request: Request, db: Db = None, cursor: str = "0",
                  match: Annotated[str | None, Query(max_length=1000)] = None,
                  type: Annotated[str | None, Query(max_length=40)] = None,
                  count: Annotated[int, Query(ge=1, le=2000)] = 200,
                  exact: Annotated[str | None, Query(max_length=1000)] = None):
        _, r = client(cid, db, request)
        if not cursor.isdigit():
            raise HTTPException(422, "cursor phải là số")
        return keys.scan(r, cursor, match or None, type or None, want=count,
                         exact=exact.encode() if exact else None)

    @app.get("/api/c/{cid}/key")
    def key_detail(cid: str, request: Request, db: Db = None, k: str | None = None, kb: str | None = None):
        _, r = client(cid, db, request)
        return keys.detail(r, key_param(k, kb))

    @app.get("/api/c/{cid}/key/raw")
    def key_raw(cid: str, request: Request, db: Db = None, k: str | None = None, kb: str | None = None):
        """The whole value of a string key as bytes (the detail sends MAX_STRING at most): copy and download."""
        _, r = client(cid, db, request)
        length, chunks = keys.string_chunks(r, key_param(k, kb))
        return StreamingResponse(chunks, media_type="application/octet-stream", headers={
            "Content-Length": str(length), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})

    @app.get("/api/c/{cid}/key/items")
    def key_items(cid: str, request: Request, kind: str, db: Db = None, k: str | None = None,
                  kb: str | None = None, cursor: str = "0",
                  match: Annotated[str | None, Query(max_length=1000)] = None, rev: bool = False,
                  geo: bool | None = None):
        _, r = client(cid, db, request)
        return keys.items(r, key_param(k, kb), kind, cursor, match or None, rev, geo)

    @app.put("/api/c/{cid}/key/value")
    def put_value(cid: str, body: ValueIn, request: Request):
        conn, r = client(cid, body.db, request)
        writable(conn)
        keys.set_value(r, as_bytes(body.key), body.kind, as_bytes(body.value))
        return {"ok": True}

    @app.post("/api/c/{cid}/key/edit")
    def edit_key(cid: str, body: EditIn, request: Request):
        conn, r = client(cid, body.db, request)
        writable(conn)
        try:
            return {"ok": True, **keys.edit(r, as_bytes(body.key), body.kind, body.op, edit_args(body.args))}
        except KeyError as e:
            raise HTTPException(422, f"Thiếu tham số {e}") from None
        except (TypeError, ValueError) as e:
            raise HTTPException(422, f"Tham số không hợp lệ: {e}") from None

    @app.post("/api/c/{cid}/key/create", status_code=201)
    def create_key(cid: str, body: CreateIn, request: Request):
        conn, r = client(cid, body.db, request)
        writable(conn)
        keys.create(r, as_bytes(body.key), body.kind, body.ttl, {
            "value": None if body.value is None else as_bytes(body.value),
            "values": [as_bytes(v) for v in body.values],
            "fields": [(as_bytes(f), as_bytes(v)) for f, v in body.fields],
            "members": [(as_bytes(m), s) for m, s in body.scored],
        })
        return {"ok": True}

    @app.post("/api/c/{cid}/key/rename")
    def rename_key(cid: str, body: RenameIn, request: Request):
        conn, r = client(cid, body.db, request)
        writable(conn)
        new = as_bytes(body.new)
        if not new:
            raise HTTPException(422, "Tên key mới đang trống")
        keys.rename(r, as_bytes(body.key), new, body.overwrite)
        return {"ok": True, "key": rconn.enc(new)}

    @app.post("/api/c/{cid}/key/ttl")
    def key_ttl(cid: str, body: TtlIn, request: Request):
        conn, r = client(cid, body.db, request)
        writable(conn)
        keys.set_ttl(r, as_bytes(body.key), body.ttl)
        return {"ok": True}

    @app.post("/api/c/{cid}/key/delete")
    def delete_keys(cid: str, body: DeleteIn, request: Request):
        conn, r = client(cid, body.db, request)
        writable(conn)
        return {"deleted": keys.delete(r, [as_bytes(k) for k in body.keys])}

    @app.post("/api/c/{cid}/sample")
    def write_sample(cid: str, body: DbIn, request: Request):
        conn, r = client(cid, body.db, request)
        writable(conn)
        return sample.write(r)

    # ---- CLI ------------------------------------------------------------------------------------------------
    @app.post("/api/c/{cid}/cli")
    def run_cli(cid: str, body: CliIn, request: Request):
        conn = get_conn(cid, request)
        try:
            commands = cli.parse_lines(body.lines)
        except cli.LineError as e:
            raise HTTPException(422, str(e)) from None
        if not commands:
            return {"results": [], "db": body.db}
        for no, _, args in commands:
            if reason := cli.blocked_reason(args):
                raise HTTPException(422, f"Dòng {no}: {cli.command_name(args)} không chạy ở đây: {reason}")
        need = [{"line": no, "command": cli.command_name(args), "reason": reason}
                for no, _, args in commands if (reason := cli.confirm_reason(args))]
        if need and not body.confirm:
            return JSONResponse({"detail": "Cần xác nhận trước khi chạy", "confirm": need}, status_code=409)
        with rconn.session(conn, body.db, cli=True) as r:
            if conn.get("readonly"):
                server = (conn["host"], conn["port"], conn.get("username"))
                for no, _, args in commands:
                    if reason := cli.write_reason(flag_cache.flags(server, r, args), args):
                        raise HTTPException(403, f"Dòng {no}: kết nối \"{conn['name']}\" chỉ đọc, không chạy "
                                                 f"{cli.command_name(args)} ({reason})")
            result = cli.run(conn, r, body.db, commands)
        if result["results"]:
            log.info("cli %s by %s: %s", conn["name"], request.state.user,
                     ", ".join(cli.command_name(a) for _, _, a in commands)[:300])
        return result

    @app.get("/api/c/{cid}/commands")
    def commands(cid: str, request: Request):
        conn, r = client(cid, None, request)
        key = (cid, conn.get("updated_at"), conn.get("revision", 0))
        cached = docs_cache.get(key)
        if cached is None or cached[0] < time.time() - DOCS_SECONDS:
            cached = (time.time(), cli.command_docs(r))
            docs_cache[key] = cached
        return {"items": cached[1]}

    # ---- server ---------------------------------------------------------------------------------------------
    @app.get("/api/c/{cid}/overview")
    def overview(cid: str, request: Request):
        _, r = client(cid, None, request)
        return info.overview(r)

    @app.get("/api/c/{cid}/metrics")
    def metrics(cid: str, request: Request):
        _, r = client(cid, None, request)
        return info.metrics(r)

    return app

