import "../styles/primitives.css";
import "../styles/standard-dashboard.css";
import { AlertCircle, Play, Search, X, Zap } from "lucide-react";
import { useState, type FormEvent } from "react";
import { probeUrl, quickPlay } from "../api/client";
import type { StreamMetadata, StreamView } from "../api/types";
import { buildQualityOptions, getErrorMessage, resolveSupportedQuality } from "./streamHelpers";

export interface QuickPlayBarProps {
  onWatch: (streamId: string) => void;
  onStreamReady?: (stream: StreamView) => void;
}

export function QuickPlayBar({ onWatch, onStreamReady }: QuickPlayBarProps) {
  const [url, setUrl] = useState("");
  const [quality, setQuality] = useState("best");
  const [probedMetadata, setProbedMetadata] = useState<StreamMetadata | null>(null);
  const [probing, setProbing] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const qualityOptions = buildQualityOptions(probedMetadata?.available_qualities, quality);

  async function handleProbe() {
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Enter a stream URL to inspect");
      return;
    }

    setError(null);
    setProbing(true);
    try {
      const metadata = await probeUrl({ url: trimmed });
      setProbedMetadata(metadata);
      setQuality((current) => resolveSupportedQuality(current, metadata.available_qualities));
    } catch (err) {
      setError(getErrorMessage(err, "Failed to probe stream URL"));
    } finally {
      setProbing(false);
    }
  }

  async function handleQuickPlay() {
    if (probing || launching) {
      return;
    }
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Enter a stream URL to quick play");
      return;
    }

    setError(null);
    setLaunching(true);
    try {
      const probedName = probedMetadata?.author?.trim() || probedMetadata?.title?.trim();
      const stream = await quickPlay({
        url: trimmed,
        quality,
        ...(probedName ? { name: probedName } : {}),
      });
      setUrl("");
      setProbedMetadata(null);
      onStreamReady?.(stream);
      onWatch(stream.id);
    } catch (err) {
      setError(getErrorMessage(err, "Failed to start quick play"));
    } finally {
      setLaunching(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void handleQuickPlay();
  }

  return (
    <div className="std-qp-bar">
      <div className="std-qp-bar__header">
        <span className="std-qp-bar__title">
          <Zap size={18} aria-hidden="true" />
          <span>Quick Play</span>
        </span>

        {probedMetadata && (
          <div className="std-qp-bar__preview">
            <span className="cinema-badge cinema-badge--accent">{probedMetadata.plugin}</span>
            {probedMetadata.author && <span className="cinema-badge">{probedMetadata.author}</span>}
            {probedMetadata.title && (
              <span className="cinema-meta-title">{probedMetadata.title}</span>
            )}
          </div>
        )}
      </div>

      <form onSubmit={handleSubmit}>
        <div className="std-qp-bar__controls">
          <input
            type="text"
            aria-label="Quick play URL"
            placeholder="Paste any stream URL (Twitch, YouTube, Kick...)"
            value={url}
            onChange={(event) => {
              setUrl(event.currentTarget.value);
              if (probedMetadata) {
                setProbedMetadata(null);
              }
              if (error) {
                setError(null);
              }
            }}
            disabled={launching}
            className="cinema-input cinema-focusable std-qp-bar__input"
          />

          <select
            aria-label="Quick play quality"
            value={quality}
            onChange={(event) => setQuality(event.currentTarget.value)}
            disabled={launching}
            className="cinema-select cinema-focusable std-qp-bar__select"
          >
            {qualityOptions.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={launching || probing}
            aria-busy={probing}
            onClick={() => void handleProbe()}
            className="cinema-btn cinema-btn--secondary cinema-focusable"
          >
            <Search size={18} aria-hidden="true" />
            <span>Inspect</span>
          </button>

          <button
            type="submit"
            disabled={probing || launching}
            aria-busy={launching}
            className="cinema-btn cinema-btn--primary cinema-focusable"
          >
            <Play size={18} aria-hidden="true" />
            <span>Quick Play</span>
          </button>
        </div>
      </form>

      {error && (
        <div role="alert" className="cinema-alert cinema-alert--error">
          <AlertCircle size={18} aria-hidden="true" />
          <span>{error}</span>
          <button
            type="button"
            aria-label="Dismiss quick play error"
            onClick={() => setError(null)}
            className="std-alert-dismiss cinema-focusable"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
