"""Start the server: python -m app

HTTPS on PORT (default 8443) with TLS_CERT_FILE/TLS_KEY_FILE, or a self-signed certificate kept in DATA_DIR/tls.
TLS=off serves plain HTTP on PORT (default 8080): only behind a proxy that terminates TLS, or opened as
http://localhost, because browsers give plain-HTTP pages no Web Crypto API.
"""
import logging
import os
import socket
from pathlib import Path

import uvicorn

from . import tls

log = logging.getLogger("password-manager")


def hostnames() -> list[str]:
    names = [n.strip() for n in os.getenv("TLS_HOSTNAMES", "").split(",") if n.strip()]
    for extra in ("localhost", "127.0.0.1", "::1", socket.gethostname()):
        if extra and extra.lower() not in {n.lower() for n in names}:
            names.append(extra)
    return names


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s:     %(message)s")
    data = Path(os.getenv("DATA_DIR", "data"))
    options = {}
    if os.getenv("TLS", "auto").strip().lower() in ("off", "false", "0", "no"):
        port = int(os.getenv("PORT", "8080"))
        log.warning("TLS=off: plain HTTP on port %d. Use it behind a TLS proxy or as http://localhost only", port)
    else:
        port = int(os.getenv("PORT", "8443"))
        cert, key = os.getenv("TLS_CERT_FILE"), os.getenv("TLS_KEY_FILE")
        if not (cert and key):
            names = hostnames()
            cert, key = tls.self_signed(data / "tls", names)
            # Offered for download (/tls/cert.pem) so that browsers can be told to trust it.
            os.environ["PM_SELF_SIGNED_CERT"] = str(cert)
            log.info("self-signed certificate %s for %s", cert, ", ".join(names))
        options = {"ssl_certfile": str(cert), "ssl_keyfile": str(key)}
    uvicorn.run("app.main:make_app", factory=True, host=os.getenv("HOST", "0.0.0.0"), port=port,
                server_header=False, **options)


if __name__ == "__main__":
    main()
