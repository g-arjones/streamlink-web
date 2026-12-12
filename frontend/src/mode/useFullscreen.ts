import { useCallback, useEffect, useState } from "react";

export interface UseFullscreenResult {
  isFullscreen: boolean;
  fullscreenEnabled: boolean;
  toggleFullscreen: () => Promise<void>;
}

function readIsFullscreen(): boolean {
  return typeof document !== "undefined" && Boolean(document.fullscreenElement);
}

/**
 * Manages app-level fullscreen on `document.documentElement` so fullscreen
 * persists across SPA route transitions and component remounts.
 */
export function useFullscreen(): UseFullscreenResult {
  const [isFullscreen, setIsFullscreen] = useState<boolean>(readIsFullscreen);
  const fullscreenEnabled = typeof document !== "undefined" && Boolean(document.fullscreenEnabled);

  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const handleFullscreenChange = () => {
      setIsFullscreen(readIsFullscreen());
    };
    handleFullscreenChange();
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (typeof document === "undefined") {
      return;
    }
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen?.();
      } else {
        await document.documentElement?.requestFullscreen?.();
      }
    } catch {
      // Fullscreen may be unavailable or blocked without user gesture.
    }
  }, []);

  return { isFullscreen, fullscreenEnabled, toggleFullscreen };
}
