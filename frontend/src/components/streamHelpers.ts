import { ApiError } from "../api/client";

export const PIPELINE_OPTIONS = [{ value: "direct_ts", label: "Direct MPEG-TS" }];

export function buildQualityOptions(
  availableQualities?: readonly string[],
  currentQuality?: string,
): string[] {
  const seen = new Set<string>();
  const candidates = [
    ...(availableQualities ?? []),
    ...(currentQuality ? [currentQuality] : []),
    "best",
    "worst",
  ];

  for (const candidate of candidates) {
    const cleaned = candidate.trim();
    if (cleaned) {
      seen.add(cleaned);
    }
  }

  return Array.from(seen);
}

export function resolveSupportedQuality(
  currentQuality: string,
  availableQualities?: readonly string[],
): string {
  const cleaned = currentQuality.trim();
  if (
    cleaned &&
    (cleaned === "best" || cleaned === "worst" || (availableQualities ?? []).includes(cleaned))
  ) {
    return cleaned;
  }
  const fallback = buildQualityOptions(availableQualities);
  if (fallback.includes("best")) {
    return "best";
  }
  return fallback[0] ?? "best";
}

export function getErrorMessage(error: unknown, fallback = "Request failed"): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

export function isOfflineApiError(error: unknown): boolean {
  const status =
    error instanceof ApiError
      ? error.status
      : error instanceof Error &&
          "status" in error &&
          typeof (error as { status: unknown }).status === "number"
        ? (error as { status: number }).status
        : null;
  if (status !== 410 && status !== 503) {
    return false;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return !message.includes("shutting down");
}

export function getProbeErrorMessage(
  error: unknown,
  fallback = "Failed to refresh stream metadata",
): string {
  if (isOfflineApiError(error)) {
    return "Stream is offline";
  }
  return getErrorMessage(error, fallback);
}
