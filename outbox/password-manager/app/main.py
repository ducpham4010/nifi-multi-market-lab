"""password-manager: a self-hosted password manager. FastAPI serves the API and one page (static/).

Zero-knowledge: the browser derives two values from the master password (static/js/crypto.js):
- auth_key, sent at login and checked here against a salted hash (store.py);
- the wrapping key, which never leaves the browser. It decrypts the account's vault key, which decrypts the items.
The server keeps and returns ciphertext only: a copy of its database shows no password without a master password.

Start it with `python -m app` (__main__.py: HTTPS, self-signed unless a certificate is given).
"""
import base64
import binascii
import hashlib
import hmac
import logging
import os
import re
import threading
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi import Path as PathParam
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StringConstraints

from .store import Conflict, Full, NotFound, Store, User, prefs_of

SERVICE = "password-manager"
STATIC = Path(__file__).parent / "static"
COOKIE = "pm_session"
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
MAX_BODY = 32 * 1024 * 1024

DEFAULT_ITERATIONS = 600_000            # PBKDF2-SHA256, OWASP's figure for 2023 onwards
MIN_ITERATIONS = 100_000
MAX_ITERATIONS = 10_000_000

USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@-]{1,63}$")
B64 = r"^[A-Za-z0-9+/]+={0,2}$"
CIPHER = r"^1\.[A-Za-z0-9+/]+={0,2}$"   # "1." + base64(iv || AES-GCM ciphertext)
UUID = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"

Salt = Annotated[str, StringConstraints(min_length=20, max_length=88, pattern=B64)]
AuthKey = Annotated[str, StringConstraints(min_length=44, max_length=44, pattern=B64)]
Wrapped = Annotated[str, StringConstraints(max_length=400, pattern=CIPHER)]
Cipher = Annotated[str, StringConstraints(max_length=150_000, pattern=CIPHER)]
ItemId = Annotated[str, StringConstraints(pattern=UUID)]
Token = Annotated[str, StringConstraints(min_length=16, max_length=100, pattern=r"^[A-Za-z0-9_-]+$")]

SECURITY_HEADERS = {
    # No inline script or style, nothing from other sites: an injected <script> or a stolen page has nowhere to
    # run or to send to.
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
                               "connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; "
                               "frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
}

log = logging.getLogger(SERVICE)


# ---- request bodies -----------------------------------------------------------------------------------------
class Kdf(BaseModel):
    iterations: int = Field(ge=MIN_ITERATIONS, le=MAX_ITERATIONS)
    salt: Salt


class NewAccount(BaseModel):
    username: str = Field(max_length=64)
    kdf: Kdf
    auth_key: AuthKey
    wrapped_key: Wrapped


class UsernameIn(BaseModel):
    username: str = Field(max_length=200)


class LoginIn(BaseModel):
    username: str = Field(max_length=200)
    auth_key: AuthKey


class ItemIn(BaseModel):
    id: ItemId
    data: Cipher


class ItemUpdate(BaseModel):
    data: Cipher
    rev: int = Field(ge=1)


class BulkIn(BaseModel):
    items: list[ItemIn] = Field(min_length=1, max_length=500)


class PasswordIn(BaseModel):
    auth_key: AuthKey
    kdf: Kdf
    new_auth_key: AuthKey
    wrapped_key: Wrapped


class PrefsIn(BaseModel):
    lock_minutes: Literal[1, 5, 15, 30, 60, 240]
    clipboard_seconds: Literal[0, 15, 30, 60, 120]


class InviteIn(BaseModel):
    username: str = Field(max_length=64)
    is_admin: bool = False


class TokenIn(BaseModel):
    token: Token


class AcceptIn(BaseModel):
    token: Token
    kdf: Kdf
    auth_key: AuthKey
    wrapped_key: Wrapped


