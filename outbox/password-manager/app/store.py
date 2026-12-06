"""SQLite store: accounts, sessions, encrypted vault items, invites and the activity log, in one file
(DATA_DIR/password-manager.db).

Nothing stored here is readable without a master password:
- an item's `data` and an account's `wrapped_key` are AES-256-GCM ciphertext made in the browser
  (static/js/crypto.js); the server only keeps and returns them;
- `auth_hash` is a salted SHA-256 of the auth key, a 256-bit value the browser derives from the master password
  with PBKDF2 (600 000 rounds) and HKDF, apart from the encryption key. A fast hash is enough here: the input is
  not a password but a derived key, and anyone holding this file can already test password guesses against
  `wrapped_key` at the PBKDF2 cost.
"""
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

DB_FILE = "password-manager.db"

SESSION_IDLE = 4 * 3600         # a session unused this long ends (the page locks itself sooner: lock_minutes)
SESSION_MAX = 12 * 3600         # and none lives longer than this
INVITE_SECONDS = 72 * 3600
MAX_ITEMS = 20_000              # per account
EVENTS_KEPT = 500               # per account

DEFAULT_PREFS = {"lock_minutes": 15, "clipboard_seconds": 30}

MIGRATIONS = {
    1: """
    CREATE TABLE meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
    CREATE TABLE users (
        id             INTEGER PRIMARY KEY,
        username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
        is_admin       INTEGER NOT NULL DEFAULT 0,
        kdf_iterations INTEGER NOT NULL,
        kdf_salt       TEXT NOT NULL,     -- base64; given to the browser before login (prelogin)
        auth_salt      BLOB NOT NULL,
        auth_hash      BLOB NOT NULL,     -- sha256("password-manager/auth" || auth_salt || auth_key)
        wrapped_key    TEXT NOT NULL,     -- the vault key, encrypted in the browser with the master key
        prefs          TEXT NOT NULL DEFAULT '{}',
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
    );
    CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,      -- sha256 of the cookie value
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL
    );
    CREATE INDEX sessions_user ON sessions(user_id);
    CREATE TABLE items (
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        id         TEXT NOT NULL,         -- UUID made by the browser; also bound into the ciphertext (AAD)
        rev        INTEGER NOT NULL,
        data       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, id)
    );
    CREATE TABLE invites (
        id         INTEGER PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        username   TEXT NOT NULL COLLATE NOCASE,
        is_admin   INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
    );
    CREATE TABLE events (
        id      INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        at      INTEGER NOT NULL,
        kind    TEXT NOT NULL,
        ip      TEXT,
        agent   TEXT,
        detail  TEXT
    );
    CREATE INDEX events_user ON events(user_id, at);
    """,
}


class Conflict(Exception):
    def __init__(self, message: str, **extra):
        super().__init__(message)
        self.extra = extra


class NotFound(Exception):
    pass


class Full(Exception):
    pass


@dataclass(frozen=True)
class User:
    id: int
    username: str
    is_admin: bool
    prefs: dict


def now() -> int:
    return int(time.time())


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def auth_digest(salt: bytes, auth_key: bytes) -> bytes:
    return hashlib.sha256(b"password-manager/auth" + salt + auth_key).digest()


def prefs_of(raw: str) -> dict:
    try:
        saved = json.loads(raw or "{}")
    except ValueError:
        saved = {}
    return {**DEFAULT_PREFS, **{k: v for k, v in saved.items() if k in DEFAULT_PREFS}}


