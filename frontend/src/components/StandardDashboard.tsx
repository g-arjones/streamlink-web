import "../styles/primitives.css";
import "../styles/standard-dashboard.css";
import {
  AlertCircle,
  BookmarkPlus,
  Plus,
  Trash2,
  Tv,
  Users,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { useState, type CSSProperties, type JSX } from "react";
import { deleteStream, updateStream } from "../api/client";
import type { StreamView } from "../api/types";
import { resolvePlatformTheme } from "../theme/platformTheme";
import { orderedFavorites } from "./channelNumbers";
import { FavoriteModal } from "./FavoriteModal";
import { ModeToggle } from "./ModeToggle";
import { QuickPlayBar } from "./QuickPlayBar";
import { StreamCard } from "./StreamCard";
import { getErrorMessage } from "./streamHelpers";

export interface StandardDashboardProps {
  streams: StreamView[];
  connected: boolean;
  lanUrls: string[];
  tvMode: boolean;
  onToggleTvMode: () => void;
  onWatch: (streamId: string) => void;
  onStreamReady?: (stream: StreamView) => void;
}

/**
 * Desktop and mobile Cinema Spotlight dashboard without Mantine dependencies.
 */
export function StandardDashboard({
  streams,
  connected,
  lanUrls,
  tvMode,
  onToggleTvMode,
  onWatch,
  onStreamReady,
}: StandardDashboardProps): JSX.Element {
  const [modalOpen, setModalOpen] = useState(false);
  const [editingStream, setEditingStream] = useState<StreamView | null>(null);
  const [quickPlayBusyId, setQuickPlayBusyId] = useState<string | null>(null);
  const [quickPlayError, setQuickPlayError] = useState<string | null>(null);

  const favorites = orderedFavorites(streams);
  const quickPlayStreams = streams.filter((stream) => !stream.is_favorite);

  function openAddModal() {
    setEditingStream(null);
    setModalOpen(true);
  }

  function openEditModal(stream: StreamView) {
    setEditingStream(stream);
    setModalOpen(true);
  }

  function closeModal() {
    setModalOpen(false);
    setEditingStream(null);
  }

  async function runQuickPlayAction(
    streamId: string,
    fallbackError: string,
    task: () => Promise<unknown>,
  ) {
    setQuickPlayError(null);
    setQuickPlayBusyId(streamId);
    try {
      await task();
    } catch (err) {
      setQuickPlayError(getErrorMessage(err, fallbackError));
    } finally {
      setQuickPlayBusyId(null);
    }
  }

  return (
    <div className="std-dashboard">
      <div className="std-dashboard__inner">
        <header className="std-header">
          <div className="std-header__left">
            <h1 className="std-brand">
              <span className="std-brand__dot" aria-hidden="true" />
              <span>streamlink-web</span>
            </h1>

            <span className={`std-conn-pill ${connected ? "is-connected" : "is-disconnected"}`}>
              {connected ? (
                <Wifi size={14} aria-hidden="true" />
              ) : (
                <WifiOff size={14} aria-hidden="true" />
              )}
              <span>{connected ? "Connected" : "Reconnecting"}</span>
            </span>

            {lanUrls.map((lanUrl) => (
              <span key={lanUrl} className="std-lan-badge">
                <Wifi size={13} aria-hidden="true" />
                <span>{lanUrl}</span>
              </span>
            ))}
          </div>

          <div className="std-header__right">
            <ModeToggle tvMode={tvMode} onToggle={onToggleTvMode} />

            <button
              type="button"
              onClick={openAddModal}
              className="cinema-btn cinema-btn--primary cinema-focusable"
            >
              <Plus size={18} aria-hidden="true" />
              <span>Add Favorite</span>
            </button>
          </div>
        </header>

        <QuickPlayBar onWatch={onWatch} onStreamReady={onStreamReady} />

        {quickPlayStreams.length > 0 && (
          <section className="std-section std-quickplay-strip" aria-label="Active Quick Play">
            <div className="std-section__header">
              <h2 className="std-section__title">
                <Zap size={16} aria-hidden="true" />
                <span>Quick Play</span>
              </h2>
              <span className="std-section__count">{quickPlayStreams.length}</span>
            </div>

            {quickPlayError && (
              <div role="alert" className="cinema-alert cinema-alert--error">
                <AlertCircle size={18} aria-hidden="true" />
                <span>{quickPlayError}</span>
                <button
                  type="button"
                  aria-label="Dismiss active quick play error"
                  onClick={() => setQuickPlayError(null)}
                  className="std-alert-dismiss cinema-focusable"
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
            )}

            <div className="std-qp-list">
              {quickPlayStreams.map((stream) => {
                const isBusy = quickPlayBusyId === stream.id;
                const theme = resolvePlatformTheme(stream);
                const itemStyle = {
                  "--card-accent": theme.accent,
                  "--card-contrast": theme.accentContrast,
                } as CSSProperties;

                return (
                  <div key={stream.id} className="std-qp-item" style={itemStyle}>
                    <div className="std-qp-item__info">
                      <div className="std-qp-item__top">
                        <span className="std-platform-badge">{theme.label}</span>
                        <span className="std-qp-item__name">{stream.name}</span>
                        <span className="cinema-badge">{stream.quality}</span>
                        <span
                          className={`cinema-badge${stream.viewer_count > 0 ? " std-badge-live" : ""}`}
                        >
                          <Users size={12} aria-hidden="true" />
                          <span>{stream.viewer_count} watching</span>
                        </span>
                      </div>
                      <div className="std-qp-item__url">{stream.url}</div>
                    </div>

                    <div className="std-qp-item__actions">
                      <button
                        type="button"
                        onClick={() => onWatch(stream.id)}
                        className="cinema-btn cinema-btn--primary cinema-btn--sm cinema-focusable"
                      >
                        <Tv size={16} aria-hidden="true" />
                        <span>Watch</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        aria-busy={isBusy}
                        onClick={() =>
                          void runQuickPlayAction(
                            stream.id,
                            "Failed to promote stream to favorite",
                            () => updateStream(stream.id, { is_favorite: true }),
                          )
                        }
                        className="cinema-btn cinema-btn--secondary cinema-btn--sm cinema-focusable"
                      >
                        <BookmarkPlus size={16} aria-hidden="true" />
                        <span>Save as Favorite</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        aria-busy={isBusy}
                        onClick={() =>
                          void runQuickPlayAction(
                            stream.id,
                            "Failed to remove quick-play stream",
                            () => deleteStream(stream.id),
                          )
                        }
                        className="cinema-btn cinema-btn--danger cinema-btn--sm cinema-focusable"
                      >
                        <Trash2 size={16} aria-hidden="true" />
                        <span>Remove</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <section className="std-section" aria-label="Favorites">
          <div className="std-section__header">
            <h2 className="std-section__title">
              <span>Favorites</span>
            </h2>
            <span className="std-section__count">{favorites.length}</span>
          </div>

          {favorites.length === 0 ? (
            <div className="std-empty-card">
              No favorites yet. Click Add Favorite or start watching with Quick Play above.
            </div>
          ) : (
            <div className="std-favorites-grid">
              {favorites.map((stream) => (
                <StreamCard
                  key={stream.id}
                  stream={stream}
                  onWatch={onWatch}
                  onEdit={openEditModal}
                />
              ))}
            </div>
          )}
        </section>
      </div>

      <FavoriteModal
        favorites={favorites}
        opened={modalOpen}
        onClose={closeModal}
        stream={editingStream}
        tvMode={false}
      />
    </div>
  );
}
