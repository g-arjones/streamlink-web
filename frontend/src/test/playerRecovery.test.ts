import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import {
  ACTIVE_STALL_TIMEOUT_MS,
  HEALTHY_PLAYBACK_RESET_MS,
  INITIAL_RECONNECT_DELAY_MS,
  MAX_RECONNECT_ATTEMPTS,
  MAX_RECONNECT_DELAY_MS,
  STARTUP_STALL_TIMEOUT_MS,
  classifyPlaybackHttpStatus,
  classifyNativeProbeError,
  classifyNativeProbeQuality,
  computeReconnectDelayMs,
  findNextBufferedRangeStart,
} from "../components/playerRecovery";

function makeTimeRanges(ranges: Array<[number, number]>): TimeRanges {
  return {
    length: ranges.length,
    start(index: number): number {
      return ranges[index][0];
    },
    end(index: number): number {
      return ranges[index][1];
    },
  };
}

describe("playerRecovery", () => {
  it("exports expected timing constants and exponential backoff capped at 15s", () => {
    expect(INITIAL_RECONNECT_DELAY_MS).toBe(1000);
    expect(MAX_RECONNECT_DELAY_MS).toBe(15000);
    expect(MAX_RECONNECT_ATTEMPTS).toBe(5);
    expect(HEALTHY_PLAYBACK_RESET_MS).toBe(10000);
    expect(STARTUP_STALL_TIMEOUT_MS).toBe(25000);
    expect(ACTIVE_STALL_TIMEOUT_MS).toBe(10000);

    expect(computeReconnectDelayMs(-1)).toBe(1000);
    expect(computeReconnectDelayMs(0)).toBe(1000);
    expect(computeReconnectDelayMs(1)).toBe(2000);
    expect(computeReconnectDelayMs(2)).toBe(4000);
    expect(computeReconnectDelayMs(3)).toBe(8000);
    expect(computeReconnectDelayMs(4)).toBe(15000);
    expect(computeReconnectDelayMs(5)).toBe(15000);
  });

  it("finds the earliest playable future buffered range past a gap", () => {
    expect(findNextBufferedRangeStart(null, 5)).toBeNull();
    expect(findNextBufferedRangeStart(undefined, 5)).toBeNull();
    expect(findNextBufferedRangeStart(makeTimeRanges([]), 5)).toBeNull();
    expect(findNextBufferedRangeStart(makeTimeRanges([[0, 10]]), 5)).toBeNull();
    expect(findNextBufferedRangeStart(makeTimeRanges([[0, 10]]), 10)).toBeNull();

    // Standard MSE gap: [0, 10] then [12, 20] while stuck at 10
    expect(
      findNextBufferedRangeStart(
        makeTimeRanges([
          [0, 10],
          [12, 20],
        ]),
        10,
      ),
    ).toBe(12);

    // Ignores tiny unplayable future fragment (< 0.5s) and picks next valid range
    expect(
      findNextBufferedRangeStart(
        makeTimeRanges([
          [0, 10],
          [10.5, 10.8],
          [13, 18],
        ]),
        10,
      ),
    ).toBe(13);

    // Returns null if only tiny fragment exists ahead
    expect(
      findNextBufferedRangeStart(
        makeTimeRanges([
          [0, 10],
          [10.5, 10.8],
        ]),
        10,
      ),
    ).toBeNull();
  });

  it("classifies playlist status codes without treating transient failures as terminal", () => {
    expect(classifyPlaybackHttpStatus(410, "best")?.kind).toBe("offline");
    expect(classifyPlaybackHttpStatus(400, "best")?.kind).toBe("unsupported");
    expect(classifyPlaybackHttpStatus(404, "best")?.kind).toBe("not_found");
    expect(classifyPlaybackHttpStatus(422, "1080p60")?.message).toContain("1080p60");
    for (const code of [502, 503, 504, 0, undefined])
      expect(classifyPlaybackHttpStatus(code, "best")).toBeNull();
  });

  it("classifies native probe ApiError responses and network failures", () => {
    expect(classifyNativeProbeError(new ApiError(503, "Stream is offline"))).toMatchObject({
      kind: "offline",
    });
    expect(classifyNativeProbeError(new ApiError(410, "Stream is offline"))).toMatchObject({
      kind: "offline",
    });
    expect(classifyNativeProbeError(new ApiError(400, "No plugin can handle URL"))).toMatchObject({
      kind: "unsupported",
    });
    expect(classifyNativeProbeError(new ApiError(404, "Stream 's1' not found"))).toMatchObject({
      kind: "not_found",
    });

    expect(classifyNativeProbeError(new ApiError(502, "Bad Gateway"))).toBeNull();
    expect(classifyNativeProbeError(new TypeError("Failed to fetch"))).toBeNull();
    expect(classifyNativeProbeError(new Error("Network timeout"))).toBeNull();
  });

  it("classifies native probe quality availability against selectedQuality", () => {
    const unavailable = classifyNativeProbeQuality(["720p60", "480p", "best"], "1080p60");
    expect(unavailable).toMatchObject({ kind: "quality_unavailable" });
    expect(unavailable?.message).toContain("1080p60");

    expect(classifyNativeProbeQuality(["720p60", "480p"], "best")).toBeNull();
    expect(classifyNativeProbeQuality(["720p60", "480p"], "worst")).toBeNull();
    expect(classifyNativeProbeQuality(["1080p60", "720p60", "best"], "1080p60")).toBeNull();
  });
});
