export type PlaybackEngine = "hlsjs" | "native_hls" | "unsupported";

export function selectPlaybackEngine(
  hlsJsSupported: boolean,
  canPlayNativeHls: boolean,
): PlaybackEngine {
  if (hlsJsSupported) return "hlsjs";
  return canPlayNativeHls ? "native_hls" : "unsupported";
}
