# CI, Multi-Stage Dockerfile, and Docker Compose Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a GitHub Actions CI workflow (with GHCR publishing), a 3-stage Alpine `Dockerfile` (with `ffmpeg`), `.dockerignore`, `docker-compose.yml`, and Docker usage docs to `streamlink-web`.

**Architecture:** Mirror `tether-ddns`'s container and CI layout while adapting for `streamlink-web`'s `src/` Hatchling package, full check suite (`ruff`, `pytest`, `tsc`, `oxlint`, `oxfmt`, `vitest`, Playwright + `ffmpeg`), and runtime `ffmpeg` muxing requirement. Stage 1 builds the Vite SPA in `node:22-alpine`, Stage 2 installs production Python deps and the wheel non-editably into `/app/.venv` on `python:3.12-alpine`, and Stage 3 runs non-root (`app`) on `python:3.12-alpine` with `ffmpeg` and `/data`.

**Tech Stack:** Docker (multi-stage BuildKit, `node:22-alpine`, `python:3.12-alpine`), Docker Compose, `uv`, GitHub Actions, GitHub Container Registry (`ghcr.io`), `ffmpeg`.

**Spec:** [docs/superpowers/specs/2026-12-03-ci-docker-compose-design.md](../specs/2026-12-03-ci-docker-compose-design.md)

## Global Constraints

- Default branch is `main` (`github.com/g-arjones/streamlink-web`); CI triggers on pushes to `main` and `v*` tags, and PRs targeting `main`.
- Python `>=3.12` managed by `uv` (`pyproject.toml` + `uv.lock`, `hatchling`, `src/streamlink_web`); Node.js 22 for `frontend/`.
- Runtime container runs as non-root user `app`, exposes port `8000`, sets `STREAMLINK_WEB_DATA_DIR=/data` and `PYTHONUNBUFFERED=1`, includes `ffmpeg`, and starts with `CMD ["streamlink-web"]`.
- No application source code, config schema, or test-suite files are modified.
- GHCR images (`linux/amd64` only) publish on `push` events only, gated on `backend`, `frontend`, and `e2e` passing; never on pull requests.

## Review Focus

- **Build context leakage:** Host `.venv/`, `frontend/node_modules/`, `data/`, or locally pre-built `src/streamlink_web/static/*` leaking into Docker builds → verified in Task 1 via `.dockerignore` and clean container build.
- **Non-root `/data` writes and packaged assets:** `app` user failing to create `/data/config.json` or failing to serve built SPA / load bundled `worldsurfleague` plugin from `.venv` → verified in Task 1 container smoke test.
- **Streamlink `ffmpeg` muxer usability on Alpine:** Missing `ffmpeg` binary or runtime shared libs causing `FFMPEGMuxer.is_usable()` to return `False` → verified in Task 1 container smoke test.
- **Compose volume persistence & schema:** `docker-compose.yml` failing schema validation, failing to mount `/data` persistently across restarts, or misnaming env vars in comments → verified in Task 2 via `docker compose config` and container lifecycle smoke test.
- **CI `e2e` prerequisites and PR push guard:** `e2e` job missing `ffmpeg` or `npm run build` before Playwright, or `docker` job pushing on PRs / targeting `master` instead of `main` → verified in Task 3 YAML assertions plus local run of all CI commands.

---

### Task 1: Multi-stage `Dockerfile` and `.dockerignore`

**Files:**
- Create: `.dockerignore`
- Create: `Dockerfile`

**Interfaces:**
- Consumes: `pyproject.toml`, `uv.lock`, `README.md`, `src/streamlink_web/**`, `frontend/package.json`, `frontend/package-lock.json`, `frontend/**`.
- Produces: Multi-stage `Dockerfile` building an OCI image that runs `streamlink-web` as user `app` on port `8000` with `STREAMLINK_WEB_DATA_DIR=/data` and `ffmpeg` on `PATH`.

- [ ] **Step 1: Create `.dockerignore`**

Exclude build/runtime/editor clutter from the Docker build context:
- `.git`, `.gitignore`, `.github`
- `.venv`, `__pycache__`, `*.py[cod]`, `.pytest_cache`, `.ruff_cache`, `dist`, `build`, `*.egg-info`
- `data`
- `docs`, `.superpowers`, `tests`
- `frontend/node_modules`, `frontend/dist`, `frontend/playwright-report`, `frontend/test-results`, `playwright-report`, `test-results`
- `src/streamlink_web/static/*` (keeping `!src/streamlink_web/static/.gitkeep`)
- `Dockerfile`, `docker-compose.yml`, `.dockerignore`

