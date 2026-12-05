import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";
import * as socketHook from "../api/useStreamsSocket";

const createPlayerMock = vi.fn((..._args: unknown[]) => ({
  attachMediaElement: vi.fn(),
  load: vi.fn(),
  play: vi.fn(),
  pause: vi.fn(),
  unload: vi.fn(),
  detachMediaElement: vi.fn(),
  destroy: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
}));

vi.mock("mpegts.js", () => ({
  default: {
    getFeatureList: () => ({ mseLivePlayback: true }),
    createPlayer: (...args: unknown[]) => createPlayerMock(...args),
    Events: { ERROR: "error", STATISTICS_INFO: "statistics_info" },
  },
}));

vi.mock("../api/client");
vi.mock("../api/useStreamsSocket");

import { App } from "../App";

const runningStream: StreamView = {
  id: "s1",
  name: "Channel One",
  url: "https://twitch.tv/one",
  quality: "1080p60",
  pipeline: "direct_ts",
  is_favorite: true,
  viewer_count: 1,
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

function renderApp() {
  return render(
    <MantineProvider forceColorScheme="dark">
      <App />
    </MantineProvider>,
  );
}

describe("App routing and state wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it("loads /api/health LAN URLs, navigates between Dashboard and VideoPlayer via pushState/popstate", async () => {
    const user = userEvent.setup();
    renderApp();

    expect(await screen.findByText(/192\.168\.1\.50:8000/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /watch/i }));
    expect(window.location.pathname).toBe("/watch/s1");
    expect(screen.getByTestId("player-controls")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /back/i }));
    expect(window.location.pathname).toBe("/");
    expect(screen.getByText(/favorites/i)).toBeInTheDocument();

    // Browser Back/Forward via popstate
    window.history.pushState(null, "", "/watch/s1");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(screen.getByTestId("player-controls")).toBeInTheDocument());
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
    rerender(
      <MantineProvider forceColorScheme="dark">
        <App />
      </MantineProvider>,
    );
    expect(screen.getByText(/loading stream/i)).toBeInTheDocument();
    expect(screen.queryByText(/stream not found/i)).not.toBeInTheDocument();

    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [],
      connected: true,
      initialized: true,
      error: null,
      upsertStream: vi.fn(),
    });
    rerender(
      <MantineProvider forceColorScheme="dark">
        <App />
      </MantineProvider>,
    );

    expect(screen.getByText(/stream not found/i)).toBeInTheDocument();
    expect(screen.getByText(/stream may have been removed or deleted/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /back to dashboard/i }));
    expect(window.location.pathname).toBe("/");
  });

  it("passes ?quality= query parameter as initialQuality to VideoPlayer on /watch/:id", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/watch/s1?quality=720p60");
    renderApp();

    expect(screen.getByTestId("player-controls")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /stream quality/i })).toHaveValue("720p60");
    expect(createPlayerMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: "/streams/s1/stream.ts?quality=720p60" }),
      expect.any(Object),
    );

    await user.click(screen.getByRole("button", { name: /^back$/i }));
    expect(window.location.pathname).toBe("/");
    expect(window.location.search).toBe("");
    expect(screen.getByText(/favorites/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^watch$/i }));
    expect(window.location.pathname).toBe("/watch/s1");
    expect(screen.getByRole("textbox", { name: /stream quality/i })).toHaveValue("1080p60");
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
      pipeline: "direct_ts",
      is_favorite: false,
      viewer_count: 0,
      stream_url: "/streams/qp-race/stream.ts",
      player_mode: "mpegts",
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
});
