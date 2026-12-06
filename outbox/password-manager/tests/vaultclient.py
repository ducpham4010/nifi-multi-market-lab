"""The browser's crypto (static/js/crypto.js) redone in Python, for the tests: an API client that logs in and
encrypts items exactly like the page, and a cross-check that both sides read each other's ciphertext."""
import base64
import hashlib
import json
import os
import unicodedata

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

TEST_ITERATIONS = 100_000       # the server's minimum; the page uses 600 000


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def new_kdf(iterations: int = TEST_ITERATIONS) -> dict:
    return {"iterations": iterations, "salt": b64(os.urandom(16))}


def derive(password: str, kdf: dict) -> tuple[str, bytes]:
    """-> (auth key as base64, wrapping key bytes)"""
    master = hashlib.pbkdf2_hmac("sha256", unicodedata.normalize("NFC", password).encode(),
                                 base64.b64decode(kdf["salt"]), kdf["iterations"], 32)

    def hkdf(label: str) -> bytes:
        return HKDF(hashes.SHA256(), 32, salt=None, info=label.encode()).derive(master)

    return b64(hkdf("password-manager/auth")), hkdf("password-manager/wrap")


def seal(key: bytes, plain: bytes, aad: str) -> str:
    iv = os.urandom(12)
    return "1." + b64(iv + AESGCM(key).encrypt(iv, plain, aad.encode()))


def unseal(key: bytes, sealed: str, aad: str) -> bytes:
    version, body = sealed.split(".", 1)
    assert version == "1"
    box = base64.b64decode(body)
    return AESGCM(key).decrypt(box[:12], box[12:], aad.encode())


def wrap(wrap_key: bytes, vault_key: bytes) -> str:
    return seal(wrap_key, vault_key, "password-manager/vault-key")


def unwrap(wrap_key: bytes, wrapped: str) -> bytes:
    return unseal(wrap_key, wrapped, "password-manager/vault-key")


def encrypt_item(vault_key: bytes, item_id: str, item: dict) -> str:
    return seal(vault_key, json.dumps(item, ensure_ascii=False).encode(), f"password-manager/item/{item_id}")


def decrypt_item(vault_key: bytes, item_id: str, data: str) -> dict:
    return json.loads(unseal(vault_key, data, f"password-manager/item/{item_id}"))


def new_account(username: str, password: str, iterations: int = TEST_ITERATIONS) -> tuple[dict, bytes]:
    """-> (body for /api/setup or /api/invites/accept, vault key)"""
    kdf = new_kdf(iterations)
    auth_key, wrap_key = derive(password, kdf)
    vault_key = os.urandom(32)
    return {"username": username, "kdf": kdf, "auth_key": auth_key, "wrapped_key": wrap(wrap_key, vault_key)}, vault_key
