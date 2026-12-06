"""API tests: a Python client that encrypts like the page (vaultclient.py) against the app on a temporary database."""
import base64
import os
import sqlite3
import uuid

import pytest
from fastapi.testclient import TestClient

from app import main
from app.store import SESSION_IDLE
from tests import vaultclient as vc

PW = "Mật khẩu chính rất dài 2026!"


@pytest.fixture
def app(tmp_path):
    return main.make_app(tmp_path)


def client(app) -> TestClient:
    # The session cookie is Secure: the test client must talk "https" for it to come back.
    return TestClient(app, base_url="https://testserver")


@pytest.fixture
def owner(app):
    """The first account, logged in: (client, vault key, setup body)."""
    c = client(app)
    body, vault_key = vc.new_account("an.nguyen", PW)
    r = c.post("/api/setup", json=body)
    assert r.status_code == 201, r.text
    return c, vault_key, body


def login(app, username, password):
    c = client(app)
    kdf = c.post("/api/prelogin", json={"username": username}).json()
    auth_key, wrap_key = vc.derive(password, kdf)
    r = c.post("/api/login", json={"username": username, "auth_key": auth_key})
    return c, r, wrap_key


def add_item(c, vault_key, item):
    item_id = str(uuid.uuid4())
    r = c.post("/api/items", json={"id": item_id, "data": vc.encrypt_item(vault_key, item_id, item)})
    assert r.status_code == 201, r.text
    return item_id, r.json()


# ---- first account, login ------------------------------------------------------------------------------------
def test_status_and_setup_once(app):
    c = client(app)
    assert c.get("/api/status").json()["setup"] is True
    body, _ = vc.new_account("an.nguyen", PW)
    r = c.post("/api/setup", json=body)
    assert r.status_code == 201
    data = r.json()
    assert data["user"] == {"id": 1, "username": "an.nguyen", "is_admin": True}
    assert data["wrapped_key"] == body["wrapped_key"]
    cookie = r.headers["set-cookie"]
    for flag in ("HttpOnly", "Secure", "SameSite=strict", "Path=/"):
        assert flag.lower() in cookie.lower(), cookie
    assert "max-age" not in cookie.lower(), "the session cookie ends with the browser"
    assert c.get("/api/status").json()["setup"] is False
    again, _ = vc.new_account("ke.gian", "x" * 12)
    r = client(app).post("/api/setup", json=again)
    assert r.status_code == 409
    assert "đăng nhập" in r.json()["detail"]


def test_setup_validation(app):
    body, _ = vc.new_account("có dấu", PW)
    r = client(app).post("/api/setup", json=body)
    assert r.status_code == 422 and "Tên đăng nhập" in r.json()["detail"]
    body, _ = vc.new_account("an", PW)
    body["kdf"]["iterations"] = 1000
    assert client(app).post("/api/setup", json=body).status_code == 422
    body, _ = vc.new_account("an", PW)
    body["auth_key"] = base64.b64encode(b"x" * 31).decode() + "AA"
    assert client(app).post("/api/setup", json=body).status_code == 422
    body, _ = vc.new_account("an", PW)
    body["wrapped_key"] = "plain text"
    assert client(app).post("/api/setup", json=body).status_code == 422


def test_login_flow(app, owner):
    c, r, wrap_key = login(app, "AN.NGUYEN", PW)     # names are case-insensitive
    assert r.status_code == 200, r.text
    data = r.json()
    vault_key = vc.unwrap(wrap_key, data["wrapped_key"])
    assert vault_key == owner[1]
    assert data["prefs"] == {"lock_minutes": 15, "clipboard_seconds": 30}
    assert c.get("/api/me").json()["user"]["username"] == "an.nguyen"
    assert c.post("/api/logout").status_code == 204
    assert c.get("/api/me").status_code == 401


def test_wrong_password_and_unknown_user_look_the_same(app, owner):
    _, r1, _ = login(app, "an.nguyen", "sai mật khẩu")
    _, r2, _ = login(app, "khong.co.ai", "sai mật khẩu")
    assert r1.status_code == r2.status_code == 401
    assert r1.json() == r2.json()
    c = client(app)
    fake1 = c.post("/api/prelogin", json={"username": "khong.co.ai"}).json()
    fake2 = c.post("/api/prelogin", json={"username": "Khong.Co.Ai"}).json()
    real = c.post("/api/prelogin", json={"username": "an.nguyen"}).json()
    assert fake1 == fake2, "a made-up salt stays the same for a name"
    assert fake1["iterations"] == real["iterations"] == main.DEFAULT_ITERATIONS or real["iterations"] == vc.TEST_ITERATIONS
    assert len(base64.b64decode(fake1["salt"])) == 16


