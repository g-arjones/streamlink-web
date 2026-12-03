import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";
import * as socketHook from "../api/useStreamsSocket";

vi.mock("mpegts.js", () => ({
  default: {
    getFeatureList: () => ({ mseLivePlayback: true }),
    createPlayer: () => ({
      attachMediaElement: vi.fn(),
      load: vi.fn(),
      play: vi.fn(),
      pause: vi.fn(),
      unload: vi.fn(),
      detachMediaElement: vi.fn(),
      destroy: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
    }),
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
  desired_state: "running",
  runtime_state: "running",
  is_favorite: true,
  viewer_count: 1,
  error_message: null,
  stream_url: "/streams/s1/stream.ts",
  player_mode: "mpegts",
  last_metadata: null,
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
    });

    const { rerender } = renderApp();
    expect(screen.getByText(/loading stream/i)).toBeInTheDocument();

    // Connected before initial snapshot arrives must still show Loading rather than flashing Stream not found.
    vi.mocked(socketHook.useStreamsSocket).mockReturnValue({
      streams: [],
      connected: true,
      initialized: false,
      error: null,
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
    });
    rerender(
      <MantineProvider forceColorScheme="dark">
        <App />
      </MantineProvider>,
    );

    expect(screen.getByText(/stream not found/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /back to dashboard/i }));
    expect(window.location.pathname).toBe("/");
  });
});
