export const INITIAL_RECONNECT_DELAY_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 15000;
export const HEALTHY_PLAYBACK_RESET_MS = 10000;
export const STARTUP_STALL_TIMEOUT_MS = 20000;
export const ACTIVE_STALL_TIMEOUT_MS = 10000;

export function computeReconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(INITIAL_RECONNECT_DELAY_MS * 2 ** safeAttempt, MAX_RECONNECT_DELAY_MS);
}

export function findNextBufferedRangeStart(
  buffered: TimeRanges | null | undefined,
  currentTime: number,
  minGapSeconds = 0.1,
  minRangeSeconds = 0.5,
): number | null {
  if (!buffered || buffered.length === 0) {
    return null;
  }

  for (let i = 0; i < buffered.length; i += 1) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (start > currentTime + minGapSeconds && end - start >= minRangeSeconds) {
      return start;
    }
  }

  return null;
}

export function formatMpegtsError(errorType: unknown, errorDetail: unknown, info: unknown): string {
  const detailMsg =
    typeof info === "object" &&
    info !== null &&
    "msg" in info &&
    typeof (info as { msg: unknown }).msg === "string"
      ? (info as { msg: string }).msg
      : null;

  const parts = [
    errorType ? String(errorType) : null,
    errorDetail ? String(errorDetail) : null,
    detailMsg,
  ].filter((part): part is string => Boolean(part));

  return parts.length > 0 ? parts.join(" — ") : "Playback error";
}
