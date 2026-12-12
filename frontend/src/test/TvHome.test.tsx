import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamView } from "../api/types";
import { TvHome } from "../components/TvHome";

vi.mock("../api/client");

const favKick: StreamView = {
  id: "f1",
  name: "Gaules (Kick)",
  url: "https://kick.com/gaules",
  quality: "1080p60",
  pipeline: "direct_ts",
  channel_number: 100,
  is_favorite: true,
  viewer_count: 1,
  stream_url: "/streams/f1/stream.ts",
  hls_url: "/streams/f1/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: {
    plugin: "kick",
    id: "k1",
    author: "Gaules",
    title: "RERUN: PGL MAJOR SINGAPORE 2026",
    category: "Counter-Strike 2",
    available_qualities: ["1080p60", "720p60", "480p", "best", "worst"],
    probed_at: "2026-12-05T20:00:00Z",
  },
};

const favTwitch: StreamView = {
  id: "f2",
  name: "Gaules (Twitch)",
  url: "https://twitch.tv/gaules",
  quality: "720p60",
  pipeline: "direct_ts",
  channel_number: 200,
  is_favorite: true,
  viewer_count: 3,
  stream_url: "/streams/f2/stream.ts",
  hls_url: "/streams/f2/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: {
    plugin: "twitch",
    id: "t1",
    author: "Gaules",
    title: "CS2 Live Watch Party",
    category: "Esports",
    available_qualities: ["1080p60", "720p60", "best"],
    probed_at: "2026-12-05T20:05:00Z",
  },
};

const quickPlayOne: StreamView = {
  id: "q1",
  name: "ESL Counter-Strike",
  url: "https://twitch.tv/eslcs",
  quality: "1080p60",
  pipeline: "direct_ts",
  channel_number: null,
  is_favorite: false,
  viewer_count: 2,
  stream_url: "/streams/q1/stream.ts",
  hls_url: "/streams/q1/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: {
    plugin: "twitch",
    id: "qp1",
    author: "ESL",
    title: "ESL Pro League Finals",
    category: "Counter-Strike",
    available_qualities: ["1080p60", "720p60", "best"],
    probed_at: "2026-12-05T20:10:00Z",
  },
};

const quickPlayTwo: StreamView = {
  id: "q2",
  name: "WSL Pipeline",
  url: "https://worldsurfleague.com/live",
  quality: "best",
  pipeline: "direct_ts",
  channel_number: null,
  is_favorite: false,
  viewer_count: 0,
  stream_url: "/streams/q2/stream.ts",
  hls_url: "/streams/q2/index.m3u8",
  player_mode: "mpegts",
  is_offline: false,
  last_metadata: {
    plugin: "worldsurfleague",
    id: "qp2",
    author: "WSL",
    title: "Pipeline Masters Finals",
    category: "Surfing",
    available_qualities: ["1080p", "720p", "best"],
    probed_at: "2026-12-05T20:12:00Z",
  },
};

