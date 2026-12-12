import "./styles/base.css";
import "./styles/primitives.css";
import { AlertCircle, ArrowLeft, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { getHealth } from "./api/client";
import { useStreamsSocket } from "./api/useStreamsSocket";
import { StandardDashboard } from "./components/StandardDashboard";
import { ToastContainer, type ToastItem } from "./components/Toast";
import { TvHome } from "./components/TvHome";
import { VideoPlayer } from "./components/VideoPlayer";
import { enterAppFullscreen } from "./mode/useFullscreen";
import { useTvMode } from "./mode/useTvMode";
import { normalizeRemoteKey } from "./navigation/remoteKeys";

const TOAST_AUTO_DISMISS_MS = 4000;

function parseWatchStreamId(pathname: string): string | null {
  const match = /^\/watch\/([^/]+)\/?$/.exec(pathname);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function parseWatchQuality(search: string): string | null {
  const quality = new URLSearchParams(search).get("quality")?.trim();
  return quality ? quality : null;
}

export function App() {
  const { streams, connected, initialized, upsertStream } = useStreamsSocket();
  const { tvMode, toggleTvMode } = useTvMode();
  const [lanUrls, setLanUrls] = useState<string[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [watchStreamId, setWatchStreamId] = useState<string | null>(() =>
    parseWatchStreamId(window.location.pathname),
  );
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const [watchQuality, setWatchQuality] = useState<string | null>(() =>
    parseWatchQuality(window.location.search),
  );

  const fallbackBackButtonRef = useRef<HTMLButtonElement | null>(null);
  const toastCounterRef = useRef(0);
  const toastTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    let cancelled = false;
    void getHealth()
      .then((health) => {
        if (!cancelled) {
          setLanUrls(health.lan_urls);
        }
      })
      .catch(() => {
        // LAN URLs are informational; ignore transient health check failures.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      setWatchStreamId(parseWatchStreamId(window.location.pathname));
      setWatchQuality(parseWatchQuality(window.location.search));
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback((message: string, tone: ToastItem["tone"] = "info") => {
    toastCounterRef.current += 1;
    const id = `toast-${toastCounterRef.current}`;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, TOAST_AUTO_DISMISS_MS);
    toastTimersRef.current.set(id, timer);
  }, []);

  const handleWatch = useCallback((streamId: string) => {
    const targetPath = `/watch/${encodeURIComponent(streamId)}`;
    if (window.location.pathname !== targetPath || window.location.search !== "") {
      window.history.pushState(null, "", targetPath);
    }
    setWatchStreamId(streamId);
    setWatchQuality(null);
  }, []);

  const handleTvWatch = useCallback(
    (streamId: string) => {
      void enterAppFullscreen();
      handleWatch(streamId);
    },
    [handleWatch],
  );

  const handleSwitchStream = useCallback((nextId: string) => {
    const targetPath = `/watch/${encodeURIComponent(nextId)}`;
    if (window.location.pathname !== targetPath || window.location.search !== "") {
      window.history.replaceState(null, "", targetPath);
    }
    setWatchStreamId(nextId);
    setWatchQuality(null);
  }, []);

  const handleBack = useCallback(() => {
    if (window.location.pathname !== "/" || window.location.search !== "") {
      window.history.pushState(null, "", "/");
    }
    setWatchStreamId(null);
    setWatchQuality(null);
  }, []);

  const watchedStream =
    watchStreamId !== null ? (streams.find((stream) => stream.id === watchStreamId) ?? null) : null;
  useEffect(() => {
    if (watchStreamId !== null) {
      setRecentIds((ids) =>
        [watchStreamId, ...ids.filter((id) => id !== watchStreamId)].slice(0, 2),
      );
    }
  }, [watchStreamId]);
  const previousId = recentIds.find((id) => id !== watchStreamId);
  const isFallbackView = watchStreamId !== null && watchedStream === null;

  useEffect(() => {
    if (!isFallbackView) {
      return;
    }

    const backButton = fallbackBackButtonRef.current;
    if (backButton && document.activeElement !== backButton) {
      try {
        backButton.focus({ preventScroll: true });
      } catch {
        backButton.focus();
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) {
        return;
      }
      const action = normalizeRemoteKey(event);
      if (action === "back" || action === "stop") {
        event.preventDefault();
        handleBack();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isFallbackView, initialized, handleBack]);

  return (
    <div className="app-shell" data-ui-mode={tvMode ? "tv" : "standard"}>
      {watchStreamId !== null ? (
        watchedStream ? (
          <VideoPlayer
            key={watchedStream.id}
            stream={watchedStream}
            streams={streams}
            initialQuality={watchQuality}
            tvMode={tvMode}
            onBack={handleBack}
            previousId={previousId}
            onSwitchStream={handleSwitchStream}
          />
        ) : (
          <main className="cinema-status-page">
            <section className="cinema-status-card" aria-live="polite">
              {!initialized ? (
                <>
                  <span className="cinema-status-card__icon" aria-hidden="true">
                    <Loader2 size={24} className="cinema-status-card__spinner" />
                  </span>
                  <h1 className="cinema-status-card__title">Loading stream...</h1>
                  <p className="cinema-status-card__text">
                    {connected ? "Waiting for stream state..." : "Connecting to server state..."}
                  </p>
                </>
              ) : (
                <>
                  <span className="cinema-status-card__icon is-error" aria-hidden="true">
                    <AlertCircle size={24} />
                  </span>
                  <h1 className="cinema-status-card__title">Stream not found</h1>
                  <p className="cinema-status-card__text">
                    This stream may have been removed or deleted.
                  </p>
                </>
              )}
              <button
                ref={fallbackBackButtonRef}
                type="button"
                className="cinema-btn cinema-btn--secondary cinema-focusable is-focused cinema-status-card__action"
                onClick={handleBack}
              >
                <ArrowLeft size={18} aria-hidden="true" />
                <span>Back to Home</span>
              </button>
            </section>
          </main>
        )
      ) : tvMode ? (
        <TvHome
          streams={streams}
          connected={connected}
          lanUrls={lanUrls}
          tvMode={tvMode}
          onToggleTvMode={toggleTvMode}
          previousId={previousId}
          onWatch={handleTvWatch}
          onNotify={notify}
        />
      ) : (
        <StandardDashboard
          streams={streams}
          connected={connected}
          lanUrls={lanUrls}
          tvMode={tvMode}
          onToggleTvMode={toggleTvMode}
          onWatch={handleWatch}
          onStreamReady={upsertStream}
        />
      )}

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