- [ ] **Step 2: Create multi-stage `Dockerfile`**

Write a 3-stage `# syntax=docker/dockerfile:1` Dockerfile matching `tether-ddns` conventions with `streamlink-web` adaptations:
- **Stage 1 (`FROM node:22-alpine AS frontend`):**
  - `WORKDIR /app/frontend`
  - `COPY frontend/package.json frontend/package-lock.json ./`
  - `RUN npm ci`
  - `COPY frontend/ ./`
  - `RUN npm run build` (emits compiled SPA to `/app/src/streamlink_web/static` without needing `src/` in this stage)
- **Stage 2 (`FROM python:3.12-alpine AS builder`):**
  - `ENV UV_PYTHON_DOWNLOADS=never` (forces `.venv/bin/python` to link to `/usr/local/bin/python3`, which exists in Stage 3)
  - `RUN pip install --no-cache-dir uv` (no C build tools needed since all Linux deps in `uv.lock` ship `musllinux` wheels; add `build-base gcc musl-dev libffi-dev` only if Step 3 proves a wheel compiles from source)
  - `WORKDIR /app`
  - `COPY pyproject.toml uv.lock README.md ./`
  - `RUN uv sync --frozen --no-dev --no-install-project` (caches third-party deps separately from app source)
  - `COPY src/ ./src/`
  - `COPY --from=frontend /app/src/streamlink_web/static ./src/streamlink_web/static`
  - `RUN uv sync --frozen --no-dev --no-editable` (installs `streamlink_web` wheel including `static/**` and `plugins/**` into `/app/.venv`)
- **Stage 3 (`FROM python:3.12-alpine AS runtime`):**
  - `RUN apk add --no-cache ffmpeg libstdc++ && adduser -D -h /home/app app && mkdir /data && chown app:app /data`
  - `COPY --from=builder /app/.venv /app/.venv`
  - `ENV PATH=/app/.venv/bin:$PATH STREAMLINK_WEB_DATA_DIR=/data PYTHONUNBUFFERED=1`
  - `WORKDIR /app`
  - `EXPOSE 8000`
  - `USER app`
  - `CMD ["streamlink-web"]`

- [ ] **Step 3: Build the Docker image locally**

Run: `docker build -t streamlink-web:test .`
Expected: Exits 0; build context transfer is small (no `.venv` or `node_modules`), all 3 stages succeed cleanly, and final image size is reasonable.

- [ ] **Step 4: Run container smoke tests (non-root, `ffmpeg`, Streamlink muxer, plugins, SPA, `/data` persistence, no dev tools)**

Run one-shot checks against `streamlink-web:test`:
```bash
docker run --rm streamlink-web:test sh -c '
  set -e
  test "$(id -un)" = "app"
  test "$(id -u)" -ne 0
  ffmpeg -version >/dev/null
  ! command -v node >/dev/null 2>&1
  ! command -v pytest >/dev/null 2>&1
  python -c "
from pathlib import Path
import streamlink_web
from streamlink import Streamlink
from streamlink.stream.ffmpegmux import FFMPEGMuxer
pkg = Path(streamlink_web.__file__).parent
assert (pkg / \"static\" / \"index.html\").is_file(), \"missing static/index.html\"
assert (pkg / \"plugins\" / \"worldsurfleague.py\").is_file(), \"missing bundled plugin\"
assert FFMPEGMuxer.is_usable(Streamlink()), \"FFMPEGMuxer not usable\"
print(\"runtime assertions OK\")
"
'
```
Expected: Exits 0 and prints `runtime assertions OK`.

Then start a disposable container on an ephemeral host port with a temporary volume/dir, verify HTTP responses and `/data/config.json` creation, and clean up:
```bash
CID=$(docker run -d -p 127.0.0.1::8000 streamlink-web:test)
PORT=$(docker port "$CID" 8000/tcp | head -n1 | cut -d: -f2)
# wait up to 10s for /api/health
for i in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${PORT}/api/health" >/dev/null; then break; fi
  sleep 0.5
done
curl -sf "http://127.0.0.1:${PORT}/api/health"
curl -sf "http://127.0.0.1:${PORT}/" | grep -qi "<!doctype html>"
docker exec "$CID" test -f /data/config.json
docker rm -f "$CID"
```
Expected: `/api/health` returns 200 JSON, `/` returns the compiled SPA HTML, and `/data/config.json` exists owned by `app`.

- [ ] **Step 5: Clean up test tag and commit**

Run:
```bash
docker rmi streamlink-web:test
git add .dockerignore Dockerfile
git commit -m "build: add multi-stage Alpine Dockerfile and .dockerignore"
```

