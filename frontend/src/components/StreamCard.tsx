import "../styles/primitives.css";
import "../styles/standard-dashboard.css";
import { AlertCircle, Pencil, RefreshCw, Trash2, Tv, Users } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { deleteStream, probeStream, updateStream } from "../api/client";
import type { StreamView } from "../api/types";
import { resolvePlatformTheme } from "../theme/platformTheme";
import { buildQualityOptions, getErrorMessage, getProbeErrorMessage } from "./streamHelpers";

type BusyAction = "probe" | "quality" | "delete" | null;

export interface StreamCardProps {
  stream: StreamView;
  onWatch: (streamId: string) => void;
  onEdit: (stream: StreamView) => void;
}

export function StreamCard({ stream, onWatch, onEdit }: StreamCardProps) {
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);
  const prevOfflineRef = useRef(stream.is_offline);

  useEffect(() => {
    if (prevOfflineRef.current && !stream.is_offline) {
      setError(null);
    }
    prevOfflineRef.current = stream.is_offline;
  }, [stream.is_offline]);

  const theme = resolvePlatformTheme(stream);
  const qualityOptions = buildQualityOptions(
    stream.last_metadata?.available_qualities,
    stream.quality,
  );
  const metaParts = [
    stream.last_metadata?.author,
    stream.last_metadata?.category,
    stream.last_metadata?.plugin,
  ].filter((part): part is string => Boolean(part));

  const cardStyle = {
    "--card-accent": theme.accent,
    "--card-contrast": theme.accentContrast,
    "--card-glow": theme.glowTint,
    "--card-tint": theme.cardTint,
  } as CSSProperties;

  async function runAction(action: Exclude<BusyAction, null>, task: () => Promise<unknown>) {
    setError(null);
    setBusyAction(action);
    try {
      await task();
    } catch (err) {
      setError(
        action === "probe"
          ? getProbeErrorMessage(err, "Failed to probe stream")
          : getErrorMessage(err, `Failed to ${action} stream`),
      );
    } finally {
      setBusyAction(null);
    }
  }

  function handleQualityChange(nextQuality: string) {
    if (!nextQuality || nextQuality === stream.quality) {
      return;
    }
    void runAction("quality", () => updateStream(stream.id, { quality: nextQuality }));
  }

  const displayedError = error ?? (stream.is_offline ? "Stream is offline" : null);

  return (
    <article className="std-card" data-platform={theme.key} style={cardStyle}>
      <div className="std-card__stripe" aria-hidden="true" />

      <div className="std-card__body">
        <div className="std-card__head">
          <span className="std-platform-badge">{theme.label}</span>
        </div>

        <h3 className="std-card__title">{stream.name}</h3>

        {stream.last_metadata?.title ? (
          <p className="std-card__subtitle">{stream.last_metadata.title}</p>
        ) : (
          <p className="std-card__subtitle std-card__subtitle--url">{stream.url}</p>
        )}

        {metaParts.length > 0 && <p className="std-card__meta-line">{metaParts.join(" • ")}</p>}

        <div className="std-card__badges">
          <span className={`cinema-badge${stream.viewer_count > 0 ? " std-badge-live" : ""}`}>
            <Users size={12} aria-hidden="true" />
            <span>{stream.viewer_count} watching</span>
          </span>
          <span className="cinema-badge cinema-badge--accent">{stream.player_mode}</span>
        </div>

        {displayedError && (
          <div role="alert" className="cinema-alert cinema-alert--error">
            <AlertCircle size={16} aria-hidden="true" />
            <span>{displayedError}</span>
          </div>
        )}
      </div>

      <div className="std-card__footer">
        <div className="std-card__row">
          <select
            aria-label={`Quality for ${stream.name}`}
            value={stream.quality}
            onChange={(event) => handleQualityChange(event.currentTarget.value)}
            disabled={busyAction !== null}
            className="cinema-select cinema-focusable std-card__select"
          >
            {qualityOptions.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>

          <button
            type="button"
            aria-label={`Refresh metadata for ${stream.name}`}
            title="Refresh metadata"
            aria-busy={busyAction === "probe"}
            disabled={busyAction !== null}
            onClick={() => void runAction("probe", () => probeStream(stream.id))}
            className="cinema-btn cinema-btn--secondary cinema-focusable std-icon-btn"
          >
            <RefreshCw size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="std-card__row">
          <button
            type="button"
            onClick={() => onWatch(stream.id)}
            className="cinema-btn cinema-focusable std-card__watch-btn"
          >
            <Tv size={18} aria-hidden="true" />
            <span>Watch</span>
          </button>

          <button
            type="button"
            aria-label={`Edit ${stream.name}`}
            title={`Edit ${stream.name}`}
            disabled={busyAction !== null}
            onClick={() => onEdit(stream)}
            className="cinema-btn cinema-btn--subtle cinema-focusable std-icon-btn"
          >
            <Pencil size={18} aria-hidden="true" />
          </button>

          <button
            type="button"
            aria-label={`Delete ${stream.name}`}
            title={`Delete ${stream.name}`}
            aria-busy={busyAction === "delete"}
            disabled={busyAction !== null}
            onClick={() => void runAction("delete", () => deleteStream(stream.id))}
            className="cinema-btn cinema-btn--danger cinema-focusable std-icon-btn"
          >
            <Trash2 size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
    </article>
  );
}
