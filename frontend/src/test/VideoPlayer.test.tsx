import { MantineProvider } from "@mantine/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";

type Listener = (...args: unknown[]) => void;

const listeners = new Map<string, Listener[]>();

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

vi.mock("../api/client");

import { VideoPlayer } from "../components/VideoPlayer";

const runningStream: StreamView = {
  id: "s1",
  name: "Channel One",
  url: "https://twitch.tv/one",
  quality: "1080p60",
  pipeline: "direct_ts",
  desired_state: "running",
  runtime_state: "running",
  is_favorite: true,
  viewer_count: 1,
  error_message: null,
  stream_url: "/streams/s1/stream.ts",
  player_mode: "mpegts",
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

function renderPlayer(stream: StreamView = runningStream, onBack = vi.fn()) {
  return {
    onBack,
    ...render(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={stream} onBack={onBack} />
      </MantineProvider>,
    ),
  };
}

describe("VideoPlayer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    getFeatureListMock.mockReturnValue({ mseLivePlayback: true });
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("initializes mpegts.js with liveBufferLatencyChasing=false and autoCleanupSourceBuffer=true", () => {
    renderPlayer();

    expect(createPlayerMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mpegts", isLive: true, url: "/streams/s1/stream.ts" }),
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
  });

  it("keeps controls bottom-docked (never top: 0) and hides/restores controls via Hide UI / H / Escape keys", async () => {
    const user = userEvent.setup();
    renderPlayer();

    const bar = screen.getByTestId("player-controls");
    expect(bar.style.top).toBe("");
    expect(bar.style.bottom).toBe("88px");
    expect(bar.style.left).toBe("32px");
    expect(bar.style.right).toBe("32px");

    await user.click(screen.getByRole("button", { name: /hide/i }));
    const restoreBtn = screen.getByRole("button", { name: /controls/i });
    expect(restoreBtn).toBeVisible();
    expect(restoreBtn.style.top).toBe("");
    expect(restoreBtn.style.bottom).toBe("88px");
    expect(restoreBtn.style.right).toBe("32px");

    fireEvent.keyDown(document, { key: "h" });
    expect(screen.getByRole("button", { name: /back/i })).toBeVisible();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("button", { name: /controls/i })).toBeVisible();
  });

  it("closes Playback mode dropdown on Escape without hiding player-controls", async () => {
    const user = userEvent.setup();
    renderPlayer();

    const modeSelect = screen.getByRole("textbox", { name: /playback mode/i });
    await user.click(modeSelect);
    expect(modeSelect).toHaveAttribute("data-expanded", "true");

    await user.keyboard("{Escape}");
    expect(screen.getByTestId("player-controls")).toBeVisible();
    expect(modeSelect).not.toHaveAttribute("data-expanded");

    // Pressing Escape again when dropdown is closed hides controls normally.
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: /controls/i })).toBeVisible();
  });

  it("shows stopped overlay when stream becomes stopped over WebSocket and supports Restart and Back", async () => {
    const user = userEvent.setup();
    vi.mocked(api.startStream).mockResolvedValue(runningStream);
    const onBack = vi.fn();
    const { rerender } = render(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={runningStream} onBack={onBack} />
      </MantineProvider>,
    );

    rerender(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer
          stream={{ ...runningStream, runtime_state: "stopped", desired_state: "stopped" }}
          onBack={onBack}
        />
      </MantineProvider>,
    );

    expect(mockPlayer.pause).toHaveBeenCalledTimes(1);
    expect(mockPlayer.unload).toHaveBeenCalledTimes(1);
    expect(mockPlayer.detachMediaElement).toHaveBeenCalledTimes(1);
    expect(mockPlayer.destroy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/stream is stopped/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /restart/i }));
    await waitFor(() => expect(api.startStream).toHaveBeenCalledWith("s1", { quality: "1080p60" }));

    await user.click(screen.getByRole("button", { name: /back/i }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("destroys and recreates player when stream quality changes over WebSocket and cleans up on unmount", () => {
    const { rerender, unmount } = renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    rerender(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={{ ...runningStream, quality: "720p60" }} onBack={vi.fn()} />
      </MantineProvider>,
    );
    expect(mockPlayer.destroy).toHaveBeenCalledTimes(1);
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    unmount();
    expect(mockPlayer.pause).toHaveBeenCalledTimes(2);
    expect(mockPlayer.unload).toHaveBeenCalledTimes(2);
    expect(mockPlayer.detachMediaElement).toHaveBeenCalledTimes(2);
    expect(mockPlayer.destroy).toHaveBeenCalledTimes(2);
  });

  it("switches between MPEG-TS and Native playback modes cleanly", async () => {
    const user = userEvent.setup();
    const { container } = renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    const modeSelect = screen.getByRole("textbox", { name: /playback mode/i });
    await user.click(modeSelect);
    await user.click(screen.getByText("Native"));

    expect(mockPlayer.destroy).toHaveBeenCalledTimes(1);
    const video = container.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe("/streams/s1/stream.ts");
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

    // Also test volumechange hiding when unmuted via native controls
    const playSpy2 = vi.fn().mockRejectedValueOnce(notAllowed).mockResolvedValue(undefined);
    HTMLMediaElement.prototype.play = playSpy2;
    const { container: container2 } = render(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={{ ...runningStream, id: "s2" }} onBack={vi.fn()} />
      </MantineProvider>,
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

    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    const wrapper = video.parentElement as HTMLElement;
    wrapper.requestFullscreen = requestFullscreen;

    fireEvent.keyDown(document, { keyCode: 415 });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();

    fireEvent.keyDown(document, { keyCode: 19 });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);

    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.keyDown(document, { key: "MediaPlayPause" });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(2);

    // Space inside Select input must NOT trigger play/pause
    const modeInput = screen.getByRole("textbox", { name: /playback mode/i });
    fireEvent.keyDown(modeInput, { key: " ", code: "Space" });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(2);

    // Space outside input/select toggles play/pause
    fireEvent.keyDown(document, { key: " ", code: "Space" });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(3);

    fireEvent.keyDown(document, { key: "f" });
    expect(requestFullscreen).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { keyCode: 413 });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("displays live speed stats from mpegts STATISTICS_INFO and error message when stream errors", () => {
    const { rerender } = renderPlayer();

    const statsListeners = listeners.get("statistics_info") ?? [];
    expect(statsListeners.length).toBeGreaterThan(0);

    act(() => {
      for (const cb of statsListeners) {
        cb({ speed: 512.4 });
      }
    });
    expect(screen.getByText(/512 KB\/s/i)).toBeInTheDocument();

    rerender(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer
          stream={{
            ...runningStream,
            runtime_state: "error",
            error_message: "Upstream connection lost",
          }}
          onBack={vi.fn()}
        />
      </MantineProvider>,
    );
    expect(screen.getByText(/upstream connection lost/i)).toBeInTheDocument();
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

    // When focus is on another button (e.g. Back), Enter must not hijack it;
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
    const backBtn = screen.getByRole("button", { name: /^back$/i });
    backBtn.focus();
    fireEvent.keyDown(backBtn, { key: "Enter" });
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

  it("surfaces native fallback playback error when mseLivePlayback is unavailable", () => {
    getFeatureListMock.mockReturnValue({ mseLivePlayback: false });
    const { container } = renderPlayer();

    expect(createPlayerMock).not.toHaveBeenCalled();
    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBe("/streams/s1/stream.ts");

    fireEvent(video, new Event("error"));
    expect(screen.getByText(/native fallback playback failed/i)).toBeInTheDocument();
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
      // Only fire the latest player's listener
      cbs[cbs.length - 1]();
    };

    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    // First disconnect -> attempt 1 after 1000ms
    act(() => {
      emitLoadingComplete();
    });
    expect(screen.getByText(/reconnecting \(attempt 1\)/i)).toBeInTheDocument();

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
    expect(screen.getByText(/reconnecting \(attempt 2\)/i)).toBeInTheDocument();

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
    expect(screen.getByText(/reconnecting \(attempt 1\)/i)).toBeInTheDocument();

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
    expect(screen.getByText(/reconnecting \(attempt 1\)/i)).toBeInTheDocument();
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
    expect(screen.getByText(/reconnecting \(attempt 1\)/i)).toBeInTheDocument();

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
    expect(screen.getByText(/reconnecting \(attempt 1\)/i)).toBeInTheDocument();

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

  it("cancels pending reconnect timer immediately when WebSocket reports stream stopped or error", () => {
    vi.useFakeTimers();
    const { rerender } = renderPlayer();
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });
    expect(screen.getByText(/reconnecting \(attempt 1\)/i)).toBeInTheDocument();

    // Stream becomes stopped over WebSocket before reconnect timer fires
    rerender(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer
          stream={{ ...runningStream, runtime_state: "stopped", desired_state: "stopped" }}
          onBack={vi.fn()}
        />
      </MantineProvider>,
    );

    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/stream is stopped/i)).toBeInTheDocument();

    // Also verify runtime_state === "error" cancels pending reconnect timer
    rerender(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={runningStream} onBack={vi.fn()} />
      </MantineProvider>,
    );
    expect(createPlayerMock).toHaveBeenCalledTimes(2);

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });

    rerender(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer
          stream={{
            ...runningStream,
            runtime_state: "error",
            error_message: "Upstream stream ended",
          }}
          onBack={vi.fn()}
        />
      </MantineProvider>,
    );

    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/upstream stream ended/i)).toBeInTheDocument();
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
    expect(screen.getByText(/reconnecting \(attempt 1\)/i)).toBeInTheDocument();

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
    expect(screen.getByText(/reconnecting \(attempt 1\)/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(createPlayerMock).toHaveBeenCalledTimes(2);
  });

  it("vertically centers the spinner/icon inside the reconnecting alert banner", () => {
    vi.useFakeTimers();
    renderPlayer();

    act(() => {
      const cbs = listeners.get("loading_complete") ?? [];
      cbs[cbs.length - 1]();
    });

    const alert = screen.getByRole("alert");
    const wrapper = alert.querySelector(".mantine-Alert-wrapper") as HTMLElement | null;
    const icon = alert.querySelector(".mantine-Alert-icon") as HTMLElement | null;
    expect(wrapper).not.toBeNull();
    expect(icon).not.toBeNull();
    expect(wrapper?.style.alignItems).toBe("center");
    expect(icon?.style.marginTop).toBe("0px");
    expect(icon?.style.justifyContent).toBe("center");
  });
});
