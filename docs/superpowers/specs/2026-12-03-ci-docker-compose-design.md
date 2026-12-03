# CI, Multi-Stage Dockerfile, and Docker Compose Design

**Date:** 2026-12-03
**Size:** Small change
**Reference:** `tether-ddns` (`.github/workflows/ci.yml`, `Dockerfile`, `docker-compose.yml`)

## Intent & Why

Mirror the established `tether-ddns` CI and containerization setup for `streamlink-web` so every push and pull request runs the full backend, frontend, and Playwright E2E check suite, pushes to `main` or `v*` tags publish container images to GitHub Container Registry (GHCR), and self-hosting works out of the box with a lean multi-stage Alpine image and `docker compose up -d`.

## Goals

- **GitHub Actions CI (`.github/workflows/ci.yml`):** Run `backend`, `frontend`, and `e2e` jobs on pushes to `main`, `v*` tags, and PRs targeting `main`; build and push `ghcr.io/${{ github.repository }}` (`linux/amd64`) on pushes only once all test jobs pass.
- **Multi-stage `Dockerfile`:** 3-stage Alpine build (`node:22-alpine` → `python:3.12-alpine` with `uv` → slim non-root `python:3.12-alpine` runtime with `ffmpeg`) serving both the compiled Vite SPA and FastAPI app via `CMD ["streamlink-web"]`.
- **`.dockerignore`:** Keep host `.venv`, `frontend/node_modules`, `data/`, caches, git metadata, and locally built static files out of the Docker build context.
- **`docker-compose.yml`:** Single-service Compose file (`streamlink-web`, `build: .`, `image: streamlink-web:local`, `8000:8000`, `/etc/localtime` RO, `streamlink-data:/data`, `restart: unless-stopped`) with commented `network_mode: host` guidance for real LAN/TV URL auto-detection.
- **Documentation (`README.md`):** Add a short `## Docker` section covering Compose startup, persistent `/data`, bundled `ffmpeg`, and optional host networking.

## Non-Goals

- Multi-architecture (`linux/arm64`) CI builds.
- Application code, configuration schema, or test-suite changes.
- Publishing to registries other than GHCR or adding deployment automation.

## Anti-Goals

- Omitting `ffmpeg` from the runtime image (causes Streamlink's `MuxedHLSStream` and YouTube adaptive streams to drop muxed qualities silently).
- Running the container as `root` or shipping Node.js, build caches, or dev dependencies in the final runtime stage.
- Publishing Docker images from pull requests.
- Letting CI `e2e` fail because `ffmpeg` is missing on the runner or `src/streamlink_web/static/` has not been built before Playwright starts `tests/e2e_server.py`.

## Constraints

- Default branch is `main` (`github.com/g-arjones/streamlink-web`).
- Python `>=3.12` via `uv` (`pyproject.toml` + `uv.lock`, `hatchling` build backend, `src/streamlink_web` package layout); every Linux runtime dependency in `uv.lock` ships `musllinux` wheels for Python 3.12.
- Frontend uses Node 22 and Vite (`frontend/vite.config.ts` emits to `../src/streamlink_web/static` and creates the directory automatically, without importing anything from `src/`).
- Runtime reads `STREAMLINK_WEB_DATA_DIR` (set to `/data` in the image) and listens on `0.0.0.0:8000` by default.
- `tests/e2e_server.py` invokes `ffmpeg` to generate live MPEG-TS test streams, and `frontend/e2e/app.spec.ts` expects built SPA assets under `src/streamlink_web/static/`.

## Approaches

1. **Direct Alpine mirror + `ffmpeg` (Picked):** 3-stage `node:22-alpine` → `python:3.12-alpine` → `python:3.12-alpine` + `ffmpeg`, `.dockerignore`, single-service `docker-compose.yml`, and 4-job `linux/amd64` GHCR workflow. Matches `tether-ddns` 1:1, keeps builds fast and lean, and supports full Streamlink muxing.
2. **Debian `python:3.12-slim` runtime:** Trades a significantly larger `ffmpeg` + glibc image for `manylinux` wheel safety. Rejected because all current `uv.lock` Linux dependencies already provide `musllinux` wheels and Alpine matches `tether-ddns`.
3. **Alpine mirror + multi-arch (`linux/amd64,linux/arm64`) CI:** Adds ARM64 GHCR images via QEMU + `BUILDPLATFORM`. Rejected for now to avoid QEMU CI overhead and extra workflow complexity when `linux/amd64` is sufficient.

## Decided Details

### User Decisions
- Follow the `tether-ddns` structure for `.github/workflows/ci.yml`, `Dockerfile`, and `docker-compose.yml`.
- Include `ffmpeg` in the runtime Docker image.
- Use Approach 1 (Alpine multi-stage image + `linux/amd64` GHCR publishing).

### Builder Calls (Confirm During Review)
- **`.dockerignore`:** Add one (absent in `tether-ddns`) so local `.venv/`, `frontend/node_modules/`, `data/`, `.git/`, and stale static output are excluded from the build context.
- **Stage 1 (`frontend`) isolation:** Omit `COPY src/` from Stage 1 since `vite.config.ts` creates `../src/streamlink_web/static` itself and imports nothing from `src/`, preventing backend edits from invalidating the frontend Docker build cache.
- **Stage 2 (`builder`) lean deps:** Run `uv sync --frozen --no-dev` without Alpine C compiler packages (`build-base`/`gcc`/`musl-dev`/`libffi-dev`) since all Linux packages in `uv.lock` have `musllinux` wheels; fall back to installing build tools only if local `docker build` proves a wheel compiles from source.
- **CI job commands:**
  - `backend`: `uv sync --frozen`, `uv run ruff check src tests`, `uv run pytest -v`.
  - `frontend`: `npm ci`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run build`.
  - `e2e`: `sudo apt-get update && sudo apt-get install -y ffmpeg`, `uv sync --frozen`, `npm ci`, `npm run build`, `npx playwright install --with-deps chromium`, `npm run test:e2e`.
  - `docker`: `needs: [backend, frontend, e2e]`, `if: github.event_name == 'push'`, GHCR login + metadata tags (`latest` on default branch, branch ref, semver `{{version}}` & `{{major}}.{{minor}}`, sha) + Buildx with `type=gha` cache.
- **README update:** Add a concise `## Docker` section to `README.md` mirroring `tether-ddns`.

## What's Left to the Builder

- Pin GitHub Actions versions consistently with `tether-ddns` (`checkout@v4`, `setup-uv@v5`, `setup-node@v4`, `docker/login-action@v3`, `docker/metadata-action@v5`, `docker/setup-buildx-action@v3`, `docker/build-push-action@v6`).
- Choose how `uv` is installed in Stage 2 (`pip install --no-cache-dir uv` or copying the official `uv` binary).
- Verify locally: build the Docker image, run a container smoke test (`GET /api/health`, `GET /` serving SPA HTML, `ffmpeg -version`, and `FFMPEGMuxer.is_usable()`), validate `docker compose config`, and run the local backend/frontend verification commands.