def test_throttle(app, owner):
    for _ in range(main.Throttle.LIMIT):
        assert login(app, "an.nguyen", "sai")[1].status_code == 401
    _, r, _ = login(app, "an.nguyen", PW)
    assert r.status_code == 429
    assert "thử lại sau" in r.json()["detail"]
    assert int(r.headers["retry-after"]) > 0
    # another name is not blocked
    assert login(app, "nguoi.khac", "sai")[1].status_code == 401
    c = owner[0]
    kinds = [e["kind"] for e in c.get("/api/account/events").json()["events"]]
    assert kinds.count("login_failed") == main.Throttle.LIMIT
    assert "login_blocked" in kinds and kinds[-1] == "account_created"


def test_session_expiry(app, owner):
    c = owner[0]
    store = app.state.store
    with store.tx() as db:
        db.execute("UPDATE sessions SET last_seen = last_seen - ?", (SESSION_IDLE + 1,))
    assert c.get("/api/items").status_code == 401


# ---- items ---------------------------------------------------------------------------------------------------
def test_items_crud(app, owner):
    c, vault_key, _ = owner
    item = {"type": "login", "name": "GitLab", "username": "an", "password": "p@ss", "urls": ["https://gitlab.local"]}
    item_id, created = add_item(c, vault_key, item)
    assert created["rev"] == 1
    rows = c.get("/api/items").json()["items"]
    assert [r["id"] for r in rows] == [item_id]
    assert vc.decrypt_item(vault_key, item_id, rows[0]["data"]) == item
    # the server only ever sees ciphertext
    raw = sqlite3.connect(app.state.store.path).execute("SELECT data FROM items").fetchone()[0]
    assert "p@ss" not in raw and "GitLab" not in raw

    item["password"] = "mới"
    r = c.put(f"/api/items/{item_id}", json={"data": vc.encrypt_item(vault_key, item_id, item), "rev": 1})
    assert r.status_code == 200 and r.json()["rev"] == 2
    stale = c.put(f"/api/items/{item_id}", json={"data": vc.encrypt_item(vault_key, item_id, item), "rev": 1})
    assert stale.status_code == 409
    assert stale.json()["current"]["rev"] == 2
    assert c.delete(f"/api/items/{item_id}", params={"rev": 1}).status_code == 409
    assert c.delete(f"/api/items/{item_id}", params={"rev": 2}).status_code == 204
    assert c.get("/api/items").json()["items"] == []
    assert c.delete(f"/api/items/{item_id}", params={"rev": 2}).status_code == 404
    assert c.put("/api/items/not-a-uuid", json={"data": "1.AAAA", "rev": 1}).status_code == 422
    assert c.post("/api/items", json={"id": str(uuid.uuid4()), "data": "không mã hoá"}).status_code == 422


def test_duplicate_id_and_bulk(app, owner):
    c, vault_key, _ = owner
    item_id, _ = add_item(c, vault_key, {"name": "a"})
    again = c.post("/api/items", json={"id": item_id, "data": vc.encrypt_item(vault_key, item_id, {"name": "b"})})
    assert again.status_code == 409
    batch = []
    for n in range(300):
        i = str(uuid.uuid4())
        batch.append({"id": i, "data": vc.encrypt_item(vault_key, i, {"name": f"m{n}"})})
    r = c.post("/api/items/bulk", json={"items": batch})
    assert r.status_code == 201 and len(r.json()["items"]) == 300
    clash = [batch[0], {"id": str(uuid.uuid4()), "data": batch[1]["data"]}]
    r = c.post("/api/items/bulk", json={"items": clash})
    assert r.status_code == 409 and r.json()["ids"] == [batch[0]["id"]]
    assert len(c.get("/api/items").json()["items"]) == 301, "a refused batch adds nothing"
    assert c.post("/api/items/bulk", json={"items": batch * 2}).status_code == 422   # over 500


