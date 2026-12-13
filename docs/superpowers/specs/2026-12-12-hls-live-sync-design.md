# Live catch-up and deliberate pauses

On long streams, recover delay caused by buffering without blacking out the TV
or skipping something the viewer deliberately paused to watch. Trial this on
`codex/hls-live-sync`. Merging and deployment come later.

## Approaches

- Keeping the existing players and reconnecting manually is simple, but the
  viewer has to track delay. Reconnecting briefly blanks the screen.
- Native HLS exposed a seekable range on the LG TV, but seeks did not reliably
  recover delay. Client-side MPEG-TS remuxing previously caused audio drift.
- We chose **hls.js with server-packaged fragmented MP4** after the TV trial
  recovered delay in place. It adds a player dependency and a few seconds of
  initial buffering. FFmpeg copies the original audio and video without
  re-encoding. The TV does no MPEG-TS conversion.

## Playback

Use hls.js 1.7.5 on supported LG webOS, desktop and iOS browsers. Fall back to
native HLS where available. Otherwise report unsupported playback. Select by
capability alone. FFmpeg is required for playback and already ships in Docker.
Return a clear service error when unavailable. Automatic catch-up and pause protection
apply to hls.js. Preserve per-viewer quality, shared HLS sessions, release on
exit, and existing offline and error handling.

The default target is **6 seconds behind the local HLS live edge**. Set
`hls_live_sync_seconds` in `config.json` or `STREAMLINK_WEB_HLS_LIVE_SYNC_SECONDS`
to a positive number such as `3.5`. Upstream delay adds to this. Long keyframe
intervals and jitter can make lower targets less reliable.

Use the trial settings for normal playback. Allow up to 1.1× to recover small
delays. Above target plus 4 seconds, let hls.js seek to its live sync position.
Keep the target fixed across stalls. Delay alone never triggers a reconnect.

**Pause** disables both corrections and resets speed to 1×. **Play** resumes
there at 1×, even after further buffering. **Go Live** seeks forward to the
target, resumes playback and restores automatic catch-up. Make this action
available by pointer and TV remote. Show estimated local delay alongside
buffered seconds and distinguish paused, delayed and live playback.

For long pauses, retain 30 segments (about a minute at the
two-second segment target). Honor locally buffered media that still connects
to the available playlist. If playback can no longer continue from the paused
point, rejoin live on Play. This is a rolling window with no permanent recording.

## One playback path

Remove the /stream.ts route, direct and remuxed TS pipelines, pipeline registry,
mpegts.js and playback user-agent rules in a separate commit. Keep MPEG-TS
alignment at the FFmpeg input. Use hls_url as the single media URL. Remove
default_pipeline, pipeline, player_mode and stream_url from current schemas.
Read older config and favorites by ignoring obsolete keys. External clients
using stream.ts will need to switch to index.m3u8.

## Verification

Check real FFmpeg fragments, AAC audio-only playback, configuration, engine
selection and session cleanup. In Chromium, exercise a stall, a pause beyond
the automatic seek threshold, 1× resume, Go Live and an expired pause. Confirm
that one viewer's pause or exit does not interrupt a second viewer. Use the
branch for everyday viewing on the physical TV before considering a merge.
