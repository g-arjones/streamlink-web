export type PlaybackEngine = "hlsjs" | "native_ts" | "native_hls" | "mpegts";

export interface PlaybackCapabilities {
  userAgent: string;
  maxTouchPoints: number;
  mseLivePlayback: boolean;
  localHlsAvailable?: boolean;
  hlsJsSupported?: boolean;
  canPlayNativeTs: boolean;
  canPlayNativeHls: boolean;
  platform?: string;
  webdriver?: boolean;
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

function isDesktopOrAutomatedBrowser(caps: PlaybackCapabilities): boolean {
  if (caps.webdriver) {
    return true;
  }
  const platform = caps.platform?.trim() ?? "";
  return /^(macintel|win32|win64|linux x86_64|linux i686)$/i.test(platform);
}

/**
 * Choose the optimal playback engine from probed browser and media capabilities.
 */
export function selectPlaybackEngine(caps: PlaybackCapabilities): PlaybackEngine {
  if (caps.localHlsAvailable) {
    if (caps.hlsJsSupported) return "hlsjs";
    if (caps.canPlayNativeHls) return "native_hls";
  }

  // Older servers only advertise the HLS URL. Keep their existing routing.
  const nativeHls = caps.localHlsAvailable !== false && caps.canPlayNativeHls;
  if (isIosDevice(caps.userAgent, caps.maxTouchPoints) && nativeHls) {
    return "native_hls";
  }

  // Real LG webOS supports native TS/HLS in firmware, whereas desktop/automated Chromium
  // spoofing a webOS UA (e.g. Playwright) cannot play video/mp2t natively even when newer
  // Chromium reports "maybe" for application/vnd.apple.mpegurl — fall through to mpegts.
  const webOsNativeSupported =
    caps.canPlayNativeTs || (caps.canPlayNativeHls && !isDesktopOrAutomatedBrowser(caps));
  if (isWebOsUserAgent(caps.userAgent) && webOsNativeSupported) {
    return "native_ts";
  }

  if (caps.mseLivePlayback) {
    return "mpegts";
  }

  if (nativeHls) {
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
  localHlsAvailable?: boolean,
  hlsJsSupported?: boolean,
): PlaybackEngine {
  const userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const maxTouchPoints = typeof navigator !== "undefined" ? (navigator.maxTouchPoints ?? 0) : 0;
  const platform = typeof navigator !== "undefined" ? (navigator.platform ?? "") : "";
  const webdriver = typeof navigator !== "undefined" ? Boolean(navigator.webdriver) : false;
  const canPlayNativeTs = Boolean(video?.canPlayType("video/mp2t"));
  const canPlayNativeHls = Boolean(video?.canPlayType("application/vnd.apple.mpegurl"));

  return selectPlaybackEngine({
    userAgent,
    maxTouchPoints,
    mseLivePlayback,
    localHlsAvailable,
    hlsJsSupported,
    canPlayNativeTs,
    canPlayNativeHls,
    platform,
    webdriver,
  });
}
