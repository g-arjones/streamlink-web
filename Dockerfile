# syntax=docker/dockerfile:1

# --- Stage 1: build the frontend ---
FROM node:22-alpine AS frontend
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
# Vite emits to ../src/streamlink_web/static (outDir) and creates it on build.
RUN npm run build

# --- Stage 2: install the Python package into a venv ---
FROM python:3.12-alpine AS builder
ENV UV_PYTHON_DOWNLOADS=never
RUN pip install --no-cache-dir uv
WORKDIR /app
COPY pyproject.toml uv.lock README.md ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src/ ./src/
# Bring in the built static assets from stage 1 before building the wheel.
COPY --from=frontend /app/src/streamlink_web/static ./src/streamlink_web/static
RUN uv sync --frozen --no-dev --no-editable

# --- Stage 3: slim runtime ---
FROM python:3.12-alpine AS runtime
RUN apk add --no-cache ffmpeg libstdc++ \
    && adduser -D -h /home/app app \
    && mkdir /data && chown app:app /data
COPY --from=builder /app/.venv /app/.venv
ENV PATH=/app/.venv/bin:$PATH \
    STREAMLINK_WEB_DATA_DIR=/data \
    PYTHONUNBUFFERED=1
WORKDIR /app
EXPOSE 8000
USER app
CMD ["streamlink-web"]
