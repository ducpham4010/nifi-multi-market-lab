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

# Accounts and Redis connections live in /data/redis-ui.json: mount a volume there.
RUN mkdir /data && chown 10001:10001 /data
VOLUME /data
USER 10001
EXPOSE 8080
CMD ["uvicorn", "--factory", "app.main:make_app", "--host", "0.0.0.0", "--port", "8080"]