class Store:
    def __init__(self, data_dir: str | os.PathLike):
        self.dir = Path(data_dir)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.path = self.dir / DB_FILE
        fresh = not self.path.exists()
        self.lock = threading.RLock()
        # Autocommit mode; tx() opens explicit transactions. One connection shared by the worker threads, behind
        # self.lock: the app runs as a single pod and the queries are small.
        self.db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        if fresh:
            os.chmod(self.path, 0o600)
        for pragma in ("journal_mode=WAL", "synchronous=FULL", "foreign_keys=ON", "busy_timeout=5000",
                       "temp_store=MEMORY"):
            self.db.execute(f"PRAGMA {pragma}")
        self._migrate()
        self.secret = self._secret()

    def close(self) -> None:
        with self.lock:
            self.db.close()

    @contextmanager
    def tx(self):
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                yield self.db
            except BaseException:
                self.db.execute("ROLLBACK")
                raise
            self.db.execute("COMMIT")

    def _migrate(self) -> None:
        with self.lock:
            self.db.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)")
            done = {r[0] for r in self.db.execute("SELECT version FROM schema_migrations")}
            for version in sorted(MIGRATIONS):
                if version in done:
                    continue
                self.db.executescript(f"BEGIN;\n{MIGRATIONS[version]}\n"
                                      f"INSERT INTO schema_migrations VALUES ({version});\nCOMMIT;")

    def _secret(self) -> bytes:
        """Random per-install key: fake KDF salts for unknown user names (prelogin)."""
        with self.tx() as db:
            row = db.execute("SELECT value FROM meta WHERE key = 'secret'").fetchone()
            if row:
                return bytes.fromhex(row["value"])
            value = secrets.token_bytes(32)
            db.execute("INSERT INTO meta VALUES ('secret', ?)", (value.hex(),))
            return value

    # ---- accounts -------------------------------------------------------------------------------------------
    def user_count(self) -> int:
        with self.lock:
            return self.db.execute("SELECT count(*) FROM users").fetchone()[0]

    def _insert_user(self, db, username: str, is_admin: bool, iterations: int, salt: str, auth_key: bytes,
                     wrapped_key: str) -> int:
        if db.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
            raise Conflict("Tên đăng nhập đã có người dùng")
        auth_salt = secrets.token_bytes(16)
        t = now()
        cur = db.execute(
            "INSERT INTO users (username, is_admin, kdf_iterations, kdf_salt, auth_salt, auth_hash, wrapped_key,"
            " created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (username, int(is_admin), iterations, salt, auth_salt, auth_digest(auth_salt, auth_key), wrapped_key,
             t, t))
        return cur.lastrowid

    def create_first_user(self, username: str, iterations: int, salt: str, auth_key: bytes,
                          wrapped_key: str) -> int:
        with self.tx() as db:
            if db.execute("SELECT count(*) FROM users").fetchone()[0]:
                raise Conflict("Kho đã được khởi tạo: hãy đăng nhập")
            return self._insert_user(db, username, True, iterations, salt, auth_key, wrapped_key)

    def account(self, username: str) -> sqlite3.Row | None:
        with self.lock:
            return self.db.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()

    def account_by_id(self, user_id: int) -> sqlite3.Row | None:
        with self.lock:
            return self.db.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

    @staticmethod
    def check_auth(row: sqlite3.Row, auth_key: bytes) -> bool:
        return hmac.compare_digest(bytes(row["auth_hash"]), auth_digest(bytes(row["auth_salt"]), auth_key))

    def change_password(self, user_id: int, iterations: int, salt: str, auth_key: bytes, wrapped_key: str,
                        keep_session: str | None) -> None:
        """New KDF salt, auth key and wrapped vault key (the items stay as they are: the vault key does not change).
        Every other session of the account ends."""
        auth_salt = secrets.token_bytes(16)
        with self.tx() as db:
            db.execute("UPDATE users SET kdf_iterations = ?, kdf_salt = ?, auth_salt = ?, auth_hash = ?,"
                       " wrapped_key = ?, updated_at = ? WHERE id = ?",
                       (iterations, salt, auth_salt, auth_digest(auth_salt, auth_key), wrapped_key, now(), user_id))
            db.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?",
                       (user_id, token_hash(keep_session) if keep_session else ""))

    def set_prefs(self, user_id: int, prefs: dict) -> dict:
        merged = {**DEFAULT_PREFS, **prefs}
        with self.tx() as db:
            db.execute("UPDATE users SET prefs = ?, updated_at = ? WHERE id = ?", (json.dumps(merged), now(), user_id))
        return merged

    def users(self) -> list[dict]:
        with self.lock:
            rows = self.db.execute(
                "SELECT u.id, u.username, u.is_admin, u.created_at,"
                " (SELECT count(*) FROM items i WHERE i.user_id = u.id) AS items,"
                " (SELECT max(at) FROM events e WHERE e.user_id = u.id AND e.kind = 'login') AS last_login"
                " FROM users u ORDER BY u.username").fetchall()
        return [{**dict(r), "is_admin": bool(r["is_admin"])} for r in rows]

    def delete_user(self, user_id: int) -> str:
        with self.tx() as db:
            row = db.execute("SELECT username, is_admin FROM users WHERE id = ?", (user_id,)).fetchone()
            if row is None:
                raise NotFound()
            if row["is_admin"] and db.execute("SELECT count(*) FROM users WHERE is_admin = 1").fetchone()[0] == 1:
                raise Conflict("Không xoá được quản trị viên cuối cùng")
            db.execute("DELETE FROM users WHERE id = ?", (user_id,))
            return row["username"]

    # ---- sessions -------------------------------------------------------------------------------------------
    def new_session(self, user_id: int) -> str:
        token = secrets.token_urlsafe(32)
        t = now()
        with self.tx() as db:
            db.execute("DELETE FROM sessions WHERE last_seen < ? OR created_at < ?", (t - SESSION_IDLE, t - SESSION_MAX))
            db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)", (token_hash(token), user_id, t, t))
        return token

    def session_user(self, token: str) -> User | None:
        h = token_hash(token)
        t = now()
        with self.lock:
            row = self.db.execute(
                "SELECT s.created_at AS s_created, s.last_seen AS s_seen, u.id, u.username, u.is_admin, u.prefs"
                " FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?", (h,)).fetchone()
            if row is None:
                return None
            if t - row["s_seen"] > SESSION_IDLE or t - row["s_created"] > SESSION_MAX:
                self.db.execute("DELETE FROM sessions WHERE token_hash = ?", (h,))
                return None
            if t - row["s_seen"] >= 60:
                self.db.execute("UPDATE sessions SET last_seen = ? WHERE token_hash = ?", (t, h))
        return User(row["id"], row["username"], bool(row["is_admin"]), prefs_of(row["prefs"]))

    def end_session(self, token: str) -> None:
        with self.tx() as db:
            db.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(token),))

    # ---- items ----------------------------------------------------------------------------------------------
    def items(self, user_id: int) -> list[dict]:
        with self.lock:
            rows = self.db.execute("SELECT id, rev, data, created_at, updated_at FROM items WHERE user_id = ?"
                                   " ORDER BY created_at, id", (user_id,)).fetchall()
        return [dict(r) for r in rows]

    def create_items(self, user_id: int, items: list[tuple[str, str]]) -> list[dict]:
        """All or nothing: an id that is already taken refuses the whole batch."""
        t = now()
        with self.tx() as db:
            count = db.execute("SELECT count(*) FROM items WHERE user_id = ?", (user_id,)).fetchone()[0]
            if count + len(items) > MAX_ITEMS:
                raise Full(f"Mỗi tài khoản giữ tối đa {MAX_ITEMS:,} mục".replace(",", "."))
            taken = [i for i, _ in items
                     if db.execute("SELECT 1 FROM items WHERE user_id = ? AND id = ?", (user_id, i)).fetchone()]
            if taken or len({i for i, _ in items}) != len(items):
                raise Conflict("Mã mục bị trùng", ids=taken)
            db.executemany("INSERT INTO items VALUES (?, ?, 1, ?, ?, ?)",
                           [(user_id, item_id, data, t, t) for item_id, data in items])
        return [{"id": item_id, "rev": 1, "created_at": t, "updated_at": t} for item_id, _ in items]

    def update_item(self, user_id: int, item_id: str, data: str, rev: int) -> dict:
        t = now()
        with self.tx() as db:
            row = db.execute("SELECT rev, data, updated_at FROM items WHERE user_id = ? AND id = ?",
                             (user_id, item_id)).fetchone()
            if row is None:
                raise NotFound()
            if row["rev"] != rev:
                raise Conflict("Mục này vừa được sửa ở nơi khác", current=dict(row))
            db.execute("UPDATE items SET data = ?, rev = rev + 1, updated_at = ? WHERE user_id = ? AND id = ?",
                       (data, t, user_id, item_id))
        return {"id": item_id, "rev": rev + 1, "updated_at": t}

    def delete_item(self, user_id: int, item_id: str, rev: int) -> None:
        with self.tx() as db:
            row = db.execute("SELECT rev FROM items WHERE user_id = ? AND id = ?", (user_id, item_id)).fetchone()
            if row is None:
                raise NotFound()
            if row["rev"] != rev:
                raise Conflict("Mục này vừa được sửa ở nơi khác: tải lại rồi thử lại")
            db.execute("DELETE FROM items WHERE user_id = ? AND id = ?", (user_id, item_id))

    # ---- invites --------------------------------------------------------------------------------------------
    def create_invite(self, username: str, is_admin: bool, by: int) -> tuple[str, dict]:
        token = secrets.token_urlsafe(24)
        t = now()
        with self.tx() as db:
            if db.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
                raise Conflict("Tên đăng nhập đã có người dùng")
            db.execute("DELETE FROM invites WHERE username = ? OR expires_at < ?", (username, t))
            cur = db.execute("INSERT INTO invites (token_hash, username, is_admin, created_by, created_at, expires_at)"
                             " VALUES (?, ?, ?, ?, ?, ?)",
                             (token_hash(token), username, int(is_admin), by, t, t + INVITE_SECONDS))
        return token, {"id": cur.lastrowid, "username": username, "is_admin": is_admin, "created_at": t,
                       "expires_at": t + INVITE_SECONDS}

    def invites(self) -> list[dict]:
        with self.lock:
            rows = self.db.execute("SELECT id, username, is_admin, created_at, expires_at FROM invites"
                                   " WHERE expires_at >= ? ORDER BY created_at DESC", (now(),)).fetchall()
        return [{**dict(r), "is_admin": bool(r["is_admin"])} for r in rows]

    def delete_invite(self, invite_id: int) -> None:
        with self.tx() as db:
            if not db.execute("DELETE FROM invites WHERE id = ?", (invite_id,)).rowcount:
                raise NotFound()

    def invite(self, token: str) -> sqlite3.Row | None:
        with self.lock:
            return self.db.execute("SELECT * FROM invites WHERE token_hash = ? AND expires_at >= ?",
                                   (token_hash(token), now())).fetchone()

    def accept_invite(self, token: str, iterations: int, salt: str, auth_key: bytes, wrapped_key: str) -> int:
        with self.tx() as db:
            row = db.execute("SELECT * FROM invites WHERE token_hash = ? AND expires_at >= ?",
                             (token_hash(token), now())).fetchone()
            if row is None:
                raise NotFound()
            user_id = self._insert_user(db, row["username"], bool(row["is_admin"]), iterations, salt, auth_key,
                                        wrapped_key)
            db.execute("DELETE FROM invites WHERE id = ?", (row["id"],))
            return user_id

    # ---- activity log ---------------------------------------------------------------------------------------
    def log(self, user_id: int, kind: str, ip: str | None = None, agent: str | None = None,
            detail: str | None = None) -> None:
        with self.tx() as db:
            db.execute("INSERT INTO events (user_id, at, kind, ip, agent, detail) VALUES (?, ?, ?, ?, ?, ?)",
                       (user_id, now(), kind, ip, (agent or "")[:300] or None, detail))
            db.execute("DELETE FROM events WHERE user_id = ? AND id NOT IN"
                       " (SELECT id FROM events WHERE user_id = ? ORDER BY id DESC LIMIT ?)",
                       (user_id, user_id, EVENTS_KEPT))

    def events(self, user_id: int, limit: int = 100) -> list[dict]:
        with self.lock:
            rows = self.db.execute("SELECT at, kind, ip, agent, detail FROM events WHERE user_id = ?"
                                   " ORDER BY id DESC LIMIT ?", (user_id, limit)).fetchall()
        return [dict(r) for r in rows]
