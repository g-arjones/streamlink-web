import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";
import { Dashboard } from "../components/Dashboard";

vi.mock("../api/client");

const favRunning: StreamView = {
  id: "f1",
  name: "Channel One",
  url: "https://twitch.tv/one",
  quality: "1080p60",
  pipeline: "direct_ts",
  desired_state: "running",
  runtime_state: "running",
  is_favorite: true,
  viewer_count: 2,
  error_message: null,
  stream_url: "/streams/f1/stream.ts",
  player_mode: "mpegts",
  last_metadata: {
    plugin: "twitch",
    id: null,
    author: "ChannelOne",
    title: "Finals Match",
    category: "Esports",
    available_qualities: ["1080p60", "720p60", "best"],
    probed_at: "2026-12-03T12:00:00Z",
  },
};

const favStopped: StreamView = {
  id: "f2",
  name: "Channel Two",
  url: "https://twitch.tv/two",
  quality: "720p",
  pipeline: "direct_ts",
  desired_state: "stopped",
  runtime_state: "stopped",
  is_favorite: true,
  viewer_count: 0,
  error_message: null,
  stream_url: "/streams/f2/stream.ts",
  player_mode: "mpegts",
  last_metadata: {
    plugin: "twitch",
    id: null,
    author: "ChannelTwo",
    title: "Evening Show",
    category: "Talk",
    available_qualities: ["720p", "480p", "best"],
    probed_at: "2026-12-03T12:00:00Z",
  },
};

const quickPlayActive: StreamView = {
  ...favRunning,
  id: "q1",
  name: "Temp Stream",
  is_favorite: false,
  viewer_count: 0,
};

function renderDashboard(
  onWatch = vi.fn(),
  streams: StreamView[] = [favRunning, quickPlayActive],
  connected = true,
) {
  return render(
    <MantineProvider forceColorScheme="dark">
      <Dashboard
        streams={streams}
        connected={connected}
        lanUrls={["http://192.168.0.24:8000/"]}
        onWatch={onWatch}
      />
    </MantineProvider>,
  );
}