def test_accounts_are_isolated(app, owner):
    c, vault_key, _ = owner
    item_id, _ = add_item(c, vault_key, {"name": "bí mật"})
    token = c.post("/api/invites", json={"username": "binh"}).json()["token"]
    body, bob_key = vc.new_account("binh", "mật khẩu của Bình")
    bob = client(app)
    r = bob.post("/api/invites/accept", json={"token": token, **{k: body[k] for k in ("kdf", "auth_key", "wrapped_key")}})
    assert r.status_code == 201, r.text
    assert r.json()["user"]["is_admin"] is False
    assert bob.get("/api/items").json()["items"] == []
    # the same id in another account is another item; the owner's one cannot be reached
    assert bob.put(f"/api/items/{item_id}", json={"data": vc.encrypt_item(bob_key, item_id, {}), "rev": 1}).status_code == 404
    assert bob.delete(f"/api/items/{item_id}", params={"rev": 1}).status_code == 404
    assert bob.post("/api/items", json={"id": item_id, "data": vc.encrypt_item(bob_key, item_id, {})}).status_code == 201
    assert len(c.get("/api/items").json()["items"]) == 1
    assert bob.get("/api/users").status_code == 403
    assert bob.post("/api/invites", json={"username": "x"}).status_code == 403


# ---- master password, prefs ----------------------------------------------------------------------------------
def test_change_password(app, owner):
    c, vault_key, setup = owner
    item_id, _ = add_item(c, vault_key, {"name": "giữ nguyên"})
    other, r, _ = login(app, "an.nguyen", PW)
    assert r.status_code == 200
    old_auth, _ = vc.derive(PW, setup["kdf"])
    kdf = vc.new_kdf()
    new_auth, new_wrap = vc.derive("Mật khẩu mới 2027", kdf)
    body = {"auth_key": old_auth, "kdf": kdf, "new_auth_key": new_auth, "wrapped_key": vc.wrap(new_wrap, vault_key)}
    wrong = c.post("/api/account/password", json={**body, "auth_key": vc.derive("sai", setup["kdf"])[0]})
    assert wrong.status_code == 403, "a wrong current password does not end the session (401 would lock the page)"
    r = c.post("/api/account/password", json=body)
    assert r.status_code == 200, r.text
    assert r.json()["kdf"] == kdf
    assert c.get("/api/items").status_code == 200, "this session stays"
    assert other.get("/api/items").status_code == 401, "other sessions end"
    assert login(app, "an.nguyen", PW)[1].status_code == 401
    c2, r, wrap_key = login(app, "an.nguyen", "Mật khẩu mới 2027")
    assert r.status_code == 200
    same_key = vc.unwrap(wrap_key, r.json()["wrapped_key"])
    row = c2.get("/api/items").json()["items"][0]
    assert vc.decrypt_item(same_key, item_id, row["data"]) == {"name": "giữ nguyên"}
    kinds = [e["kind"] for e in c2.get("/api/account/events").json()["events"]]
    assert kinds[:4] == ["login", "login_failed", "password_changed", "password_failed"]


def test_prefs(app, owner):
    c = owner[0]
    r = c.put("/api/account/prefs", json={"lock_minutes": 60, "clipboard_seconds": 0})
    assert r.json()["prefs"] == {"lock_minutes": 60, "clipboard_seconds": 0}
    assert c.put("/api/account/prefs", json={"lock_minutes": 7, "clipboard_seconds": 0}).status_code == 422
    _, r, _ = login(app, "an.nguyen", PW)
    assert r.json()["prefs"]["lock_minutes"] == 60


