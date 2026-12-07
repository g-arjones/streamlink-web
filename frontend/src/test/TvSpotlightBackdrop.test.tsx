import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GLOW_TINT,
  GLOW_CANVAS_HEIGHT,
  GLOW_CANVAS_WIDTH,
  TvSpotlightBackdrop,
} from "../components/TvSpotlightBackdrop";
import type { PlatformTheme } from "../theme/platformTheme";

const kickTheme: PlatformTheme = {
  key: "kick",
  label: "KICK",
  accent: "#53fc18",
  accentContrast: "#05070c",
  glowTint: "rgba(83, 252, 24, 0.22)",
  cardTint: "rgba(83, 252, 24, 0.08)",
  watermark: "K",
};

const twitchTheme: PlatformTheme = {
  key: "twitch",
  label: "TWITCH",
  accent: "#9146ff",
  accentContrast: "#ffffff",
  glowTint: "rgba(145, 70, 255, 0.26)",
  cardTint: "rgba(145, 70, 255, 0.1)",
  watermark: "T",
};

const youtubeTheme: PlatformTheme = {
  key: "youtube",
  label: "YOUTUBE",
  accent: "#ff3b30",
  accentContrast: "#ffffff",
  glowTint: "rgba(255, 59, 48, 0.24)",
  cardTint: "rgba(255, 59, 48, 0.09)",
  watermark: "▶",
};

function mockCanvas2dContext() {
  const addColorStop = vi.fn();
  const gradient = { addColorStop } as unknown as CanvasGradient;
  const ctx = {
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    createRadialGradient: vi.fn(() => gradient),
    fillRect: vi.fn(),
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D;

  const getContextSpy = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation((contextId: string) => (contextId === "2d" ? ctx : null));

  return { ctx, addColorStop, getContextSpy };
}

describe("TvSpotlightBackdrop", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pre-renders one 192x108 canvas per unique glow tint once and toggles only .is-active across switches", () => {
    const { ctx, addColorStop, getContextSpy } = mockCanvas2dContext();

    const { container, rerender } = render(
      <TvSpotlightBackdrop
        themes={[kickTheme, twitchTheme, twitchTheme, youtubeTheme]}
        activeTheme={kickTheme}
      />,
    );

    // 3 unique stream glow tints + 1 default cyan empty/Add Favorite glow tint
    const canvases = Array.from(
      container.querySelectorAll<HTMLCanvasElement>(".tv-home__glow-layer"),
    );
    expect(canvases).toHaveLength(4);
    for (const canvas of canvases) {
      expect(canvas.width).toBe(GLOW_CANVAS_WIDTH);
      expect(canvas.height).toBe(GLOW_CANVAS_HEIGHT);
    }
    expect(getContextSpy).toHaveBeenCalledTimes(4);
    expect(ctx.fillRect).toHaveBeenCalledTimes(4);
    expect(addColorStop).toHaveBeenCalledWith(0, kickTheme.glowTint);
    expect(addColorStop).toHaveBeenCalledWith(0.72, "rgba(5, 7, 12, 0)");

    const activeGlow = container.querySelector<HTMLElement>(".tv-home__glow-layer.is-active");
    expect(activeGlow?.dataset.glowTint).toBe(kickTheme.glowTint);

    // Switching active platform toggles opacity classes without re-drawing any canvas
    rerender(
      <TvSpotlightBackdrop
        themes={[kickTheme, twitchTheme, twitchTheme, youtubeTheme]}
        activeTheme={twitchTheme}
      />,
    );

    expect(ctx.fillRect).toHaveBeenCalledTimes(4);
    expect(
      container.querySelector<HTMLElement>(".tv-home__glow-layer.is-active")?.dataset.glowTint,
    ).toBe(twitchTheme.glowTint);

    // Clearing activeTheme (e.g. + Add Favorite focused) activates default glow and hides all watermarks
    rerender(
      <TvSpotlightBackdrop
        themes={[kickTheme, twitchTheme, twitchTheme, youtubeTheme]}
        activeTheme={null}
      />,
    );

    expect(ctx.fillRect).toHaveBeenCalledTimes(4);
    expect(
      container.querySelector<HTMLElement>(".tv-home__glow-layer.is-active")?.dataset.glowTint,
    ).toBe(DEFAULT_GLOW_TINT);
    expect(container.querySelector(".tv-home__watermark.is-active")).toBeNull();
  });

  it("pre-mounts deduplicated watermark layers and renders YouTube play triangle as inline SVG", () => {
    const { container, rerender } = render(
      <TvSpotlightBackdrop
        themes={[kickTheme, youtubeTheme, twitchTheme, twitchTheme]}
        activeTheme={youtubeTheme}
      />,
    );

    const watermarks = Array.from(container.querySelectorAll<HTMLElement>(".tv-home__watermark"));
    expect(watermarks).toHaveLength(3);

    const activeYouTube = container.querySelector<HTMLElement>(".tv-home__watermark.is-active")!;
    expect(activeYouTube).not.toBeNull();
    expect(activeYouTube.textContent).toBe("");
    expect(activeYouTube.querySelector("svg.tv-home__watermark-icon")).not.toBeNull();

    rerender(
      <TvSpotlightBackdrop
        themes={[kickTheme, youtubeTheme, twitchTheme, twitchTheme]}
        activeTheme={kickTheme}
      />,
    );

    const activeKick = container.querySelector<HTMLElement>(".tv-home__watermark.is-active")!;
    expect(activeKick.textContent).toBe("K");
    expect(activeKick.querySelector("svg")).toBeNull();
  });
});