describe("Dashboard", () => {
  beforeEach(() => vi.resetAllMocks());

  it("displays LAN URL, favorite metadata, viewer count, and invokes Watch/Stop", async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    vi.mocked(api.stopStream).mockResolvedValue(null);
    renderDashboard(onWatch);

    expect(screen.getByText(/192\.168\.0\.24:8000/)).toBeInTheDocument();
    expect(screen.getByText("Finals Match")).toBeInTheDocument();
    expect(screen.getByText(/2 watching/i)).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /watch/i })[0]);
    expect(onWatch).toHaveBeenCalledWith("f1");

    await user.click(screen.getAllByRole("button", { name: /stop/i })[0]);
    await waitFor(() => expect(api.stopStream).toHaveBeenCalledWith("f1"));
  });

  it("supports quick-play launch and promoting active quick-play to favorite", async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    vi.mocked(api.quickPlay).mockResolvedValue({ ...quickPlayActive, id: "q2" });
    vi.mocked(api.updateStream).mockResolvedValue({ ...quickPlayActive, is_favorite: true });
    renderDashboard(onWatch);

    await user.type(screen.getByPlaceholderText(/paste any stream url/i), "https://twitch.tv/new");
    await user.click(screen.getByRole("button", { name: /quick play/i }));
    await waitFor(() =>
      expect(api.quickPlay).toHaveBeenCalledWith({
        url: "https://twitch.tv/new",
        quality: "best",
      }),
    );
    expect(onWatch).toHaveBeenCalledWith("q2");

    await user.click(screen.getByRole("button", { name: /save as favorite/i }));
    await waitFor(() => expect(api.updateStream).toHaveBeenCalledWith("q1", { is_favorite: true }));
  });

  it("opens Add Favorite modal, probes qualities, and creates favorite", async () => {
    const user = userEvent.setup();
    vi.mocked(api.probeUrl).mockResolvedValue({
      plugin: "twitch",
      id: null,
      author: "Bob",
      title: "Painting",
      category: "Art",
      available_qualities: ["720p", "best"],
      probed_at: "2026-12-03T12:00:00Z",
    });
    vi.mocked(api.createStream).mockResolvedValue(favRunning);
    renderDashboard();

    await user.click(screen.getByRole("button", { name: /add favorite/i }));
    await user.type(screen.getByLabelText(/stream url/i), "https://twitch.tv/bob");
    await user.click(screen.getByRole("button", { name: /probe/i }));
    await waitFor(() =>
      expect(api.probeUrl).toHaveBeenCalledWith({ url: "https://twitch.tv/bob" }),
    );

    await user.click(screen.getByRole("button", { name: /save favorite/i }));
    await waitFor(() => expect(api.createStream).toHaveBeenCalled());
  });

  it("starts stopped favorite, refreshes metadata, edits, and deletes favorite", async () => {
    const user = userEvent.setup();
    vi.mocked(api.startStream).mockResolvedValue({ ...favStopped, runtime_state: "running" });
    vi.mocked(api.probeStream).mockResolvedValue(favStopped);
    vi.mocked(api.updateStream).mockResolvedValue({ ...favStopped, name: "Renamed Channel" });
    vi.mocked(api.deleteStream).mockResolvedValue(undefined);
    renderDashboard(vi.fn(), [favStopped]);

    await user.click(screen.getByRole("button", { name: /^start$/i }));
    await waitFor(() => expect(api.startStream).toHaveBeenCalledWith("f2", { quality: "720p" }));

    await user.click(screen.getByRole("button", { name: /refresh metadata/i }));
    await waitFor(() => expect(api.probeStream).toHaveBeenCalledWith("f2"));

    await user.click(screen.getByRole("button", { name: /edit channel two/i }));
    const nameInput = screen.getByLabelText(/^name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, "Renamed Channel");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() =>
      expect(api.updateStream).toHaveBeenCalledWith(
        "f2",
        expect.objectContaining({ name: "Renamed Channel" }),
      ),
    );

    await user.click(screen.getByRole("button", { name: /delete channel two/i }));
    await waitFor(() => expect(api.deleteStream).toHaveBeenCalledWith("f2"));
  });

  it("displays error alert when quick play fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.quickPlay).mockRejectedValue(new Error("Stream is offline"));
    renderDashboard();

    await user.type(
      screen.getByPlaceholderText(/paste any stream url/i),
      "https://twitch.tv/offline",
    );
    await user.click(screen.getByRole("button", { name: /quick play/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/stream is offline/i);
  });

  it("changes quality on a favorite StreamCard", async () => {
    const user = userEvent.setup();
    vi.mocked(api.updateStream).mockResolvedValue({ ...favRunning, quality: "720p60" });
    renderDashboard(vi.fn(), [favRunning]);

    const qualityInput = screen.getByRole("textbox", { name: /quality for channel one/i });
    await user.click(qualityInput);
    await user.click(screen.getByText("720p60"));

    await waitFor(() => expect(api.updateStream).toHaveBeenCalledWith("f1", { quality: "720p60" }));
  });

  it("inspects URL in QuickPlayBar and renders empty/disconnected states", async () => {
    const user = userEvent.setup();
    vi.mocked(api.probeUrl).mockResolvedValue({
      plugin: "youtube",
      id: "abc",
      author: "LiveNews",
      title: "Breaking Stream",
      category: "News",
      available_qualities: ["1080p", "720p", "best"],
      probed_at: "2026-12-03T12:00:00Z",
    });
    renderDashboard(vi.fn(), [], false);

    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
    expect(screen.getByText(/no favorites yet/i)).toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText(/paste any stream url/i),
      "https://youtube.com/@live",
    );
    await user.click(screen.getByRole("button", { name: /inspect/i }));

    await waitFor(() =>
      expect(api.probeUrl).toHaveBeenCalledWith({ url: "https://youtube.com/@live" }),
    );
    expect(await screen.findByText("Breaking Stream")).toBeInTheDocument();
  });
});