describe("TvHome", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.updateStream).mockResolvedValue(favKick);
    vi.mocked(api.probeStream).mockResolvedValue(favKick);
    vi.mocked(api.deleteStream).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders Cinema Spotlight for the first Favorite, shifts platform glow on ArrowRight, and watches on Enter", () => {
    const onWatch = vi.fn();

    const { container } = render(
      <TvHome
        streams={[favKick, favTwitch]}
        connected={true}
        lanUrls={["http://192.168.1.42:8000"]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={onWatch}
      />,
    );

    const root = container.querySelector("[data-platform]");
    expect(root).toHaveAttribute("data-platform", "kick");

    const hero = screen.getByRole("region", { name: /spotlight/i });
    expect(within(hero).getByText("KICK")).toBeInTheDocument();
    expect(within(hero).getByRole("heading", { name: "Gaules (Kick)" })).toBeInTheDocument();
    expect(within(hero).getByText("RERUN: PGL MAJOR SINGAPORE 2026")).toBeInTheDocument();
    expect(within(hero).getByText("Counter-Strike 2")).toBeInTheDocument();
    expect(within(hero).getByText(/1 watching/i)).toBeInTheDocument();

    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    const favTwitchCard = screen.getByRole("button", { name: /gaules \(twitch\)/i });
    expect(favKickCard).toHaveFocus();
    expect(favKickCard).toHaveClass("is-focused");

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });

    expect(favTwitchCard).toHaveFocus();
    expect(favTwitchCard).toHaveClass("is-focused");
    expect(root).toHaveAttribute("data-platform", "twitch");
    expect(within(hero).getByText("TWITCH")).toBeInTheDocument();
    expect(within(hero).getByRole("heading", { name: "Gaules (Twitch)" })).toBeInTheDocument();
    expect(within(hero).getByText("CS2 Live Watch Party")).toBeInTheDocument();
    expect(within(hero).getByText("Esports")).toBeInTheDocument();
    expect(within(hero).getByText(/3 watching/i)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onWatch).toHaveBeenCalledTimes(1);
    expect(onWatch).toHaveBeenCalledWith("f2");
  });

  it("navigates top-bar, quick-play-rail, hero-actions, and favorites-rail without crossing rails", () => {
    render(
      <TvHome
        streams={[quickPlayOne, favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    const hero = screen.getByRole("region", { name: /spotlight/i });
    const qpCard = screen.getByRole("button", { name: /esl counter-strike/i });
    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    const tvSwitch = screen.getByRole("switch", { name: /tv mode/i });

    // Initial focus lands on q1 in quick-play-rail (above Hero Stage).
    expect(qpCard).toHaveFocus();
    expect(qpCard).toHaveClass("is-focused");
    expect(within(hero).getByRole("heading", { name: "ESL Counter-Strike" })).toBeInTheDocument();

    // ArrowDown enters hero-actions with q1 locked.
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(within(hero).getByRole("heading", { name: "ESL Counter-Strike" })).toBeInTheDocument();
    const watchBtn = screen.getByRole("button", { name: /watch now/i });
    expect(watchBtn).toHaveFocus();
    expect(screen.getByRole("button", { name: /quality/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as favorite/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /remove/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /delete/i })).not.toBeInTheDocument();

    // ArrowDown again enters favorites-rail (f1) and updates Hero Stage to f1.
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(favKickCard).toHaveFocus();
    expect(within(hero).getByRole("heading", { name: "Gaules (Kick)" })).toBeInTheDocument();

    // ArrowUp from f1 enters hero-actions with f1 locked — does NOT spotlight q1.
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    expect(within(hero).getByRole("heading", { name: "Gaules (Kick)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /watch now/i })).toHaveFocus();
    expect(screen.getByRole("button", { name: /quality/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /refresh/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /edit/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /delete/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save as favorite/i })).not.toBeInTheDocument();

    // ArrowUp again moves to quick-play-rail (q1) and spotlights q1.
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    expect(qpCard).toHaveFocus();
    expect(within(hero).getByRole("heading", { name: "ESL Counter-Strike" })).toBeInTheDocument();

    // One more ArrowUp reaches top-bar (TV Mode switch).
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    expect(tvSwitch).toHaveFocus();
    expect(tvSwitch).toHaveClass("is-focused");
  });

  it("supports hero secondary actions, inline Quality pills, Edit modal, and Delete ConfirmDialog", async () => {
    render(
      <TvHome
        streams={[favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    // Move up from f1 to hero-actions
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    expect(screen.getByRole("button", { name: /watch now/i })).toHaveFocus();

    // Move to Quality button and open inline pills (no <select>)
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    const qualityBtn = screen.getByRole("button", { name: /quality/i });
    expect(qualityBtn).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    const qualityGroup = screen.getByRole("group", { name: /^quality$/i });
    expect(within(qualityGroup).getByRole("button", { name: "1080p60" })).toHaveFocus();

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(within(qualityGroup).getByRole("button", { name: "720p60" })).toHaveFocus();

    // ArrowDown closes inline Quality pills without saving and restores focus to Quality button
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(screen.queryByRole("group", { name: /^quality$/i })).not.toBeInTheDocument();
    expect(qualityBtn).toHaveFocus();

    // Re-open Quality pills and confirm 720p60 with ArrowRight + Enter
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    const reopenedGroup = screen.getByRole("group", { name: /^quality$/i });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(within(reopenedGroup).getByRole("button", { name: "720p60" })).toHaveFocus();

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    await waitFor(() => expect(api.updateStream).toHaveBeenCalledWith("f1", { quality: "720p60" }));
    expect(screen.queryByRole("group", { name: /^quality$/i })).not.toBeInTheDocument();
    expect(qualityBtn).toHaveFocus();

    // Refresh calls probeStream("f1")
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.getByRole("button", { name: /refresh/i })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    await waitFor(() => expect(api.probeStream).toHaveBeenCalledWith("f1"));

    // Edit opens FavoriteModal pre-populated for f1; Escape closes it
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    const editBtn = screen.getByRole("button", { name: /edit/i });
    expect(editBtn).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    const editDialog = screen.getByRole("dialog", { name: /edit favorite/i });
    expect(within(editDialog).getByLabelText(/stream url/i)).toHaveValue("https://kick.com/gaules");
    expect(within(editDialog).getByLabelText(/^name$/i)).toHaveValue("Gaules (Kick)");

    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(editBtn).toHaveFocus();

    // Delete opens ConfirmDialog defaulting to Cancel; ArrowRight + Enter confirms deleteStream("f1")
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.getByRole("button", { name: /^delete$/i })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    const confirmDialog = screen.getByRole("dialog", { name: /delete favorite/i });
    const cancelBtn = within(confirmDialog).getByRole("button", { name: "Cancel" });
    const confirmDeleteBtn = within(confirmDialog).getByRole("button", { name: "Delete" });
    expect(cancelBtn).toHaveFocus();

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(confirmDeleteBtn).toHaveFocus();

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    await waitFor(() => expect(api.deleteStream).toHaveBeenCalledWith("f1"));
  });

  it("executes Quick Play actions directly and auto-focuses newly arriving Quick Play streams with toast", async () => {
    const onNotify = vi.fn();

    const { rerender } = render(
      <TvHome
        streams={[quickPlayOne, favKick]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
        onNotify={onNotify}
      />,
    );

    // Initial mount must NOT emit a spurious arrival toast
    expect(onNotify).not.toHaveBeenCalled();

    // Enter hero-actions for q1
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.getByRole("button", { name: /save as favorite/i })).toHaveFocus();

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    await waitFor(() => expect(api.updateStream).toHaveBeenCalledWith("q1", { is_favorite: true }));

    // Remove calls deleteStream("q1") directly without opening ConfirmDialog
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.getByRole("button", { name: /^remove$/i })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(api.deleteStream).toHaveBeenCalledWith("q1"));

    // Move focus to favorites-rail before WS pushes q2
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(screen.getByRole("button", { name: /gaules \(kick\)/i })).toHaveFocus();

    // Simulate WebSocket push of new Quick Play stream q2
    rerender(
      <TvHome
        streams={[quickPlayOne, quickPlayTwo, favKick]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
        onNotify={onNotify}
      />,
    );

    const qpTwoCard = screen.getByRole("button", { name: /wsl pipeline/i });
    expect(qpTwoCard).toHaveFocus();
    expect(qpTwoCard).toHaveClass("is-focused");
    expect(onNotify).toHaveBeenCalledWith("Quick Play ready: WSL Pipeline", "info");
  });

  it("handles + Add Favorite tile skip navigation and empty state LAN URL display", () => {
    const { rerender } = render(
      <TvHome
        streams={[quickPlayOne, favKick]}
        connected={true}
        lanUrls={["http://192.168.1.42:8000"]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    // Navigate from q1 -> hero-actions -> favorites-rail (f1) -> + Add Favorite
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });

    const addTile = screen.getByRole("button", { name: /\+?\s*add favorite/i });
    expect(addTile).toHaveFocus();

    const hero = screen.getByRole("region", { name: /spotlight/i });
    expect(
      within(hero).getByRole("heading", { name: /add a favorite channel/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /watch now/i })).not.toBeInTheDocument();

    // ArrowUp skips hero-actions straight to quick-play-rail when Quick Play exists
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    expect(screen.getByRole("button", { name: /esl counter-strike/i })).toHaveFocus();

    // Return to + Add Favorite and verify Enter opens FavoriteModal
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(addTile).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(screen.getByRole("dialog", { name: /add favorite/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Empty state: displays LAN URLs in Hero, focuses + Add Favorite, and ArrowUp goes straight to top-bar
    rerender(
      <TvHome
        streams={[]}
        connected={false}
        lanUrls={["http://192.168.1.42:8000", "http://10.0.0.5:8000"]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    const emptyAddTile = screen.getByRole("button", { name: /\+?\s*add favorite/i });
    expect(emptyAddTile).toHaveFocus();
    expect(screen.getByText("Reconnecting")).toBeInTheDocument();
    expect(within(hero).getByText("http://192.168.1.42:8000")).toBeInTheDocument();
    expect(within(hero).getByText("http://10.0.0.5:8000")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    expect(screen.getByRole("switch", { name: /tv mode/i })).toHaveFocus();
  });

  it("clamps focus and closes overlays cleanly when the spotlighted stream is deleted over WebSocket", () => {
    const { rerender } = render(
      <TvHome
        streams={[favKick, favTwitch]}
        connected={true}
        lanUrls={["http://192.168.1.42:8000"]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    // Move to f2, enter hero-actions, and open ConfirmDialog on Delete
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.getByRole("button", { name: /gaules \(twitch\)/i })).toHaveFocus();

    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.getByRole("button", { name: /^delete$/i })).toHaveFocus();

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(screen.getByRole("dialog", { name: /delete favorite/i })).toBeInTheDocument();

    // Delete f2 over WebSocket while ConfirmDialog is open
    rerender(
      <TvHome
        streams={[favKick]}
        connected={true}
        lanUrls={["http://192.168.1.42:8000"]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const hero = screen.getByRole("region", { name: /spotlight/i });
    expect(within(hero).getByRole("heading", { name: "Gaules (Kick)" })).toBeInTheDocument();
    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    expect(favKickCard).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);

    // Open Quality pills on f1, then delete f1 over WebSocket -> empty state
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(screen.getByRole("group", { name: /^quality$/i })).toBeInTheDocument();

    rerender(
      <TvHome
        streams={[]}
        connected={true}
        lanUrls={["http://192.168.1.42:8000"]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    expect(screen.queryByRole("group", { name: /^quality$/i })).not.toBeInTheDocument();
    expect(
      within(hero).getByRole("heading", { name: /add a favorite channel/i }),
    ).toBeInTheDocument();
    const addTile = screen.getByRole("button", { name: /\+?\s*add favorite/i });
    expect(addTile).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("recovers DOM focus when a keyed card at the active rail index is deleted and replaced", () => {
    const { rerender } = render(
      <TvHome
        streams={[favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    expect(favKickCard).toHaveFocus();

    // Delete f1 (index 0) so f2 shifts into index 0 at the same (favorites-rail, 0) coordinate
    rerender(
      <TvHome
        streams={[favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    const favTwitchCard = screen.getByRole("button", { name: /gaules \(twitch\)/i });
    expect(favTwitchCard).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("updates the 24h top-bar clock on a 30s interval and shows dismissible action errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 5, 20, 15, 0));
    vi.mocked(api.probeStream).mockRejectedValueOnce(new Error("Stream probe timed out"));

    render(
      <TvHome
        streams={[favKick]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    expect(screen.getByText("20:15")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText("20:16")).toBeInTheDocument();

    // Trigger Refresh error and dismiss it with Back (461)
    vi.useRealTimers();
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Stream probe timed out");

    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("focuses and spotlights newly added favorite when WebSocket delivers stream_updated before HTTP resolves", async () => {
    const user = userEvent.setup();
    let resolveCreate!: (stream: StreamView) => void;
    vi.mocked(api.createStream).mockImplementationOnce(
      () =>
        new Promise<StreamView>((resolve) => {
          resolveCreate = resolve;
        }),
    );

    const newFav: StreamView = {
      id: "f-new",
      name: "New Favorite",
      url: "https://youtube.com/@newfav",
      quality: "1080p",
      pipeline: "direct_ts",
      channel_number: 300,
      is_favorite: true,
      viewer_count: 0,
      stream_url: "/streams/f-new/stream.ts",
      hls_url: "/streams/f-new/index.m3u8",
      player_mode: "mpegts",
      is_offline: false,
      last_metadata: {
        plugin: "youtube",
        id: "yt1",
        author: "New Favorite",
        title: "Live Showcase",
        category: "Tech",
        available_qualities: ["1080p", "720p", "best"],
        probed_at: "2026-12-05T20:20:00Z",
      },
    };

    const { rerender } = render(
      <TvHome
        streams={[favKick]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    // Move to + Add Favorite and open modal
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    const addTile = screen.getByRole("button", { name: /\+?\s*add favorite/i });
    expect(addTile).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    const dialog = screen.getByRole("dialog", { name: /add favorite/i });
    await user.type(within(dialog).getByLabelText(/stream url/i), "https://youtube.com/@newfav");
    await user.type(within(dialog).getByLabelText(/^name$/i), "New Favorite");
    await user.click(within(dialog).getByRole("button", { name: /save favorite/i }));
    await waitFor(() => expect(api.createStream).toHaveBeenCalledTimes(1));

    // Real backend WS-before-HTTP ordering: stream_updated arrives while createStream is still pending.
    rerender(
      <TvHome
        streams={[favKick, newFav]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    await act(async () => {
      resolveCreate(newFav);
    });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const hero = screen.getByRole("region", { name: /spotlight/i });
    expect(within(hero).getByRole("heading", { name: "New Favorite" })).toBeInTheDocument();
    const newFavCard = screen.getByRole("button", { name: /new favorite/i });
    expect(newFavCard).toHaveFocus();
    expect(newFavCard).toHaveClass("is-focused");

    // Moving away and receiving an unrelated WS update must NOT yank focus back to newFav.
    fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    expect(favKickCard).toHaveFocus();

    rerender(
      <TvHome
        streams={[{ ...favKick, viewer_count: 5 }, newFav]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );
    expect(favKickCard).toHaveFocus();
    expect(within(hero).getByRole("heading", { name: "Gaules (Kick)" })).toBeInTheDocument();
  });

  it("keeps focus on the Edit button in hero-actions after saving an Edit under WS-before-HTTP and HTTP-before-WS", async () => {
    const user = userEvent.setup();
    let resolveFirstUpdate!: (stream: StreamView) => void;
    vi.mocked(api.updateStream).mockImplementationOnce(
      () =>
        new Promise<StreamView>((resolve) => {
          resolveFirstUpdate = resolve;
        }),
    );

    const updatedKick: StreamView = { ...favKick, name: "Gaules Updated" };
    const finalKick: StreamView = { ...favKick, name: "Gaules Final" };

    const { rerender } = render(
      <TvHome
        streams={[favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    // Move to hero-actions -> Edit
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    const editBtn = screen.getByRole("button", { name: /^edit$/i });
    expect(editBtn).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    const editDialog = screen.getByRole("dialog", { name: /edit favorite/i });
    const nameInput = within(editDialog).getByLabelText(/^name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, "Gaules Updated");
    await user.click(within(editDialog).getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(api.updateStream).toHaveBeenCalledTimes(1));

    // WS stream_updated arrives before HTTP updateStream resolves.
    rerender(
      <TvHome
        streams={[updatedKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    await act(async () => {
      resolveFirstUpdate(updatedKick);
    });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const hero = screen.getByRole("region", { name: /spotlight/i });
    expect(within(hero).getByRole("heading", { name: "Gaules Updated" })).toBeInTheDocument();
    expect(editBtn).toHaveFocus();
    expect(editBtn).toHaveClass("is-focused");

    // Subsequent unrelated WS update must NOT pull focus out of hero-actions into favorites-rail.
    rerender(
      <TvHome
        streams={[updatedKick, { ...favTwitch, viewer_count: 10 }]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );
    expect(editBtn).toHaveFocus();
    expect(editBtn).toHaveClass("is-focused");

    // HTTP-before-WS ordering on Edit also keeps focus on Edit button.
    vi.mocked(api.updateStream).mockResolvedValueOnce(finalKick);
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    const secondDialog = screen.getByRole("dialog", { name: /edit favorite/i });
    const secondName = within(secondDialog).getByLabelText(/^name$/i);
    await user.clear(secondName);
    await user.type(secondName, "Gaules Final");
    await user.click(within(secondDialog).getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(editBtn).toHaveFocus();

    rerender(
      <TvHome
        streams={[finalKick, { ...favTwitch, viewer_count: 10 }]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );
    expect(within(hero).getByRole("heading", { name: "Gaules Final" })).toBeInTheDocument();
    expect(editBtn).toHaveFocus();
    expect(editBtn).toHaveClass("is-focused");
  });

  it("synchronizes focus on DOM Tab across top-bar, rails, hero-actions, and + Add Favorite so Enter activates the focused element", async () => {
    const user = userEvent.setup();
    const onToggleTvMode = vi.fn();
    const onWatch = vi.fn();

    render(
      <TvHome
        streams={[quickPlayOne, favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={onToggleTvMode}
        onWatch={onWatch}
      />,
    );

    const hero = screen.getByRole("region", { name: /spotlight/i });
    const tvSwitch = screen.getByRole("switch", { name: /tv mode/i });
    const qpCard = screen.getByRole("button", { name: /esl counter-strike/i });
    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    const favTwitchCard = screen.getByRole("button", { name: /gaules \(twitch\)/i });
    const addTile = screen.getByRole("button", { name: /\+?\s*add favorite/i });

    expect(qpCard).toHaveFocus();

    // Shift+Tab into ModeToggle and press Enter -> toggles TV Mode instead of watching q1.
    await user.tab({ shift: true });
    expect(tvSwitch).toHaveFocus();
    expect(tvSwitch).toHaveClass("is-focused");
    await user.keyboard("{Enter}");
    expect(onToggleTvMode).toHaveBeenCalledTimes(1);
    expect(onWatch).not.toHaveBeenCalled();

    // Tab forward through quick-play-rail -> hero-actions (Watch Now -> Quality).
    await user.tab();
    expect(qpCard).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: /watch now/i })).toHaveFocus();
    await user.tab();
    const qualityBtn = screen.getByRole("button", { name: /quality/i });
    expect(qualityBtn).toHaveFocus();
    expect(qualityBtn).toHaveClass("is-focused");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("group", { name: /^quality$/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(screen.queryByRole("group", { name: /^quality$/i })).not.toBeInTheDocument();

    // Tab past Save as Favorite, Remove, favKick -> lands on favTwitch, updates spotlight, and watches f2 on Enter.
    await user.tab();
    await user.tab();
    await user.tab();
    expect(favKickCard).toHaveFocus();
    await user.tab();
    expect(favTwitchCard).toHaveFocus();
    expect(favTwitchCard).toHaveClass("is-focused");
    expect(within(hero).getByRole("heading", { name: "Gaules (Twitch)" })).toBeInTheDocument();

    await user.keyboard("{Enter}");
    expect(onWatch).toHaveBeenCalledTimes(1);
    expect(onWatch).toHaveBeenCalledWith("f2");

    // Tab onto + Add Favorite and press Enter -> opens Add modal instead of watching a stale favorite.
    await user.tab();
    expect(addTile).toHaveFocus();
    expect(addTile).toHaveClass("is-focused");
    expect(
      within(hero).getByRole("heading", { name: /add a favorite channel/i }),
    ).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: /add favorite/i })).toBeInTheDocument();
    expect(onWatch).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Shift+Tab to favKick then back into favorite hero-actions -> Edit opens Edit modal for favKick.
    await user.tab({ shift: true });
    expect(favTwitchCard).toHaveFocus();
    await user.tab({ shift: true });
    expect(favKickCard).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: /^delete$/i })).toHaveFocus();
    await user.tab({ shift: true });
    const editBtn = screen.getByRole("button", { name: /^edit$/i });
    expect(editBtn).toHaveFocus();
    expect(editBtn).toHaveClass("is-focused");
    await user.keyboard("{Enter}");
    const editDialog = screen.getByRole("dialog", { name: /edit favorite/i });
    expect(within(editDialog).getByLabelText(/^name$/i)).toHaveValue("Gaules (Kick)");
  });

  it("resets qualityPickerOpen when hovering or focusing + Add Favorite or another rail card", () => {
    render(
      <TvHome
        streams={[favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    const favTwitchCard = screen.getByRole("button", { name: /gaules \(twitch\)/i });
    const addTile = screen.getByRole("button", { name: /\+?\s*add favorite/i });

    // Open Quality pills on favKick.
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(screen.getByRole("group", { name: /^quality$/i })).toBeInTheDocument();

    // Hovering + Add Favorite closes Quality pills and does NOT leak back open when returning to favKick.
    fireEvent.mouseEnter(addTile);
    expect(screen.queryByRole("group", { name: /^quality$/i })).not.toBeInTheDocument();
    fireEvent.mouseEnter(favKickCard);
    expect(screen.queryByRole("group", { name: /^quality$/i })).not.toBeInTheDocument();

    // Re-open Quality pills on favKick (hero-actions remembers index 1 for favKick), then hover favTwitch -> closes cleanly without swapping mid-selection.
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    expect(screen.getByRole("button", { name: /quality/i })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(screen.getByRole("group", { name: /^quality$/i })).toBeInTheDocument();

    fireEvent.mouseEnter(favTwitchCard);
    expect(screen.queryByRole("group", { name: /^quality$/i })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: /spotlight/i })).getByRole("heading", {
        name: "Gaules (Twitch)",
      }),
    ).toBeInTheDocument();

    // Re-open Quality pills on favTwitch, then focus favKick via DOM focus -> closes cleanly.
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(screen.getByRole("group", { name: /^quality$/i })).toBeInTheDocument();

    act(() => {
      favKickCard.focus();
    });
    expect(screen.queryByRole("group", { name: /^quality$/i })).not.toBeInTheDocument();
  });

  it("renders favorite card header and title inside a full-width .tv-card__body wrapper for Chrome 68 button alignment", () => {
    render(
      <TvHome
        streams={[favKick]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    const body = favKickCard.querySelector(".tv-card__body");
    expect(body).not.toBeNull();
    expect(body?.querySelector(".tv-card__top .tv-card__platform")?.textContent).toBe("KICK");
    expect(body?.querySelector(".tv-card__top .tv-card__quality")?.textContent).toBe("1080p60");
    expect(body?.querySelector(".tv-card__name")?.textContent).toBe("Gaules (Kick)");
  });

  it("disables hero Refresh while probing and restores focus to Refresh after blur on resolve and reject", async () => {
    let resolveProbe!: (stream: StreamView) => void;
    let rejectProbe!: (err: Error) => void;
    vi.mocked(api.probeStream)
      .mockImplementationOnce(
        () =>
          new Promise<StreamView>((resolve) => {
            resolveProbe = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<StreamView>((_resolve, reject) => {
            rejectProbe = reject;
          }),
      );

    render(
      <TvHome
        streams={[favKick]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    // Move to hero-actions -> Refresh (index 2)
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    const refreshBtn = screen.getByRole("button", { name: /^refresh$/i });
    expect(refreshBtn).toHaveFocus();
    expect(refreshBtn).not.toBeDisabled();

    const simulateChromiumDisabledBlur = () => {
      document.body.tabIndex = -1;
      document.body.focus();
      document.body.removeAttribute("tabindex");
    };

    // 1. Resolve path: simulate Chromium blurring a newly disabled focused button
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(api.probeStream).toHaveBeenCalledWith("f1");
    expect(refreshBtn).toBeDisabled();
    expect(refreshBtn).toHaveAttribute("aria-busy", "true");
    simulateChromiumDisabledBlur();
    expect(refreshBtn).not.toHaveFocus();

    await act(async () => {
      resolveProbe(favKick);
    });

    await waitFor(() => expect(refreshBtn).not.toBeDisabled());
    expect(refreshBtn).toHaveFocus();

    // 2. Reject path without any streams prop update
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(api.probeStream).toHaveBeenCalledTimes(2);
    expect(refreshBtn).toBeDisabled();
    simulateChromiumDisabledBlur();
    expect(refreshBtn).not.toHaveFocus();

    await act(async () => {
      rejectProbe(Object.assign(new Error("Upstream offline"), { status: 503 }));
    });

    await waitFor(() => expect(refreshBtn).not.toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent("Stream is offline");
    expect(refreshBtn).toHaveFocus();
  });

  it("shows concise offline banner only when an offline stream is spotlighted and adds no offline badge on TV favorite cards", () => {
    const offlineKick: StreamView = { ...favKick, is_offline: true };
    const onlineTwitch: StreamView = { ...favTwitch, is_offline: false };

    const { rerender } = render(
      <TvHome
        streams={[offlineKick, onlineTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Stream is offline");
    const favKickCard = screen.getByRole("button", { name: /gaules \(kick\)/i });
    expect(favKickCard).not.toHaveTextContent(/offline/i);

    // Switch spotlight to online stream -> banner disappears
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Switch back to offline stream -> banner reappears
    fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
    expect(screen.getByRole("alert")).toHaveTextContent("Stream is offline");

    // Stream comes back online via WS -> banner clears
    rerender(
      <TvHome
        streams={[{ ...favKick, is_offline: false }, onlineTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("clears transient non-offline actionError when switching spotlighted stream", async () => {
    vi.mocked(api.probeStream).mockRejectedValueOnce(new Error("Probe timed out"));

    render(
      <TvHome
        streams={[favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    expect(await screen.findByRole("alert")).toHaveTextContent("Probe timed out");

    // Move back to favorites rail and switch to favTwitch -> transient error clears
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("clears probe actionError when spotlighted stream transitions back online via WebSocket", async () => {
    vi.mocked(api.probeStream).mockRejectedValueOnce(
      Object.assign(new Error("Upstream offline"), { status: 503 }),
    );

    const { rerender } = render(
      <TvHome
        streams={[favKick]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    // Trigger hero Refresh -> fails with 503 -> sets actionError="Stream is offline"
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });

    expect(await screen.findByRole("alert")).toHaveTextContent("Stream is offline");

    // WebSocket marks the stream offline
    rerender(
      <TvHome
        streams={[{ ...favKick, is_offline: true }]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Stream is offline");

    // Another device starts watching -> WebSocket clears is_offline to false -> banner must vanish
    rerender(
      <TvHome
        streams={[{ ...favKick, is_offline: false, viewer_count: 1 }]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not leak a late hero Refresh error onto a newly spotlighted stream", async () => {
    let rejectProbe!: (err: Error) => void;
    vi.mocked(api.probeStream).mockImplementationOnce(
      () =>
        new Promise<StreamView>((_resolve, reject) => {
          rejectProbe = reject;
        }),
    );

    render(
      <TvHome
        streams={[favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    // Start hero Refresh on favKick
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    const refreshBtn = screen.getByRole("button", { name: /^refresh$/i });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(refreshBtn).toBeDisabled();

    // Switch spotlight to favTwitch while favKick's probe is still in-flight
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Gaules (Twitch)");

    // Late rejection from favKick's probe must not show an alert under favTwitch
    await act(async () => {
      rejectProbe(Object.assign(new Error("Upstream offline"), { status: 503 }));
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^refresh$/i })).not.toBeDisabled(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("wraps TV Favorites and Quick Play rails in scrollbar-free CarouselRail tracks", () => {
    const qpStream: StreamView = {
      ...favTwitch,
      id: "qp1",
      name: "Quick Play Live",
      channel_number: null,
      is_favorite: false,
    };
    const { container } = render(
      <TvHome
        streams={[qpStream, favKick, favTwitch]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    const favViewport = container.querySelector('.tv-rail[data-carousel-rail="true"]');
    expect(favViewport).not.toBeNull();
    expect(favViewport?.querySelector(".cinema-carousel__track.tv-rail__track")).not.toBeNull();

    const qpViewport = container.querySelector('.tv-qp-list[data-carousel-rail="true"]');
    expect(qpViewport).not.toBeNull();
    expect(qpViewport?.querySelector(".cinema-carousel__track.tv-qp-list__track")).not.toBeNull();
  });

  it("updates rail focus and hero spotlight in a single commit without mutating root spotlight CSS variables", () => {
    const snapshots: Array<{ phase: string; heading: string | null; focused: string | null }> = [];

    const { container } = render(
      <Profiler
        id="tv-home"
        onRender={(_id, phase) => {
          snapshots.push({
            phase,
            heading: document.querySelector(".tv-hero__title")?.textContent ?? null,
            focused:
              document.querySelector(".tv-card.is-focused .tv-card__name")?.textContent ?? null,
          });
        }}
      >
        <TvHome
          streams={[favKick, favTwitch]}
          connected={true}
          lanUrls={[]}
          tvMode={true}
          onToggleTvMode={vi.fn()}
          onWatch={vi.fn()}
        />
      </Profiler>,
    );

    const root = container.querySelector<HTMLElement>(".tv-home")!;
    expect(root.style.getPropertyValue("--spotlight-accent")).toBe("");
    expect(root.style.getPropertyValue("--spotlight-glow")).toBe("");
    expect(root.style.getPropertyValue("--spotlight-contrast")).toBe("");
    expect(root.style.getPropertyValue("--spotlight-card-tint")).toBe("");

    const brandDot = container.querySelector<HTMLElement>(".tv-brand__dot")!;
    const platformBadge = container.querySelector<HTMLElement>(".tv-platform-badge")!;
    const watchBtn = container.querySelector<HTMLElement>(".tv-hero__watch-btn")!;

    expect(
      container.querySelector<HTMLElement>(".tv-home__glow-layer.is-active")?.dataset.glowTint,
    ).toContain("83, 252, 24");
    expect(brandDot.style.backgroundColor).toBe("rgb(83, 252, 24)");
    expect(platformBadge.style.backgroundColor).toBe("rgb(83, 252, 24)");
    expect(watchBtn.style.getPropertyValue("--spotlight-accent")).toBe("#53fc18");

    const commitsBefore = snapshots.length;
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });

    expect(snapshots.slice(commitsBefore)).toEqual([
      { phase: "update", heading: "Gaules (Twitch)", focused: "Gaules (Twitch)" },
    ]);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Gaules (Twitch)");
    expect(
      container.querySelector<HTMLElement>(".tv-home__glow-layer.is-active")?.dataset.glowTint,
    ).toContain("145, 70, 255");
    expect(brandDot.style.backgroundColor).toBe("rgb(145, 70, 255)");
    expect(platformBadge.style.backgroundColor).toBe("rgb(145, 70, 255)");
    expect(watchBtn.style.getPropertyValue("--spotlight-accent")).toBe("#9146ff");
  });

  it("renders the YouTube play-triangle watermark as an inline SVG instead of Unicode text", () => {
    const favYouTube: StreamView = {
      ...favKick,
      id: "f-yt",
      name: "Gaules (YouTube)",
      url: "https://www.youtube.com/live/abc",
      last_metadata: {
        ...favKick.last_metadata!,
        plugin: "youtube",
      },
    };

    const { container } = render(
      <TvHome
        streams={[favYouTube, favKick]}
        connected={true}
        lanUrls={[]}
        tvMode={true}
        onToggleTvMode={vi.fn()}
        onWatch={vi.fn()}
      />,
    );

    const activeYouTubeWatermark = container.querySelector<HTMLElement>(
      ".tv-home__watermark.is-active",
    )!;
    expect(activeYouTubeWatermark).not.toBeNull();
    expect(activeYouTubeWatermark.textContent).toBe("");
    expect(activeYouTubeWatermark.querySelector("svg.tv-home__watermark-icon")).not.toBeNull();

    // Non-triangle watermarks still render their letter text
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    const activeKickWatermark = container.querySelector<HTMLElement>(
      ".tv-home__watermark.is-active",
    )!;
    expect(activeKickWatermark).not.toBeNull();
    expect(activeKickWatermark.textContent).toBe("K");
    expect(activeKickWatermark.querySelector("svg")).toBeNull();
  });
});
