import { describe, expect, it } from "vitest";
import { resolvePlatformTheme } from "../theme/platformTheme";

describe("resolvePlatformTheme", () => {
  it("maps known Streamlink plugins to exact brand colors and watermarks", () => {
    expect(
      resolvePlatformTheme({
        name: "Gaules",
        url: "https://example.com",
        last_metadata: {
          plugin: "kick",
          id: null,
          author: null,
          title: null,
          category: null,
          available_qualities: [],
          probed_at: "",
        },
      }),
    ).toMatchObject({
      key: "kick",
      label: "KICK",
      accent: "#53fc18",
      glowTint: "rgba(83, 252, 24, 0.22)",
      watermark: "K",
    });

    expect(
      resolvePlatformTheme({
        name: "Gaules",
        url: "https://example.com",
        last_metadata: {
          plugin: "Twitch",
          id: null,
          author: null,
          title: null,
          category: null,
          available_qualities: [],
          probed_at: "",
        },
      }),
    ).toMatchObject({
      key: "twitch",
      label: "TWITCH",
      accent: "#9146ff",
      glowTint: "rgba(145, 70, 255, 0.26)",
      watermark: "T",
    });

    expect(
      resolvePlatformTheme({
        name: "Gaules",
        url: "https://example.com",
        last_metadata: {
          plugin: "youtube",
          id: null,
          author: null,
          title: null,
          category: null,
          available_qualities: [],
          probed_at: "",
        },
      }),
    ).toMatchObject({
      key: "youtube",
      label: "YOUTUBE",
      accent: "#ff3b30",
      glowTint: "rgba(255, 59, 48, 0.24)",
      watermark: "▶",
    });

    expect(
      resolvePlatformTheme({
        name: "WSL",
        url: "https://example.com",
        last_metadata: {
          plugin: "worldsurfleague",
          id: null,
          author: null,
          title: null,
          category: null,
          available_qualities: [],
          probed_at: "",
        },
      }),
    ).toMatchObject({
      key: "worldsurfleague",
      label: "WSL",
      accent: "#0ea5e9",
      glowTint: "rgba(14, 165, 233, 0.25)",
      watermark: "W",
    });
  });

  it("infers platform from URL hostname when last_metadata is null", () => {
    expect(
      resolvePlatformTheme({
        name: "Test",
        url: "https://www.kick.com/gaules",
        last_metadata: null,
      }),
    ).toMatchObject({ key: "kick", accent: "#53fc18" });
    expect(
      resolvePlatformTheme({
        name: "Test",
        url: "https://www.twitch.tv/gaules",
        last_metadata: null,
      }),
    ).toMatchObject({ key: "twitch", accent: "#9146ff" });
    expect(
      resolvePlatformTheme({ name: "Test", url: "https://youtu.be/abc123", last_metadata: null }),
    ).toMatchObject({ key: "youtube", accent: "#ff3b30" });
    expect(
      resolvePlatformTheme({
        name: "Test",
        url: "https://www.worldsurfleague.com/",
        last_metadata: null,
      }),
    ).toMatchObject({ key: "worldsurfleague", accent: "#0ea5e9" });
  });

  it("hashes unknown plugins deterministically into the 6-color fallback palette", () => {
    const allowed = ["#f59e0b", "#10b981", "#f43f5e", "#6366f1", "#14b8a6", "#fb923c"];
    const first = resolvePlatformTheme({
      name: "Custom Live",
      url: "https://vimeo.com/live/1",
      last_metadata: null,
    });
    const second = resolvePlatformTheme({
      name: "Custom Live",
      url: "https://vimeo.com/live/1",
      last_metadata: null,
    });
    expect(first).toEqual(second);
    expect(allowed).toContain(first.accent);
    expect(first.watermark).toMatch(/^[A-Z0-9]$/);
    expect(first.accentContrast).toBeTruthy();
    expect(first.cardTint).toContain("rgba(");
    expect(first.glowTint).toContain("rgba(");
  });
});
