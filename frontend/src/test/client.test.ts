import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  createStream,
  deleteStream,
  getHealth,
  listStreams,
  probeStream,
  probeUrl,
  quickPlay,
  startStream,
  stopStream,
  updateStream,
} from "../api/client";
import type { HealthResponse, StreamMetadata, StreamView } from "../api/types";

const sampleStream: StreamView = {
  id: "s1",
  name: "Alice",
  url: "https://twitch.tv/alice",
  quality: "1080p60",
  pipeline: "direct_ts",
  desired_state: "running",
  runtime_state: "running",
  is_favorite: true,
  viewer_count: 1,
  error_message: null,
  stream_url: "/streams/s1/stream.ts",
  player_mode: "mpegts",
  last_metadata: null,
};

const sampleMetadata: StreamMetadata = {
  plugin: "twitch",
  id: "123",
  author: "alice",
  title: "Live stream",
  category: "Just Chatting",
  available_qualities: ["best", "1080p60", "720p"],
  probed_at: "2026-12-03T12:00:00Z",
};

describe("API client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches health and streams list", async () => {
    const health: HealthResponse = { status: "ok", lan_urls: ["http://192.168.1.10:8000"] };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(health), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify([sampleStream]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getHealth()).resolves.toEqual(health);
    await expect(listStreams()).resolves.toEqual([sampleStream]);
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/health", expect.any(Object));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/streams", expect.any(Object));
  });

  it("handles create, update, delete, start, stop (200 & 204), probe, and quickPlay", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleStream), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleStream), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleStream), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleStream), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleStream), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleStream), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleMetadata), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(sampleStream), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createStream({ url: "https://twitch.tv/alice", name: "Alice", start: true }),
    ).resolves.toEqual(sampleStream);
    await expect(updateStream("s1", { quality: "720p" })).resolves.toEqual(sampleStream);
    await expect(deleteStream("s1")).resolves.toBeUndefined();
    await expect(startStream("s1")).resolves.toEqual(sampleStream);
    await expect(startStream("s1", { quality: "720p" })).resolves.toEqual(sampleStream);
    await expect(stopStream("s1")).resolves.toEqual(sampleStream);
    await expect(stopStream("qp-1")).resolves.toBeNull();
    await expect(probeStream("s1")).resolves.toEqual(sampleStream);
    await expect(probeUrl({ url: "https://twitch.tv/alice" })).resolves.toEqual(sampleMetadata);
    await expect(quickPlay({ url: "https://twitch.tv/alice", quality: "best" })).resolves.toEqual(
      sampleStream,
    );
  });

  it("throws ApiError with parsed FastAPI detail message", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: "Stream 's1' not found" }), {
          status: 404,
          statusText: "Not Found",
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: [{ loc: ["body", "url"], msg: "URL must use http:// or https://" }],
          }),
          { status: 422, statusText: "Unprocessable Entity" },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(listStreams()).rejects.toMatchObject({
      name: "ApiError",
      status: 404,
      message: "Stream 's1' not found",
    });

    await expect(probeUrl({ url: "bad" })).rejects.toThrow(ApiError);
  });
});
