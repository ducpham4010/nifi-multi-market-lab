"""Everything redis-ui keeps: its accounts, the Redis connections added on the page, and the key that signs session
cookies. One JSON file (DATA_DIR/redis-ui.json, mode 0600), rewritten whole and atomically (temp file + rename) on
every change, so a crash never leaves half a file.

Redis passwords are stored as typed: the app has to send them to Redis. The file is therefore as sensitive as those
passwords; keep DATA_DIR on a volume only this app mounts. The API never sends a stored password back to the browser.
"""
import contextlib
import copy
import json
import os
import secrets
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path

FILE = "redis-ui.json"
CONNECTION_FIELDS = ("name", "host", "port", "db", "username", "password", "tls", "tls_verify", "readonly", "color")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Exists(Exception):
    """A user with that name already exists."""


class Store:
    def __init__(self, directory: str | os.PathLike) -> None:
        self.path = Path(directory) / FILE
        self._lock = threading.RLock()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.exists():
            self._data = json.loads(self.path.read_text("utf-8"))
        else:
            self._data = {"version": 1, "secret": secrets.token_urlsafe(32), "users": {}, "connections": {}}
            self._save()

    def _save(self) -> None:
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".redis-ui-", suffix=".tmp")   # mode 0600
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(self._data, f, ensure_ascii=False, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tmp)
            raise

    @property
    def secret(self) -> bytes:
        return self._data["secret"].encode()

    # ---- accounts -------------------------------------------------------------------------------------------
    def users(self) -> dict[str, str]:
        """{name: password hash}."""
        with self._lock:
            return {name: u["hash"] for name, u in self._data["users"].items()}

    def user_list(self) -> list[dict]:
        with self._lock:
            return [{"name": name, "created_at": u.get("created_at"), "created_by": u.get("created_by")}
                    for name, u in sorted(self._data["users"].items())]

    def add_user(self, name: str, password_hash: str, by: str | None, only_if_none: bool = False) -> None:
        """only_if_none: the first account (setup page), refused once any account exists."""
        with self._lock:
            users = self._data["users"]
            if name in users or (only_if_none and users):
                raise Exists(name)
            users[name] = {"hash": password_hash, "created_at": now_iso(), "created_by": by}
            self._save()

    def set_password(self, name: str, password_hash: str) -> None:
        with self._lock:
            self._data["users"][name]["hash"] = password_hash
            self._save()

    def delete_user(self, name: str) -> bool:
        with self._lock:
            if self._data["users"].pop(name, None) is None:
                return False
            self._save()
            return True

    # ---- Redis connections ----------------------------------------------------------------------------------
    def connections(self) -> list[dict]:
        with self._lock:
            items = copy.deepcopy(list(self._data["connections"].values()))
        return sorted(items, key=lambda c: (c["name"].casefold(), c["id"]))

    def connection(self, cid: str) -> dict | None:
        with self._lock:
            found = self._data["connections"].get(cid)
            return copy.deepcopy(found) if found else None

    def add_connection(self, fields: dict, by: str) -> dict:
        with self._lock:
            cid = "c" + secrets.token_hex(4)
            while cid in self._data["connections"]:
                cid = "c" + secrets.token_hex(4)
            now = now_iso()
            item = {"id": cid, **{k: fields.get(k) for k in CONNECTION_FIELDS},
                    "created_at": now, "created_by": by, "updated_at": now, "updated_by": by}
            self._data["connections"][cid] = item
            self._save()
            return copy.deepcopy(item)

    def update_connection(self, cid: str, fields: dict, by: str) -> dict | None:
        """fields: only the keys to change (password None = keep it)."""
        with self._lock:
            item = self._data["connections"].get(cid)
            if item is None:
                return None
            item.update({k: v for k, v in fields.items() if k in CONNECTION_FIELDS})
            item["updated_at"], item["updated_by"] = now_iso(), by
            # Two saves within one second must still look different to the connection pools (app/rconn.py).
            item["revision"] = item.get("revision", 0) + 1
            self._save()
            return copy.deepcopy(item)

    def delete_connection(self, cid: str) -> bool:
        with self._lock:
            if self._data["connections"].pop(cid, None) is None:
                return False
            self._save()
            return True