# ---- invites, users ------------------------------------------------------------------------------------------
def test_invites(app, owner):
    c = owner[0]
    r = c.post("/api/invites", json={"username": "chi", "is_admin": True})
    assert r.status_code == 201
    token = r.json()["token"]
    assert client(app).post("/api/invites/check", json={"token": token}).json()["username"] == "chi"
    assert client(app).post("/api/invites/check", json={"token": "x" * 32}).status_code == 404
    assert c.post("/api/invites", json={"username": "an.nguyen"}).status_code == 409
    listing = c.get("/api/users").json()
    assert [i["username"] for i in listing["invites"]] == ["chi"]
    assert "token" not in listing["invites"][0] and "token_hash" not in listing["invites"][0]

    body, _ = vc.new_account("ignored", "mật khẩu của Chi")
    accept = {"token": token, **{k: body[k] for k in ("kdf", "auth_key", "wrapped_key")}}
    r = client(app).post("/api/invites/accept", json=accept)
    assert r.status_code == 201 and r.json()["user"] == {"id": 2, "username": "chi", "is_admin": True}
    assert client(app).post("/api/invites/accept", json=accept).status_code == 404, "an invite works once"
    users = c.get("/api/users").json()
    assert [u["username"] for u in users["users"]] == ["an.nguyen", "chi"]
    assert users["invites"] == []

    # a revoked invite stops working; an expired one too
    t2 = c.post("/api/invites", json={"username": "dung"}).json()
    assert c.delete(f"/api/invites/{t2['invite']['id']}").status_code == 204
    assert client(app).post("/api/invites/check", json={"token": t2["token"]}).status_code == 404
    t3 = c.post("/api/invites", json={"username": "em"}).json()
    with app.state.store.tx() as db:
        db.execute("UPDATE invites SET expires_at = 0")
    assert client(app).post("/api/invites/check", json={"token": t3["token"]}).status_code == 404


def test_delete_user(app, owner):
    c, _, _ = owner
    assert c.delete("/api/users/1").status_code == 409, "not oneself"
    token = c.post("/api/invites", json={"username": "giang"}).json()["token"]
    body, key = vc.new_account("x", "mật khẩu của Giang")
    g = client(app)
    g.post("/api/invites/accept", json={"token": token, **{k: body[k] for k in ("kdf", "auth_key", "wrapped_key")}})
    add_item(g, key, {"name": "của Giang"})
    assert c.delete("/api/users/2").status_code == 204
    assert g.get("/api/items").status_code == 401
    db = sqlite3.connect(app.state.store.path)
    assert db.execute("SELECT count(*) FROM items").fetchone()[0] == 0, "items go with the account"
    assert c.delete("/api/users/2").status_code == 404


# ---- web hardening -------------------------------------------------------------------------------------------
def test_headers_and_page(app):
    c = client(app)
    r = c.get("/")
    assert r.status_code == 200 and "<title>Password Manager</title>" in r.text
    csp = r.headers["content-security-policy"]
    assert "script-src 'self'" in csp and "frame-ancestors 'none'" in csp and "unsafe-inline" not in csp
    assert r.headers["cache-control"] == "no-store"
    assert r.headers["x-frame-options"] == "DENY"
    assert c.get("/static/js/app.js").headers["cache-control"] == "no-cache"
    assert c.get("/healthz").json()["status"] == "ok"
    assert c.get("/docs").status_code == 404
    assert c.get("/tls/cert.pem").status_code == 404


def test_inline_code_absent():
    """The CSP forbids inline script and style: none may slip into the page."""
    html = open(os.path.join(os.path.dirname(main.__file__), "static", "index.html"), encoding="utf-8").read()
    assert "<script>" not in html and "style=" not in html and "<style" not in html


def test_cross_site_requests_refused(app, owner):
    c = owner[0]
    r = c.post("/api/logout", headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    assert c.get("/api/me").status_code == 200
    r = c.put("/api/account/prefs", json={"lock_minutes": 5, "clipboard_seconds": 0},
              headers={"Origin": "https://testserver"})
    assert r.status_code == 200
    r = c.post("/api/items/bulk", headers={"Content-Length": str(main.MAX_BODY + 1)}, content=b"{}")
    assert r.status_code == 413


def test_tls_certificate(tmp_path):
    from cryptography import x509

    from app import tls

    cert, key = tls.self_signed(tmp_path / "tls", ["vault.lab.test", "192.168.1.9", "localhost"])
    assert oct(key.stat().st_mode & 0o777) == "0o600"
    parsed = x509.load_pem_x509_certificate(cert.read_bytes())
    sans = parsed.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert {str(n.value) for n in sans} == {"vault.lab.test", "192.168.1.9", "localhost"}
    first = cert.read_bytes()
    tls.self_signed(tmp_path / "tls", ["vault.lab.test", "localhost"])
    assert cert.read_bytes() == first, "kept while it still names every host"
    tls.self_signed(tmp_path / "tls", ["vault.lab.test", "new.lab.test"])
    assert cert.read_bytes() != first, "made again for a new host name"
