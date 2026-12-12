import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";
import { StandardDashboard } from "../components/StandardDashboard";

vi.mock("../api/client");

const favWatching: StreamView = {
  id: "f1",
  name: "Channel One",
  url: "https://twitch.tv/one",
  quality: "1080p60",
  pipeline: "direct_ts",
  channel_number: 100,
  is_favorite: true,
  viewer_count: 2,
  stream_url: "/streams/f1/stream.ts",
  hls_url: "/streams/f1/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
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
  url: "https://kick.com/two",
  quality: "720p",
  pipeline: "direct_ts",
  channel_number: 200,
  is_favorite: true,
  viewer_count: 0,
  stream_url: "/streams/f2/stream.ts",
  hls_url: "/streams/f2/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: {
    plugin: "kick",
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
  stream_url: "/streams/q1/stream.ts",
  hls_url: "/streams/q1/index.m3u8",
  channel_number: null,
  is_favorite: false,
  viewer_count: 0,
};

function renderStandardDashboard({
  streams = [favWatching, quickPlayEntry],
  connected = true,
  lanUrls = ["http://192.168.0.24:8000/"],
  tvMode = false,
  onToggleTvMode = vi.fn(),
  onWatch = vi.fn(),
  onStreamReady = vi.fn(),
}: Partial<{
  streams: StreamView[];
  connected: boolean;
  lanUrls: string[];
  tvMode: boolean;
  onToggleTvMode: () => void;
  onWatch: (streamId: string) => void;
  onStreamReady: (stream: StreamView) => void;
}> = {}) {
  return {
    onToggleTvMode,
    onWatch,
    onStreamReady,
    ...render(
      <StandardDashboard
        streams={streams}
        connected={connected}
        lanUrls={lanUrls}
        tvMode={tvMode}
        onToggleTvMode={onToggleTvMode}
        onWatch={onWatch}
        onStreamReady={onStreamReady}
      />,
    ),
  };
}

