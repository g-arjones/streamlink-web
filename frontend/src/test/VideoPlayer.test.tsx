import { MantineProvider } from "@mantine/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
    Events: { ERROR: "error", STATISTICS_INFO: "statistics_info" },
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
});
