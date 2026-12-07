import { memo, useEffect, useMemo, useRef, type JSX } from "react";
import type { PlatformTheme } from "../theme/platformTheme";

export const GLOW_CANVAS_WIDTH = 192;
export const GLOW_CANVAS_HEIGHT = 108;
export const DEFAULT_GLOW_TINT = "rgba(56, 189, 248, 0.2)";

interface WatermarkSpec {
  key: string;
  accent: string;
  watermark: string;
}

function watermarkKey(accent: string, watermark: string): string {
  return `${accent}\0${watermark}`;
}

function paintGlowCanvas(canvas: HTMLCanvasElement, glowTint: string): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.style.backgroundImage = `radial-gradient(ellipse 72% 60% at 76% 34%, ${glowTint}, rgba(5, 7, 12, 0) 72%)`;
    return;
  }

  ctx.clearRect(0, 0, GLOW_CANVAS_WIDTH, GLOW_CANVAS_HEIGHT);
  ctx.save();
  ctx.translate(GLOW_CANVAS_WIDTH * 0.76, GLOW_CANVAS_HEIGHT * 0.34);
  ctx.scale(GLOW_CANVAS_WIDTH * 0.72, GLOW_CANVAS_HEIGHT * 0.6);
  const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  gradient.addColorStop(0, glowTint);
  gradient.addColorStop(0.72, "rgba(5, 7, 12, 0)");
  gradient.addColorStop(1, "rgba(5, 7, 12, 0)");
  ctx.fillStyle = gradient;
  ctx.fillRect(-2, -2, 4, 4);
  ctx.restore();
}

interface GlowLayerProps {
  glowTint: string;
  active: boolean;
}

const GlowLayer = memo(function GlowLayer({ glowTint, active }: GlowLayerProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas) {
      paintGlowCanvas(canvas, glowTint);
    }
  }, [glowTint]);

  return (
    <canvas
      ref={canvasRef}
      width={GLOW_CANVAS_WIDTH}
      height={GLOW_CANVAS_HEIGHT}
      data-glow-tint={glowTint}
      className={`tv-home__glow-layer${active ? " is-active" : ""}`}
      aria-hidden="true"
    />
  );
});

interface WatermarkLayerProps {
  accent: string;
  watermark: string;
  active: boolean;
}

const WatermarkLayer = memo(function WatermarkLayer({
  accent,
  watermark,
  active,
}: WatermarkLayerProps): JSX.Element {
  const style = useMemo(() => ({ color: accent }), [accent]);

  return (
    <span className={`tv-home__watermark${active ? " is-active" : ""}`} style={style}>
      {watermark === "▶" ? (
        <svg
          className="tv-home__watermark-icon"
          viewBox="0 0 100 100"
          aria-hidden="true"
          focusable="false"
        >
          <polygon points="14,6 92,50 14,94" fill="currentColor" />
        </svg>
      ) : (
        watermark
      )}
    </span>
  );
});

export interface TvSpotlightBackdropProps {
  themes: readonly PlatformTheme[];
  activeTheme: PlatformTheme | null;
}

/**
 * Pre-renders one lightweight 192x108 radial-glow canvas and one watermark layer per unique
 * platform present on TV Home, then switches platforms via pure compositor opacity toggles.
 */
export const TvSpotlightBackdrop = memo(function TvSpotlightBackdrop({
  themes,
  activeTheme,
}: TvSpotlightBackdropProps): JSX.Element {
  const activeGlowTint = activeTheme?.glowTint ?? DEFAULT_GLOW_TINT;
  const activeWatermarkKey = activeTheme
    ? watermarkKey(activeTheme.accent, activeTheme.watermark)
    : null;

  const glowTints = useMemo(() => {
    const unique: string[] = [];
    const seen = new Set<string>();
    const add = (tint: string) => {
      if (!seen.has(tint)) {
        seen.add(tint);
        unique.push(tint);
      }
    };
    for (const theme of themes) {
      add(theme.glowTint);
    }
    if (activeTheme) {
      add(activeTheme.glowTint);
    }
    add(DEFAULT_GLOW_TINT);
    return unique;
  }, [themes, activeTheme]);

  const watermarks = useMemo(() => {
    const unique: WatermarkSpec[] = [];
    const seen = new Set<string>();
    const add = (theme: PlatformTheme) => {
      const key = watermarkKey(theme.accent, theme.watermark);
      if (!seen.has(key)) {
        seen.add(key);
        unique.push({ key, accent: theme.accent, watermark: theme.watermark });
      }
    };
    for (const theme of themes) {
      add(theme);
    }
    if (activeTheme) {
      add(activeTheme);
    }
    return unique;
  }, [themes, activeTheme]);

  return (
    <div className="tv-home__glow" aria-hidden="true">
      {glowTints.map((tint) => (
        <GlowLayer key={tint} glowTint={tint} active={tint === activeGlowTint} />
      ))}
      {watermarks.map((item) => (
        <WatermarkLayer
          key={item.key}
          accent={item.accent}
          watermark={item.watermark}
          active={item.key === activeWatermarkKey}
        />
      ))}
    </div>
  );
});
