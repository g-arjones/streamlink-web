import type Hls from "hls.js";

const MAX_CATCH_UP_RATE = 1;
const MAX_DRIFT_SECONDS = 5;

export function liveSyncConfig(target: number) {
  return {
    startOnSegmentBoundary: true,
    liveSyncDuration: target,
    liveMaxLatencyDuration: target + MAX_DRIFT_SECONDS,
    maxLiveSyncPlaybackRate: MAX_CATCH_UP_RATE,
    liveSyncOnStallIncrease: 0,
    lowLatencyMode: true,
    backBufferLength: 12,
  };
}

// hls.js checks max latency on playlist refresh, even when the media is paused.
// Keep both corrections disabled after Play until the viewer chooses Go Live.
export function suspendLiveSync(hls: Hls, video: HTMLVideoElement) {
  hls.config.liveMaxLatencyDuration = Infinity;
  hls.config.maxLiveSyncPlaybackRate = 1;
  video.playbackRate = 1;
}

export function restoreLiveSync(hls: Hls, video: HTMLVideoElement) {
  hls.config.liveMaxLatencyDuration = hls.userConfig.liveMaxLatencyDuration;
  hls.config.maxLiveSyncPlaybackRate = MAX_CATCH_UP_RATE;
  const position = hls.liveSyncPosition;
  if (position !== null && position > video.currentTime) {
    video.currentTime = position;
  }
}

export function pauseExpired(hls: Hls, video: HTMLVideoElement) {
  const start = hls.latestLevelDetails?.fragmentStart;
  if (start === undefined || video.currentTime >= start) return false;
  // Buffered media can bridge back into the rolling playlist.
  const { buffered, currentTime } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && buffered.end(i) >= start) return false;
  }
  return true;
}
