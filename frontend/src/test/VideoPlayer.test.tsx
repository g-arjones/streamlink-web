import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";

type Listener = (...args: unknown[]) => void;

const listeners = new Map<string, Listener[]>();

const supportHls = vi.fn(() => true);
const loadSource = vi.fn();
const destroyHls = vi.fn();
class FakeHls {
  static isSupported = supportHls;
  static Events = { ERROR: "error" };
  static ErrorDetails = {
    MANIFEST_LOAD_ERROR: "manifestLoadError",
    LEVEL_LOAD_ERROR: "levelLoadError",
  };
  config: Record<string, number>;
  liveSyncPosition = 42;
  latency = 6.1;
  latestLevelDetails = { fragmentStart: 0 };
  loadSource = loadSource;
  attachMedia = vi.fn();
  destroy = destroyHls;
  on(event: string, cb: Listener) {
    listeners.set(event, [cb]);
  }
  constructor(public userConfig: Record<string, number>) {
    this.config = { ...userConfig };
    hls = this;
  }
}
let hls: FakeHls;
vi.mock("hls.js", () => ({
  get default() {
    return FakeHls;
  },
}));

const mockPlayer = {
  attachMediaElement: vi.fn(),
  load: vi.fn(),
  play: vi.fn(),
  pause: vi.fn(),
  unload: vi.fn(),
  detachMediaElement: vi.fn(),
  destroy: vi.fn(),
  on: vi.fn((event: string, cb: Listener) => {
    const existing = listeners.get(event) ?? [];
    listeners.set(event, [...existing, cb]);
  }),
  off: vi.fn(),
};

const createPlayerMock = vi.fn((..._args: unknown[]) => mockPlayer);
const getFeatureListMock = vi.fn(() => ({ mseLivePlayback: true }));

vi.mock("mpegts.js", () => ({
  default: {
    getFeatureList: () => getFeatureListMock(),
    createPlayer: (...args: unknown[]) => createPlayerMock(...args),
    Events: {
      ERROR: "error",
      LOADING_COMPLETE: "loading_complete",
      STATISTICS_INFO: "statistics_info",
    },
  },
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    probeStream: vi.fn(),
    updateStream: vi.fn(),
  };
});

import { VideoPlayer, type VideoPlayerProps } from "../components/VideoPlayer";

const runningStream: StreamView = {
  id: "s1",
  name: "Channel One",
  url: "https://twitch.tv/one",
  quality: "1080p60",
  pipeline: "direct_ts",
  channel_number: 100,
  is_favorite: true,
  viewer_count: 1,
  stream_url: "/streams/s1/stream.ts",
  hls_url: "/streams/s1/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: {
    plugin: "twitch",
    id: null,
    author: "ChannelOne",
    title: "Grand Finals",
    category: "Esports",
    available_qualities: ["1080p60", "720p60", "best"],
    probed_at: "2026-12-03T12:00:00Z",
  },
};

const favoriteTwo: StreamView = {
  id: "s2",
  name: "Channel Two",
  url: "https://kick.com/two",
  quality: "720p60",
  pipeline: "direct_ts",
  channel_number: 200,
  is_favorite: true,
  viewer_count: 2,
  stream_url: "/streams/s2/stream.ts",
  hls_url: "/streams/s2/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: {
    plugin: "kick",
    id: null,
    author: "ChannelTwo",
    title: "Evening Match",
    category: "FPS",
    available_qualities: ["720p60", "best"],
    probed_at: "2026-12-03T12:05:00Z",
  },
};

const quickPlayStream: StreamView = {
  id: "qp1",
  name: "Quick Play Live",
  url: "https://youtube.com/watch?v=qp1",
  quality: "best",
  pipeline: "direct_ts",
  channel_number: null,
  is_favorite: false,
  viewer_count: 1,
  stream_url: "/streams/qp1/stream.ts",
  hls_url: "/streams/qp1/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: {
    plugin: "youtube",
    id: null,
    author: "QPAuthor",
    title: "Live Showcase",
    category: "Events",
    available_qualities: ["1080p", "best"],
    probed_at: "2026-12-03T12:10:00Z",
  },
};

const IOS_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const LG_WEBOS_UA =
  "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36 WebAppManager";
const DESKTOP_CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const originalUserAgentDescriptor = Object.getOwnPropertyDescriptor(navigator, "userAgent");
const originalMaxTouchPointsDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "maxTouchPoints",
);
const originalSendBeaconDescriptor = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
const originalCanPlayType = HTMLMediaElement.prototype.canPlayType;

function mockNavigatorCapabilities(userAgent: string, maxTouchPoints = 0): void {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    get: () => userAgent,
  });
  Object.defineProperty(navigator, "maxTouchPoints", {
    configurable: true,
    get: () => maxTouchPoints,
  });
}

function mockCanPlayType(supportedTypes: Record<string, CanPlayTypeResult>): void {
  HTMLMediaElement.prototype.canPlayType = vi.fn(
    (type: string): CanPlayTypeResult => supportedTypes[type] ?? "",
  );
}

function renderPlayer(
  stream: StreamView = runningStream,
  onBack = vi.fn(),
  initialQuality?: string | null,
  extraProps: Partial<VideoPlayerProps> = {},
) {
  return {
    onBack,
    ...render(
      <VideoPlayer
        stream={stream}
        initialQuality={initialQuality}
        onBack={onBack}
        {...extraProps}
      />,
    ),
  };
}