# ---- helpers ------------------------------------------------------------------------------------------------
class Throttle:
    """Failed logins per user name: LIMIT failures within WINDOW seconds block the name until the oldest failure
    leaves the window. Keyed by name rather than address: behind the lab Gateway (TLS passthrough) every client
    arrives from Envoy's address. Guessing is slow anyway: each guess costs the browser 600 000 PBKDF2 rounds."""

    LIMIT = 10
    WINDOW = 15 * 60
    MAX_KEYS = 10_000

    def __init__(self):
        self.fails: dict[str, deque] = {}
        self.lock = threading.Lock()

    def _trim(self, q: deque, t: float) -> None:
        while q and t - q[0] > self.WINDOW:
            q.popleft()

    def retry_after(self, key: str) -> int:
        t = time.monotonic()
        with self.lock:
            q = self.fails.get(key)
            if not q:
                return 0
            self._trim(q, t)
            return int(self.WINDOW - (t - q[0])) + 1 if len(q) >= self.LIMIT else 0

    def fail(self, key: str) -> None:
        t = time.monotonic()
        with self.lock:
            if len(self.fails) >= self.MAX_KEYS:
                for k in [k for k, q in self.fails.items() if not q or t - q[-1] > self.WINDOW]:
                    del self.fails[k]
                if len(self.fails) >= self.MAX_KEYS:
                    self.fails.clear()
            self.fails.setdefault(key, deque()).append(t)

    def clear(self, key: str) -> None:
        with self.lock:
            self.fails.pop(key, None)


def check_username(name: str) -> str:
    name = name.strip()
    if not USERNAME_RE.match(name):
        raise HTTPException(422, "Tên đăng nhập dài 2–64 ký tự: chữ không dấu, số và . _ @ -")
    return name


def key_bytes(value: str) -> bytes:
    try:
        raw = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(422, "auth_key không phải base64") from None
    if len(raw) != 32:
        raise HTTPException(422, "auth_key phải dài 32 byte")
    return raw


def same_origin(request: Request) -> bool:
    """Browsers send Origin with every POST/PUT/DELETE: another site's Origin is refused (cross-site request
    forgery). Scripts that send no Origin pass; the session cookie is SameSite=Strict as well."""
    origin = request.headers.get("origin")
    if origin is None:
        return True
    return urlsplit(origin).netloc == request.headers.get("host")


def body_size(request: Request) -> int:
    try:
        return int(request.headers.get("content-length") or 0)
    except ValueError:
        return MAX_BODY + 1


def client_of(request: Request) -> tuple[str | None, str | None]:
    return (request.client.host if request.client else None), request.headers.get("user-agent")


def account_payload(row) -> dict:
    """What the browser needs to open the vault after login: the wrapped vault key and the KDF settings (for a
    later change of master password)."""
    return {
        "user": {"id": row["id"], "username": row["username"], "is_admin": bool(row["is_admin"])},
        "kdf": {"iterations": row["kdf_iterations"], "salt": row["kdf_salt"]},
        "wrapped_key": row["wrapped_key"],
        "prefs": prefs_of(row["prefs"]),
    }


