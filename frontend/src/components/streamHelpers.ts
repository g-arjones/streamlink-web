import type { RuntimeState } from "../api/types";

export const STATE_COLOR_MAP: Record<RuntimeState, string> = {
  running: "green",
  starting: "yellow",
  error: "red",
  stopped: "gray",
};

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