describe("VideoPlayer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    getFeatureListMock.mockReturnValue({ mseLivePlayback: true });
    vi.mocked(api.probeStream).mockResolvedValue(runningStream);
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    HTMLMediaElement.prototype.canPlayType = originalCanPlayType;
    if (originalUserAgentDescriptor) {
      Object.defineProperty(navigator, "userAgent", originalUserAgentDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).userAgent;
    }
    if (originalMaxTouchPointsDescriptor) {
      Object.defineProperty(navigator, "maxTouchPoints", originalMaxTouchPointsDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).maxTouchPoints;
    }
    if (originalSendBeaconDescriptor) {
      Object.defineProperty(navigator, "sendBeacon", originalSendBeaconDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).sendBeacon;
    }
  });

  function startHls(target = 6) {
    const result = renderPlayer({ ...runningStream, hls_live_sync_seconds: target });
    const video = result.container.querySelector("video")!;
    expect(loadSource).toHaveBeenCalledWith(
      expect.stringContaining("index.m3u8?quality=1080p60&client="),
    );
    video.currentTime = 12;
    fireEvent.playing(video);
    return { ...result, video };
  }

  it("protects a pause during catch-up across Play and buffering until remote Go Live", () => {
    const { video, unmount } = startHls(3.5);
    expect(hls.config).toMatchObject({
      liveSyncDuration: 3.5,
      liveMaxLatencyDuration: 7.5,
      maxLiveSyncPlaybackRate: 1.1,
      liveSyncOnStallIncrease: 0,
    });
    fireEvent.waiting(video);
    act(() => listeners.get("error")![0]("error", { fatal: false, details: "bufferStalledError" }));
    expect(hls.config.liveMaxLatencyDuration).toBe(7.5);
    video.playbackRate = 1.1;
    fireEvent.pause(video);
    expect(video.playbackRate).toBe(1);
    expect(hls.config.maxLiveSyncPlaybackRate).toBe(1);
    fireEvent.play(video);
    fireEvent.waiting(video);
    fireEvent.playing(video);
    fireEvent.timeUpdate(video);
    expect(screen.getByText(/DELAYED.*6.1s/)).toBeInTheDocument();
    expect(video.currentTime).toBe(12);
    expect(hls.config.liveMaxLatencyDuration).toBe(Infinity);
    fireEvent.pause(video);
    fireEvent.keyDown(document, { key: "ArrowRight" });
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(screen.getByRole("button", { name: "Go Live" })).toHaveFocus();
    fireEvent.keyDown(document, { key: "Enter" });
    expect(video.currentTime).toBe(42);
    expect(hls.config.liveMaxLatencyDuration).toBe(7.5);
    expect(hls.config.maxLiveSyncPlaybackRate).toBe(1.1);
    expect(loadSource).toHaveBeenCalledTimes(1);
    unmount();
    expect(destroyHls).toHaveBeenCalledTimes(1);
  });

  it.each([
    [22, 12],
    [19, 42],
  ])("checks whether buffered video to %ss bridges the live window", (end, expected) => {
    const { video } = startHls();
    fireEvent.pause(video);
    hls.latestLevelDetails.fragmentStart = 20;
    Object.defineProperty(video, "buffered", {
      value: { length: 1, start: () => 10, end: () => end },
    });
    fireEvent.play(video);
    expect(video.currentTime).toBe(expected);
    expect(hls.config.liveMaxLatencyDuration).toBe(expected === 12 ? Infinity : 10);
  });

  it("never seeks backward on Go Live and releases once after fatal manifest failure", () => {
    const sendBeacon = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", { value: sendBeacon, configurable: true });
    const { video, unmount } = startHls();
    fireEvent.pause(video);
    hls.liveSyncPosition = 10;
    fireEvent.click(screen.getByRole("button", { name: "Go Live" }));
    expect(video.currentTime).toBe(12);
    act(() =>
      listeners.get("error")![0]("error", {
        fatal: true,
        details: "manifestLoadError",
        response: { code: 410 },
      }),
    );
    expect(screen.getByText("Stream is offline")).toBeInTheDocument();
    expect(api.probeStream).not.toHaveBeenCalled();
    unmount();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(destroyHls).toHaveBeenCalledTimes(1);
  });

  it("initializes mpegts.js with liveBufferLatencyChasing=false and autoCleanupSourceBuffer=true", () => {
    renderPlayer();

    expect(createPlayerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "mpegts",
        isLive: true,
        url: "/streams/s1/stream.ts?quality=1080p60",
      }),
      expect.objectContaining({
        enableWorker: false,
        enableStashBuffer: true,
        stashInitialSize: 384 * 1024,
        liveBufferLatencyChasing: false,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 15,
      }),
    );
    expect(mockPlayer.attachMediaElement).toHaveBeenCalled();
    expect(mockPlayer.load).toHaveBeenCalled();

    renderPlayer(runningStream, vi.fn(), "720p60");
    expect(createPlayerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: "/streams/s1/stream.ts?quality=720p60",
      }),
      expect.any(Object),
    );
  });

  it("renders video without native controls, shows bottom-docked Cinema OSD, and keeps top scrim non-interactive", async () => {
    const user = userEvent.setup();
    const { container, rerender } = renderPlayer(runningStream, vi.fn(), null, {
      streams: [runningStream, favoriteTwo],
      tvMode: false,
    });

    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video).not.toHaveAttribute("controls");

    const topScrim = container.querySelector(".cinema-player__scrim-top") as HTMLElement | null;
    expect(topScrim).not.toBeNull();
    expect(within(topScrim!).queryAllByRole("button")).toHaveLength(0);
    expect(within(topScrim!).getByText("TWITCH")).toBeInTheDocument();
    expect(within(topScrim!).getByText("Channel One")).toBeInTheDocument();
    expect(within(topScrim!).getByText("Grand Finals")).toBeInTheDocument();

    const bar = screen.getByTestId("player-controls");
    expect(bar.style.top).toBe("");
    expect(bar).toHaveClass("cinema-osd-dock");
    expect(within(bar).getByRole("button", { name: /^home$/i })).toBeVisible();
    expect(within(bar).getByRole("button", { name: /^pause$/i })).toBeVisible();
    expect(within(bar).getByRole("button", { name: /^mute$/i })).toBeVisible();
    expect(within(bar).getByRole("slider", { name: /volume/i })).toBeVisible();
    expect(within(bar).getByRole("button", { name: /^reload$/i })).toBeVisible();
    expect(within(bar).getByRole("button", { name: /quality/i })).toHaveTextContent("1080p60");
    expect(within(bar).queryByRole("button", { name: /playback mode/i })).not.toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: /^channels$/i })).toBeVisible();
    expect(within(bar).getByRole("button", { name: /^fullscreen$/i })).toBeVisible();

    // H key toggles OSD visibility; clicking video wakes/toggles OSD
    fireEvent.keyDown(document, { key: "h" });
    expect(bar).not.toBeVisible();
    await user.click(video);
    expect(bar).toBeVisible();

    // TV mode hides desktop volume slider
    rerender(
      <VideoPlayer
        stream={runningStream}
        streams={[runningStream, favoriteTwo]}
        tvMode={true}
        onBack={vi.fn()}
      />,
    );
    expect(screen.queryByRole("slider", { name: /volume/i })).not.toBeInTheDocument();
  });

  it("auto-hides OSD after 5000ms idle playback, stays pinned when paused/open/unmute/reconnecting, and wakes on D-pad", async () => {
    vi.useFakeTimers();
    const { unmount: unmountFirst } = renderPlayer(runningStream, vi.fn(), null, {
      streams: [runningStream, favoriteTwo],
      tvMode: true,
    });

    const controls = screen.getByTestId("player-controls");
    expect(controls).toBeVisible();

    // Still visible at 4999ms; hides at 5000ms
    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(controls).toBeVisible();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(controls).not.toBeVisible();

    // Wakes on ArrowUp / ArrowLeft / ArrowRight / Enter focusing Main OSD Row
    act(() => {
      fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    });
    expect(controls).toBeVisible();
    expect(screen.getByRole("button", { name: /^pause$/i })).toHaveFocus();

    // Stays open while paused
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /^pause$/i }));
    });
    act(() => {
      vi.advanceTimersByTime(15000);
    });
    expect(controls).toBeVisible();
    expect(screen.getByRole("button", { name: /^play$/i })).toBeVisible();

    // Resuming playback restarts 5000ms idle timer
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /^play$/i }));
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(controls).not.toBeVisible();

    // Wakes directly into Channel Strip on ArrowDown when >1 stream, and stays pinned while strip open
    act(() => {
      fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    });
    expect(controls).toBeVisible();
    expect(screen.getByRole("region", { name: /quick-switch channels/i })).toBeVisible();
    act(() => {
      vi.advanceTimersByTime(15000);
    });
    expect(controls).toBeVisible();

    // Closing strip lets 5000ms auto-hide run, and opening Quality pills also pins OSD open
    act(() => {
      fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    });
    expect(
      screen.queryByRole("region", { name: /quick-switch channels/i }),
    ).not.toBeInTheDocument();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /quality/i }));
    });
    act(() => {
      vi.advanceTimersByTime(15000);
    });
    expect(controls).toBeVisible();
    expect(screen.getByRole("group", { name: /stream quality/i })).toBeVisible();

    // Close quality pills and hide OSD, then wake via Enter and verify reconnecting keeps OSD pinned
    act(() => {
      fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(controls).not.toBeVisible();

    act(() => {
      fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    });
    expect(controls).toBeVisible();

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(controls).toBeVisible();

    unmountFirst();

    // NeedsUnmute also keeps OSD pinned open
    const notAllowed = new DOMException("Autoplay blocked", "NotAllowedError");
    HTMLMediaElement.prototype.play = vi
      .fn()
      .mockRejectedValueOnce(notAllowed)
      .mockResolvedValue(undefined);
    const { unmount } = renderPlayer({ ...runningStream, id: "s-unmute-pin" }, vi.fn(), null, {
      tvMode: true,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      screen.getByRole("button", { name: /click \/ press ok to unmute/i }),
    ).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(screen.getByTestId("player-controls")).toBeVisible();
    unmount();
  });

  it("switches quality per-viewer via inline Quality pills (ArrowRight + Enter) without mutating favorite", () => {
    renderPlayer(runningStream, vi.fn(), null, { tvMode: true });

    const qualityBtn = screen.getByRole("button", { name: /quality/i });
    expect(qualityBtn).toHaveTextContent("1080p60");

    fireEvent.click(qualityBtn);
    const qualityGroup = screen.getByRole("group", { name: /stream quality/i });
    expect(within(qualityGroup).getByRole("button", { name: "1080p60" })).toHaveFocus();
    expect(within(qualityGroup).getByRole("button", { name: "720p60" })).toBeInTheDocument();
    expect(within(qualityGroup).getByRole("button", { name: "best" })).toBeInTheDocument();
    expect(within(qualityGroup).getByRole("button", { name: "worst" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(within(qualityGroup).getByRole("button", { name: "720p60" })).toHaveFocus();

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    expect(screen.queryByRole("group", { name: /stream quality/i })).not.toBeInTheDocument();
    expect(mockPlayer.destroy).toHaveBeenCalledTimes(1);
    expect(createPlayerMock).toHaveBeenCalledTimes(2);
    expect(createPlayerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: "/streams/s1/stream.ts?quality=720p60" }),
      expect.any(Object),
    );
    expect(api.updateStream).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /quality/i })).toHaveTextContent("720p60");
  });

  it("does not reset playback or selectedQuality when favorite default quality or last_metadata updates over WebSocket", () => {
    const { rerender, unmount } = renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    rerender(
      <VideoPlayer
        stream={{
          ...runningStream,
          quality: "720p60",
          last_metadata: {
            ...runningStream.last_metadata!,
            available_qualities: ["720p60", "480p", "best"],
          },
        }}
        onBack={vi.fn()}
      />,
    );

    expect(createPlayerMock).toHaveBeenCalledTimes(1);
    expect(mockPlayer.destroy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /quality/i })).toHaveTextContent("1080p60");

    unmount();
    expect(mockPlayer.pause).toHaveBeenCalledTimes(1);
    expect(mockPlayer.unload).toHaveBeenCalledTimes(1);
    expect(mockPlayer.detachMediaElement).toHaveBeenCalledTimes(1);
    expect(mockPlayer.destroy).toHaveBeenCalledTimes(1);
  });

  it("opens Quick-Switch Channel Strip ordered Quick Play first then Favorites and supports CH+/CH- wrap-around", () => {
    const onSwitchStream = vi.fn();
    renderPlayer(quickPlayStream, vi.fn(), null, {
      streams: [runningStream, favoriteTwo, quickPlayStream],
      tvMode: true,
      onSwitchStream,
    });

    // ArrowDown opens Channel Strip ordered [qp1, s1, s2]
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    const strip = screen.getByRole("region", { name: /quick-switch channels/i });
    const channelCards = within(strip).getAllByRole("button");
    expect(channelCards.map((btn) => btn.textContent)).toEqual([
      expect.stringContaining("Quick Play Live"),
      expect.stringContaining("Channel One"),
      expect.stringContaining("Channel Two"),
    ]);
    expect(channelCards[0]).toHaveTextContent(/playing/i);
    expect(channelCards[0]).toHaveFocus();

    // Selecting already-active channel closes strip without switching
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onSwitchStream).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("region", { name: /quick-switch channels/i }),
    ).not.toBeInTheDocument();

    // Re-open strip, ArrowRight + Enter switches to s1 (Channel One)
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(
      within(screen.getByRole("region", { name: /quick-switch channels/i })).getAllByRole(
        "button",
      )[1],
    ).toHaveFocus();

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onSwitchStream).toHaveBeenCalledTimes(1);
    expect(onSwitchStream).toHaveBeenCalledWith("s1");

    // CH+ advances and CH- wraps backward through Quick Play and favorites.
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 427 });
    expect(onSwitchStream).toHaveBeenLastCalledWith("s1");

    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 428 });
    expect(onSwitchStream).toHaveBeenLastCalledWith("s2");
  });

  it("unwinds Back (Escape / webOS 461) layer by layer and exits immediately on MediaStop (413)", () => {
    const onBack = vi.fn();
    renderPlayer(runningStream, onBack, null, {
      streams: [runningStream, favoriteTwo],
      tvMode: true,
    });

    const controls = screen.getByTestId("player-controls");

    // 1. Quality pills open -> 461 closes quality pills (OSD stays open, onBack not called)
    fireEvent.click(screen.getByRole("button", { name: /quality/i }));
    expect(screen.getByRole("group", { name: /stream quality/i })).toBeVisible();
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(screen.queryByRole("group", { name: /stream quality/i })).not.toBeInTheDocument();
    expect(controls).toBeVisible();
    expect(onBack).not.toHaveBeenCalled();

    // 2. Channel strip open -> 461 closes channel strip (OSD stays open, onBack not called)
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(screen.getByRole("region", { name: /quick-switch channels/i })).toBeVisible();
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(
      screen.queryByRole("region", { name: /quick-switch channels/i }),
    ).not.toBeInTheDocument();
    expect(controls).toBeVisible();
    expect(onBack).not.toHaveBeenCalled();

    // 3. Main OSD open -> 461 hides OSD (onBack not called)
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(controls).not.toBeVisible();
    expect(onBack).not.toHaveBeenCalled();

    // 4. OSD hidden -> 461 calls onBack()
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(onBack).toHaveBeenCalledTimes(1);

    // Also test Escape unwinds OSD -> onBack() and MediaStop (413) exits immediately even when strip is open
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(screen.getByRole("region", { name: /quick-switch channels/i })).toBeVisible();
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 413 });
    expect(onBack).toHaveBeenCalledTimes(2);
  });

  it("handles single-stream channel actions safely and switches channels cleanly with pending recovery cleared", () => {
    vi.useFakeTimers();
    const onSwitchStream = vi.fn();

    // Single stream: Channels button omitted, ArrowDown does not open strip, CH+/CH- do nothing
    const single = renderPlayer(runningStream, vi.fn(), null, {
      streams: [runningStream],
      tvMode: true,
      onSwitchStream,
    });

    expect(screen.queryByRole("button", { name: /^channels$/i })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(screen.getByTestId("player-controls")).not.toBeVisible();

    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(screen.getByTestId("player-controls")).toBeVisible();
    expect(
      screen.queryByRole("region", { name: /quick-switch channels/i }),
    ).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 427 });
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 428 });
    expect(onSwitchStream).not.toHaveBeenCalled();
    single.unmount();

    // 2 streams while reconnect timer is pending: switching via ChannelStrip or CH+ clears pending timer
    createPlayerMock.mockClear();
    renderPlayer(runningStream, vi.fn(), null, {
      streams: [runningStream, favoriteTwo],
      tvMode: true,
      onSwitchStream,
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    act(() => {
      fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    });
    act(() => {
      fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    });
    act(() => {
      fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    });
    expect(onSwitchStream).toHaveBeenCalledTimes(1);
    expect(onSwitchStream).toHaveBeenCalledWith("s2");

    // Pending 1000ms reconnect timer was cancelled and must not recreate stale player
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // Also verify CH+ clears a pending timer cleanly
    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });
    act(() => {
      fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 427 });
    });
    expect(onSwitchStream).toHaveBeenCalledTimes(2);
    expect(onSwitchStream).toHaveBeenLastCalledWith("s2");
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);
  });

  it("retries muted on NotAllowedError autoplay block and hides unmute prompt on click or volumechange", async () => {
    const user = userEvent.setup();
    const notAllowed = new DOMException("Autoplay blocked", "NotAllowedError");
    const playSpy = vi.fn().mockRejectedValueOnce(notAllowed).mockResolvedValue(undefined);
    HTMLMediaElement.prototype.play = playSpy;

    const { container } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;

    const unmuteBtn = await screen.findByRole("button", {
      name: /click \/ press ok to unmute/i,
    });
    expect(video.muted).toBe(true);
    expect(playSpy).toHaveBeenCalledTimes(2);

    await user.click(unmuteBtn);
    expect(video.muted).toBe(false);
    expect(
      screen.queryByRole("button", { name: /click \/ press ok to unmute/i }),
    ).not.toBeInTheDocument();

    // Also test volumechange hiding when unmuted externally
    const playSpy2 = vi.fn().mockRejectedValueOnce(notAllowed).mockResolvedValue(undefined);
    HTMLMediaElement.prototype.play = playSpy2;
    const { container: container2 } = render(
      <VideoPlayer stream={{ ...runningStream, id: "s2" }} onBack={vi.fn()} />,
    );
    const video2 = container2.querySelector("video") as HTMLVideoElement;
    expect(
      await screen.findByRole("button", { name: /click \/ press ok to unmute/i }),
    ).toBeInTheDocument();

    video2.muted = false;
    fireEvent(video2, new Event("volumechange"));
    expect(
      screen.queryByRole("button", { name: /click \/ press ok to unmute/i }),
    ).not.toBeInTheDocument();
  });

  it("handles TV remote media keys (413, 415, 19, MediaPlayPause), F fullscreen, and Space play/pause", () => {
    const onBack = vi.fn();
    const { container } = renderPlayer(runningStream, onBack);
    const video = container.querySelector("video") as HTMLVideoElement;

    const originalRequestFullscreen = Object.getOwnPropertyDescriptor(
      document.documentElement,
      "requestFullscreen",
    );
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(document.documentElement, "requestFullscreen", {
      configurable: true,
      writable: true,
      value: requestFullscreen,
    });

    try {
      fireEvent.keyDown(document, { keyCode: 415 });
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();

      fireEvent.keyDown(document, { keyCode: 19 });
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);

      Object.defineProperty(video, "paused", { configurable: true, value: false });
      fireEvent.keyDown(document, { key: "MediaPlayPause" });
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(2);

      // Space inside an interactive button must NOT trigger play/pause
      const homeBtn = screen.getByRole("button", { name: /^home$/i });
      fireEvent.keyDown(homeBtn, { key: " ", code: "Space" });
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(2);

      // Space outside interactive elements toggles play/pause
      fireEvent.keyDown(document, { key: " ", code: "Space" });
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(3);

      fireEvent.keyDown(document, { key: "f" });
      expect(requestFullscreen).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(document, { keyCode: 413 });
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      if (originalRequestFullscreen) {
        Object.defineProperty(
          document.documentElement,
          "requestFullscreen",
          originalRequestFullscreen,
        );
      } else {
        delete (document.documentElement as unknown as Record<string, unknown>).requestFullscreen;
      }
    }
  });

  it("initializes Exit Fullscreen state when mounted already fullscreen and preserves TV mode fullscreenEnabled gating", async () => {
    const user = userEvent.setup();
    const originalFullscreenElement = Object.getOwnPropertyDescriptor(
      document,
      "fullscreenElement",
    );
    const originalFullscreenEnabled = Object.getOwnPropertyDescriptor(
      document,
      "fullscreenEnabled",
    );
    const originalExitFullscreen = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
    const exitFullscreen = vi.fn().mockResolvedValue(undefined);

    try {
      Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        value: document.documentElement,
      });
      Object.defineProperty(document, "fullscreenEnabled", {
        configurable: true,
        value: true,
      });
      Object.defineProperty(document, "exitFullscreen", {
        configurable: true,
        writable: true,
        value: exitFullscreen,
      });

      const { rerender } = render(
        <VideoPlayer
          stream={runningStream}
          streams={[runningStream]}
          tvMode={true}
          onBack={vi.fn()}
        />,
      );

      const exitBtn = screen.getByRole("button", { name: /^exit fullscreen$/i });
      expect(exitBtn).toBeVisible();
      await user.click(exitBtn);
      expect(exitFullscreen).toHaveBeenCalledTimes(1);

      Object.defineProperty(document, "fullscreenEnabled", {
        configurable: true,
        value: false,
      });
      Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        value: null,
      });
      act(() => {
        document.dispatchEvent(new Event("fullscreenchange"));
      });

      rerender(
        <VideoPlayer
          stream={runningStream}
          streams={[runningStream]}
          tvMode={true}
          onBack={vi.fn()}
        />,
      );
      expect(screen.queryByRole("button", { name: /fullscreen/i })).not.toBeInTheDocument();

      rerender(
        <VideoPlayer
          stream={runningStream}
          streams={[runningStream]}
          tvMode={false}
          onBack={vi.fn()}
        />,
      );
      expect(screen.getByRole("button", { name: /^fullscreen$/i })).toBeVisible();
    } finally {
      if (originalFullscreenElement) {
        Object.defineProperty(document, "fullscreenElement", originalFullscreenElement);
      } else {
        delete (document as unknown as Record<string, unknown>).fullscreenElement;
      }
      if (originalFullscreenEnabled) {
        Object.defineProperty(document, "fullscreenEnabled", originalFullscreenEnabled);
      } else {
        delete (document as unknown as Record<string, unknown>).fullscreenEnabled;
      }
      if (originalExitFullscreen) {
        Object.defineProperty(document, "exitFullscreen", originalExitFullscreen);
      } else {
        delete (document as unknown as Record<string, unknown>).exitFullscreen;
      }
    }
  });

  it("displays live speed stats from mpegts STATISTICS_INFO", () => {
    renderPlayer();

    const statsListeners = listeners.get("statistics_info") ?? [];
    expect(statsListeners.length).toBeGreaterThan(0);

    act(() => {
      for (const cb of statsListeners) {
        cb({ speed: 512.4 });
      }
    });
    expect(screen.getByText(/512 KB\/s/i)).toBeInTheDocument();
  });

  it("auto-focuses unmute button and unmutes on Enter without hijacking other buttons", async () => {
    const notAllowed = new DOMException("Autoplay blocked", "NotAllowedError");
    HTMLMediaElement.prototype.play = vi
      .fn()
      .mockRejectedValueOnce(notAllowed)
      .mockResolvedValue(undefined);

    const { container, unmount } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;
    const unmuteBtn = await screen.findByRole("button", {
      name: /click \/ press ok to unmute/i,
    });
    expect(unmuteBtn).toHaveFocus();

    // Even if focus moves away to non-interactive video/body, Enter still unmutes.
    unmuteBtn.blur();
    expect(unmuteBtn).not.toHaveFocus();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(video.muted).toBe(false);
    expect(
      screen.queryByRole("button", { name: /click \/ press ok to unmute/i }),
    ).not.toBeInTheDocument();
    unmount();

    // When focus is on another button (e.g. Home), Enter must not hijack it;
    // pressing Enter on the unmute button itself unmutes cleanly.
    HTMLMediaElement.prototype.play = vi
      .fn()
      .mockRejectedValueOnce(notAllowed)
      .mockResolvedValue(undefined);
    const { container: container2 } = renderPlayer({ ...runningStream, id: "s-focus" });
    const video2 = container2.querySelector("video") as HTMLVideoElement;
    const unmuteBtn2 = await screen.findByRole("button", {
      name: /click \/ press ok to unmute/i,
    });
    const homeBtn = screen.getByRole("button", { name: /^home$/i });
    homeBtn.focus();
    fireEvent.keyDown(homeBtn, { key: "Enter" });
    expect(video2.muted).toBe(true);
    expect(
      screen.getByRole("button", { name: /click \/ press ok to unmute/i }),
    ).toBeInTheDocument();

    unmuteBtn2.focus();
    fireEvent.keyDown(unmuteBtn2, { key: "Enter" });
    expect(video2.muted).toBe(false);
    expect(
      screen.queryByRole("button", { name: /click \/ press ok to unmute/i }),
    ).not.toBeInTheDocument();
  });

  it("surfaces native fallback playback error when mseLivePlayback is unavailable", async () => {
    getFeatureListMock.mockReturnValue({ mseLivePlayback: false });
    const { container } = renderPlayer();

    expect(createPlayerMock).not.toHaveBeenCalled();
    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBe("/streams/s1/stream.ts?quality=1080p60");

    fireEvent(video, new Event("error"));
    expect(await screen.findByText(/stream playback failed/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reconnect/i })).toBeInTheDocument();
  });

  it("auto-reconnects with escalating backoff on mpegts LOADING_COMPLETE and resets backoff after healthy playback", () => {
    vi.useFakeTimers();
    const { container } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "paused", { configurable: true, writable: true, value: false });

    const emitLoadingComplete = () => {
      const cbs = listeners.get("loading_complete") ?? [];
      expect(cbs.length).toBeGreaterThan(0);
      cbs[cbs.length - 1]();
    };

    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // First disconnect -> attempt 1 after 1000ms
    act(() => {
      emitLoadingComplete();
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    // Second disconnect before healthy playback -> attempt 2 after 2000ms (true escalation)
    act(() => {
      emitLoadingComplete();
    });
    expect(screen.getByText(/reconnecting \(attempt 2 of 5\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(3);

    // Sustained advancing playback across 10s clears banner and resets backoff to attempt 1 (1000ms)
    let fakeTime = 1;
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => fakeTime,
      set: (v: number) => {
        fakeTime = v;
      },
    });
    act(() => {
      fireEvent(video, new Event("playing"));
      fireEvent(video, new Event("timeupdate"));
    });
    expect(screen.queryByText(/reconnecting \(attempt/i)).not.toBeInTheDocument();

    for (let sec = 1; sec <= 11; sec += 1) {
      act(() => {
        fakeTime += 1;
        fireEvent(video, new Event("timeupdate"));
        vi.advanceTimersByTime(1000);
      });
    }

    act(() => {
      emitLoadingComplete();
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(4);
  });

  it("auto-reconnects on mpegts ERROR and native ended, and retries immediately on window online", () => {
    vi.useFakeTimers();
    renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    const errorCbs = listeners.get("error") ?? [];
    expect(errorCbs.length).toBeGreaterThan(0);

    act(() => {
      errorCbs[errorCbs.length - 1]("NetworkError", "NetworkUnrecoverableEarlyEof", {
        msg: "Fetch stream meet Early-EOF",
      });
    });
    expect(screen.getByText(/NetworkUnrecoverableEarlyEof/i)).toBeInTheDocument();
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reconnect now/i })).toBeInTheDocument();

    // Window "online" event triggers immediate retry before the 1000ms timer fires
    act(() => {
      vi.advanceTimersByTime(200);
      fireEvent(window, new Event("online"));
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    // Native mode ended event schedules reconnect and reloads video.src
    getFeatureListMock.mockReturnValue({ mseLivePlayback: false });
    const loadSpy = vi.mocked(HTMLMediaElement.prototype.load);
    loadSpy.mockClear();

    const { container } = renderPlayer({ ...runningStream, id: "s-native" });
    const nativeVideo = container.querySelector("video") as HTMLVideoElement;
    const loadsBefore = loadSpy.mock.calls.length;

    act(() => {
      fireEvent(nativeVideo, new Event("ended"));
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(loadSpy.mock.calls.length).toBeGreaterThan(loadsBefore);
  });

  it("stall watchdog jumps MSE buffer gap once, then reconnects if still stalled, and ignores paused state", () => {
    vi.useFakeTimers();
    const { container } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;

    let paused = false;
    let currentTime = 0;
    const buffered: TimeRanges = {
      length: 2,
      start(i: number) {
        return i === 0 ? 0 : 7;
      },
      end(i: number) {
        return i === 0 ? 5 : 15;
      },
    };
    Object.defineProperty(video, "paused", {
      configurable: true,
      get: () => paused,
    });
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => currentTime,
      set: (val: number) => {
        currentTime = val;
      },
    });
    Object.defineProperty(video, "buffered", {
      configurable: true,
      get: () => buffered,
    });

    // Advance playback to 5s
    act(() => {
      fireEvent(video, new Event("playing"));
      currentTime = 5;
      fireEvent(video, new Event("timeupdate"));
    });

    // Freeze at 5s for 10s -> watchdog jumps gap to 7.05 without recreating player
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(currentTime).toBeCloseTo(7.05, 2);
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // Stay stuck at 7.05 for another 10s -> does NOT re-jump same gap; schedules reconnect -> reloads after 1s
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    // Paused video must NEVER trigger stall watchdog (even after 30s)
    paused = true;
    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);
  });

  it("intercepts Play / MediaPlay on dead session and supports manual Reload button", () => {
    vi.useFakeTimers();
    const { container } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // Native play event on a dead session (after LOADING_COMPLETE) immediately reconnects
    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });
    act(() => {
      fireEvent(video, new Event("play"));
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    // MediaPlay (415) on a dead session immediately reconnects
    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });
    act(() => {
      fireEvent.keyDown(document, { keyCode: 415 });
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(3);

    // Manual Reload button in bottom player-controls bar reconnects immediately and resets backoff
    const reloadBtn = screen.getByRole("button", { name: /^reload$/i });
    act(() => {
      fireEvent.click(reloadBtn);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(4);
  });

  it.each([410, 422])(
    "allows numeric switching, recall (0), and CH+/CH- on the HTTP %i terminal error screen",
    (code) => {
      vi.useFakeTimers();
      const onBack = vi.fn();
      const onSwitchStream = vi.fn();
      const shortChannel: StreamView = {
        ...favoriteTwo,
        id: "short",
        name: "Short",
        channel_number: 1,
      };
      renderPlayer(runningStream, onBack, null, {
        tvMode: true,
        streams: [runningStream, favoriteTwo, shortChannel],
        previousId: "s2",
        onSwitchStream,
      });

      act(() => {
        const handlers = listeners.get("error") ?? [];
        handlers[handlers.length - 1]("NetworkError", "HttpStatusCodeInvalid", { code });
      });
      expect(screen.getByRole("dialog")).toBeVisible();
      expect(createPlayerMock).toHaveBeenCalledTimes(1);

      // 0 recalls the previous stream immediately
      fireEvent.keyDown(window, { key: "0" });
      expect(onSwitchStream).toHaveBeenLastCalledWith("s2");

      // Unambiguous channel number switches immediately
      onSwitchStream.mockClear();
      for (const key of "200") fireEvent.keyDown(window, { key });
      expect(onSwitchStream).toHaveBeenLastCalledWith("s2");

      // Ambiguous digit + Back cancels entry without leaving the player
      onSwitchStream.mockClear();
      fireEvent.keyDown(window, { key: "1" });
      expect(screen.getByRole("status")).toHaveTextContent("CH 1");
      fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(onBack).not.toHaveBeenCalled();

      // Ambiguous digit + OK switches channel without activating Retry or quality pills
      fireEvent.keyDown(window, { key: "1" });
      expect(screen.getByRole("status")).toHaveTextContent("CH 1");
      fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
      expect(onSwitchStream).toHaveBeenLastCalledWith("short");
      expect(createPlayerMock).toHaveBeenCalledTimes(1);

      // CH+ / CH- zap across orderedChannels [short (1), runningStream (100), favoriteTwo (200)]
      onSwitchStream.mockClear();
      fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 427 });
      expect(onSwitchStream).toHaveBeenLastCalledWith("s2");
      fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 428 });
      expect(onSwitchStream).toHaveBeenLastCalledWith("short");
    },
  );

  it("preserves pending numeric entry when a channel goes offline mid-entry and still cancels on focus move", () => {
    vi.useFakeTimers();
    const onSwitchStream = vi.fn();
    const shortChannel: StreamView = {
      ...favoriteTwo,
      id: "short",
      name: "Short",
      channel_number: 1,
    };
    renderPlayer(favoriteTwo, vi.fn(), null, {
      tvMode: true,
      streams: [favoriteTwo, runningStream, shortChannel],
      onSwitchStream,
    });

    // Start typing "100" while OSD is visible before HTTP 410 arrives
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByRole("status")).toHaveTextContent("CH 1");
    act(() => {
      const handlers = listeners.get("error") ?? [];
      handlers[handlers.length - 1]("NetworkError", "HttpStatusCodeInvalid", { code: 410 });
    });
    expect(screen.getByText(/stream is offline/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^retry$/i })).toHaveFocus();

    // Finishing "0", "0" still tunes to CH 100 instead of silently dropping
    fireEvent.keyDown(window, { key: "0" });
    fireEvent.keyDown(window, { key: "0" });
    expect(onSwitchStream).toHaveBeenCalledWith("s1");

    // Moving focus between Retry and Back to Home still cancels a pending ambiguous entry
    onSwitchStream.mockClear();
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByRole("status")).toHaveTextContent("CH 1");
    fireEvent.mouseEnter(screen.getByRole("button", { name: /back to home/i }));
    act(() => vi.advanceTimersByTime(1500));
    expect(onSwitchStream).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("suspends pending and new numeric tuning while the OSD quality picker is open", () => {
    vi.useFakeTimers();
    const onSwitchStream = vi.fn();
    renderPlayer(runningStream, vi.fn(), null, {
      tvMode: true,
      streams: [runningStream, { ...favoriteTwo, channel_number: 1 }],
      onSwitchStream,
    });

    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByRole("status")).toHaveTextContent("CH 1");
    fireEvent.click(screen.getByRole("button", { name: /quality/i }));
    expect(screen.getByRole("group", { name: /stream quality/i })).toBeVisible();
    act(() => vi.advanceTimersByTime(1500));
    expect(onSwitchStream).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "1" });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1500));
    expect(onSwitchStream).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByRole("status")).toHaveTextContent("CH 1");
    act(() => vi.advanceTimersByTime(1500));
    expect(onSwitchStream).toHaveBeenCalledWith("s2");
  });

  it("stops immediately with zero retries on terminal mpegts HTTP codes (410, 422, 400, 404) and allows Retry / inline quality pills on 422", () => {
    vi.useFakeTimers();
    const { rerender, unmount } = renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // 410 Gone -> offline
    act(() => {
      const errorCbs = listeners.get("error") ?? [];
      errorCbs[errorCbs.length - 1]("NetworkError", "HttpStatusCodeInvalid", {
        code: 410,
        msg: "Gone",
      });
    });
    expect(mockPlayer.destroy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/stream is offline/i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // Clicking Retry recreates player
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    // 400 Bad Request -> unsupported
    act(() => {
      const errorCbs = listeners.get("error") ?? [];
      errorCbs[errorCbs.length - 1]("NetworkError", "HttpStatusCodeInvalid", {
        code: 400,
        msg: "Bad Request",
      });
    });
    expect(screen.getByText(/unsupported stream url/i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    // Retry -> 404 Not Found
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(3);
    act(() => {
      const errorCbs = listeners.get("error") ?? [];
      errorCbs[errorCbs.length - 1]("NetworkError", "HttpStatusCodeInvalid", {
        code: 404,
        msg: "Not Found",
      });
    });
    expect(screen.getByText(/stream not found/i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(3);

    // Retry -> 422 Quality unavailable with refreshed last_metadata over WS
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(4);

    rerender(
      <VideoPlayer
        stream={{
          ...runningStream,
          last_metadata: {
            ...runningStream.last_metadata!,
            available_qualities: ["720p60", "480p", "best"],
          },
        }}
        onBack={vi.fn()}
      />,
    );

    act(() => {
      const errorCbs = listeners.get("error") ?? [];
      errorCbs[errorCbs.length - 1]("NetworkError", "HttpStatusCodeInvalid", {
        code: 422,
        msg: "Unprocessable Content",
      });
    });
    expect(screen.getByText(/quality unavailable/i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(4);

    // Inline D-pad PillSelector inside Terminal Error Overlay switches quality via ArrowLeft + Enter
    const terminalQualityGroup = screen.getByRole("group", { name: /stream quality/i });
    const pill1080 = within(terminalQualityGroup).getByRole("button", { name: "1080p60" });
    const pill720 = within(terminalQualityGroup).getByRole("button", { name: "720p60" });
    expect(pill1080).toHaveFocus();
    fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
    fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
    fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
    expect(pill720).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(createPlayerMock).toHaveBeenCalledTimes(5);
    expect(createPlayerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: "/streams/s1/stream.ts?quality=720p60" }),
      expect.any(Object),
    );
    expect(screen.queryByText(/quality unavailable/i)).not.toBeInTheDocument();
    unmount();
  });

  it("supports D-pad Back (461) and ArrowRight + Enter (Back to Home) in Terminal Error Overlay", () => {
    const onBack = vi.fn();
    renderPlayer(runningStream, onBack);

    act(() => {
      const errorCbs = listeners.get("error") ?? [];
      errorCbs[errorCbs.length - 1]("NetworkError", "HttpStatusCodeInvalid", {
        code: 410,
        msg: "Gone",
      });
    });

    expect(screen.getByRole("button", { name: /^retry$/i })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(onBack).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.getByRole("button", { name: /back to home/i })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onBack).toHaveBeenCalledTimes(2);
  });

  it("stops immediately when mid-stream EOF reconnect returns 410 offline", () => {
    vi.useFakeTimers();
    renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    act(() => {
      const errorCbs = listeners.get("error") ?? [];
      errorCbs[errorCbs.length - 1]("NetworkError", "HttpStatusCodeInvalid", {
        code: 410,
        msg: "Gone",
      });
    });
    expect(screen.getByText(/stream is offline/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);
  });

  it("caps transient reconnects at 5 attempts (1s, 2s, 4s, 8s, 15s) and auto-recovers on window online", () => {
    vi.useFakeTimers();
    renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    const delays = [1000, 2000, 4000, 8000, 15000];
    for (let i = 0; i < delays.length; i += 1) {
      act(() => {
        const cbs = listeners.get("loading_complete") ?? [];
        cbs[cbs.length - 1]();
      });
      expect(
        screen.getByText(new RegExp(`reconnecting \\(attempt ${i + 1} of 5\\)`, "i")),
      ).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(delays[i] - 1);
      });
      expect(createPlayerMock).toHaveBeenCalledTimes(i + 1);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(createPlayerMock).toHaveBeenCalledTimes(i + 2);
    }

    // 6th failure hits the 5-attempt retry cap -> stops retrying
    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });
    expect(screen.getByText(/could not connect to stream/i)).toBeInTheDocument();
    expect(screen.getByText(/stopped retrying after 5 attempts/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(6);

    // Window "online" recovers from retry_exhausted
    act(() => {
      fireEvent(window, new Event("online"));
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(7);

    // Terminal 410 offline must NOT auto-retry on window "online"
    act(() => {
      const errorCbs = listeners.get("error") ?? [];
      errorCbs[errorCbs.length - 1]("NetworkError", "HttpStatusCodeInvalid", {
        code: 410,
        msg: "Gone",
      });
    });
    expect(screen.getByText(/stream is offline/i)).toBeInTheDocument();
    act(() => {
      fireEvent(window, new Event("online"));
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(7);
  });

  it("probes once on first native video error to detect offline or bad quality immediately, and falls back to 5-attempt cap on transient errors", async () => {
    getFeatureListMock.mockReturnValue({ mseLivePlayback: false });
    vi.useFakeTimers();

    // 1. Offline 503 from probeStream stops immediately with 0 retries
    vi.mocked(api.probeStream).mockRejectedValueOnce(new api.ApiError(503, "Stream is offline"));
    const first = renderPlayer({ ...runningStream, id: "s-native-offline" });
    const offlineVideo = first.container.querySelector("video") as HTMLVideoElement;

    act(() => {
      fireEvent(offlineVideo, new Event("error"));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.probeStream).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/stream is offline/i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(api.probeStream).toHaveBeenCalledTimes(1);
    first.unmount();

    // 2. Probed qualities missing selectedQuality shows Quality unavailable
    vi.mocked(api.probeStream).mockClear();
    vi.mocked(api.probeStream).mockResolvedValueOnce({
      ...runningStream,
      id: "s-native-quality",
      last_metadata: {
        ...runningStream.last_metadata!,
        available_qualities: ["720p60", "480p", "best"],
      },
    });
    const second = renderPlayer({ ...runningStream, id: "s-native-quality" });
    const qualityVideo = second.container.querySelector("video") as HTMLVideoElement;

    act(() => {
      fireEvent(qualityVideo, new Event("error"));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.probeStream).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/quality unavailable/i)).toBeInTheDocument();
    second.unmount();

    // 3. Transient 502 probe error falls back to 5-attempt cap without probing again
    vi.mocked(api.probeStream).mockClear();
    vi.mocked(api.probeStream).mockRejectedValue(new api.ApiError(502, "Timeout"));
    const third = renderPlayer({ ...runningStream, id: "s-native-transient" });
    const transientVideo = third.container.querySelector("video") as HTMLVideoElement;

    act(() => {
      fireEvent(transientVideo, new Event("error"));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.probeStream).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    const delays = [1000, 2000, 4000, 8000, 15000];
    for (let i = 0; i < delays.length; i += 1) {
      act(() => {
        vi.advanceTimersByTime(delays[i]);
      });
      act(() => {
        fireEvent(transientVideo, new Event("error"));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(api.probeStream).toHaveBeenCalledTimes(1);
      if (i < delays.length - 1) {
        expect(
          screen.getByText(new RegExp(`reconnecting \\(attempt ${i + 2} of 5\\)`, "i")),
        ).toBeInTheDocument();
      }
    }

    expect(screen.getByText(/could not connect to stream/i)).toBeInTheDocument();
    expect(screen.getByText(/stopped retrying after 5 attempts/i)).toBeInTheDocument();
    expect(api.probeStream).toHaveBeenCalledTimes(1);
    third.unmount();
  });

  it("does not trigger startup stall timeout while paused before first playback, and times out 20s after unpausing", () => {
    vi.useFakeTimers();
    const { container } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;

    let paused = true;
    Object.defineProperty(video, "paused", {
      configurable: true,
      get: () => paused,
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // Stay paused for 25s (> 20s startup timeout) before playback ever starts
    act(() => {
      vi.advanceTimersByTime(25000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // User clicks Play -> must NOT immediately trigger startup timeout on the next 1s tick
    paused = false;
    act(() => {
      fireEvent(video, new Event("play"));
      vi.advanceTimersByTime(1000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/reconnecting \(attempt/i)).not.toBeInTheDocument();

    // If still no frames arrive after 20s of active unpaused waiting, startup timeout triggers reconnect
    act(() => {
      vi.advanceTimersByTime(19000);
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);
  });

  it("does not trigger a false active stall when the user scrubs backward in the live buffer", () => {
    vi.useFakeTimers();
    const { container } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;

    let currentTime = 0;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => currentTime,
      set: (val: number) => {
        currentTime = val;
      },
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // Advance playback to 25s
    act(() => {
      fireEvent(video, new Event("playing"));
      currentTime = 25;
      fireEvent(video, new Event("timeupdate"));
    });

    // User scrubs backward to 5s and watches 12s (still < 25s)
    act(() => {
      currentTime = 5;
      fireEvent(video, new Event("seeked"));
    });

    for (let sec = 0; sec < 12; sec += 1) {
      act(() => {
        currentTime += 1;
        fireEvent(video, new Event("timeupdate"));
        vi.advanceTimersByTime(1000);
      });
    }

    expect(createPlayerMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/reconnecting \(attempt/i)).not.toBeInTheDocument();
  });

  it("auto-reconnects on HTMLVideoElement decode error even in mpegts MSE mode", () => {
    vi.useFakeTimers();
    const { container } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    Object.defineProperty(video, "error", {
      configurable: true,
      value: { code: 3, message: "MEDIA_ERR_DECODE" },
    });

    act(() => {
      fireEvent(video, new Event("error"));
    });
    expect(screen.getByText(/MEDIA_ERR_DECODE/i)).toBeInTheDocument();
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);
  });

  it("vertically centers the spinner/icon inside the Cinema reconnecting banner", () => {
    vi.useFakeTimers();
    renderPlayer();

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveClass("cinema-reconnect-banner");
    expect(alert.querySelector(".cinema-reconnect-banner__icon")).not.toBeNull();

    const css = readFileSync("src/styles/video-player.css", "utf8");
    expect(css).toMatch(/\.cinema-reconnect-banner\s*\{[^}]*align-items:\s*center/s);
    expect(css).toMatch(/\.cinema-player__scrim-top\s*\{[^}]*pointer-events:\s*none/s);
    expect(css).toMatch(/\.cinema-bottom-stack\s*\{[^}]*bottom:\s*36px/s);
  });

  it("synchronizes DOM Tab/focus changes with keyboard Enter across PlayerOsd, Volume slider, ChannelStrip, and Terminal Error Overlay", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const onSwitchStream = vi.fn();
    const { container, unmount } = renderPlayer(runningStream, onBack, null, {
      streams: [runningStream, favoriteTwo],
      tvMode: false,
      onSwitchStream,
    });
    const video = container.querySelector("video") as HTMLVideoElement;

    // 1. Focusing Volume slider and pressing Enter must not trigger any OSD button
    const slider = screen.getByRole("slider", { name: /volume/i });
    act(() => {
      slider.focus();
    });
    expect(slider).toHaveFocus();
    fireEvent.keyDown(slider, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onBack).not.toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    expect(video.muted).toBe(false);

    // 2. Tabbing/focusing Mute button syncs osdFocusIndex so Enter activates Mute (not Pause)
    const muteBtn = screen.getByRole("button", { name: /^mute$/i });
    act(() => {
      muteBtn.focus();
    });
    expect(muteBtn).toHaveClass("is-focused");
    fireEvent.keyDown(muteBtn, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(video.muted).toBe(true);
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();

    // 3. Clicking Reload updates osdFocusIndex and triggers reconnect
    const reloadBtn = screen.getByRole("button", { name: /^reload$/i });
    await user.click(reloadBtn);
    expect(reloadBtn).toHaveClass("is-focused");
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    // 4. Tabbing/focusing second card in ChannelStrip syncs focusedIndex and Enter switches stream
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    const strip = screen.getByRole("region", { name: /quick-switch channels/i });
    const channelTwoBtn = within(strip).getByRole("button", { name: /channel two/i });
    act(() => {
      channelTwoBtn.focus();
    });
    expect(channelTwoBtn).toHaveClass("is-focused");
    fireEvent.keyDown(channelTwoBtn, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onSwitchStream).toHaveBeenCalledWith("s2");

    // 5. Terminal Error Overlay (422): focusing Back to Home syncs row/index, and focusing a quality pill re-activates pills
    act(() => {
      const errorCbs = listeners.get("error") ?? [];
      errorCbs[errorCbs.length - 1]("NetworkError", "HttpStatusCodeInvalid", {
        code: 422,
        msg: "Unprocessable Content",
      });
    });

    const backToHomeBtn = screen.getByRole("button", { name: /back to home/i });
    act(() => {
      backToHomeBtn.focus();
    });
    expect(backToHomeBtn).toHaveClass("is-focused");

    const qualityGroup = screen.getByRole("group", { name: /stream quality/i });
    const pill720 = within(qualityGroup).getByRole("button", { name: "720p60" });
    expect(pill720).not.toHaveClass("is-focused");

    act(() => {
      pill720.focus();
    });
    expect(pill720).toHaveClass("is-focused");
    expect(backToHomeBtn).not.toHaveClass("is-focused");

    fireEvent.keyDown(pill720, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(createPlayerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: "/streams/s1/stream.ts?quality=720p60" }),
      expect.any(Object),
    );
    unmount();
  });

  it("resets bannerFocused and restores Main OSD focus when stream auto-recovers while Reconnect now is focused", () => {
    vi.useFakeTimers();
    const { container } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });

    const reconnectBtn = screen.getByRole("button", { name: /reconnect now/i });
    act(() => {
      fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    });
    expect(reconnectBtn).toHaveFocus();
    expect(reconnectBtn).toHaveClass("is-focused");

    // Auto-recovery triggers playing -> banner disappears and Main OSD Pause button regains focus
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    act(() => {
      fireEvent(video, new Event("playing"));
    });

    expect(screen.queryByRole("button", { name: /reconnect now/i })).not.toBeInTheDocument();
    const pauseBtn = screen.getByRole("button", { name: /^pause$/i });
    expect(pauseBtn).toHaveFocus();
    expect(pauseBtn).toHaveClass("is-focused");
  });

  it("shows non-blocking Offline badge on offline channels in ChannelStrip and allows switching to them", () => {
    const onSwitchStream = vi.fn();
    const offlineTwo: StreamView = { ...favoriteTwo, is_offline: true };
    const { rerender } = renderPlayer(runningStream, vi.fn(), null, {
      streams: [runningStream, offlineTwo],
      onSwitchStream,
    });

    fireEvent.click(screen.getByRole("button", { name: /^channels$/i }));
    const strip = screen.getByRole("region", { name: /quick-switch channels/i });
    const channelTwoBtn = within(strip).getByRole("button", { name: /channel two/i });

    expect(channelTwoBtn).toHaveTextContent("● Offline");
    expect(channelTwoBtn).not.toBeDisabled();

    fireEvent.click(channelTwoBtn);
    expect(onSwitchStream).toHaveBeenCalledWith("s2");

    // Clearing is_offline via WS update removes the Offline badge when strip is reopened
    rerender(
      <VideoPlayer
        stream={runningStream}
        streams={[runningStream, { ...favoriteTwo, is_offline: false }]}
        onBack={vi.fn()}
        onSwitchStream={onSwitchStream}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^channels$/i }));
    const reopenedStrip = screen.getByRole("region", { name: /quick-switch channels/i });
    expect(
      within(reopenedStrip).getByRole("button", { name: /channel two/i }),
    ).not.toHaveTextContent(/offline/i);
  });

  it("renders reconnect banner inside .cinema-bottom-stack above player-controls with OSD-sized Reconnect now button", () => {
    vi.useFakeTimers();
    renderPlayer(runningStream, vi.fn(), null, {
      streams: [runningStream, favoriteTwo],
      onSwitchStream: vi.fn(),
    });

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });

    // Open Channel Strip while reconnect banner is active
    fireEvent.click(screen.getByRole("button", { name: /^channels$/i }));
    const banner = screen.getByRole("alert");
    const controls = screen.getByTestId("player-controls");
    const stack = banner.parentElement;

    expect(stack).not.toBeNull();
    expect(stack).toHaveClass("cinema-bottom-stack");
    expect(controls.parentElement).toBe(stack);
    expect(
      banner.compareDocumentPosition(controls) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const reconnectBtn = within(banner).getByRole("button", { name: /reconnect now/i });
    expect(reconnectBtn).toHaveClass("cinema-osd-btn");
    expect(reconnectBtn).not.toHaveClass("cinema-btn--sm");
  });

  it("wraps ChannelStrip channel cards in a scrollbar-free CarouselRail track", () => {
    renderPlayer(runningStream, vi.fn(), null, {
      streams: [runningStream, favoriteTwo],
      onSwitchStream: vi.fn(),
    });

    fireEvent.click(screen.getByRole("button", { name: /^channels$/i }));
    const strip = screen.getByRole("region", { name: /quick-switch channels/i });
    const railViewport = strip.querySelector(
      '.cinema-channel-strip__rail[data-carousel-rail="true"]',
    );
    expect(railViewport).not.toBeNull();
    expect(
      railViewport?.querySelector(".cinema-carousel__track.cinema-channel-strip__track"),
    ).not.toBeNull();
  });

  it("auto-selects native_hls on iOS Safari UA (even when mseLivePlayback is true), uses 25000ms startup timeout, and releases HLS session on quality change, pagehide, and unmount", () => {
    vi.useFakeTimers();
    mockNavigatorCapabilities(IOS_SAFARI_UA, 5);
    getFeatureListMock.mockReturnValue({ mseLivePlayback: true });
    mockCanPlayType({ "application/vnd.apple.mpegurl": "maybe" });
    const sendBeaconMock = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconMock,
    });

    const { container, unmount } = renderPlayer(runningStream, vi.fn(), null, { tvMode: true });
    expect(createPlayerMock).not.toHaveBeenCalled();

    const video = container.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "paused", { configurable: true, value: false });

    const initialSrc = video.getAttribute("src") ?? "";
    const initialMatch = /^\/streams\/s1\/index\.m3u8\?quality=1080p60&client=([^&]+)$/.exec(
      initialSrc,
    );
    expect(initialMatch).not.toBeNull();
    const clientId1 = initialMatch![1];

    // Startup timeout is 25000ms in native_hls mode (not 20000ms).
    act(() => {
      vi.advanceTimersByTime(20000);
    });
    expect(screen.queryByText(/reconnecting/i)).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(screen.queryByText(/reconnecting/i)).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/i)).toBeInTheDocument();

    // Wake OSD (auto-hidden at 5000ms) and switch quality -> releases old HLS session and allocates a new client id.
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.click(screen.getByRole("button", { name: /quality/i }));
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    expect(sendBeaconMock).toHaveBeenCalledTimes(1);
    expect(sendBeaconMock).toHaveBeenNthCalledWith(
      1,
      `/streams/s1/hls/release?quality=1080p60&client=${encodeURIComponent(clientId1)}`,
    );

    const switchedSrc = video.getAttribute("src") ?? "";
    const switchedMatch = /^\/streams\/s1\/index\.m3u8\?quality=720p60&client=([^&]+)$/.exec(
      switchedSrc,
    );
    expect(switchedMatch).not.toBeNull();
    const clientId2 = switchedMatch![1];
    expect(clientId2).not.toBe(clientId1);

    // pagehide releases once; subsequent unmount does not send a duplicate beacon.
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(sendBeaconMock).toHaveBeenCalledTimes(2);
    expect(sendBeaconMock).toHaveBeenNthCalledWith(
      2,
      `/streams/s1/hls/release?quality=720p60&client=${encodeURIComponent(clientId2)}`,
    );

    unmount();
    expect(sendBeaconMock).toHaveBeenCalledTimes(2);
  });

  it("releases HLS session on unmount via sendBeacon and falls back to keepalive POST when sendBeacon fails", () => {
    mockNavigatorCapabilities(IOS_SAFARI_UA, 5);
    getFeatureListMock.mockReturnValue({ mseLivePlayback: true });
    mockCanPlayType({ "application/vnd.apple.mpegurl": "maybe" });
    const sendBeaconMock = vi.fn(() => false);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconMock,
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const { container, unmount } = renderPlayer();
    const video = container.querySelector("video") as HTMLVideoElement;
    const match = /^\/streams\/s1\/index\.m3u8\?quality=1080p60&client=([^&]+)$/.exec(
      video.getAttribute("src") ?? "",
    );
    expect(match).not.toBeNull();
    const clientId = match![1];

    unmount();
    const expectedReleaseUrl = `/streams/s1/hls/release?quality=1080p60&client=${encodeURIComponent(clientId)}`;
    expect(sendBeaconMock).toHaveBeenCalledWith(expectedReleaseUrl);
    expect(fetchMock).toHaveBeenCalledWith(expectedReleaseUrl, {
      method: "POST",
      keepalive: true,
    });
  });

  it("auto-selects native_ts on real LG webOS UA with canPlayType('video/mp2t') === 'maybe'", () => {
    mockNavigatorCapabilities(LG_WEBOS_UA, 0);
    getFeatureListMock.mockReturnValue({ mseLivePlayback: true });
    mockCanPlayType({ "video/mp2t": "maybe" });
    const sendBeaconMock = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconMock,
    });

    const { container, unmount } = renderPlayer();
    expect(createPlayerMock).not.toHaveBeenCalled();

    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBe("/streams/s1/stream.ts?quality=1080p60");

    unmount();
    expect(sendBeaconMock).not.toHaveBeenCalled();
  });

  it("auto-selects mpegts on desktop UA when mseLivePlayback is true with expected live config", () => {
    mockNavigatorCapabilities(DESKTOP_CHROME_UA, 0);
    getFeatureListMock.mockReturnValue({ mseLivePlayback: true });
    mockCanPlayType({});

    renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "mpegts",
        isLive: true,
        url: "/streams/s1/stream.ts?quality=1080p60",
      }),
      expect.objectContaining({
        enableWorker: false,
        enableStashBuffer: true,
        stashInitialSize: 384 * 1024,
        liveBufferLatencyChasing: false,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 15,
      }),
    );
  });
});
