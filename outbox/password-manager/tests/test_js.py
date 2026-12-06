"""The browser modules under Node (tests/js/selftest.mjs), and a cross-check: Python and the page's crypto.js must
derive the same auth key and read each other's ciphertext. Skipped when node is not installed."""
import json
import os
import shutil
import subprocess
import uuid

import pytest

from tests import vaultclient as vc

HERE = os.path.dirname(__file__)


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_browser_modules_and_crypto_cross_check(tmp_path):
    password = "Mật khẩu chính có dấu tiếng Việt"
    kdf = vc.new_kdf()
    auth_key, wrap_key = vc.derive(password, kdf)
    vault_key = os.urandom(32)
    item_id = str(uuid.uuid4())
    item = {"type": "login", "name": "Máy chủ Jenkins", "password": "ñ€ \"' 🔑", "urls": ["https://ci.local"]}
    vectors = tmp_path / "vectors.json"
    vectors.write_text(json.dumps({
        "password": password, "kdf": kdf, "auth_key": auth_key, "wrapped_key": vc.wrap(wrap_key, vault_key),
        "vault_key": vc.b64(vault_key), "item_id": item_id, "item_data": vc.encrypt_item(vault_key, item_id, item),
        "item": item,
    }, ensure_ascii=False))
    run = subprocess.run(["node", os.path.join(HERE, "js", "selftest.mjs"), str(vectors)], capture_output=True,
                         text=True, timeout=120)
    assert run.returncode == 0, run.stderr
    out = json.loads(run.stdout)
    assert out["ok"]
    assert vc.decrypt_item(vault_key, out["item_id"], out["item_data"]) == item
    assert vc.unwrap(wrap_key, out["wrapped_key"]) == vault_key
