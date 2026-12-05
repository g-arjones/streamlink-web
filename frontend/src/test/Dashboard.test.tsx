import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";
import { Dashboard } from "../components/Dashboard";

vi.mock("../api/client");

const favWatching: StreamView = {
  id: "f1",
  name: "Channel One",
  url: "https://twitch.tv/one",
  quality: "1080p60",
  pipeline: "direct_ts",
  is_favorite: true,
  viewer_count: 2,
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

const favIdle: StreamView = {
  id: "f2",
  name: "Channel Two",
  url: "https://twitch.tv/two",
  quality: "720p",
  pipeline: "direct_ts",
  is_favorite: true,
  viewer_count: 0,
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

const quickPlayEntry: StreamView = {
  ...favWatching,
  id: "q1",
  name: "Temp Stream",
  is_favorite: false,
  viewer_count: 0,
};

function renderDashboard(
  onWatch = vi.fn(),
  streams: StreamView[] = [favWatching, quickPlayEntry],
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

  it("displays LAN URL, favorite metadata, viewer count, and invokes Watch without Start/Stop", async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    renderDashboard(onWatch, [favWatching, favIdle, quickPlayEntry]);

    expect(screen.getByText(/192\.168\.0\.24:8000/)).toBeInTheDocument();
    expect(screen.getByText("Finals Match")).toBeInTheDocument();
    expect(screen.getByText(/2 watching/i)).toBeInTheDocument();
    expect(screen.getAllByText(/0 watching/i)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /^start$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^stop$/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/^(running|stopped|starting|error)$/i)).not.toBeInTheDocument();

    const watchButtons = screen.getAllByRole("button", { name: /^watch$/i });
    expect(watchButtons).toHaveLength(3);

    await user.click(watchButtons[0]);
    expect(onWatch).toHaveBeenCalledWith("f1");

    await user.click(watchButtons[1]);
    expect(onWatch).toHaveBeenCalledWith("f2");
  });

  it("supports quick-play launch without Inspect, saving as favorite, and removing quick-play entry", async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    vi.mocked(api.quickPlay).mockResolvedValue({ ...quickPlayEntry, id: "q2" });
    vi.mocked(api.updateStream).mockResolvedValue({ ...quickPlayEntry, is_favorite: true });
    vi.mocked(api.deleteStream).mockResolvedValue(undefined);
    renderDashboard(onWatch);

    expect(screen.getByRole("heading", { name: /^quick play$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as favorite/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /remove/i })).toBeInTheDocument();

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

    await user.click(screen.getByRole("button", { name: /remove/i }));
    await waitFor(() => expect(api.deleteStream).toHaveBeenCalledWith("q1"));
  });

  it("opens Add Favorite modal, probes qualities, and creates favorite without start option", async () => {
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
    vi.mocked(api.createStream).mockResolvedValue(favWatching);
    renderDashboard();

    await user.click(screen.getByRole("button", { name: /add favorite/i }));
    expect(screen.queryByLabelText(/start stream immediately/i)).not.toBeInTheDocument();

    await user.type(screen.getByLabelText(/stream url/i), "https://twitch.tv/bob");
    await user.click(screen.getByRole("button", { name: /probe/i }));
    await waitFor(() =>
      expect(api.probeUrl).toHaveBeenCalledWith({ url: "https://twitch.tv/bob" }),
    );

    await user.click(screen.getByRole("button", { name: /save favorite/i }));
    await waitFor(() =>
      expect(api.createStream).toHaveBeenCalledWith({
        name: "Bob",
        url: "https://twitch.tv/bob",
        quality: "best",
        pipeline: "direct_ts",
      }),
    );
    expect(vi.mocked(api.createStream).mock.calls[0]?.[0]).not.toHaveProperty("start");
  });

  it("renders Watch directly on idle favorite, refreshes metadata, edits, and deletes favorite", async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    vi.mocked(api.probeStream).mockResolvedValue(favIdle);
    vi.mocked(api.updateStream).mockResolvedValue({ ...favIdle, name: "Renamed Channel" });
    vi.mocked(api.deleteStream).mockResolvedValue(undefined);
    renderDashboard(onWatch, [favIdle]);

    expect(screen.getByText(/0 watching/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^start$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^stop$/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^watch$/i }));
    expect(onWatch).toHaveBeenCalledWith("f2");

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
    vi.mocked(api.updateStream).mockResolvedValue({ ...favWatching, quality: "720p60" });
    renderDashboard(vi.fn(), [favWatching]);

    const qualityInput = screen.getByRole("textbox", { name: /quality for channel one/i });
    await user.click(qualityInput);
    await user.click(screen.getByText("720p60"));

    await waitFor(() => expect(api.updateStream).toHaveBeenCalledWith("f1", { quality: "720p60" }));
  });

  it("inspects URL in QuickPlayBar and passes probed title fallback when author is absent", async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    vi.mocked(api.probeUrl).mockResolvedValue({
      plugin: "youtube",
      id: "abc",
      author: null,
      title: "Breaking Stream",
      category: "News",
      available_qualities: ["1080p", "720p", "best"],
      probed_at: "2026-12-03T12:00:00Z",
    });
    vi.mocked(api.quickPlay).mockResolvedValue({ ...quickPlayEntry, id: "qp-title" });
    renderDashboard(onWatch, [], false);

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

    await user.click(screen.getByRole("button", { name: /quick play/i }));
    await waitFor(() =>
      expect(api.quickPlay).toHaveBeenCalledWith({
        url: "https://youtube.com/@live",
        quality: "best",
        name: "Breaking Stream",
      }),
    );
    expect(onWatch).toHaveBeenCalledWith("qp-title");
  });

  it("resets unsupported probed quality, clears stale metadata on URL edit, and passes probed author on Enter", async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    vi.mocked(api.probeUrl)
      .mockResolvedValueOnce({
        plugin: "twitch",
        id: "1",
        author: "FirstChan",
        title: "First Stream Title",
        category: "Gaming",
        available_qualities: ["1080p60", "720p60", "best"],
        probed_at: "2026-12-03T12:00:00Z",
      })
      .mockResolvedValueOnce({
        plugin: "youtube",
        id: "2",
        author: "SecondChan",
        title: "Second Stream Title",
        category: "News",
        available_qualities: ["720p", "480p", "best"],
        probed_at: "2026-12-03T12:01:00Z",
      })
      .mockResolvedValueOnce({
        plugin: "twitch",
        id: "3",
        author: "FavOne",
        title: "Fav First Title",
        category: "Art",
        available_qualities: ["1080p60", "720p", "best"],
        probed_at: "2026-12-03T12:02:00Z",
      })
      .mockResolvedValueOnce({
        plugin: "twitch",
        id: "4",
        author: "FavTwo",
        title: "Fav Second Title",
        category: "Music",
        available_qualities: ["480p", "best"],
        probed_at: "2026-12-03T12:03:00Z",
      });
    vi.mocked(api.quickPlay).mockResolvedValue({ ...quickPlayEntry, id: "qp-enter" });

    renderDashboard(onWatch, []);

    const quickUrlInput = screen.getByLabelText(/quick play url/i);
    const quickQualitySelect = screen.getByRole("textbox", { name: /quick play quality/i });

    await user.type(quickUrlInput, "https://twitch.tv/first");
    await user.click(screen.getByRole("button", { name: /inspect/i }));
    expect(await screen.findByText("First Stream Title")).toBeInTheDocument();

    await user.click(quickQualitySelect);
    await user.click(screen.getByText("1080p60"));
    expect(quickQualitySelect).toHaveValue("1080p60");

    // Editing URL clears stale probed metadata.
    await user.clear(quickUrlInput);
    expect(screen.queryByText("First Stream Title")).not.toBeInTheDocument();

    // Probing a URL without 1080p60 resets unsupported quality back to best.
    await user.type(quickUrlInput, "https://youtube.com/@second");
    await user.click(screen.getByRole("button", { name: /inspect/i }));
    expect(await screen.findByText("Second Stream Title")).toBeInTheDocument();
    expect(quickQualitySelect).toHaveValue("best");

    // Pressing Enter inside the URL input submits Quick Play with probed author.
    await user.type(quickUrlInput, "{Enter}");
    await waitFor(() =>
      expect(api.quickPlay).toHaveBeenCalledWith({
        url: "https://youtube.com/@second",
        quality: "best",
        name: "SecondChan",
      }),
    );
    expect(onWatch).toHaveBeenCalledWith("qp-enter");

    // FavoriteModal also resets unsupported quality when re-probing.
    await user.click(screen.getByRole("button", { name: /add favorite/i }));
    const modalUrlInput = screen.getByLabelText(/stream url/i);
    const modalQualitySelect = screen.getByRole("textbox", { name: /^quality$/i });

    await user.type(modalUrlInput, "https://twitch.tv/fav1");
    await user.click(screen.getByRole("button", { name: /probe/i }));
    expect(await screen.findByText("Fav First Title")).toBeInTheDocument();

    await user.click(modalQualitySelect);
    await user.click(screen.getByText("1080p60"));
    expect(modalQualitySelect).toHaveValue("1080p60");

    await user.clear(modalUrlInput);
    expect(screen.queryByText("Fav First Title")).not.toBeInTheDocument();

    await user.type(modalUrlInput, "https://twitch.tv/fav2");
    await user.click(screen.getByRole("button", { name: /probe/i }));
    expect(await screen.findByText("Fav Second Title")).toBeInTheDocument();
    expect(modalQualitySelect).toHaveValue("best");
  });
});