---

### Task 2: `docker-compose.yml` and `README.md` Docker Section

**Files:**
- Create: `docker-compose.yml`
- Modify: `README.md:45-55`

**Interfaces:**
- Consumes: `Dockerfile` from Task 1 (exposes port `8000`, persists config/state under `/data` via `STREAMLINK_WEB_DATA_DIR`, reads `STREAMLINK_WEB_HOST` / `STREAMLINK_WEB_PORT`).
- Produces: Local/self-hosted Compose stack (`streamlink-web` service, `streamlink-web:local` image, `streamlink-data` named volume) and `## Docker` documentation in `README.md`.

- [ ] **Step 1: Create `docker-compose.yml`**

Mirror `tether-ddns/docker-compose.yml` for `streamlink-web`:
- Service name: `streamlink-web`
- `build: .`
- `image: streamlink-web:local`
- `ports: ["8000:8000"]`
- Commented `network_mode: host` guidance explaining that host networking lets `streamlink-web` detect the host's real LAN IP for its `TV / LAN URL` instead of the Docker bridge IP, and that `STREAMLINK_WEB_PORT` (and optionally `STREAMLINK_WEB_HOST`) in an `environment:` block controls the bind port under host networking.
- `volumes:` `/etc/localtime:/etc/localtime:ro` and `streamlink-data:/data`.
- `restart: unless-stopped`
- Top-level `volumes:` declaring `streamlink-data:`.

- [ ] **Step 2: Add `## Docker` section to `README.md`**

Insert a concise `## Docker` section after `## Production Build & Run` mirroring `tether-ddns/README.md`:
- Explain that a multi-stage Alpine image (Vite frontend build + Python venv → non-root runtime with `ffmpeg`) and `docker-compose.yml` are included.
- Show `docker compose up -d` serving on `:8000`.
- Explain that `config.json` and `state.json` persist in the `streamlink-data` named volume mounted at `/data` (`STREAMLINK_WEB_DATA_DIR=/data`), and point to the commented `network_mode: host` note in `docker-compose.yml` for accurate `TV / LAN URL` auto-detection.

- [ ] **Step 3: Verify Compose config and full `docker compose` lifecycle**

Run:
```bash
docker compose config --quiet
docker compose config
```
Expected: Exits 0; resolved config shows service `streamlink-web`, image `streamlink-web:local`, port `8000`, `/etc/localtime` + `streamlink-data:/data` mounts, and `restart: unless-stopped`.

Run an isolated Compose smoke test using a throwaway project name (so it never touches any existing user data/ports, overriding port via `-p` project name or verifying build + startup):
```bash
docker compose -p slw-smoke build
CID=$(docker run -d --name slw-smoke-run -v slw-smoke-data:/data -p 127.0.0.1::8000 streamlink-web:local)
PORT=$(docker port "$CID" 8000/tcp | head -n1 | cut -d: -f2)
for i in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${PORT}/api/health" >/dev/null; then break; fi
  sleep 0.5
done
curl -sf "http://127.0.0.1:${PORT}/api/health"
docker exec "$CID" test -f /data/config.json
docker rm -f "$CID"
docker volume rm slw-smoke-data
```
Expected: `docker compose -p slw-smoke build` produces `streamlink-web:local`, container starts cleanly as `app` with a fresh named volume on `/data`, `/api/health` returns 200, `/data/config.json` is written inside the named volume, and cleanup succeeds.

- [ ] **Step 4: Commit**

```bash
git add docker-compose.yml README.md
git commit -m "build: add docker-compose.yml and Docker docs"
```

---

### Task 3: GitHub Actions CI Workflow (`.github/workflows/ci.yml`)

**Files:**
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: `Dockerfile` from Task 1, `pyproject.toml`, `uv.lock`, `frontend/package.json`, `frontend/package-lock.json`, `tests/e2e_server.py`, `frontend/e2e/app.spec.ts`.
- Produces: `.github/workflows/ci.yml` with `backend`, `frontend`, `e2e`, and `docker` jobs.

- [ ] **Step 1: Create `.github/workflows/ci.yml`**

Mirror `tether-ddns/.github/workflows/ci.yml` with `streamlink-web` adaptations:
- `name: CI`
- `on:` `push` (`branches: [main]`, `tags: ['v*']`) and `pull_request` (`branches: [main]`)
- `permissions:` `contents: read`, `packages: write`
- **`backend` (`Backend tests`, `ubuntu-latest`):**
  - `actions/checkout@v4`
  - `astral-sh/setup-uv@v5` (`enable-cache: true`)
  - `uv python install 3.12`
  - `uv sync --frozen`
  - `uv run ruff check src tests`
  - `uv run pytest -v`
