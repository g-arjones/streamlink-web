export type PlaybackEngine = "native_ts" | "native_hls" | "mpegts";

export interface PlaybackCapabilities {
  userAgent: string;
  maxTouchPoints: number;
  mseLivePlayback: boolean;
  canPlayNativeTs: boolean;
  canPlayNativeHls: boolean;
}

/**
 * Detect iOS and iPadOS devices, including iPadOS Safari reporting a desktop Macintosh UA.
 */
export function isIosDevice(userAgent: string, maxTouchPoints: number): boolean {
  return (
    /iphone|ipad|ipod/i.test(userAgent) || (/macintosh/i.test(userAgent) && maxTouchPoints > 1)
  );
}

/**
 * Detect LG webOS / NetCast Smart TV user agents.
 */
export function isWebOsUserAgent(userAgent: string): boolean {
  return /web0s|webos|netcast/i.test(userAgent);
}

/**
 * Choose the optimal playback engine from probed browser and media capabilities.
 */
export function selectPlaybackEngine(caps: PlaybackCapabilities): PlaybackEngine {
  // Check iOS before MSE because iOS 17.1+ exposes ManagedMediaSource (mseLivePlayback: true)
  // while native HLS remains the reliable live playback path.
  if (isIosDevice(caps.userAgent, caps.maxTouchPoints) && caps.canPlayNativeHls) {
    return "native_hls";
  }

  // Real LG webOS supports native TS/HLS in firmware, whereas desktop Chromium spoofing a
  // webOS UA in Playwright returns "" for both canPlayType checks and falls through to mpegts.
  if (isWebOsUserAgent(caps.userAgent) && (caps.canPlayNativeTs || caps.canPlayNativeHls)) {
    return "native_ts";
  }

  if (caps.mseLivePlayback) {
    return "mpegts";
  }

  if (caps.canPlayNativeHls) {
    return "native_hls";
  }

  return "native_ts";
}

/**
 * Probe the current browser's <video> element and navigator properties to select an engine.
 */
export function detectBrowserPlaybackEngine(
  video: HTMLVideoElement | null,
  mseLivePlayback: boolean,
): PlaybackEngine {
  const userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const maxTouchPoints = typeof navigator !== "undefined" ? (navigator.maxTouchPoints ?? 0) : 0;
  const canPlayNativeTs = Boolean(video?.canPlayType("video/mp2t"));
  const canPlayNativeHls = Boolean(video?.canPlayType("application/vnd.apple.mpegurl"));

  return selectPlaybackEngine({
    userAgent,
    maxTouchPoints,
    mseLivePlayback,
    canPlayNativeTs,
    canPlayNativeHls,
  });
}
