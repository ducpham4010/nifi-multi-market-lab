FROM python:3.14-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY app ./app

# Set by the docker-build component: image tag and full commit SHA.
ARG BUILD_VERSION=dev
ARG BUILD_REVISION=unknown
ENV APP_VERSION=$BUILD_VERSION \
    APP_REVISION=$BUILD_REVISION \
    DATA_DIR=/data

# The database (password-manager.db) and the self-signed certificate (tls/) live in /data: mount a volume there.
RUN mkdir /data && chown 10001:10001 /data
VOLUME /data
USER 10001
# HTTPS (self-signed unless TLS_CERT_FILE/TLS_KEY_FILE are given). TLS=off: plain HTTP on 8080.
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD ["python", "-c", "import os, ssl, urllib.request as u; off = os.getenv('TLS', 'auto').lower() in ('off', 'false', '0', 'no'); port = os.getenv('PORT') or ('8080' if off else '8443'); u.urlopen(('http' if off else 'https') + '://127.0.0.1:' + port + '/healthz', context=None if off else ssl._create_unverified_context(), timeout=4)"]
CMD ["python", "-m", "app"]
