import { useCallback, useState } from "react";

export const TV_MODE_STORAGE_KEY = "streamlink-web:ui-mode";

const TV_UA_TOKENS = [
  "web0s",
  "webos",
  "netcast",
  "tizen",
  "smart-tv",
  "smarttv",
  "android tv",
  "googletv",
  "crkey",
  "aft",
  "bravia",
  "hbbtv",
  "viera",
  "appletv",
  "roku",
  "playstation",
  "xbox",
] as const;

export function detectTvUserAgent(userAgent: string): boolean {
  const normalized = userAgent.toLowerCase();
  return TV_UA_TOKENS.some((token) => normalized.includes(token));
}

function readStoredMode(): boolean | null {
  try {
    const stored = window.localStorage.getItem(TV_MODE_STORAGE_KEY);
    if (stored === "tv") {
      return true;
    }
    if (stored === "standard") {
      return false;
    }
  } catch {
    // Ignore storage access errors in restricted browser contexts.
  }
  return null;
}

function writeStoredMode(isTv: boolean): void {
  try {
    window.localStorage.setItem(TV_MODE_STORAGE_KEY, isTv ? "tv" : "standard");
  } catch {
    // Ignore storage quota or security errors.
  }
}

function resolveInitialTvMode(): boolean {
  const stored = readStoredMode();
  if (stored !== null) {
    return stored;
  }
  const userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return detectTvUserAgent(userAgent);
}

/**
 * Manages the active UI mode ("tv" vs "standard") using Smart TV User-Agent
 * detection by default and persisting manual overrides to localStorage.
 */
export function useTvMode(): {
  tvMode: boolean;
  setTvMode: (next: boolean) => void;
  toggleTvMode: () => void;
} {
  const [tvMode, setTvModeState] = useState<boolean>(resolveInitialTvMode);

  const setTvMode = useCallback((next: boolean) => {
    setTvModeState(next);
    writeStoredMode(next);
  }, []);

  const toggleTvMode = useCallback(() => {
    setTvModeState((prev) => {
      const next = !prev;
      writeStoredMode(next);
      return next;
    });
  }, []);

  return { tvMode, setTvMode, toggleTvMode };
}
