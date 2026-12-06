import type { StreamView } from "../api/types";

export interface PlatformTheme {
  key: string;
  label: string;
  accent: string;
  accentContrast: string;
  glowTint: string;
  cardTint: string;
  watermark: string;
}

const KNOWN_PLATFORMS: Record<string, PlatformTheme> = {
  kick: {
    key: "kick",
    label: "KICK",
    accent: "#53fc18",
    accentContrast: "#05070c",
    glowTint: "rgba(83, 252, 24, 0.22)",
    cardTint: "rgba(83, 252, 24, 0.08)",
    watermark: "K",
  },
  twitch: {
    key: "twitch",
    label: "TWITCH",
    accent: "#9146ff",
    accentContrast: "#ffffff",
    glowTint: "rgba(145, 70, 255, 0.26)",
    cardTint: "rgba(145, 70, 255, 0.1)",
    watermark: "T",
  },
  youtube: {
    key: "youtube",
    label: "YOUTUBE",
    accent: "#ff3b30",
    accentContrast: "#ffffff",
    glowTint: "rgba(255, 59, 48, 0.24)",
    cardTint: "rgba(255, 59, 48, 0.09)",
    watermark: "▶",
  },
  worldsurfleague: {
    key: "worldsurfleague",
    label: "WSL",
    accent: "#0ea5e9",
    accentContrast: "#05070c",
    glowTint: "rgba(14, 165, 233, 0.25)",
    cardTint: "rgba(14, 165, 233, 0.09)",
    watermark: "W",
  },
};

interface FallbackSwatch {
  accent: string;
  accentContrast: string;
  glowTint: string;
  cardTint: string;
}

const FALLBACK_PALETTE: readonly FallbackSwatch[] = [
  {
    accent: "#f59e0b",
    accentContrast: "#05070c",
    glowTint: "rgba(245, 158, 11, 0.22)",
    cardTint: "rgba(245, 158, 11, 0.08)",
  },
  {
    accent: "#10b981",
    accentContrast: "#05070c",
    glowTint: "rgba(16, 185, 129, 0.22)",
    cardTint: "rgba(16, 185, 129, 0.08)",
  },
  {
    accent: "#f43f5e",
    accentContrast: "#ffffff",
    glowTint: "rgba(244, 63, 94, 0.22)",
    cardTint: "rgba(244, 63, 94, 0.08)",
  },
  {
    accent: "#6366f1",
    accentContrast: "#ffffff",
    glowTint: "rgba(99, 102, 241, 0.22)",
    cardTint: "rgba(99, 102, 241, 0.08)",
  },
  {
    accent: "#14b8a6",
    accentContrast: "#05070c",
    glowTint: "rgba(20, 184, 166, 0.22)",
    cardTint: "rgba(20, 184, 166, 0.08)",
  },
  {
    accent: "#fb923c",
    accentContrast: "#05070c",
    glowTint: "rgba(251, 146, 60, 0.22)",
    cardTint: "rgba(251, 146, 60, 0.08)",
  },
];

function extractHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function matchHost(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function inferPluginFromHost(host: string): string | null {
  if (!host) {
    return null;
  }
  if (matchHost(host, "kick.com")) {
    return "kick";
  }
  if (matchHost(host, "twitch.tv")) {
    return "twitch";
  }
  if (matchHost(host, "youtube.com") || matchHost(host, "youtu.be")) {
    return "youtube";
  }
  if (matchHost(host, "worldsurfleague.com")) {
    return "worldsurfleague";
  }
  return null;
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function pickWatermark(source: string): string {
  const match = source.toUpperCase().match(/[A-Z0-9]/);
  return match ? match[0] : "S";
}

/**
 * Resolves a consistent Cinema Spotlight visual identity from Streamlink
 * plugin metadata, falling back to URL hostname inference and a deterministic
 * 6-color palette for unknown plugins.
 */
export function resolvePlatformTheme(
  stream: Pick<StreamView, "name" | "url" | "last_metadata">,
): PlatformTheme {
  const rawPlugin = stream.last_metadata?.plugin?.trim() ?? "";
  const pluginKey = rawPlugin.toLowerCase();
  if (pluginKey && pluginKey in KNOWN_PLATFORMS) {
    return KNOWN_PLATFORMS[pluginKey];
  }

  const host = extractHost(stream.url);
  if (!pluginKey) {
    const inferredKey = inferPluginFromHost(host);
    if (inferredKey && inferredKey in KNOWN_PLATFORMS) {
      return KNOWN_PLATFORMS[inferredKey];
    }
  }

  const identifier = pluginKey || host || stream.name.trim().toLowerCase() || "stream";
  const swatch = FALLBACK_PALETTE[hashString(identifier) % FALLBACK_PALETTE.length];
  const label = (rawPlugin || host || stream.name.trim() || "STREAM").toUpperCase();
  const watermark = pickWatermark(rawPlugin || stream.name || host || "S");

  return {
    key: identifier,
    label,
    accent: swatch.accent,
    accentContrast: swatch.accentContrast,
    glowTint: swatch.glowTint,
    cardTint: swatch.cardTint,
    watermark,
  };
}
