# HLS live sync implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Recover live delay from stalls without disturbing deliberate pauses.

**Architecture:** The existing on-demand FFmpeg session serves fragmented MP4. Each stream view supplies the target in seconds. The player controls hls.js corrections and exposes Go Live through the existing OSD.

**Tech Stack:** FastAPI, FFmpeg, React, TypeScript, hls.js 1.7.5, pytest, Vitest and Playwright.

**Spec:** [Live catch-up and deliberate pauses](../specs/2026-12-12-hls-live-sync-design.md)

## Global Constraints

- Work locally on `codex/hls-live-sync`. Preserve the existing draft, exclude `tests/tv_probe/`, and leave merge and deployment for later.
- Preserve webOS Chrome 68, iOS and desktop support, shared sessions and per-viewer quality.
- No transcoding, TV-side TS conversion or latency-triggered reconnects.
- Use a 6s default, 1.1× rate cap, 4s extra seek threshold and 30 segments of history.

## Review Focus

1. A pause during accelerated playback immediately returns to 1×.
2. A buffered range may still connect an old pause to the playlist.
3. An offline manifest should produce one terminal error without a second probe.
4. Two viewers at the same quality must be able to leave independently.
5. An installation without FFmpeg must report why playback is unavailable.

### Task 1: Serve a configurable fMP4 stream

**Files:** In `src/streamlink_web/`, update `config.py`, `models.py`, `manager.py`, `main.py`, `pipelines/hls_remux.py` and `routes/media.py`. Test in `tests/test_config_and_store.py`, `tests/test_api_and_ws.py` and `tests/test_hls_remux.py`.

**Interfaces:** `AppConfig.hls_live_sync_seconds: float` feeds `HlsRemuxManager(live_sync_seconds: float)` and `StreamView.hls_live_sync_seconds: float | None`.

- [ ] Retain draft FFmpeg and API tests. Extend missing-FFmpeg and invalid-setting cases with `assert stream_json["hls_live_sync_seconds"] is None` and `with pytest.raises(ValidationError)` for zero, negatives and nonfinite values.
- [ ] Check the draft against `.venv/bin/python -m pytest -q -k 'hls or config'`. Initial pre-draft failures concerned TS segments and a missing init file.
- [ ] Finish the server draft. Validate positive finite seconds, default 6, with 3.5 supplied through config or environment. Match the playlist start offset to the target. Copy optional video/audio, convert AAC framing, scope init and m4s URLs by session, and allow only those files.
- [ ] Run `.venv/bin/python -m pytest -q` and `.venv/bin/ruff check src tests`. Require passing audio-only, init, fragment, traversal, release and configuration checks.
- [ ] Commit the listed server and test files with `feat: serve configurable fragmented MP4 HLS`.

### Task 2: Control live and delayed playback

**Files:** In `frontend/`, update `package.json`, `package-lock.json`, `src/api/types.ts`, `src/playback/selectPlayback.ts`, `src/components/{VideoPlayer.tsx,PlayerOsd.tsx,playerRecovery.ts}`, `src/test/{selectPlayback.test.ts,VideoPlayer.test.tsx}`. Finish `src/playback/liveSync.ts`.

**Interfaces:** Consume task 1 via `hls_live_sync_seconds?: number | null`. Expose `liveSyncConfig(target: number)`, `suspendLiveSync(hls: Hls, video: HTMLVideoElement): void`, `restoreLiveSync(hls: Hls, video: HTMLVideoElement): void` and `pauseExpired(hls: Hls, video: HTMLVideoElement): boolean`.

- [ ] Add capabilities tests for all three platforms and fallbacks. Mock Hls in player tests. In “pause during catch-up”, assert `expect(video.playbackRate).toBe(1)` and `expect(hls.config.liveMaxLatencyDuration).toBe(Infinity)` after Play. Cover buffering, repeated pause, buffered overlap, expired media, remote Go Live, fatal 410, release and destruction.
- [ ] From frontend, run `npm test -- VideoPlayer selectPlayback`. Confirm the missing hls.js integration fails.
- [ ] Use `Hls.isSupported()` with a supplied target, native HLS next, and retain legacy paths only until task 3. Give hls.js the existing client URL and cleanup. Preserve terminal HTTP classification for manifests and let recoverable errors retry in place.
- [ ] Wire pause protection, 1× resume, forward-only Go Live and expired resume. Restore the configured rate and threshold only on live return. Show LIVE, PAUSED or DELAYED and separate latency and buffer values. Share button order across remote and pointer actions.
- [ ] Run `npm test -- VideoPlayer selectPlayback` and `npm run typecheck`. Require passing tests and no type errors.
- [ ] Commit the listed frontend files with `feat: protect deliberate pauses during HLS live catch-up`.

### Task 3: Remove the TS playback stack

**Files:** Update src/streamlink_web/{config,models,manager,main,routes/media,pipelines/__init__,pipelines/_ffmpeg}.py. Remove pipelines/{base,direct_ts,remux_ts}.py after extracting MpegTsAligner. Update tests/test_{manager,api_and_ws,config_and_store,pipelines}.py and retire test_remux_ts.py. Update the frontend package files, API types, playback selector, player, recovery helpers and their tests and fixtures.

**Interfaces:** Require hls_url and numeric hls_live_sync_seconds. selectPlaybackEngine(hlsJsSupported: boolean, canPlayNativeHls: boolean) returns hlsjs, native_hls or unsupported.

- [ ] Test legacy favorites without migration, removed schema fields and routes, capability-only selection and missing FFmpeg. Assert `"pipeline" not in view`, `"stream_url" not in view` and `expect(selectPlaybackEngine(false, false)).toBe("unsupported")`.
- [ ] Run pytest and frontend playback tests. Expect old fields and legacy routing to fail.
- [ ] Remove registry, /stream.ts, TS modes and mpegts.js. Preserve input alignment, HLS lifecycle, metadata and error coverage. Return HTTP 503 when FFmpeg is unavailable and ignore old config and state keys.
- [ ] Run full pytest, frontend unit tests and typecheck. Require green results.
- [ ] Commit separately with `refactor: use HLS as the only playback transport`.

### Task 4: Verify the integrated player and document the trial

**Files:** `frontend/e2e/app.spec.ts` and `README.md`.

**Interfaces:** Exercise task 2 through the production build, existing test server and real video events.

- [ ] Update TS-specific expectations to check manifest, init and media responses. Assert `expect(offlineStreamRequests).toBe(1)` and `expect(stats.active_processes).toBe(1)` for two same-quality players and after the first exits, then zero after both exit.
- [ ] In Chromium, hold fragment delivery until waiting, then release and verify catch-up without replacing the source. Pause beyond 10s, assert `expect(videoTime).toBeCloseTo(pausedTime, 1)`, then 1× progress and a forward Go Live seek. Exercise expiry by advancing the playlist past buffered media.
- [ ] Build and run `npm run build && npm run test:e2e` from frontend. Diagnose any failures using the actual stream timeline.
- [ ] Document config precedence, local versus upstream delay, fallback behavior, pause window and Go Live. Run `npm test`, `npm run lint`, `npm run format:check`, full backend checks and `git diff --check`. Require passing results.
- [ ] Commit the integration tests and README with `test: verify HLS live and delayed playback in Chromium`. Review the branch and leave it available for physical TV use.
