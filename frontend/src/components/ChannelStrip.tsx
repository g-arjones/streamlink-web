import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { StreamView } from "../api/types";
import {
  isTextInputTarget,
  normalizeRemoteKey,
  scrollFocusTargetIntoView,
} from "../navigation/remoteKeys";
import { resolvePlatformTheme } from "../theme/platformTheme";
import { CarouselRail } from "./CarouselRail";

export interface ChannelStripProps {
  streams: readonly StreamView[];
  activeStreamId: string;
  active?: boolean;
  onSelectChannel: (streamId: string) => void;
  onClose: () => void;
  onUserActivity?: () => void;
}

/**
 * Orders channels to match TV Home: ephemeral Quick Play streams first, then Favorites.
 */
export function orderChannels(streams: readonly StreamView[]): StreamView[] {
  const quickPlay: StreamView[] = [];
  const favorites: StreamView[] = [];
  for (const stream of streams) {
    if (stream.is_favorite) {
      favorites.push(stream);
    } else {
      quickPlay.push(stream);
    }
  }
  return [...quickPlay, ...favorites];
}

function clampIndex(index: number, count: number): number {
  if (count <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(index, count - 1));
}

/**
 * Slide-up horizontal Quick-Switch Channel Strip rendered over live video playback.
 */
export function ChannelStrip({
  streams,
  activeStreamId,
  active = true,
  onSelectChannel,
  onClose,
  onUserActivity,
}: ChannelStripProps) {
  const orderedChannels = useMemo(() => orderChannels(streams), [streams]);
  const [focusedIndex, setFocusedIndex] = useState<number>(() => {
    const idx = orderedChannels.findIndex((channel) => channel.id === activeStreamId);
    return idx >= 0 ? idx : 0;
  });
  const cardRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const clampedIndex = clampIndex(focusedIndex, orderedChannels.length);

  // Re-sync focus index to active stream if the list shrinks or active stream changes while inactive.
  useEffect(() => {
    setFocusedIndex((prev) => {
      if (!active) {
        const idx = orderedChannels.findIndex((channel) => channel.id === activeStreamId);
        return idx >= 0 ? idx : 0;
      }
      return clampIndex(prev, orderedChannels.length);
    });
  }, [active, activeStreamId, orderedChannels]);

  const latestRef = useRef({
    orderedChannels,
    clampedIndex,
    activeStreamId,
    onSelectChannel,
    onClose,
    onUserActivity,
  });
  latestRef.current = {
    orderedChannels,
    clampedIndex,
    activeStreamId,
    onSelectChannel,
    onClose,
    onUserActivity,
  };

  // Focus the selected channel card when strip is active.
  useEffect(() => {
    if (!active || orderedChannels.length === 0) {
      return;
    }
    const target = cardRefs.current[clampedIndex] ?? null;
    if (!target) {
      return;
    }
    if (document.activeElement !== target) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
    }
    scrollFocusTargetIntoView(target);
  }, [active, orderedChannels.length, clampedIndex]);

  // Handle D-pad Left/Right/OK/Up/Back inside the Quick-Switch Channel Strip.
  useEffect(() => {
    if (!active) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) {
        return;
      }
      if (isTextInputTarget(event.target)) {
        return;
      }

      const action = normalizeRemoteKey(event);
      if (!action) {
        return;
      }

      const {
        orderedChannels: channels,
        clampedIndex: idx,
        activeStreamId: currentId,
        onSelectChannel: selectChannel,
        onClose: closeStrip,
        onUserActivity: markActivity,
      } = latestRef.current;

      if (action === "left") {
        event.preventDefault();
        markActivity?.();
        setFocusedIndex(clampIndex(idx - 1, channels.length));
        return;
      }

      if (action === "right") {
        event.preventDefault();
        markActivity?.();
        setFocusedIndex(clampIndex(idx + 1, channels.length));
        return;
      }

      if (action === "ok") {
        event.preventDefault();
        markActivity?.();
        const target = channels[clampIndex(idx, channels.length)];
        if (!target) {
          closeStrip();
          return;
        }
        if (target.id === currentId) {
          closeStrip();
        } else {
          selectChannel(target.id);
        }
        return;
      }

      if (action === "up" || action === "back") {
        event.preventDefault();
        markActivity?.();
        closeStrip();
        return;
      }

      if (action === "down") {
        event.preventDefault();
        markActivity?.();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [active]);

  return (
    <section
      className="cinema-channel-strip"
      role="region"
      aria-label="Quick-Switch Channels"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="cinema-channel-strip__header">
        <h3 className="cinema-channel-strip__title">Channels</h3>
        <span className="cinema-channel-strip__hint">Left / Right to browse · OK to switch</span>
      </div>

      <CarouselRail
        className="cinema-channel-strip__carousel"
        viewportClassName="cinema-channel-strip__rail"
        trackClassName="cinema-channel-strip__track"
        itemCount={orderedChannels.length}
        edgeMargin={56}
        endPad={14}
      >
        {orderedChannels.map((channel, index) => {
          const theme = resolvePlatformTheme(channel);
          const isCurrent = channel.id === activeStreamId;
          const isFocused = active && index === clampedIndex;
          const cardStyle = {
            "--card-accent": theme.accent,
            "--card-glow": theme.glowTint,
          } as CSSProperties;

          const metaParts: string[] = [channel.quality];
          if (channel.last_metadata?.category) {
            metaParts.push(channel.last_metadata.category);
          }
          if (channel.viewer_count > 0) {
            metaParts.push(`${channel.viewer_count} watching`);
          }

          return (
            <button
              key={channel.id}
              ref={(el) => {
                cardRefs.current[index] = el;
              }}
              type="button"
              style={cardStyle}
              aria-current={isCurrent ? "true" : undefined}
              className={`cinema-channel-card cinema-focusable${isCurrent ? " is-current" : ""}${isFocused ? " is-focused" : ""}`}
              onFocus={() => {
                setFocusedIndex(index);
                onUserActivity?.();
              }}
              onMouseEnter={() => {
                setFocusedIndex(index);
                onUserActivity?.();
              }}
              onClick={() => {
                onUserActivity?.();
                if (isCurrent) {
                  onClose();
                } else {
                  onSelectChannel(channel.id);
                }
              }}
            >
              <span className="cinema-channel-card__top">
                <span className="cinema-channel-card__platform">{theme.label}</span>
                {isCurrent ? (
                  <span className="cinema-channel-card__badge">● Playing</span>
                ) : channel.is_offline ? (
                  <span className="cinema-channel-card__badge cinema-channel-card__badge--offline">
                    ● Offline
                  </span>
                ) : !channel.is_favorite ? (
                  <span className="cinema-channel-card__badge cinema-channel-card__badge--qp">
                    Quick Play
                  </span>
                ) : null}
              </span>
              <span className="cinema-channel-card__name">{channel.name}</span>
              <span className="cinema-channel-card__meta">{metaParts.join(" · ")}</span>
            </button>
          );
        })}
      </CarouselRail>
    </section>
  );
}