describe("StandardDashboard", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("displays connection state, LAN URLs, TV Mode switch, Add Favorite button, and platform-accented favorites", async () => {
    const user = userEvent.setup();
    const { onWatch, onToggleTvMode } = renderStandardDashboard({
      streams: [favWatching, favIdle, quickPlayEntry],
    });

    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText(/192\.168\.0\.24:8000/)).toBeInTheDocument();

    const tvSwitch = screen.getByRole("switch", { name: /tv mode/i });
    expect(tvSwitch).toHaveAttribute("aria-checked", "false");
    await user.click(tvSwitch);
    expect(onToggleTvMode).toHaveBeenCalledTimes(1);

    expect(screen.getByRole("button", { name: /add favorite/i })).toBeInTheDocument();

    // Platform badges and stream metadata
    expect(screen.getAllByText("TWITCH").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("KICK")).toBeInTheDocument();
    expect(screen.getByText("Finals Match")).toBeInTheDocument();
    expect(screen.getByText("Evening Show")).toBeInTheDocument();
    expect(screen.getByText(/2 watching/i)).toBeInTheDocument();
    expect(screen.getAllByText(/0 watching/i)).toHaveLength(2);
    expect(screen.queryByText("mpegts")).not.toBeInTheDocument();

    // No Start/Stop buttons
    expect(screen.queryByRole("button", { name: /^start$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^stop$/i })).not.toBeInTheDocument();

    const watchButtons = screen.getAllByRole("button", { name: /^watch$/i });
    expect(watchButtons).toHaveLength(3);

    // Active Quick Play section renders above Favorites
    await user.click(watchButtons[0]);
    expect(onWatch).toHaveBeenCalledWith("q1");

    await user.click(watchButtons[1]);
    expect(onWatch).toHaveBeenCalledWith("f1");
  });

  it("renders active Quick Play section above Favorites and supports Save as Favorite and Remove", async () => {
    const user = userEvent.setup();
    vi.mocked(api.updateStream).mockResolvedValue({ ...quickPlayEntry, is_favorite: true });
    vi.mocked(api.deleteStream).mockResolvedValue(undefined);

    renderStandardDashboard();

    const qpSection = screen.getByRole("region", { name: /active quick play/i });
    const favSection = screen.getByRole("region", { name: /favorites/i });
    expect(
      Boolean(qpSection.compareDocumentPosition(favSection) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    expect(within(qpSection).getByText("Temp Stream")).toBeInTheDocument();
    await user.click(within(qpSection).getByRole("button", { name: /save as favorite/i }));
    await waitFor(() => expect(api.updateStream).toHaveBeenCalledWith("q1", { is_favorite: true }));

    await user.click(within(qpSection).getByRole("button", { name: /remove/i }));
    await waitFor(() => expect(api.deleteStream).toHaveBeenCalledWith("q1"));
  });

  it("launches Quick Play without Inspect, calls onStreamReady and onWatch, and shows error alert on failure", async () => {
    const user = userEvent.setup();
    const { onWatch, onStreamReady } = renderStandardDashboard({ streams: [] });
    vi.mocked(api.quickPlay).mockResolvedValueOnce({ ...quickPlayEntry, id: "q2" });

    expect(screen.queryByRole("region", { name: /active quick play/i })).not.toBeInTheDocument();

    const urlInput = screen.getByLabelText(/quick play url/i);
    await user.type(urlInput, "https://twitch.tv/new");
    await user.click(screen.getByRole("button", { name: /quick play/i }));

    await waitFor(() =>
      expect(api.quickPlay).toHaveBeenCalledWith({
        url: "https://twitch.tv/new",
        quality: "best",
      }),
    );
    expect(onStreamReady).toHaveBeenCalledWith(expect.objectContaining({ id: "q2" }));
    expect(onWatch).toHaveBeenCalledWith("q2");

    vi.mocked(api.quickPlay).mockRejectedValueOnce(new Error("Stream is offline"));
    await user.type(urlInput, "https://twitch.tv/offline");
    await user.click(screen.getByRole("button", { name: /quick play/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/stream is offline/i);
  });

  it("inspects URL, passes title fallback, resets unsupported quality, clears stale metadata, and submits on Enter", async () => {
    const user = userEvent.setup();
    const { onWatch, onStreamReady } = renderStandardDashboard({ streams: [], connected: false });

    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
    expect(screen.getByText(/no favorites yet/i)).toBeInTheDocument();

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
        author: null,
        title: "Second Stream Title",
        category: "News",
        available_qualities: ["720p", "480p", "best"],
        probed_at: "2026-12-03T12:01:00Z",
      });
    vi.mocked(api.quickPlay).mockResolvedValue({ ...quickPlayEntry, id: "qp-enter" });

    const quickUrlInput = screen.getByLabelText(/quick play url/i);
    const quickQualitySelect = screen.getByRole("combobox", { name: /quick play quality/i });

    await user.type(quickUrlInput, "https://twitch.tv/first");
    await user.click(screen.getByRole("button", { name: /inspect/i }));
    expect(await screen.findByText("First Stream Title")).toBeInTheDocument();

    await user.selectOptions(quickQualitySelect, "1080p60");
    expect(quickQualitySelect).toHaveValue("1080p60");

    // Editing URL clears stale probed metadata
    await user.clear(quickUrlInput);
    expect(screen.queryByText("First Stream Title")).not.toBeInTheDocument();

    // Probing a URL without 1080p60 resets unsupported quality to best and falls back to title when author is null
    await user.type(quickUrlInput, "https://youtube.com/@second");
    await user.click(screen.getByRole("button", { name: /inspect/i }));
    expect(await screen.findByText("Second Stream Title")).toBeInTheDocument();
    expect(quickQualitySelect).toHaveValue("best");

    await user.type(quickUrlInput, "{Enter}");
    await waitFor(() =>
      expect(api.quickPlay).toHaveBeenCalledWith({
        url: "https://youtube.com/@second",
        quality: "best",
        name: "Second Stream Title",
      }),
    );
    expect(onStreamReady).toHaveBeenCalledWith(expect.objectContaining({ id: "qp-enter" }));
    expect(onWatch).toHaveBeenCalledWith("qp-enter");
  });

  it("supports favorite card quality select, Refresh metadata, Edit modal, Delete, and Add Favorite modal", async () => {
    const user = userEvent.setup();
    vi.mocked(api.updateStream).mockResolvedValue({ ...favWatching, quality: "720p60" });
    vi.mocked(api.probeStream).mockResolvedValue(favWatching);
    vi.mocked(api.deleteStream).mockResolvedValue(undefined);
    vi.mocked(api.probeUrl).mockResolvedValue({
      plugin: "youtube",
      id: "yt1",
      author: "NewsChannel",
      title: "Live Broadcast",
      category: "News",
      available_qualities: ["1080p", "best"],
      probed_at: "2026-12-03T12:00:00Z",
    });
    vi.mocked(api.createStream).mockResolvedValue({
      ...favIdle,
      id: "f3",
      name: "NewsChannel",
    });

    renderStandardDashboard({ streams: [favWatching] });

    // Quality <select>
    const qualitySelect = screen.getByRole("combobox", { name: /quality for channel one/i });
    await user.selectOptions(qualitySelect, "720p60");
    await waitFor(() => expect(api.updateStream).toHaveBeenCalledWith("f1", { quality: "720p60" }));

    // Refresh metadata
    await user.click(screen.getByRole("button", { name: /refresh metadata for channel one/i }));
    await waitFor(() => expect(api.probeStream).toHaveBeenCalledWith("f1"));

    // Edit opens FavoriteModal
    await user.click(screen.getByRole("button", { name: /edit channel one/i }));
    expect(screen.getByRole("dialog", { name: /edit favorite/i })).toBeInTheDocument();
    const nameInput = screen.getByLabelText(/^name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, "Renamed Channel");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() =>
      expect(api.updateStream).toHaveBeenCalledWith(
        "f1",
        expect.objectContaining({ name: "Renamed Channel" }),
      ),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Delete favorite
    await user.click(screen.getByRole("button", { name: /delete channel one/i }));
    await waitFor(() => expect(api.deleteStream).toHaveBeenCalledWith("f1"));

    // Add Favorite opens FavoriteModal in Standard Mode
    await user.click(screen.getByRole("button", { name: /add favorite/i }));
    expect(screen.getByRole("dialog", { name: /add favorite/i })).toBeInTheDocument();
    await user.type(screen.getByLabelText(/stream url/i), "https://youtube.com/@news");
    await user.click(screen.getByRole("button", { name: /probe/i }));
    await waitFor(() =>
      expect(api.probeUrl).toHaveBeenCalledWith({ url: "https://youtube.com/@news" }),
    );
    await user.click(screen.getByRole("button", { name: /save favorite/i }));
    await waitFor(() =>
      expect(api.createStream).toHaveBeenCalledWith({
        name: "NewsChannel",
        url: "https://youtube.com/@news",
        quality: "best",
      }),
    );
  });

  it("displays role=alert errors for empty Quick Play URL, active Quick Play failure, and StreamCard probe failure", async () => {
    const user = userEvent.setup();
    vi.mocked(api.updateStream).mockRejectedValueOnce(new Error("Promote failed"));
    vi.mocked(api.probeStream).mockRejectedValueOnce(new Error("Probe timed out"));

    renderStandardDashboard({ streams: [favWatching, quickPlayEntry] });

    // Empty Quick Play URL validation
    await user.click(screen.getByRole("button", { name: /quick play/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(/enter a stream url to quick play/i);
    await user.click(screen.getByRole("button", { name: /dismiss quick play error/i }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Active Quick Play action error + dismiss
    const qpSection = screen.getByRole("region", { name: /active quick play/i });
    await user.click(within(qpSection).getByRole("button", { name: /save as favorite/i }));
    expect(await within(qpSection).findByRole("alert")).toHaveTextContent("Promote failed");
    await user.click(
      within(qpSection).getByRole("button", { name: /dismiss active quick play error/i }),
    );
    expect(within(qpSection).queryByRole("alert")).not.toBeInTheDocument();

    // StreamCard action error
    await user.click(screen.getByRole("button", { name: /refresh metadata for channel one/i }));
    const favSection = screen.getByRole("region", { name: /favorites/i });
    expect(await within(favSection).findByRole("alert")).toHaveTextContent("Probe timed out");
  });

  it("persists offline alert banner on offline cards and clears it when stream comes back online", () => {
    const offlineCard: StreamView = { ...favIdle, is_offline: true };
    const { rerender } = renderStandardDashboard({ streams: [offlineCard, favWatching] });

    const articles = screen.getAllByRole("article");
    const offlineArticle = articles.find((el) => el.textContent?.includes("Channel Two"));
    const onlineArticle = articles.find((el) => el.textContent?.includes("Channel One"));
    expect(offlineArticle).toBeDefined();
    expect(onlineArticle).toBeDefined();

    expect(within(offlineArticle!).getByRole("alert")).toHaveTextContent("Stream is offline");
    expect(within(onlineArticle!).queryByRole("alert")).not.toBeInTheDocument();

    rerender(
      <StandardDashboard
        streams={[{ ...favIdle, is_offline: false }, favWatching]}
        connected={true}
        lanUrls={[]}
        tvMode={false}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    expect(within(offlineArticle!).queryByRole("alert")).not.toBeInTheDocument();
  });
});