- **`frontend` (`Frontend tests`, `ubuntu-latest`, `defaults.run.working-directory: frontend`):**
  - `actions/checkout@v4`
  - `actions/setup-node@v4` (`node-version: 22`, `cache: npm`, `cache-dependency-path: frontend/package-lock.json`)
  - `npm ci`
  - `npm run typecheck`
  - `npm run lint`
  - `npm run format:check`
  - `npm test`
  - `npm run build`
- **`e2e` (`End-to-end tests`, `ubuntu-latest`):**
  - `actions/checkout@v4`
  - `sudo apt-get update && sudo apt-get install -y --no-install-recommends ffmpeg`
  - `astral-sh/setup-uv@v5` (`enable-cache: true`)
  - `uv python install 3.12`
  - `uv sync --frozen`
  - `actions/setup-node@v4` (`node-version: 22`, `cache: npm`, `cache-dependency-path: frontend/package-lock.json`)
  - `npm ci` (`working-directory: frontend`)
  - `npm run build` (`working-directory: frontend`)
  - `npx playwright install --with-deps chromium` (`working-directory: frontend`)
  - `npm run test:e2e` (`working-directory: frontend`, `env: CI: 'true'`)
- **`docker` (`Build and push image`, `ubuntu-latest`, `needs: [backend, frontend, e2e]`, `if: github.event_name == 'push'`):**
  - `actions/checkout@v4`
  - `docker/login-action@v3` (`registry: ghcr.io`, `username: ${{ github.actor }}`, `password: ${{ secrets.GITHUB_TOKEN }}`)
  - `docker/metadata-action@v5` (`id: meta`, `images: ghcr.io/${{ github.repository }}`, tags: `latest` on default branch, branch ref, semver `{{version}}`, semver `{{major}}.{{minor}}`, `sha`)
  - `docker/setup-buildx-action@v3`
  - `docker/build-push-action@v6` (`context: .`, `push: true`, `tags`, `labels`, `cache-from: type=gha`, `cache-to: type=gha,mode=max`)

- [ ] **Step 2: Validate CI workflow YAML and invariants**

Run:
```bash
uv run python -c '
import yaml
with open(".github/workflows/ci.yml", encoding="utf-8") as f:
    wf = yaml.safe_load(f)
triggers = wf[True] if True in wf else wf["on"]
assert triggers["push"]["branches"] == ["main"]
assert triggers["push"]["tags"] == ["v*"]
assert triggers["pull_request"]["branches"] == ["main"]
assert wf["permissions"] == {"contents": "read", "packages": "write"}
jobs = wf["jobs"]
assert list(jobs.keys()) == ["backend", "frontend", "e2e", "docker"]
backend_runs = [s.get("run", "") for s in jobs["backend"]["steps"]]
assert any("ruff check src tests" in r for r in backend_runs)
assert any("pytest" in r for r in backend_runs)
frontend_runs = [s.get("run", "") for s in jobs["frontend"]["steps"]]
for cmd in ("npm ci", "npm run typecheck", "npm run lint", "npm run format:check", "npm test", "npm run build"):
    assert any(cmd in r for r in frontend_runs), f"missing {cmd}"
e2e_runs = [s.get("run", "") for s in jobs["e2e"]["steps"]]
assert any("ffmpeg" in r for r in e2e_runs)
build_idx = next(i for i, r in enumerate(e2e_runs) if "npm run build" in r)
e2e_idx = next(i for i, r in enumerate(e2e_runs) if "npm run test:e2e" in r)
assert build_idx < e2e_idx, "npm run build must precede npm run test:e2e"
assert jobs["docker"]["needs"] == ["backend", "frontend", "e2e"]
assert jobs["docker"]["if"] == "github.event_name == \x27push\x27"
print("CI workflow validation OK")
'
```
Expected: Exits 0 and prints `CI workflow validation OK`.

- [ ] **Step 3: Run the full local CI verification suite (backend, frontend, E2E)**

Run:
```bash
uv run ruff check src tests
uv run pytest -v
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run format:check
npm --prefix frontend test
npm --prefix frontend run build
npm --prefix frontend run test:e2e
```
Expected: Every command exits 0 with all checks and tests passing.

- [ ] **Step 4: Commit**

```bash
git add .github/workflows/ci.yml
git commit -m "ci: add GitHub Actions workflow for tests, E2E, and GHCR image publishing"
```
