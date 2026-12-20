import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { StreamMetadata, StreamView } from "../api/types";
import { FavoriteModal } from "../components/FavoriteModal";

vi.mock("../api/client");

const existingFavorite: StreamView = {
  id: "fav-1",
  channel_number: 100,
  name: "Existing Channel",
  url: "https://twitch.tv/existing",
  quality: "720p60",
  is_favorite: true,
  viewer_count: 0,
  hls_url: "/streams/fav-1/index.m3u8",
  hls_live_sync_seconds: 6,
  is_offline: false,
  last_metadata: {
    plugin: "twitch",
    id: null,
    author: "ExistingAuthor",
    title: "Live Match",
    category: "Gaming",
    available_qualities: ["1080p60", "720p60", "best"],
    probed_at: "2026-12-05T12:00:00Z",
  },
};

describe("FavoriteModal", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("supports Standard Mode probe, auto-fill, quality reset, stale metadata clearing, create, edit, and error alert", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSaved = vi.fn();

    const trigger = document.createElement("button");
    trigger.textContent = "Add";
    document.body.appendChild(trigger);
    trigger.focus();

    const secondMetadata = {
      plugin: "youtube",
      id: "2",
      author: null,
      title: "Second Stream Title",
      category: "News",
      available_qualities: ["480p", "best"],
      probed_at: "2026-12-05T12:01:00Z",
    };
    vi.mocked(api.probeUrl)
      .mockResolvedValueOnce({
        plugin: "twitch",
        id: "1",
        author: "FirstAuthor",
        title: "First Stream Title",
        category: "Esports",
        available_qualities: ["1080p60", "720p60", "best"],
        probed_at: "2026-12-05T12:00:00Z",
      })
      .mockResolvedValueOnce(secondMetadata);

    vi.mocked(api.createStream).mockResolvedValue({
      ...existingFavorite,
      id: "fav-new",
      name: "FirstAuthor",
      url: "https://youtube.com/@second",
      quality: "best",
    });

    const { rerender } = render(
      <FavoriteModal opened={true} onClose={onClose} onSaved={onSaved} tvMode={false} />,
    );

    expect(screen.getByRole("dialog", { name: /add favorite/i })).toBeInTheDocument();

    const urlInput = screen.getByLabelText(/stream url/i);
    const nameInput = screen.getByLabelText(/^name$/i);
    const qualitySelect = screen.getByRole("combobox", { name: /^quality$/i });

    expect(qualitySelect).toHaveValue("best");
    expect(screen.queryByRole("combobox", { name: /pipeline/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/pipeline/i)).not.toBeInTheDocument();

    await user.type(urlInput, "https://twitch.tv/first");
    await user.click(screen.getByRole("button", { name: /probe/i }));

    expect(await screen.findByText("First Stream Title")).toBeInTheDocument();
    expect(nameInput).toHaveValue("FirstAuthor");

    await user.selectOptions(qualitySelect, "1080p60");
    expect(qualitySelect).toHaveValue("1080p60");

    // Editing URL clears stale probed metadata.
    await user.clear(urlInput);
    expect(screen.queryByText("First Stream Title")).not.toBeInTheDocument();

    // Re-probing a URL without 1080p60 resets unsupported quality via resolveSupportedQuality
    // and keeps the non-blank name intact.
    await user.type(urlInput, "https://youtube.com/@second");
    await user.click(screen.getByRole("button", { name: /probe/i }));
    expect(await screen.findByText("Second Stream Title")).toBeInTheDocument();
    expect(qualitySelect).toHaveValue("best");
    expect(nameInput).toHaveValue("FirstAuthor");

    await user.click(screen.getByRole("button", { name: /save favorite/i }));
    await waitFor(() =>
      expect(api.createStream).toHaveBeenCalledWith({
        name: "FirstAuthor",
        url: "https://youtube.com/@second",
        last_metadata: secondMetadata,
        quality: "best",
      }),
    );
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: "fav-new" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Edit mode + inline error alert
    vi.mocked(api.updateStream).mockRejectedValueOnce(new Error("Save failed"));
    rerender(
      <FavoriteModal
        opened={true}
        stream={existingFavorite}
        onClose={onClose}
        onSaved={onSaved}
        tvMode={false}
      />,
    );

    expect(screen.getByRole("dialog", { name: /edit favorite/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/stream url/i)).toHaveValue("https://twitch.tv/existing");
    expect(screen.getByLabelText(/^name$/i)).toHaveValue("Existing Channel");
    expect(screen.getByRole("combobox", { name: /^quality$/i })).toHaveValue("720p60");

    vi.mocked(api.probeUrl).mockResolvedValueOnce(metaB);
    await user.click(screen.getByRole("button", { name: /probe/i }));
    expect(await screen.findByText("Title B")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(vi.mocked(api.updateStream).mock.calls[0][1]).not.toHaveProperty("last_metadata");
    expect(api.updateStream).toHaveBeenCalledWith("fav-1", {
      name: "Existing Channel",
      url: "https://twitch.tv/existing",
      quality: "720p60",
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Save failed");

    // Closing restores focus to trigger
    rerender(
      <FavoriteModal
        opened={false}
        stream={existingFavorite}
        onClose={onClose}
        onSaved={onSaved}
        tvMode={false}
      />,
    );
    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it("keeps a name edit while accepting the latest channel number from another device", async () => {
    const user = userEvent.setup();
    const props = { opened: true, stream: existingFavorite, onClose: vi.fn() };
    const updated = { ...existingFavorite, channel_number: 101 };
    vi.mocked(api.updateStream).mockResolvedValue(updated);
    const { rerender } = render(<FavoriteModal {...props} favorites={[existingFavorite]} />);
    const name = screen.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "News");
    rerender(<FavoriteModal {...props} favorites={[updated]} />);
    expect(screen.getByLabelText("Channel number")).toHaveValue("101");
    expect(name).toHaveValue("News");
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    const [id, payload] = vi.mocked(api.updateStream).mock.calls[0];
    expect(id).toBe("fav-1");
    expect(payload.name).toBe("News");
    expect(payload).not.toHaveProperty("channel_number");
  });

  it("suggests the first gap at the limit and keeps an explicit draft when the lineup changes", async () => {
    const user = userEvent.setup();
    const props = { opened: true, onClose: vi.fn() };
    const last = { ...existingFavorite, channel_number: 9999 };
    const { rerender } = render(<FavoriteModal {...props} favorites={[last]} />);
    const input = screen.getByLabelText("Channel number");
    expect(input).toHaveAttribute("placeholder", "Auto (1)");
    await user.type(screen.getByLabelText("Stream URL"), existingFavorite.url);
    await user.type(input, "100");
    rerender(<FavoriteModal {...props} favorites={[last, { ...existingFavorite, id: "other" }]} />);
    expect(input).toHaveValue("100");
    expect(screen.getByRole("status")).toHaveTextContent("move 1 channel");
    vi.mocked(api.createStream).mockResolvedValue(existingFavorite);
    await user.click(screen.getByRole("button", { name: "Save Favorite" }));
    expect(vi.mocked(api.createStream).mock.calls[0][0].channel_number).toBe(100);
  });

  it("validates channel numbers, previews only the occupied run, and submits an integer", async () => {
    const favorites = [
      existingFavorite,
      ...[200, 201, 205, 9999].map((number) => ({
        ...existingFavorite,
        id: String(number),
        channel_number: number,
      })),
    ];
    vi.mocked(api.updateStream).mockResolvedValue(existingFavorite);
    render(
      <FavoriteModal opened stream={existingFavorite} favorites={favorites} onClose={vi.fn()} />,
    );
    const input = screen.getByLabelText("Channel number");
    const save = screen.getByRole("button", { name: "Save Changes" });
    expect(input).toHaveValue("100");
    for (const value of ["", "0", "01", "-1", "1.5", "3e2", "abc", "10000", "9999"]) {
      fireEvent.change(input, { target: { value } });
      expect(save).toBeDisabled();
      expect(input).toHaveAttribute("aria-invalid", "true");
    }
    fireEvent.change(input, { target: { value: "101" } });
    expect(save).toBeEnabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "200" } });
    expect(screen.getByRole("status")).toHaveTextContent("move 2 channels");
    await userEvent.click(save);
    expect(api.updateStream).toHaveBeenCalledWith(
      "fav-1",
      expect.objectContaining({ channel_number: 200 }),
    );
  });

  it("renders inline pill selectors in TV Mode and supports ArrowUp/ArrowDown row navigation", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    vi.mocked(api.updateStream).mockResolvedValue({
      ...existingFavorite,
      quality: "1080p60",
    });

    render(
      <FavoriteModal
        opened={true}
        stream={existingFavorite}
        onClose={onClose}
        onSaved={onSaved}
        tvMode={true}
      />,
    );

    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: /quality/i })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /pipeline/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/^pipeline$/i)).not.toBeInTheDocument();

    const urlInput = screen.getByLabelText(/stream url/i);
    const nameInput = screen.getByLabelText(/^name$/i);
    const pill1080 = screen.getByRole("button", { name: "1080p60" });
    const pill720 = screen.getByRole("button", { name: "720p60" });
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    const saveBtn = screen.getByRole("button", { name: "Save Changes" });

    expect(urlInput).toHaveFocus();

    // Row 0 (url) -> Row 1 (name)
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(nameInput).toHaveFocus();

    // Row 1 (name) -> Channel number -> Quality pills
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(screen.getByLabelText("Channel number")).toHaveFocus();
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(pill720).toHaveFocus();
    expect(pill720).toHaveClass("is-focused", "is-selected");

    // Move left in Quality pills and select 1080p60
    fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
    expect(pill1080).toHaveFocus();
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(pill1080).toHaveAttribute("aria-pressed", "true");

    // Quality -> actions
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(cancelBtn).toHaveFocus();

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(saveBtn).toHaveFocus();

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    await waitFor(() =>
      expect(api.updateStream).toHaveBeenCalledWith("fav-1", {
        name: "Existing Channel",
        url: "https://twitch.tv/existing",
        quality: "1080p60",
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not hijack text editing keys inside inputs while preserving Escape/461 close and row navigation", () => {
    const onClose = vi.fn();

    render(<FavoriteModal opened={true} onClose={onClose} tvMode={true} />);

    const urlInput = screen.getByLabelText(/stream url/i);
    const nameInput = screen.getByLabelText(/^name$/i);
    expect(urlInput).toHaveFocus();

    const editingKeys = [
      { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
      { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
      { key: " ", code: "Space", keyCode: 32 },
      { key: "h", code: "KeyH", keyCode: 72 },
      { key: "f", code: "KeyF", keyCode: 70 },
    ];

    for (const init of editingKeys) {
      const event = new KeyboardEvent("keydown", {
        ...init,
        bubbles: true,
        cancelable: true,
      });
      urlInput.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(urlInput).toHaveFocus();
      expect(onClose).not.toHaveBeenCalled();
    }

    // ArrowDown moves to Name input
    fireEvent.keyDown(urlInput, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(nameInput).toHaveFocus();

    for (const init of editingKeys) {
      const event = new KeyboardEvent("keydown", {
        ...init,
        bubbles: true,
        cancelable: true,
      });
      nameInput.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(nameInput).toHaveFocus();
      expect(onClose).not.toHaveBeenCalled();
    }

    // ArrowUp moves back to Stream URL input
    fireEvent.keyDown(nameInput, { key: "ArrowUp", code: "ArrowUp", keyCode: 38 });
    expect(urlInput).toHaveFocus();

    // Escape and webOS 461 still close even while focused in input
    fireEvent.keyDown(urlInput, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(urlInput, { key: "Unidentified", code: "", keyCode: 461 });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("scrolls focused fields into view during TV Mode D-pad row traversal", () => {
    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");

    render(
      <FavoriteModal opened={true} stream={existingFavorite} onClose={vi.fn()} tvMode={true} />,
    );

    const nameInput = screen.getByLabelText(/^name$/i);
    const pill720 = screen.getByRole("button", { name: "720p60" });
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    const saveBtn = screen.getByRole("button", { name: "Save Changes" });

    scrollSpy.mockClear();

    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(nameInput).toHaveFocus();
    expect(scrollSpy.mock.instances).toContain(nameInput);
    expect(scrollSpy).toHaveBeenCalledWith({
      behavior: "auto",
      block: "nearest",
      inline: "nearest",
    });

    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(screen.getByLabelText("Channel number")).toHaveFocus();
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(pill720).toHaveFocus();
    expect(scrollSpy.mock.instances).toContain(pill720);

    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(cancelBtn).toHaveFocus();
    expect(scrollSpy.mock.instances).toContain(cancelBtn);

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(saveBtn).toHaveFocus();
    expect(scrollSpy.mock.instances).toContain(saveBtn);
  });

  it("closes on browser/TV remote Back popstate without navigating away from the current URL", () => {
    const onClose = vi.fn();
    window.history.replaceState(null, "", "/");

    render(<FavoriteModal opened={true} onClose={onClose} tvMode={true} />);
    expect(window.history.state).toEqual(
      expect.objectContaining({ __cinemaModal: expect.any(String) }),
    );

    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/");
  });
});

const urlA = "https://twitch.tv/a";
const urlB = "https://twitch.tv/b";
const metaA: StreamMetadata = {
  ...existingFavorite.last_metadata!,
  id: "a",
  title: "Title A",
  author: "Author A",
  available_qualities: ["480p", "best"],
};
const metaB: StreamMetadata = {
  ...existingFavorite.last_metadata!,
  id: "b",
  title: "Title B",
  author: "Author B",
};

function pendingProbe() {
  let resolve!: (value: StreamMetadata) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<StreamMetadata>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  vi.mocked(api.probeUrl).mockReturnValueOnce(promise);
  return { resolve, reject };
}

function openAdd(tvMode = false) {
  const props = { tvMode, onClose: vi.fn() };
  const { rerender } = render(<FavoriteModal {...props} opened />);
  const changeUrl = (value: string) =>
    fireEvent.change(screen.getByLabelText(/stream url/i), { target: { value } });
  changeUrl(urlA);
  return {
    changeUrl,
    reopen() {
      rerender(<FavoriteModal {...props} opened={false} />);
      rerender(<FavoriteModal {...props} opened />);
      changeUrl(urlA);
    },
    probe: () => fireEvent.click(screen.getByRole("button", { name: /probe/i })),
    name: () => screen.getByLabelText(/^name$/i),
    save: () => fireEvent.click(screen.getByRole("button", { name: /save favorite/i })),
  };
}

describe("Add Favorite probe", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.createStream).mockResolvedValue(existingFavorite);
  });

  it.each([
    "early success",
    "early error",
    "late success",
    "late error",
    "return to A",
    "reopen",
    "B error",
  ])("ignores obsolete probes: %s", async (scenario) => {
    const old = pendingProbe();
    const current = pendingProbe();
    const form = openAdd();
    form.probe();
    form.changeUrl(urlB);
    if (scenario === "return to A") form.changeUrl(urlA);
    if (scenario === "reopen") form.reopen();
    const button = screen.getByRole("button", { name: /probe/i });
    expect(button).toBeEnabled();
    form.probe();
    const settleOld = () =>
      act(async () => {
        if (scenario === "early error" || scenario === "late error")
          old.reject(new Error("A failed"));
        else old.resolve(metaA);
      });
    if (scenario.startsWith("early")) {
      await settleOld();
      expect(button).toBeDisabled();
      expect(form.name()).toHaveValue("");
      expect(screen.queryByRole("alert")).toBeNull();
    }
    await act(async () => {
      if (scenario === "B error") current.reject(new Error("B failed"));
      else current.resolve(metaB);
    });
    if (!scenario.startsWith("early")) await settleOld();
    expect(screen.queryByText("Title A")).toBeNull();
    expect(screen.queryByRole("option", { name: "480p" })).toBeNull();
    if (scenario === "B error") {
      expect(screen.getByRole("alert")).toHaveTextContent("B failed");
      expect(form.name()).toHaveValue("");
    } else {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("Title B")).toBeVisible();
      expect(form.name()).toHaveValue("Author B");
    }
  });

  it("keeps manual name and current preview", async () => {
    const first = pendingProbe();
    const form = openAdd();
    form.probe();
    fireEvent.change(form.name(), { target: { value: "Mine" } });
    await act(async () => first.resolve(metaA));
    expect(form.name()).toHaveValue("Mine");
    form.changeUrl(" " + urlA + " ");
    vi.mocked(api.probeUrl).mockRejectedValueOnce(new Error("Retry failed"));
    form.probe();
    expect(await screen.findByRole("alert")).toHaveTextContent("Retry failed");
    expect(screen.getByText("Title A")).toBeVisible();
  });

  it.each([null, "Title"])("uses available fields with title %s", async (title) => {
    const first = pendingProbe();
    const form = openAdd();
    form.probe();
    await act(async () =>
      first.resolve({
        ...metaA,
        title,
        author: title ? "  " : null,
        category: null,
        available_qualities: [],
      }),
    );
    expect(form.name()).toHaveValue(title ?? "");
    expect(
      screen.getByText("twitch").parentElement?.querySelectorAll(".cinema-badge"),
    ).toHaveLength(1);
    const select = screen.getByRole<HTMLSelectElement>("combobox");
    expect(Array.from(select.options, (o) => o.value)).toEqual(["best", "worst"]);
  });
  it.each([
    { tv: false, retry: "none" },
    { tv: true, retry: "none" },
    { tv: false, retry: "failed" },
    { tv: true, retry: "pending" },
    { tv: false, retry: "success" },
  ])(
    "submits only the matching successful preview (tv=$tv, retry=$retry)",
    async ({ tv, retry }) => {
      const old = pendingProbe();
      const current = pendingProbe();
      const form = openAdd(tv);
      form.probe();
      form.changeUrl(urlB);
      form.probe();
      await act(async () => current.resolve(metaB));
      await act(async () => old.resolve(metaA));
      form.changeUrl(" " + urlB + " ");
      fireEvent.change(form.name(), { target: { value: "Mine" } });
      fireEvent.change(screen.getByLabelText("Channel number"), { target: { value: "42" } });
      const newer = { ...metaB, title: "New title", probed_at: "2026-12-19T12:34:56Z" };
      const next = pendingProbe();
      if (retry !== "none") form.probe();
      if (retry === "failed") await act(async () => next.reject(new Error("failed")));
      if (retry === "success") await act(async () => next.resolve(newer));
      await act(async () => {
        form.save();
      });
      if (retry === "pending") await act(async () => next.resolve(newer));
      expect(api.createStream).toHaveBeenCalledTimes(1);
      expect(api.createStream).toHaveBeenCalledWith({
        url: urlB,
        name: "Mine",
        quality: "best",
        channel_number: 42,
        last_metadata: retry === "success" ? newer : metaB,
      });
      expect(api.updateStream).not.toHaveBeenCalled();
    },
  );

  it.each([
    "skipped",
    "failed",
    "pending",
    "delayed",
    "round trip",
    "path",
    "query",
    "fragment",
    "reopened",
  ])("saves without a current preview: %s", async (scenario) => {
    const first = pendingProbe();
    const form = openAdd();
    if (scenario !== "skipped") form.probe();
    if (scenario === "failed") await act(async () => first.reject(new Error("offline")));
    if (["round trip", "path", "query", "fragment", "reopened"].includes(scenario))
      await act(async () => first.resolve(metaA));
    if (scenario === "round trip") form.changeUrl(urlB);
    if (scenario === "reopened") form.reopen();
    const urls: Record<string, string> = {
      delayed: urlB,
      path: urlB,
      query: urlA + "?x=1",
      fragment: urlA + "#clip",
    };
    const currentUrl = urls[scenario] ?? urlA;
    form.changeUrl(currentUrl);
    fireEvent.change(form.name(), { target: { value: "Mine" } });
    await act(async () => {
      form.save();
    });
    if (scenario === "pending" || scenario === "delayed")
      await act(async () => first.resolve(metaA));
    expect(api.probeUrl).toHaveBeenCalledTimes(scenario === "skipped" ? 0 : 1);
    expect(api.createStream).toHaveBeenCalledWith({
      url: currentUrl,
      name: "Mine",
      quality: "best",
    });
    expect(api.createStream).toHaveBeenCalledTimes(1);
    expect(api.updateStream).not.toHaveBeenCalled();
  });
});
