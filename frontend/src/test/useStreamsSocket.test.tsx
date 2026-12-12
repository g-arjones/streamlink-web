import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStreamsSocket } from "../api/useStreamsSocket";
import type { StreamView } from "../api/types";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {
    this.closed = true;
  }
}

const sampleStream: StreamView = {
  id: "s1",
  name: "Alice",
  url: "https://twitch.tv/alice",
  quality: "1080p60",
  pipeline: "direct_ts",
  channel_number: 100,
  is_favorite: true,
  viewer_count: 1,
  stream_url: "/streams/s1/stream.ts",
  hls_url: "/streams/s1/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: null,
};

describe("useStreamsSocket", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("applies snapshot, stream_updated, and stream_deleted events and tracks initialized state", () => {
    const { result } = renderHook(() => useStreamsSocket());
    const ws = FakeWebSocket.instances[0];

    expect(result.current.initialized).toBe(false);

    act(() => {
      ws.onopen?.();
    });
    expect(result.current.connected).toBe(true);
    expect(result.current.initialized).toBe(false);

    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: "snapshot", streams: [sampleStream] }) });
    });
    expect(result.current.connected).toBe(true);
    expect(result.current.initialized).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.streams).toHaveLength(1);

    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "stream_updated",
          stream: { ...sampleStream, viewer_count: 2 },
        }),
      });
    });
    expect(result.current.streams[0].viewer_count).toBe(2);

    const secondStream: StreamView = { ...sampleStream, id: "s2", name: "Bob" };
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({ type: "stream_updated", stream: secondStream }),
      });
    });
    expect(result.current.streams).toHaveLength(2);

    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: "stream_deleted", stream_id: "s1" }) });
    });
    expect(result.current.streams).toHaveLength(1);
    expect(result.current.streams[0].id).toBe("s2");
  });

  it("reconnects with bounded backoff on close and cleans up on unmount", () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useStreamsSocket());
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws1 = FakeWebSocket.instances[0];

    act(() => {
      ws1.onopen?.();
      ws1.onmessage?.({ data: JSON.stringify({ type: "snapshot", streams: [sampleStream] }) });
    });
    expect(result.current.connected).toBe(true);
    expect(result.current.initialized).toBe(true);

    act(() => {
      ws1.onerror?.();
      ws1.onclose?.();
    });
    expect(result.current.connected).toBe(false);
    expect(result.current.initialized).toBe(true);
    expect(result.current.error).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1];

    act(() => {
      ws2.onopen?.();
    });
    expect(result.current.connected).toBe(true);
    expect(result.current.error).toBeNull();

    unmount();
    expect(ws2.closed).toBe(true);
  });

  it("upsertStream adds a new stream and updates an existing stream in place without duplicating on subsequent WS stream_updated", () => {
    const { result } = renderHook(() => useStreamsSocket());
    const ws = FakeWebSocket.instances[0];

    act(() => {
      ws.onopen?.();
      ws.onmessage?.({ data: JSON.stringify({ type: "snapshot", streams: [sampleStream] }) });
    });
    expect(result.current.streams).toHaveLength(1);

    const quickPlayStream: StreamView = {
      ...sampleStream,
      id: "qp1",
      name: "Quick Play Channel",
      url: "https://twitch.tv/qp1",
      channel_number: null,
      is_favorite: false,
      viewer_count: 0,
      stream_url: "/streams/qp1/stream.ts",
      hls_url: "/streams/qp1/index.m3u8",
    };

    // Add a new stream via upsertStream
    act(() => {
      result.current.upsertStream(quickPlayStream);
    });
    expect(result.current.streams).toHaveLength(2);
    expect(result.current.streams[1]).toEqual(quickPlayStream);

    // Update an existing stream in place via upsertStream
    act(() => {
      result.current.upsertStream({ ...quickPlayStream, name: "Renamed Quick Play" });
    });
    expect(result.current.streams).toHaveLength(2);
    expect(result.current.streams[1].name).toBe("Renamed Quick Play");

    // Subsequent matching WS stream_updated updates in place without duplicating
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "stream_updated",
          stream: { ...quickPlayStream, name: "Renamed Quick Play", viewer_count: 1 },
        }),
      });
    });
    expect(result.current.streams).toHaveLength(2);
    expect(result.current.streams.filter((s) => s.id === "qp1")).toHaveLength(1);
    expect(result.current.streams[1].viewer_count).toBe(1);
  });
});
