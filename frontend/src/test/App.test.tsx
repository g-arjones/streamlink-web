import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";
import * as socketHook from "../api/useStreamsSocket";

const loadSource = vi.fn();
const createPlayerMock = vi.fn(() => ({
  attachMedia: vi.fn(),
  loadSource,
  destroy: vi.fn(),
  on: vi.fn(),
}));
vi.mock("hls.js", () => ({
  default: class {
    static isSupported() {
      return true;
    }
    static Events = { ERROR: "error" };
    static ErrorDetails = { MANIFEST_LOAD_ERROR: "manifestLoadError" };
    constructor() {
      return createPlayerMock();
    }
  },
}));

vi.mock("../api/client");
vi.mock("../api/useStreamsSocket");

import { App } from "../App";

const DESKTOP_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0";
const WEBOS_UA =
  "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36";

const runningStream: StreamView = {
  id: "s1",
  name: "Channel One",
  url: "https://twitch.tv/one",
  quality: "1080p60",
  channel_number: 100,
  is_favorite: true,
  viewer_count: 1,
  hls_url: "/streams/s1/index.m3u8",
  hls_live_sync_seconds: 6,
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

const secondStream: StreamView = {
  id: "s2",
  name: "Channel Two",
  url: "https://kick.com/two",
  quality: "720p",
  channel_number: 200,
  is_favorite: true,
  viewer_count: 0,
  hls_url: "/streams/s2/index.m3u8",
  hls_live_sync_seconds: 6,
  is_offline: false,
  last_metadata: {
    plugin: "kick",
    id: null,
    author: "ChannelTwo",
    title: "Evening Broadcast",
    category: "IRL",
    available_qualities: ["1080p", "720p", "best"],
    probed_at: "2026-12-03T12:00:00Z",
  },
};

const quickPlayArrivalStream: StreamView = {
  id: "qp1",
  name: "Quick Play Live",
  url: "https://twitch.tv/qplive",
  quality: "best",
  channel_number: null,
  is_favorite: false,
  viewer_count: 0,
  hls_url: "/streams/qp1/index.m3u8",
  hls_live_sync_seconds: 6,
  is_offline: false,
  last_metadata: null,
};

function setUserAgent(userAgent: string) {
  Object.defineProperty(navigator, "userAgent", {
    value: userAgent,
    configurable: true,
  });
}

function renderApp() {
  return render(<App />);
}

describe("App routing and state wiring", () => {
  const originalUserAgent = navigator.userAgent;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    setUserAgent(DESKTOP_UA);
    window.history.replaceState(null, "", "/");
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    vi.mocked(api.getHealth).mockResolvedValue({
      status: "ok",
      lan_urls: ["http://192.168.1.50:8000"],
    });
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setUserAgent(originalUserAgent);
  });

  it("loads /api/health LAN URLs, navigates between StandardDashboard and VideoPlayer via pushState/popstate", async () => {
    const user = userEvent.setup();
    const { container } = renderApp();

    expect(container.querySelector(".app-shell")).toHaveAttribute("data-ui-mode", "standard");
    expect(await screen.findByText(/192\.168\.1\.50:8000/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /watch/i }));
    expect(window.location.pathname).toBe("/watch/s1");
    expect(screen.getByTestId("player-controls")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^home$/i }));
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("heading", { name: /^favorites$/i })).toBeInTheDocument();

    // Browser Back/Forward via popstate
    window.history.pushState(null, "", "/watch/s1");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(screen.getByTestId("player-controls")).toBeInTheDocument());
  });

  it("boots into TvHome on LG webOS UA, StandardDashboard on desktop UA, and flips live via TV Mode switch", async () => {
    const user = userEvent.setup();
    setUserAgent(WEBOS_UA);

    const { container, unmount } = renderApp();
    await waitFor(() => expect(api.getHealth).toHaveBeenCalledTimes(1));

    expect(container.querySelector(".app-shell")).toHaveAttribute("data-ui-mode", "tv");
    expect(screen.getByRole("region", { name: /spotlight/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /watch now/i })).toBeInTheDocument();

    const tvSwitch = screen.getByRole("switch", { name: /tv mode/i });
    expect(tvSwitch).toHaveAttribute("aria-checked", "true");

    await user.click(tvSwitch);
    expect(container.querySelector(".app-shell")).toHaveAttribute("data-ui-mode", "standard");
    expect(screen.getByRole("button", { name: /add favorite/i })).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/paste any stream url/i)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /tv mode/i })).toHaveAttribute(
      "aria-checked",
      "false",
    );

    await user.click(screen.getByRole("switch", { name: /tv mode/i }));
    expect(container.querySelector(".app-shell")).toHaveAttribute("data-ui-mode", "tv");
    expect(screen.getByRole("region", { name: /spotlight/i })).toBeInTheDocument();
    unmount();

    // Fresh desktop UA session boots into StandardDashboard and flips live to TvHome
    window.localStorage.clear();
    setUserAgent(DESKTOP_UA);
    const desktop = renderApp();
    await waitFor(() => expect(api.getHealth).toHaveBeenCalledTimes(2));

    expect(desktop.container.querySelector(".app-shell")).toHaveAttribute(
      "data-ui-mode",
      "standard",
    );
    expect(screen.getByRole("switch", { name: /tv mode/i })).toHaveAttribute(
      "aria-checked",
      "false",
    );

    await user.click(screen.getByRole("switch", { name: /tv mode/i }));
    expect(desktop.container.querySelector(".app-shell")).toHaveAttribute("data-ui-mode", "tv");
    expect(screen.getByRole("region", { name: /spotlight/i })).toBeInTheDocument();
  });

  it("shows loading state on /watch/:id until initial snapshot arrives, then Stream not found when missing", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/watch/missing");
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [],
      connected: false,
      initialized: false,
      error: null,
      upsertStream: vi.fn(),
    });

    const { rerender } = renderApp();
    expect(screen.getByText(/loading stream/i)).toBeInTheDocument();

    // Connected before initial snapshot arrives must still show Loading rather than flashing Stream not found.
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [],
      connected: true,
      initialized: false,
      error: null,
      upsertStream: vi.fn(),
    });
    rerender(<App />);
    expect(screen.getByText(/loading stream/i)).toBeInTheDocument();
    expect(screen.queryByText(/stream not found/i)).not.toBeInTheDocument();

    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });
    rerender(<App />);

    expect(screen.getByText(/stream not found/i)).toBeInTheDocument();
    expect(screen.getByText(/stream may have been removed or deleted/i)).toBeInTheDocument();

    const backBtn = screen.getByRole("button", { name: /back to home/i });
    expect(backBtn).toHaveFocus();
    await user.click(backBtn);
    expect(window.location.pathname).toBe("/");
  });

  it("returns to / from Stream not found when pressing Escape or LG webOS keyCode 461", async () => {
    window.history.replaceState(null, "", "/watch/missing");
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });

    renderApp();
    await waitFor(() => expect(api.getHealth).toHaveBeenCalledTimes(1));

    expect(screen.getByText(/stream not found/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /back to home/i })).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("heading", { name: /^favorites$/i })).toBeInTheDocument();

    // Navigate back to missing route via popstate and test LG webOS Back (461)
    window.history.pushState(null, "", "/watch/missing");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(screen.getByText(/stream not found/i)).toBeInTheDocument());

    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("heading", { name: /^favorites$/i })).toBeInTheDocument();
  });

  it("passes ?quality= query parameter as initialQuality to VideoPlayer on /watch/:id", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/watch/s1?quality=720p60");
    renderApp();

    expect(screen.getByTestId("player-controls")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /quality/i })).toHaveTextContent("720p60");
    expect(loadSource).toHaveBeenLastCalledWith(
      expect.stringContaining("/streams/s1/index.m3u8?quality=720p60&client="),
    );

    await user.click(screen.getByRole("button", { name: /^home$/i }));
    expect(window.location.pathname).toBe("/");
    expect(window.location.search).toBe("");
    expect(screen.getByRole("heading", { name: /^favorites$/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^watch$/i }));
    expect(window.location.pathname).toBe("/watch/s1");
    expect(screen.getByRole("button", { name: /quality/i })).toHaveTextContent("1080p60");
  });

  it("resolves pending digits against a live lineup without restarting the timer", async () => {
    vi.useFakeTimers();
    setUserAgent(WEBOS_UA);
    const socket = {
      streams: [runningStream, { ...secondStream, channel_number: 1 }],
      initialized: true,
      connected: true,
      error: null,
      upsertStream: vi.fn(),
    };
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue(socket);
    const { rerender } = renderApp();
    await act(async () => {});
    fireEvent.keyDown(window, { key: "1" });
    act(() => vi.advanceTimersByTime(1000));
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      ...socket,
      streams: [
        runningStream,
        secondStream,
        { ...secondStream, id: "replacement", channel_number: 1 },
      ],
    });
    rerender(<App />);
    act(() => vi.advanceTimersByTime(499));
    expect(window.location.pathname).toBe("/");
    act(() => vi.advanceTimersByTime(1));
    expect(window.location.pathname).toBe("/watch/replacement");
  });

  it("cancels an ambiguous channel when focus moves without a pointer click", async () => {
    vi.useFakeTimers();
    setUserAgent(WEBOS_UA);
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream, { ...secondStream, channel_number: 1 }],
      initialized: true,
      connected: true,
      error: null,
      upsertStream: vi.fn(),
    });
    renderApp();
    await act(async () => {});
    const rail = screen.getByRole("region", { name: "Favorites" });
    const destination = within(rail).getByRole("button", { name: /Channel One/ });
    expect(within(rail).getByRole("button", { name: /Channel Two/ })).toHaveFocus();
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByRole("status")).toHaveTextContent("CH 1");
    fireEvent.mouseEnter(destination);
    expect(destination).toHaveFocus();
    act(() => vi.advanceTimersByTime(1500));
    expect(window.location.pathname).toBe("/");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("cancels tuning on blur and keeps numeric entry inside the TV editor", async () => {
    vi.useFakeTimers();
    setUserAgent(WEBOS_UA);
    renderApp();
    await act(async () => {});
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByRole("status")).toHaveTextContent("CH 1");
    fireEvent(window, new Event("blur"));
    act(() => vi.advanceTimersByTime(1500));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("Channel number");
    for (const key of "100") expect(fireEvent.keyDown(input, { key })).toBe(true);
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("ignores modified digits and tunes four digits without waiting", async () => {
    vi.useFakeTimers();
    setUserAgent(WEBOS_UA);
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [{ ...runningStream, channel_number: 9999 }],
      initialized: true,
      connected: true,
      error: null,
      upsertStream: vi.fn(),
    });
    renderApp();
    await act(async () => {});
    fireEvent.keyDown(window, { key: "8", ctrlKey: true });
    fireEvent.keyDown(window, { key: "8", isComposing: true });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    for (const key of "9999") fireEvent.keyDown(window, { key });
    expect(window.location.pathname).toBe("/watch/s1");
  });

  it("uses TV digits, timeout, OK, Back and recall without activating focused controls", async () => {
    vi.useFakeTimers();
    setUserAgent(WEBOS_UA);
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [secondStream, runningStream, { ...runningStream, id: "short", channel_number: 1 }],
      initialized: true,
      connected: true,
      error: null,
      upsertStream: vi.fn(),
    });
    renderApp();
    await act(async () => {});
    const key = (key: string, keyCode = 0) => fireEvent.keyDown(window, { key, keyCode });
    key("Unidentified", 49);
    expect(screen.getByRole("status")).toHaveTextContent("CH 1");
    key("Unidentified", 461);
    act(() => vi.advanceTimersByTime(1600));
    expect(window.location.pathname).toBe("/");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    key("1");
    act(() => vi.advanceTimersByTime(1499));
    expect(window.location.pathname).toBe("/");
    act(() => vi.advanceTimersByTime(1));
    expect(window.location.pathname).toBe("/watch/short");
    key("Unidentified", 98);
    fireEvent.keyDown(window, { key: "2", repeat: true });
    fireEvent.keyDown(window, { code: "Numpad0" });
    key("Unidentified", 48);
    expect(window.location.pathname).toBe("/watch/s2");
    key("ArrowDown");
    key("1");
    key("Enter");
    expect(window.location.pathname).toBe("/watch/short");
    key("0");
    expect(window.location.pathname).toBe("/watch/s2");
    key("9");
    key("0");
    key("Enter");
    expect(screen.getByRole("status")).toHaveTextContent("Channel not found");
    expect(window.location.pathname).toBe("/watch/s2");
    act(() => vi.advanceTimersByTime(1500));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("allows numeric switching, 0 recall, and CH+ after switching to an offline channel", async () => {
    setUserAgent(WEBOS_UA);
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream, secondStream],
      initialized: true,
      connected: true,
      error: null,
      upsertStream: vi.fn(),
    });
    renderApp();
    await act(async () => {});

    const triggerOfflineOnLatestPlayer = () => {
      const latestPlayer =
        createPlayerMock.mock.results[createPlayerMock.mock.results.length - 1]?.value;
      const errorCall = latestPlayer.on.mock.calls.find((call: unknown[]) => call[0] === "error");
      expect(errorCall).toBeDefined();
      act(() => {
        (errorCall[1] as (...args: unknown[]) => void)("error", {
          fatal: true,
          details: "manifestLoadError",
          response: {
            code: 410,
            msg: "Gone",
          },
        });
      });
    };

    // Tune to CH 100 (online), then switch to CH 200 (offline -> 410)
    for (const key of "100") fireEvent.keyDown(window, { key });
    expect(window.location.pathname).toBe("/watch/s1");
    for (const key of "200") fireEvent.keyDown(window, { key });
    expect(window.location.pathname).toBe("/watch/s2");
    triggerOfflineOnLatestPlayer();
    expect(screen.getByText(/stream is offline/i)).toBeInTheDocument();

    // Press 0 to go back to CH 100
    fireEvent.keyDown(window, { key: "0" });
    expect(window.location.pathname).toBe("/watch/s1");

    // Switch back to offline CH 200 and tune to CH 100 by number
    for (const key of "200") fireEvent.keyDown(window, { key });
    expect(window.location.pathname).toBe("/watch/s2");
    triggerOfflineOnLatestPlayer();
    expect(screen.getByText(/stream is offline/i)).toBeInTheDocument();
    for (const key of "100") fireEvent.keyDown(window, { key });
    expect(window.location.pathname).toBe("/watch/s1");

    // Switch back to offline CH 200 and zap away with CH+
    for (const key of "200") fireEvent.keyDown(window, { key });
    expect(window.location.pathname).toBe("/watch/s2");
    triggerOfflineOnLatestPlayer();
    expect(screen.getByText(/stream is offline/i)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 427 });
    expect(window.location.pathname).toBe("/watch/s1");
  });

  it("switches channels inside VideoPlayer via replaceState so Back returns to home", async () => {
    const user = userEvent.setup();
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream, secondStream],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });
    window.history.replaceState(null, "", "/watch/s1?quality=720p60");

    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");

    renderApp();
    await waitFor(() => expect(api.getHealth).toHaveBeenCalledTimes(1));

    expect(screen.getByTestId("player-controls")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /quality/i })).toHaveTextContent("720p60");
    expect(loadSource).toHaveBeenLastCalledWith(
      expect.stringContaining("/streams/s1/index.m3u8?quality=720p60&client="),
    );

    // Zap to s2 via ChannelStrip (ArrowDown -> ArrowRight -> Enter)
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(screen.getByRole("region", { name: /quick-switch channels/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    expect(replaceSpy).toHaveBeenCalledWith(null, "", "/watch/s2");
    expect(pushSpy).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/watch/s2");
    expect(window.location.search).toBe("");

    // New channel starts at its saved default quality ("720p") rather than stale 720p60
    expect(screen.getByRole("button", { name: /quality/i })).toHaveTextContent("720p");
    expect(loadSource).toHaveBeenLastCalledWith(
      expect.stringContaining("/streams/s2/index.m3u8?quality=720p&client="),
    );

    // Zap back to s1 via CH+ (keyCode 427) — still uses replaceState without pushing history
    replaceSpy.mockClear();
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 427 });
    expect(replaceSpy).toHaveBeenCalledWith(null, "", "/watch/s1");
    expect(pushSpy).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/watch/s1");
    expect(screen.getByRole("button", { name: /quality/i })).toHaveTextContent("1080p60");

    // Clicking Home returns cleanly to /
    await user.click(screen.getByRole("button", { name: /^home$/i }));
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("heading", { name: /^favorites$/i })).toBeInTheDocument();
  });

  it("displays and auto-dismisses TvHome Quick Play arrival toasts via ToastContainer", () => {
    vi.useFakeTimers();
    setUserAgent(WEBOS_UA);
    vi.mocked(api.getHealth).mockImplementation(() => new Promise(() => {}));

    const { rerender } = renderApp();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream, quickPlayArrivalStream],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });
    rerender(<App />);

    const toast = screen.getByRole("status");
    expect(toast).toHaveTextContent("Quick Play ready: Quick Play Live");

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Subsequent toast can also be dismissed manually
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [
        runningStream,
        quickPlayArrivalStream,
        { ...quickPlayArrivalStream, id: "qp2", name: "Quick Play Two" },
      ],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });
    rerender(<App />);
    expect(screen.getByRole("status")).toHaveTextContent("Quick Play ready: Quick Play Two");
    fireEvent.click(screen.getByRole("button", { name: /dismiss notification/i }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("navigates directly to /watch/:id and renders VideoPlayer after Quick Play without waiting for WS stream_updated", async () => {
    const user = userEvent.setup();
    const actualSocketModule =
      await vi.importActual<typeof import("../api/useStreamsSocket")>("../api/useStreamsSocket");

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

    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.mocked(socketHook.useStreamsSocket).mockImplementation(actualSocketModule.useStreamsSocket);

    const quickPlayStream: StreamView = {
      id: "qp-race",
      name: "Quick Play Race",
      url: "https://twitch.tv/qprace",
      quality: "best",
      channel_number: null,
      is_favorite: false,
      viewer_count: 0,
      hls_url: "/streams/qp-race/index.m3u8",
      hls_live_sync_seconds: 6,
      is_offline: false,
      last_metadata: null,
    };
    vi.mocked(api.quickPlay).mockResolvedValue(quickPlayStream);

    try {
      renderApp();
      const ws = FakeWebSocket.instances[0];
      expect(ws).toBeDefined();

      // Initialize the WebSocket with an empty snapshot so initialized === true
      // and no stream_updated event is ever emitted for qp-race.
      ws.onopen?.();
      ws.onmessage?.({ data: JSON.stringify({ type: "snapshot", streams: [] }) });

      await waitFor(() => expect(screen.getByText(/connected/i)).toBeInTheDocument());

      await user.type(
        screen.getByPlaceholderText(/paste any stream url/i),
        "https://twitch.tv/qprace",
      );
      await user.click(screen.getByRole("button", { name: /quick play/i }));

      await waitFor(() => expect(window.location.pathname).toBe("/watch/qp-race"));
      expect(screen.getByTestId("player-controls")).toBeInTheDocument();
      expect(screen.queryByText(/stream not found/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/this stream may have been removed/i)).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function mockDocumentFullscreen() {
    const originalFullscreenElement = Object.getOwnPropertyDescriptor(
      document,
      "fullscreenElement",
    );
    const originalFullscreenEnabled = Object.getOwnPropertyDescriptor(
      document,
      "fullscreenEnabled",
    );
    const originalRequestFullscreen = Object.getOwnPropertyDescriptor(
      document.documentElement,
      "requestFullscreen",
    );
    const originalExitFullscreen = Object.getOwnPropertyDescriptor(document, "exitFullscreen");

    let currentFullscreenElement: Element | null = null;
    const requestFullscreen = vi.fn().mockImplementation(async () => {
      currentFullscreenElement = document.documentElement;
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    const exitFullscreen = vi.fn().mockImplementation(async () => {
      currentFullscreenElement = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    });

    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => currentFullscreenElement,
    });
    Object.defineProperty(document, "fullscreenEnabled", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(document.documentElement, "requestFullscreen", {
      configurable: true,
      writable: true,
      value: requestFullscreen,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      writable: true,
      value: exitFullscreen,
    });

    const restore = () => {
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
      if (originalRequestFullscreen) {
        Object.defineProperty(
          document.documentElement,
          "requestFullscreen",
          originalRequestFullscreen,
        );
      } else {
        delete (document.documentElement as unknown as Record<string, unknown>).requestFullscreen;
      }
      if (originalExitFullscreen) {
        Object.defineProperty(document, "exitFullscreen", originalExitFullscreen);
      } else {
        delete (document as unknown as Record<string, unknown>).exitFullscreen;
      }
    };

    return { requestFullscreen, exitFullscreen, restore };
  }

  it("restores the switched channel on TvHome after webOS Back", async () => {
    setUserAgent(WEBOS_UA);
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream, secondStream, quickPlayArrivalStream],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });
    window.history.replaceState(null, "", "/watch/s1");
    renderApp();
    await waitFor(() => expect(api.getHealth).toHaveBeenCalledTimes(1));

    fireEvent.keyDown(window, { key: "PageUp", code: "PageUp", keyCode: 33 });
    expect(window.location.pathname).toBe("/watch/s2");
    // Hide player controls, then leave playback.
    fireEvent.keyDown(window, { key: "Unidentified", keyCode: 461 });
    fireEvent.keyDown(window, { key: "Unidentified", keyCode: 461 });

    expect(screen.getByRole("region", { name: /spotlight/i })).toHaveTextContent("Channel Two");
    expect(screen.getByRole("button", { name: /channel two/i })).toHaveFocus();
  });

  it("preserves app-level fullscreen across channel switches and VideoPlayer <-> TvHome navigation", async () => {
    const user = userEvent.setup();
    setUserAgent(WEBOS_UA);
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream, secondStream],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });

    const { requestFullscreen, exitFullscreen, restore } = mockDocumentFullscreen();

    try {
      renderApp();
      await waitFor(() => expect(api.getHealth).toHaveBeenCalledTimes(1));

      await user.click(screen.getByRole("button", { name: /watch now/i }));
      expect(window.location.pathname).toBe("/watch/s1");
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(document.fullscreenElement).toBe(document.documentElement);
      expect(screen.getByRole("button", { name: /^exit fullscreen$/i })).toBeInTheDocument();

      // Switch channel (remounts VideoPlayer via key={watchedStream.id})
      fireEvent.keyDown(window, { key: "PageDown", code: "PageDown", keyCode: 34 });
      expect(window.location.pathname).toBe("/watch/s2");
      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(document.fullscreenElement).toBe(document.documentElement);
      expect(screen.getByRole("button", { name: /^exit fullscreen$/i })).toBeInTheDocument();

      // Navigate back to TvHome
      await user.click(screen.getByRole("button", { name: /^home$/i }));
      expect(window.location.pathname).toBe("/");
      expect(screen.getByRole("region", { name: /spotlight/i })).toHaveTextContent("Channel Two");
      expect(screen.getByRole("button", { name: /channel two/i })).toHaveFocus();
      expect(exitFullscreen).not.toHaveBeenCalled();
      expect(document.fullscreenElement).toBe(document.documentElement);

      // Re-opening a stream while already fullscreen keeps fullscreen without re-requesting or exiting
      await user.click(screen.getByRole("button", { name: /watch now/i }));
      expect(window.location.pathname).toBe("/watch/s2");
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(exitFullscreen).not.toHaveBeenCalled();
      const exitBtn = screen.getByRole("button", { name: /^exit fullscreen$/i });
      expect(exitBtn).toBeInTheDocument();

      // Exit fullscreen, return home, and open a channel again -> enters fullscreen again
      await user.click(exitBtn);
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(document.fullscreenElement).toBeNull();
      expect(screen.getByRole("button", { name: /^fullscreen$/i })).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /^home$/i }));
      await user.click(screen.getByRole("button", { name: /watch now/i }));
      expect(requestFullscreen).toHaveBeenCalledTimes(2);
      expect(document.fullscreenElement).toBe(document.documentElement);
    } finally {
      restore();
    }
  });

  it("enters fullscreen on TvHome favorite card click, quick-play card click, and remote OK/Enter even if fullscreen rejects", async () => {
    const user = userEvent.setup();
    setUserAgent(WEBOS_UA);
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream, secondStream, quickPlayArrivalStream],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });

    const { requestFullscreen, restore } = mockDocumentFullscreen();

    try {
      renderApp();
      await waitFor(() => expect(api.getHealth).toHaveBeenCalledTimes(1));

      // Favorite card click
      await user.click(screen.getByRole("button", { name: /channel two/i }));
      expect(window.location.pathname).toBe("/watch/s2");
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(document.fullscreenElement).toBe(document.documentElement);
      expect(screen.getByRole("button", { name: /^exit fullscreen$/i })).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /^exit fullscreen$/i }));
      await user.click(screen.getByRole("button", { name: /^home$/i }));

      // Quick Play card click
      await user.click(screen.getByRole("button", { name: /quick play live/i }));
      expect(window.location.pathname).toBe("/watch/qp1");
      expect(requestFullscreen).toHaveBeenCalledTimes(2);
      expect(document.fullscreenElement).toBe(document.documentElement);

      await user.click(screen.getByRole("button", { name: /^exit fullscreen$/i }));
      await user.click(screen.getByRole("button", { name: /^home$/i }));

      // Remote OK/Enter on initially focused Quick Play card
      fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
      expect(window.location.pathname).toBe("/watch/qp1");
      expect(requestFullscreen).toHaveBeenCalledTimes(3);
      expect(document.fullscreenElement).toBe(document.documentElement);

      await user.click(screen.getByRole("button", { name: /^exit fullscreen$/i }));
      await user.click(screen.getByRole("button", { name: /^home$/i }));

      // Rejected requestFullscreen still navigates and mounts VideoPlayer cleanly
      requestFullscreen.mockRejectedValueOnce(new Error("blocked"));
      await user.click(screen.getByRole("button", { name: /watch now/i }));
      expect(requestFullscreen).toHaveBeenCalledTimes(4);
      expect(window.location.pathname).toBe("/watch/qp1");
      expect(screen.getByTestId("player-controls")).toBeInTheDocument();
      expect(document.fullscreenElement).toBeNull();
    } finally {
      restore();
    }
  });

  it("does not auto-enter fullscreen when opening channels from StandardDashboard", async () => {
    const user = userEvent.setup();
    setUserAgent(DESKTOP_UA);
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [runningStream, quickPlayArrivalStream],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });

    const { requestFullscreen, restore } = mockDocumentFullscreen();

    try {
      renderApp();
      await waitFor(() => expect(api.getHealth).toHaveBeenCalledTimes(1));

      const favoritesRegion = screen.getByRole("region", { name: /^favorites$/i });
      await user.click(within(favoritesRegion).getByRole("button", { name: /^watch$/i }));
      expect(window.location.pathname).toBe("/watch/s1");
      expect(requestFullscreen).not.toHaveBeenCalled();
      expect(document.fullscreenElement).toBeNull();

      await user.click(screen.getByRole("button", { name: /^home$/i }));
      const quickPlayRegion = screen.getByRole("region", { name: /active quick play/i });
      await user.click(within(quickPlayRegion).getByRole("button", { name: /^watch$/i }));
      expect(window.location.pathname).toBe("/watch/qp1");
      expect(requestFullscreen).not.toHaveBeenCalled();
      expect(document.fullscreenElement).toBeNull();
    } finally {
      restore();
    }
  });
});
