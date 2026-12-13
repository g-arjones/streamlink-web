import { ApiError } from "../api/client";

export const INITIAL_RECONNECT_DELAY_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 15000;
export const MAX_RECONNECT_ATTEMPTS = 5;
export const HEALTHY_PLAYBACK_RESET_MS = 10000;
export const STARTUP_STALL_TIMEOUT_MS = 20000;
export const HLS_STARTUP_STALL_TIMEOUT_MS = 25000;
export const ACTIVE_STALL_TIMEOUT_MS = 10000;

export type TerminalErrorKind =
  | "offline"
  | "quality_unavailable"
  | "unsupported"
  | "not_found"
  | "retry_exhausted";

export interface TerminalPlayerError {
  kind: TerminalErrorKind;
  headline: string;
  message: string;
}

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

function getHttpStatusCode(info: unknown): number | null {
  if (
    typeof info === "object" &&
    info !== null &&
    "code" in info &&
    typeof (info as { code: unknown }).code === "number" &&
    Number.isFinite((info as { code: number }).code)
  ) {
    return (info as { code: number }).code;
  }
  return null;
}

export function classifyMpegtsError(
  errorType: unknown,
  errorDetail: unknown,
  info: unknown,
  selectedQuality: string,
): TerminalPlayerError | null {
  if (
    (errorType !== undefined && errorType !== null && errorType !== "NetworkError") ||
    errorDetail !== "HttpStatusCodeInvalid"
  ) {
    return null;
  }

  return classifyPlaybackHttpStatus(getHttpStatusCode(info), selectedQuality);
}

export function classifyPlaybackHttpStatus(
  code: number | null | undefined,
  selectedQuality: string,
): TerminalPlayerError | null {
  switch (code) {
    case 410:
      return {
        kind: "offline",
        headline: "Stream is offline",
        message: "This stream appears to be offline right now.",
      };
    case 422: {
      const qualityLabel = selectedQuality.trim() || "selected";
      return {
        kind: "quality_unavailable",
        headline: "Quality unavailable",
        message: `Quality '${qualityLabel}' is not available for this stream. Choose another quality or retry.`,
      };
    }
    case 400:
      return {
        kind: "unsupported",
        headline: "Unsupported stream URL",
        message:
          "No Streamlink plugin supports this stream URL or the stream settings are invalid.",
      };
    case 404:
      return {
        kind: "not_found",
        headline: "Stream not found",
        message: "This stream may have been removed or deleted.",
      };
    default:
      return null;
  }
}

export function classifyNativeProbeError(error: unknown): TerminalPlayerError | null {
  const status =
    error instanceof ApiError
      ? error.status
      : error instanceof Error &&
          "status" in error &&
          typeof (error as { status: unknown }).status === "number"
        ? (error as { status: number }).status
        : null;

  if (status === null) {
    return null;
  }

  const detail = error instanceof Error && error.message.trim() ? error.message.trim() : null;

  switch (status) {
    case 410:
    case 503:
      return {
        kind: "offline",
        headline: "Stream is offline",
        message:
          detail && detail.toLowerCase() !== "stream is offline"
            ? detail
            : "This stream appears to be offline right now.",
      };
    case 400:
      return {
        kind: "unsupported",
        headline: "Unsupported stream URL",
        message:
          detail && detail.toLowerCase() !== "unsupported stream url"
            ? detail
            : "No Streamlink plugin supports this stream URL.",
      };
    case 404:
      return {
        kind: "not_found",
        headline: "Stream not found",
        message:
          detail && detail.toLowerCase() !== "stream not found"
            ? detail
            : "This stream may have been removed or deleted.",
      };
    default:
      return null;
  }
}

export function classifyNativeProbeQuality(
  availableQualities: readonly string[],
  selectedQuality: string,
): TerminalPlayerError | null {
  const cleaned = selectedQuality.trim();
  if (!cleaned || cleaned === "best" || cleaned === "worst") {
    return null;
  }
  const hasQuality = availableQualities.some((quality) => quality.trim() === cleaned);
  if (hasQuality) {
    return null;
  }
  return {
    kind: "quality_unavailable",
    headline: "Quality unavailable",
    message: `Quality '${cleaned}' is not available for this stream. Choose another quality or retry.`,
  };
}
