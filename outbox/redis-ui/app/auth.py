"""Accounts of redis-ui itself (not of Redis): created on the page and kept in the store (app/store.py).

- The first visit, while no account exists, shows a setup form that creates the first one. Every later account is
  added by a signed-in user (page "Tài khoản").
- Passwords are stored as scrypt hashes.
- The login page sets a session cookie "<base64url(user|expiry)>.<signature>": an HMAC over the payload and the
  user's current password hash, keyed by the store's secret. A password change or a removed account ends that user's
  sessions; nothing else is kept server side.
- An Authorization: Basic header also works, for scripts and curl (-u user:password). The app never asks the browser
  for it (no WWW-Authenticate), so the browser's own login dialog never appears.
"""
import base64
import binascii
import hashlib
import hmac
import re
import secrets
import threading
import time

USER_RE = re.compile(r"^[a-z0-9._-]{1,40}$")
COOKIE = "ru_session"
SESSION_SECONDS = 12 * 3600            # without "remember me": a browser-session cookie, valid at most 12 hours
REMEMBER_SECONDS = 30 * 86400
MIN_PASSWORD = 8
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2**14, 8, 1     # 16 MB, ~50 ms per hash


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# ---- passwords ----------------------------------------------------------------------------------------------
def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=32)
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${_b64(salt)}${_b64(digest)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, digest = stored.split("$")
        if algo != "scrypt":
            return False
        got = hashlib.scrypt(password.encode(), salt=_unb64(salt), n=int(n), r=int(r), p=int(p),
                             dklen=len(_unb64(digest)), maxmem=128 * 1024 * 1024)
    except (ValueError, binascii.Error):
        return False
    return hmac.compare_digest(got, _unb64(digest))


_DUMMY = hash_password(secrets.token_hex(8))


def check_login(user: str, password: str, users: dict[str, str]) -> bool:
    """An unknown user costs one scrypt too, so timing does not tell which names exist."""
    stored = users.get(user)
    ok = verify_password(password, stored or _DUMMY)
    return stored is not None and ok


def password_problem(password: str) -> str | None:
    if len(password) < MIN_PASSWORD:
        return f"Mật khẩu cần ít nhất {MIN_PASSWORD} ký tự"
    if len(password) > 200:
        return "Mật khẩu dài quá 200 ký tự"
    return None


def user_from_header(header: str | None, users: dict[str, str]) -> str | None:
    """The user name if the Authorization header carries a known account and its password, else None."""
    if not header or not header.lower().startswith("basic "):
        return None
    try:
        decoded = base64.b64decode(header[6:].strip(), validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError):
        return None
    user, sep, password = decoded.partition(":")
    return user if sep and check_login(user, password, users) else None


# ---- session cookie -----------------------------------------------------------------------------------------
def _sign(secret: bytes, payload: str, password_hash: str) -> str:
    message = payload.encode() + b"|" + password_hash.encode()
    return _b64(hmac.new(secret, message, hashlib.sha256).digest())


def make_session(secret: bytes, user: str, password_hash: str, seconds: int, now: float | None = None) -> str:
    payload = f"{user}|{int((time.time() if now is None else now) + seconds)}"
    return f"{_b64(payload.encode())}.{_sign(secret, payload, password_hash)}"


def user_from_session(secret: bytes, value: str | None, users: dict[str, str], now: float | None = None) -> str | None:
    """The user of a valid, unexpired session cookie whose account still exists with the same password."""
    if not value or value.count(".") != 1:
        return None
    head, sig = value.split(".")
    try:
        payload = _unb64(head).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return None
    user, _, expiry = payload.partition("|")
    if user not in users or not expiry.isdigit() or int(expiry) < (time.time() if now is None else now):
        return None
    return user if hmac.compare_digest(sig, _sign(secret, payload, users[user])) else None


# ---- login throttle -----------------------------------------------------------------------------------------
class Throttle:
    """At most `limit` failed logins per user name in `window` seconds (in memory, per pod)."""

    def __init__(self, limit: int = 5, window: int = 300) -> None:
        self.limit, self.window = limit, window
        self._fails: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def wait(self, key: str, now: float | None = None) -> int:
        """Seconds until `key` may try again; 0 if it may now."""
        now = time.time() if now is None else now
        with self._lock:
            fails = [t for t in self._fails.get(key, []) if t > now - self.window]
            self._fails[key] = fails
            return int(fails[0] + self.window - now) + 1 if len(fails) >= self.limit else 0

    def fail(self, key: str, now: float | None = None) -> None:
        with self._lock:
            self._fails.setdefault(key, []).append(time.time() if now is None else now)

    def reset(self, key: str) -> None:
        with self._lock:
            self._fails.pop(key, None)