def make_app(data_dir: str | os.PathLike | None = None) -> FastAPI:
    store = Store(data_dir or os.getenv("DATA_DIR", "data"))
    throttle = Throttle()

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        log.info("data in %s, %d account(s)", store.path, store.user_count())
        yield
        store.close()

    app = FastAPI(title=SERVICE, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store = store
    app.state.throttle = throttle
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.middleware("http")
    async def guard(request: Request, call_next):
        if request.method not in SAFE_METHODS and not same_origin(request):
            response = JSONResponse({"detail": "Yêu cầu gửi từ trang khác bị chặn"}, status_code=403)
        elif body_size(request) > MAX_BODY:
            response = JSONResponse({"detail": "Dữ liệu gửi lên quá lớn"}, status_code=413)
        else:
            response = await call_next(request)
        for name, value in SECURITY_HEADERS.items():
            response.headers.setdefault(name, value)
        # The page and the API are never cached (a shared or back-button copy of a vault page is a leak); static
        # files are revalidated on every load so that a new release shows at once.
        response.headers["Cache-Control"] = "no-cache" if request.url.path.startswith("/static/") else "no-store"
        return response

    @app.exception_handler(Conflict)
    def conflict(_: Request, exc: Conflict):
        return JSONResponse({"detail": str(exc), **exc.extra}, status_code=409)

    @app.exception_handler(NotFound)
    def not_found(_: Request, exc: NotFound):
        return JSONResponse({"detail": str(exc) or "Không tìm thấy (có thể đã bị xoá)"}, status_code=404)

    @app.exception_handler(Full)
    def full(_: Request, exc: Full):
        return JSONResponse({"detail": str(exc)}, status_code=409)

    # ---- session ---------------------------------------------------------------------------------------------
    def current(request: Request) -> User:
        token = request.cookies.get(COOKIE)
        user = store.session_user(token) if token else None
        if user is None:
            raise HTTPException(401, "Phiên đã hết: hãy mở khoá lại")
        request.state.token = token
        return user

    Me = Annotated[User, Depends(current)]

    def admin(user: Me) -> User:
        if not user.is_admin:
            raise HTTPException(403, "Chỉ quản trị viên được làm việc này")
        return user

    Admin = Annotated[User, Depends(admin)]

    def start_session(response: Response, user_id: int) -> None:
        # No Max-Age: the cookie ends with the browser; the page itself locks (and logs out) sooner.
        response.set_cookie(COOKIE, store.new_session(user_id), httponly=True, secure=True, samesite="strict",
                            path="/")

    # ---- pages -----------------------------------------------------------------------------------------------
    @app.get("/healthz")
    def healthz():
        return {"status": "ok", "service": SERVICE}

    @app.get("/", include_in_schema=False)
    def index():
        return FileResponse(STATIC / "index.html")

    @app.get("/tls/cert.pem", include_in_schema=False)
    def certificate():
        path = os.getenv("PM_SELF_SIGNED_CERT")
        if not path:
            raise HTTPException(404, "Máy chủ dùng chứng chỉ riêng, không phải chứng chỉ tự ký")
        return FileResponse(path, media_type="application/x-pem-file", filename="password-manager.crt")

    @app.get("/api/status")
    def status():
        return {"setup": store.user_count() == 0, "iterations": DEFAULT_ITERATIONS,
                "self_signed": bool(os.getenv("PM_SELF_SIGNED_CERT")),
                "version": os.getenv("APP_VERSION", "dev"), "revision": os.getenv("APP_REVISION", "")[:8]}

    # ---- accounts --------------------------------------------------------------------------------------------
    @app.post("/api/setup", status_code=201)
    def setup(body: NewAccount, request: Request, response: Response):
        """The first account (an administrator), made from the page on first visit."""
        name = check_username(body.username)
        user_id = store.create_first_user(name, body.kdf.iterations, body.kdf.salt, key_bytes(body.auth_key),
                                          body.wrapped_key)
        store.log(user_id, "account_created", *client_of(request))
        start_session(response, user_id)
        log.info("first account %s created", name)
        return account_payload(store.account_by_id(user_id))

    @app.post("/api/prelogin")
    def prelogin(body: UsernameIn):
        """KDF settings of an account. A name without an account gets made-up settings that stay the same for
        that name, so this does not tell which names exist."""
        row = store.account(body.username.strip())
        if row is not None:
            return {"iterations": row["kdf_iterations"], "salt": row["kdf_salt"]}
        fake = hmac.new(store.secret, b"salt:" + body.username.strip().lower().encode(), hashlib.sha256).digest()
        return {"iterations": DEFAULT_ITERATIONS, "salt": base64.b64encode(fake[:16]).decode()}

    @app.post("/api/login")
    def login(body: LoginIn, request: Request, response: Response):
        name = body.username.strip()
        key = f"user:{name.lower()}"
        if wait := throttle.retry_after(key):
            raise HTTPException(429, f"Sai quá nhiều lần: thử lại sau {wait // 60 + 1} phút",
                                headers={"Retry-After": str(wait)})
        row = store.account(name)
        if row is None or not store.check_auth(row, key_bytes(body.auth_key)):
            throttle.fail(key)
            if row is not None:
                store.log(row["id"], "login_failed", *client_of(request))
                if throttle.retry_after(key):
                    store.log(row["id"], "login_blocked", *client_of(request))
            raise HTTPException(401, "Sai tên đăng nhập hoặc mật khẩu chính")
        throttle.clear(key)
        start_session(response, row["id"])
        store.log(row["id"], "login", *client_of(request))
        return account_payload(row)

    @app.post("/api/logout", status_code=204)
    def logout(request: Request, response: Response):
        if token := request.cookies.get(COOKIE):
            store.end_session(token)
        response.delete_cookie(COOKIE, path="/", secure=True, httponly=True, samesite="strict")

    @app.get("/api/me")
    def me(user: Me):
        return {"user": {"id": user.id, "username": user.username, "is_admin": user.is_admin}, "prefs": user.prefs}

    @app.put("/api/account/prefs")
    def set_prefs(body: PrefsIn, user: Me):
        return {"prefs": store.set_prefs(user.id, body.model_dump())}

    @app.post("/api/account/password")
    def change_password(body: PasswordIn, user: Me, request: Request):
        """New master password: the browser re-wraps the same vault key, so the items stay as they are."""
        key = f"user:{user.username.lower()}"
        if wait := throttle.retry_after(key):
            raise HTTPException(429, f"Sai quá nhiều lần: thử lại sau {wait // 60 + 1} phút")
        row = store.account_by_id(user.id)
        if not store.check_auth(row, key_bytes(body.auth_key)):
            throttle.fail(key)
            store.log(user.id, "password_failed", *client_of(request))
            # 403, not 401: the session is fine, only the current master password is wrong.
            raise HTTPException(403, "Mật khẩu chính hiện tại không đúng")
        throttle.clear(key)
        store.change_password(user.id, body.kdf.iterations, body.kdf.salt, key_bytes(body.new_auth_key),
                              body.wrapped_key, keep_session=request.state.token)
        store.log(user.id, "password_changed", *client_of(request))
        return account_payload(store.account_by_id(user.id))

    @app.get("/api/account/events")
    def events(user: Me):
        return {"events": store.events(user.id)}

    # ---- vault items (ciphertext) ----------------------------------------------------------------------------
    @app.get("/api/items")
    def items(user: Me):
        return {"items": store.items(user.id)}

    @app.post("/api/items", status_code=201)
    def create_item(body: ItemIn, user: Me):
        return store.create_items(user.id, [(body.id, body.data)])[0]

    @app.post("/api/items/bulk", status_code=201)
    def create_items(body: BulkIn, user: Me):
        return {"items": store.create_items(user.id, [(i.id, i.data) for i in body.items])}

    @app.put("/api/items/{item_id}")
    def update_item(item_id: Annotated[str, PathParam(pattern=UUID)], body: ItemUpdate, user: Me):
        return store.update_item(user.id, item_id, body.data, body.rev)

    @app.delete("/api/items/{item_id}", status_code=204)
    def delete_item(item_id: Annotated[str, PathParam(pattern=UUID)], rev: int, user: Me):
        store.delete_item(user.id, item_id, rev)

    # ---- other accounts (administrators) ---------------------------------------------------------------------
    @app.get("/api/users")
    def users(_: Admin):
        return {"users": store.users(), "invites": store.invites()}

    @app.delete("/api/users/{user_id}", status_code=204)
    def delete_user(user_id: int, user: Admin, request: Request):
        if user_id == user.id:
            raise HTTPException(409, "Không xoá được tài khoản đang dùng")
        name = store.delete_user(user_id)
        store.log(user.id, "user_deleted", *client_of(request), detail=name)

    @app.post("/api/invites", status_code=201)
    def create_invite(body: InviteIn, user: Admin, request: Request):
        """A one-time link (72 hours) with which the invited person sets their own master password: the
        administrator never knows it."""
        name = check_username(body.username)
        token, invite = store.create_invite(name, body.is_admin, user.id)
        store.log(user.id, "invite_created", *client_of(request), detail=name)
        return {"token": token, "invite": invite}

    @app.delete("/api/invites/{invite_id}", status_code=204)
    def delete_invite(invite_id: int, _: Admin):
        store.delete_invite(invite_id)

    @app.post("/api/invites/check")
    def check_invite(body: TokenIn):
        row = store.invite(body.token)
        if row is None:
            raise HTTPException(404, "Lời mời không còn hiệu lực (đã dùng, đã huỷ hoặc quá 72 giờ)")
        return {"username": row["username"], "expires_at": row["expires_at"]}

    @app.post("/api/invites/accept", status_code=201)
    def accept_invite(body: AcceptIn, request: Request, response: Response):
        try:
            user_id = store.accept_invite(body.token, body.kdf.iterations, body.kdf.salt, key_bytes(body.auth_key),
                                          body.wrapped_key)
        except NotFound:
            raise HTTPException(404, "Lời mời không còn hiệu lực (đã dùng, đã huỷ hoặc quá 72 giờ)") from None
        store.log(user_id, "account_created", *client_of(request))
        start_session(response, user_id)
        return account_payload(store.account_by_id(user_id))

    return app
