import "../styles/tv-home.css";
import {
  AlertCircle,
  BookmarkPlus,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  Users,
  Wifi,
  WifiOff,
  Zap,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type Ref,
} from "react";
import { deleteStream, probeStream, updateStream } from "../api/client";
import type { StreamView } from "../api/types";
import { normalizeRemoteKey, scrollFocusTargetIntoView } from "../navigation/remoteKeys";
import { useZoneFocus, type ZoneConfig } from "../navigation/useZoneFocus";
import { resolvePlatformTheme, type PlatformTheme } from "../theme/platformTheme";
import { ChannelTuner } from "./ChannelTuner";
import { orderedFavorites } from "./channelNumbers";
import { CarouselRail } from "./CarouselRail";
import { ConfirmDialog } from "./ConfirmDialog";
import { FavoriteModal } from "./FavoriteModal";
import { ModeToggle } from "./ModeToggle";
import { PillSelector } from "./PillSelector";
import { TvSpotlightBackdrop } from "./TvSpotlightBackdrop";
import { buildQualityOptions, getErrorMessage, getProbeErrorMessage } from "./streamHelpers";

export interface TvHomeProps {
  streams: StreamView[];
  connected: boolean;
  lanUrls: string[];
  tvMode: boolean;
  onToggleTvMode: () => void;
  onWatch: (streamId: string) => void;
  previousId?: string | null;
  onNotify?: (message: string, tone?: "info" | "error" | "success") => void;
}

type BusyAction = "probe" | "quality" | "promote" | "remove" | "delete" | null;

interface StreamOrderSnapshot {
  favoriteIds: string[];
  quickPlayIds: string[];
}

function formatClock24(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function focusDomElement(el: HTMLElement | null): void {
  if (!el || document.activeElement === el) {
    return;
  }
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  scrollFocusTargetIntoView(el);
}

function resolveAdjacentAfterDelete(
  deletedId: string,
  prevOrder: StreamOrderSnapshot,
  favorites: readonly StreamView[],
  quickPlayStreams: readonly StreamView[],
): { stream: StreamView | null; zone: "favorites-rail" | "quick-play-rail"; index: number } {
  const prevFavIndex = prevOrder.favoriteIds.indexOf(deletedId);
  if (prevFavIndex >= 0) {
    if (favorites.length > 0) {
      const nextIdx = Math.min(prevFavIndex, favorites.length - 1);
      return { stream: favorites[nextIdx], zone: "favorites-rail", index: nextIdx };
    }
    return { stream: null, zone: "favorites-rail", index: 0 };
  }

  const prevQpIndex = prevOrder.quickPlayIds.indexOf(deletedId);
  if (prevQpIndex >= 0) {
    if (quickPlayStreams.length > 0) {
      const nextIdx = Math.min(prevQpIndex, quickPlayStreams.length - 1);
      return { stream: quickPlayStreams[nextIdx], zone: "quick-play-rail", index: nextIdx };
    }
    if (favorites.length > 0) {
      return { stream: favorites[0], zone: "favorites-rail", index: 0 };
    }
    return { stream: null, zone: "favorites-rail", index: 0 };
  }

  if (favorites.length > 0) {
    return { stream: favorites[0], zone: "favorites-rail", index: 0 };
  }
  if (quickPlayStreams.length > 0) {
    return { stream: quickPlayStreams[0], zone: "quick-play-rail", index: 0 };
  }
  return { stream: null, zone: "favorites-rail", index: 0 };
}

interface ThemedStreamCard {
  stream: StreamView;
  theme: PlatformTheme;
  cardStyle: CSSProperties;
}

interface TvQuickPlayCardProps {
  stream: StreamView;
  theme: PlatformTheme;
  cardStyle: CSSProperties;
  index: number;
  focused: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  onWatch: (streamId: string) => void;
  onCardFocus: (index: number, streamId: string) => void;
  onCardHover: (index: number, streamId: string) => void;
}

const TvQuickPlayCard = memo(function TvQuickPlayCard({
  stream,
  theme,
  cardStyle,
  index,
  focused,
  buttonRef,
  onWatch,
  onCardFocus,
  onCardHover,
}: TvQuickPlayCardProps): JSX.Element {
  return (
    <button
      ref={buttonRef}
      type="button"
      style={cardStyle}
      className={`tv-qp-card cinema-focusable${focused ? " is-focused" : ""}`}
      onClick={() => onWatch(stream.id)}
      onFocus={() => onCardFocus(index, stream.id)}
      onMouseEnter={() => onCardHover(index, stream.id)}
    >
      <span className="tv-qp-card__main">
        <span className="tv-qp-card__name">{stream.name}</span>
        <span className="tv-qp-card__meta">
          <span>{theme.label}</span>
          <span>·</span>
          <span>{stream.quality}</span>
          {stream.viewer_count > 0 && (
            <>
              <span>·</span>
              <span>{stream.viewer_count} watching</span>
            </>
          )}
        </span>
      </span>
      <Play size={18} aria-hidden="true" />
    </button>
  );
});

interface TvFavoriteCardProps {
  stream: StreamView;
  theme: PlatformTheme;
  cardStyle: CSSProperties;
  index: number;
  focused: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  onWatch: (streamId: string) => void;
  onCardFocus: (index: number, streamId: string) => void;
  onCardHover: (index: number, streamId: string) => void;
}

const TvFavoriteCard = memo(function TvFavoriteCard({
  stream,
  theme,
  cardStyle,
  index,
  focused,
  buttonRef,
  onWatch,
  onCardFocus,
  onCardHover,
}: TvFavoriteCardProps): JSX.Element {
  return (
    <button
      ref={buttonRef}
      type="button"
      style={cardStyle}
      className={`tv-card cinema-focusable${focused ? " is-focused" : ""}`}
      onClick={() => onWatch(stream.id)}
      onFocus={() => onCardFocus(index, stream.id)}
      onMouseEnter={() => onCardHover(index, stream.id)}
    >
      <span className="tv-card__body">
        <span className="tv-card__stripe" aria-hidden="true" />
        <span className="tv-card__top">
          <span className="tv-card__platform">{theme.label}</span>
          <span className="tv-card__quality">{stream.quality}</span>
        </span>
        <span className="tv-card__name">{stream.name}</span>
      </span>
      <span className="tv-card__footer">
        {stream.channel_number != null && <strong>CH {stream.channel_number}</strong>}
        <span className={`tv-card__viewers${stream.viewer_count > 0 ? " is-live" : ""}`}>
          <Users size={14} aria-hidden="true" />
          <span>{stream.viewer_count} watching</span>
        </span>
      </span>
    </button>
  );
});

/**
 * Living-room 10-foot Cinema Spotlight home screen using the Option B vertical D-pad layout.
 */
export function TvHome({
  streams,
  connected,
  lanUrls,
  tvMode,
  onToggleTvMode,
  onWatch,
  onNotify,
  previousId,
}: TvHomeProps): JSX.Element {
  const favorites = useMemo(() => orderedFavorites(streams), [streams]);
  const quickPlayStreams = useMemo(
    () => streams.filter((stream) => !stream.is_favorite),
    [streams],
  );
  const favoriteCards = useMemo<ThemedStreamCard[]>(
    () =>
      favorites.map((stream) => {
        const cardTheme = resolvePlatformTheme(stream);
        return {
          stream,
          theme: cardTheme,
          cardStyle: {
            "--card-accent": cardTheme.accent,
            "--card-glow": cardTheme.glowTint,
            "--card-tint": cardTheme.cardTint,
          } as CSSProperties,
        };
      }),
    [favorites],
  );
  const quickPlayCards = useMemo<ThemedStreamCard[]>(
    () =>
      quickPlayStreams.map((stream) => {
        const qpTheme = resolvePlatformTheme(stream);
        return {
          stream,
          theme: qpTheme,
          cardStyle: {
            "--card-accent": qpTheme.accent,
            "--card-glow": qpTheme.glowTint,
          } as CSSProperties,
        };
      }),
    [quickPlayStreams],
  );
  const allStreamThemes = useMemo(
    () => [...quickPlayCards.map((card) => card.theme), ...favoriteCards.map((card) => card.theme)],
    [quickPlayCards, favoriteCards],
  );

  const [initialFocus] = useState(() => {
    const quickPlayIndex = quickPlayStreams.findIndex((stream) => stream.id === previousId);
    const favoriteIndex = favorites.findIndex((stream) => stream.id === previousId);
    if (quickPlayIndex >= 0 || (favoriteIndex < 0 && quickPlayStreams.length > 0)) {
      const index = Math.max(0, quickPlayIndex);
      return { zone: "quick-play-rail", index, id: quickPlayStreams[index].id };
    }
    const index = Math.max(0, favoriteIndex);
    return { zone: "favorites-rail", index, id: favorites[index]?.id ?? null };
  });
  const [spotlightedStreamId, setSpotlightedStreamId] = useState<string | null>(initialFocus.id);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingStream, setEditingStream] = useState<StreamView | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StreamView | null>(null);
  const [qualityPickerOpen, setQualityPickerOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [clockText, setClockText] = useState<string>(() => formatClock24(new Date()));
  const transientUiRef = useRef({ qualityPickerOpen, actionError });
  transientUiRef.current = { qualityPickerOpen, actionError };

  const localElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const bindCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());
  const seenQuickPlayIdsRef = useRef<Set<string>>(new Set(quickPlayStreams.map((s) => s.id)));
  const hasSeenNonEmptyStreamsRef = useRef<boolean>(streams.length > 0);
  const prevStreamsRef = useRef<StreamView[]>(streams);
  const prevOrderRef = useRef<StreamOrderSnapshot>({
    favoriteIds: favorites.map((stream) => stream.id),
    quickPlayIds: quickPlayStreams.map((stream) => stream.id),
  });
  const pendingFocusIdRef = useRef<string | null>(null);
  const modalModeRef = useRef<"add" | "edit" | null>(null);
  const spotlightedStreamIdRef = useRef<string | null>(null);
  const lastHeroActionsStreamIdRef = useRef<string | null>(null);
  const setFocusRef = useRef<(zoneId: string, index?: number) => void>(() => {});

  const directSpotlight = useMemo(
    () =>
      spotlightedStreamId
        ? (streams.find((stream) => stream.id === spotlightedStreamId) ?? null)
        : null,
    [spotlightedStreamId, streams],
  );

  const deletedFallback = useMemo(() => {
    if (spotlightedStreamId === null || directSpotlight !== null) {
      return null;
    }
    return resolveAdjacentAfterDelete(
      spotlightedStreamId,
      prevOrderRef.current,
      favorites,
      quickPlayStreams,
    );
  }, [spotlightedStreamId, directSpotlight, favorites, quickPlayStreams]);

  const spotlightedStream = directSpotlight ?? deletedFallback?.stream ?? null;
  const effectiveSpotlightId = spotlightedStream ? spotlightedStream.id : null;
  const effectiveSpotlightOffline = spotlightedStream?.is_offline ?? false;
  spotlightedStreamIdRef.current = effectiveSpotlightId;
  const prevSpotlightOfflineRef = useRef<{ id: string | null; isOffline: boolean }>({
    id: effectiveSpotlightId,
    isOffline: effectiveSpotlightOffline,
  });

  const activeDeleteTarget = useMemo(() => {
    if (!deleteTarget) {
      return null;
    }
    return streams.find((stream) => stream.id === deleteTarget.id) ?? null;
  }, [deleteTarget, streams]);

  const editingStreamRemoved =
    modalOpen &&
    editingStream !== null &&
    !streams.some((stream) => stream.id === editingStream.id);
  const activeModalOpen = modalOpen && !editingStreamRemoved;
  const activeQualityPickerOpen = qualityPickerOpen && directSpotlight !== null;
  const modalOverlayOpen = activeModalOpen || Boolean(activeDeleteTarget);
  const modalOverlayOpenRef = useRef(modalOverlayOpen);
  const isZoneFocusEnabled = !modalOverlayOpen && !activeQualityPickerOpen;

  const focusedZoneStateRef = useRef<{ zoneId: string; index: number }>({
    zoneId: initialFocus.zone,
    index: initialFocus.index,
  });

  const heroActionCount = useMemo(() => {
    if (!spotlightedStream) {
      return 0;
    }
    return spotlightedStream.is_favorite ? 5 : 4;
  }, [spotlightedStream]);

  const zones = useMemo<ZoneConfig[]>(
    () => [
      {
        id: "top-bar",
        count: 1,
        orientation: "horizontal",
        nextDown: () => {
          if (quickPlayStreams.length > 0) {
            return "quick-play-rail";
          }
          if (spotlightedStream !== null) {
            return "hero-actions";
          }
          return "favorites-rail";
        },
      },
      {
        id: "quick-play-rail",
        count: quickPlayStreams.length,
        orientation: "horizontal",
        nextUp: "top-bar",
        nextDown: "hero-actions",
      },
      {
        id: "hero-actions",
        count: heroActionCount,
        orientation: "horizontal",
        nextUp: () => (quickPlayStreams.length > 0 ? "quick-play-rail" : "top-bar"),
        nextDown: "favorites-rail",
      },
      {
        id: "favorites-rail",
        count: favorites.length + 1,
        orientation: "horizontal",
        nextUp: () => {
          if (focusedZoneStateRef.current.index >= favorites.length) {
            return quickPlayStreams.length > 0 ? "quick-play-rail" : "top-bar";
          }
          return "hero-actions";
        },
      },
    ],
    [favorites.length, heroActionCount, quickPlayStreams.length, spotlightedStream],
  );

  const latestCallbacksRef = useRef({
    favorites,
    quickPlayStreams,
    spotlightedStream,
    busyAction,
    onWatch,
    onToggleTvMode,
  });
  latestCallbacksRef.current = {
    favorites,
    quickPlayStreams,
    spotlightedStream,
    busyAction,
    onWatch,
    onToggleTvMode,
  };

  const runStreamMutation = useCallback(
    async (
      targetStreamId: string,
      action: Exclude<BusyAction, null>,
      fallbackError: string,
      task: () => Promise<unknown>,
    ) => {
      if (latestCallbacksRef.current.busyAction !== null) {
        return;
      }
      setActionError(null);
      setBusyAction(action);
      try {
        await task();
      } catch (err) {
        if (spotlightedStreamIdRef.current === targetStreamId) {
          setActionError(
            action === "probe"
              ? getProbeErrorMessage(err, fallbackError)
              : getErrorMessage(err, fallbackError),
          );
        }
      } finally {
        setBusyAction(null);
      }
    },
    [],
  );

  const openAddModal = useCallback(() => {
    setActionError(null);
    pendingFocusIdRef.current = null;
    modalModeRef.current = "add";
    setEditingStream(null);
    setModalOpen(true);
  }, []);

  const activateHeroAction = useCallback(
    (stream: StreamView, index: number, toggleQualityPicker: boolean) => {
      setActionError(null);
      if (index === 0) {
        latestCallbacksRef.current.onWatch(stream.id);
        return;
      }
      if (index === 1) {
        setQualityPickerOpen((open) => (toggleQualityPicker ? !open : true));
        return;
      }
      if (stream.is_favorite) {
        if (index === 2) {
          void runStreamMutation(stream.id, "probe", "Failed to refresh stream metadata", () =>
            probeStream(stream.id),
          );
          return;
        }
        if (index === 3) {
          pendingFocusIdRef.current = null;
          modalModeRef.current = "edit";
          setEditingStream(stream);
          setModalOpen(true);
          return;
        }
        if (index === 4) {
          setDeleteTarget(stream);
        }
        return;
      }

      if (index === 2) {
        void runStreamMutation(stream.id, "promote", "Failed to save stream as favorite", () =>
          updateStream(stream.id, { is_favorite: true }),
        );
        return;
      }
      if (index === 3) {
        void runStreamMutation(stream.id, "remove", "Failed to remove quick-play stream", () =>
          deleteStream(stream.id),
        );
      }
    },
    [runStreamMutation],
  );

  const handleZoneActivate = useCallback(
    (zoneId: string, index: number) => {
      const {
        favorites: currentFavs,
        quickPlayStreams: currentQp,
        spotlightedStream: currentSpotlight,
        onWatch: watchStream,
        onToggleTvMode: toggleMode,
      } = latestCallbacksRef.current;

      setActionError(null);

      if (zoneId === "top-bar") {
        toggleMode();
        return;
      }

      if (zoneId === "quick-play-rail") {
        const target = currentQp[index];
        if (target) {
          watchStream(target.id);
        }
        return;
      }

      if (zoneId === "favorites-rail") {
        if (index >= currentFavs.length) {
          openAddModal();
          return;
        }
        const target = currentFavs[index];
        if (target) {
          watchStream(target.id);
        }
        return;
      }

      if (zoneId === "hero-actions" && currentSpotlight) {
        activateHeroAction(currentSpotlight, index, false);
      }
    },
    [activateHeroAction, openAddModal],
  );

  const handleFocusChange = useCallback((zoneId: string, index: number) => {
    const { favorites: currentFavs, quickPlayStreams: currentQp } = latestCallbacksRef.current;
    if (zoneId === "quick-play-rail") {
      const target = currentQp[index];
      const nextId = target ? target.id : null;
      if (nextId !== spotlightedStreamIdRef.current) {
        spotlightedStreamIdRef.current = nextId;
        setSpotlightedStreamId(nextId);
        if (transientUiRef.current.qualityPickerOpen) {
          setQualityPickerOpen(false);
        }
        if (transientUiRef.current.actionError !== null) {
          setActionError(null);
        }
      }
      return;
    }
    if (zoneId === "favorites-rail") {
      const target = index < currentFavs.length ? currentFavs[index] : null;
      const nextId = target ? target.id : null;
      if (nextId !== spotlightedStreamIdRef.current) {
        spotlightedStreamIdRef.current = nextId;
        setSpotlightedStreamId(nextId);
        if (transientUiRef.current.qualityPickerOpen) {
          setQualityPickerOpen(false);
        }
        if (transientUiRef.current.actionError !== null) {
          setActionError(null);
        }
      }
      return;
    }
    if (zoneId === "hero-actions") {
      const currentId = spotlightedStreamIdRef.current;
      if (currentId !== null) {
        const prevId = lastHeroActionsStreamIdRef.current;
        lastHeroActionsStreamIdRef.current = currentId;
        if (prevId !== null && prevId !== currentId && index !== 0) {
          setFocusRef.current("hero-actions", 0);
        }
      }
    }
  }, []);

  const clearError = useCallback(() => {
    setActionError(null);
  }, []);

  const { activeZone, activeIndex, setFocus, registerElement, isFocused } = useZoneFocus({
    zones,
    initialZone: initialFocus.zone,
    initialIndex: initialFocus.index,
    enabled: isZoneFocusEnabled,
    onActivate: handleZoneActivate,
    onBack: actionError ? clearError : undefined,
    onFocusChange: handleFocusChange,
  });

  setFocusRef.current = setFocus;
  focusedZoneStateRef.current = { zoneId: activeZone, index: activeIndex };

  const focusRailItem = useCallback(
    (zoneId: "quick-play-rail" | "favorites-rail", index: number, streamId: string | null) => {
      if (transientUiRef.current.qualityPickerOpen) {
        setQualityPickerOpen(false);
      }
      if (
        focusedZoneStateRef.current.zoneId === zoneId &&
        focusedZoneStateRef.current.index === index &&
        spotlightedStreamIdRef.current === streamId
      ) {
        return;
      }
      setFocus(zoneId, index);
      setSpotlightedStreamId(streamId);
    },
    [setFocus],
  );

  const handleQuickPlayCardFocus = useCallback(
    (index: number, streamId: string) => {
      if (
        modalOverlayOpenRef.current ||
        (focusedZoneStateRef.current.zoneId === "quick-play-rail" &&
          focusedZoneStateRef.current.index === index)
      ) {
        return;
      }
      focusRailItem("quick-play-rail", index, streamId);
    },
    [focusRailItem],
  );

  const handleQuickPlayCardHover = useCallback(
    (index: number, streamId: string) => {
      focusRailItem("quick-play-rail", index, streamId);
    },
    [focusRailItem],
  );

  const handleFavoriteCardFocus = useCallback(
    (index: number, streamId: string) => {
      if (
        modalOverlayOpenRef.current ||
        (focusedZoneStateRef.current.zoneId === "favorites-rail" &&
          focusedZoneStateRef.current.index === index)
      ) {
        return;
      }
      focusRailItem("favorites-rail", index, streamId);
    },
    [focusRailItem],
  );

  const handleFavoriteCardHover = useCallback(
    (index: number, streamId: string) => {
      focusRailItem("favorites-rail", index, streamId);
    },
    [focusRailItem],
  );

  const focusHeroButton = useCallback(
    (index: number) => {
      if (index !== 1) {
        setQualityPickerOpen(false);
      }
      lastHeroActionsStreamIdRef.current = spotlightedStreamIdRef.current;
      setFocus("hero-actions", index);
    },
    [setFocus],
  );

  const bindElement = useCallback(
    (zoneId: string, index: number) => {
      const key = `${zoneId}\0${index}`;
      let callback = bindCallbacksRef.current.get(key);
      if (!callback) {
        const zoneRegister = registerElement(zoneId, index);
        callback = (el: HTMLElement | null) => {
          zoneRegister(el);
          if (el) {
            localElementsRef.current.set(key, el);
          } else {
            localElementsRef.current.delete(key);
          }
        };
        bindCallbacksRef.current.set(key, callback);
      }
      return callback;
    },
    [registerElement],
  );

  // Update 24h local clock every 30s.
  useEffect(() => {
    const timer = window.setInterval(() => {
      setClockText(formatClock24(new Date()));
    }, 30_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  // Reconcile stream additions/deletions, Quick Play handoff arrivals, and overlay state.
  useEffect(() => {
    if (prevStreamsRef.current === streams) {
      return;
    }

    if (deleteTarget && !activeDeleteTarget) {
      setDeleteTarget(null);
    }
    if (qualityPickerOpen && !directSpotlight) {
      setQualityPickerOpen(false);
    }
    if (editingStreamRemoved) {
      modalModeRef.current = null;
      setModalOpen(false);
      setEditingStream(null);
    }

    const previousQpIds = seenQuickPlayIdsRef.current;
    const newlyArrivedQp = quickPlayStreams.filter((stream) => !previousQpIds.has(stream.id));
    seenQuickPlayIdsRef.current = new Set(quickPlayStreams.map((stream) => stream.id));

    const overlayBlocksAutoFocus =
      activeModalOpen || Boolean(activeDeleteTarget) || activeQualityPickerOpen;
    const pendingIdx = pendingFocusIdRef.current
      ? favorites.findIndex((stream) => stream.id === pendingFocusIdRef.current)
      : -1;

    if (newlyArrivedQp.length > 0 && !overlayBlocksAutoFocus) {
      if (pendingIdx >= 0) {
        pendingFocusIdRef.current = null;
      }
      const newest = newlyArrivedQp[newlyArrivedQp.length - 1];
      const newestIdx = quickPlayStreams.findIndex((stream) => stream.id === newest.id);
      hasSeenNonEmptyStreamsRef.current = true;
      setSpotlightedStreamId(newest.id);
      if (newestIdx >= 0) {
        setFocus("quick-play-rail", newestIdx);
      }
      onNotify?.(`Quick Play ready: ${newest.name}`, "info");
    } else if (pendingIdx >= 0 && !overlayBlocksAutoFocus) {
      pendingFocusIdRef.current = null;
      hasSeenNonEmptyStreamsRef.current = true;
      setSpotlightedStreamId(favorites[pendingIdx].id);
      setFocus("favorites-rail", pendingIdx);
    } else if (!hasSeenNonEmptyStreamsRef.current && streams.length > 0) {
      hasSeenNonEmptyStreamsRef.current = true;
      if (!overlayBlocksAutoFocus) {
        if (quickPlayStreams.length > 0) {
          setSpotlightedStreamId(quickPlayStreams[0].id);
          setFocus("quick-play-rail", 0);
        } else if (favorites.length > 0) {
          setSpotlightedStreamId(favorites[0].id);
          setFocus("favorites-rail", 0);
        }
      }
    } else if (spotlightedStreamId !== null && directSpotlight === null && deletedFallback) {
      setSpotlightedStreamId(deletedFallback.stream ? deletedFallback.stream.id : null);
      setFocus(deletedFallback.zone, deletedFallback.index);
    } else if (activeZone === "favorites-rail") {
      const expectedIdx =
        spotlightedStreamId === null
          ? favorites.length
          : favorites.findIndex((stream) => stream.id === spotlightedStreamId);
      if (expectedIdx >= 0 && expectedIdx !== activeIndex) {
        setFocus("favorites-rail", expectedIdx);
      }
    } else if (activeZone === "quick-play-rail" && spotlightedStreamId !== null) {
      const expectedIdx = quickPlayStreams.findIndex((stream) => stream.id === spotlightedStreamId);
      if (expectedIdx >= 0 && expectedIdx !== activeIndex) {
        setFocus("quick-play-rail", expectedIdx);
      }
    }

    prevStreamsRef.current = streams;
    prevOrderRef.current = {
      favoriteIds: favorites.map((stream) => stream.id),
      quickPlayIds: quickPlayStreams.map((stream) => stream.id),
    };
  }, [
    streams,
    favorites,
    quickPlayStreams,
    spotlightedStreamId,
    directSpotlight,
    deletedFallback,
    deleteTarget,
    activeDeleteTarget,
    qualityPickerOpen,
    editingStreamRemoved,
    activeModalOpen,
    activeQualityPickerOpen,
    activeZone,
    activeIndex,
    setFocus,
    onNotify,
  ]);

  // Track modal/dialog overlay visibility after child effects commit so focus restoration
  // from closing a modal does not clobber explicit focus transitions in TvHome.
  useEffect(() => {
    modalOverlayOpenRef.current = modalOverlayOpen;
  }, [modalOverlayOpen]);

  // Close inline Quality pills and clear transient errors whenever the spotlighted stream changes or clears.
  useEffect(() => {
    if (transientUiRef.current.qualityPickerOpen) {
      setQualityPickerOpen(false);
    }
    if (transientUiRef.current.actionError !== null) {
      setActionError(null);
    }
  }, [spotlightedStreamId]);

  // Clear stale local probe/action errors when the spotlighted stream transitions back online over WebSocket.
  useEffect(() => {
    const prev = prevSpotlightOfflineRef.current;
    prevSpotlightOfflineRef.current = {
      id: effectiveSpotlightId,
      isOffline: effectiveSpotlightOffline,
    };
    if (
      effectiveSpotlightId !== null &&
      prev.id === effectiveSpotlightId &&
      prev.isOffline &&
      !effectiveSpotlightOffline
    ) {
      setActionError(null);
    }
  }, [effectiveSpotlightId, effectiveSpotlightOffline]);

  // Recover DOM focus if a keyed stream card at the current (zone, index) was swapped out
  // or a focused hero action button re-enables after completing a busy mutation.
  useEffect(() => {
    if (!isZoneFocusEnabled) {
      return;
    }
    const el = localElementsRef.current.get(`${activeZone}\0${activeIndex}`) ?? null;
    focusDomElement(el);
  }, [isZoneFocusEnabled, activeZone, activeIndex, streams, busyAction]);

  // Close inline quality pills on ArrowUp/ArrowDown and return focus to Quality button.
  useEffect(() => {
    if (!activeQualityPickerOpen || activeModalOpen || activeDeleteTarget) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) {
        return;
      }
      const action = normalizeRemoteKey(event);
      if (action === "up" || action === "down") {
        event.preventDefault();
        setQualityPickerOpen(false);
        setFocus("hero-actions", 1);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [activeQualityPickerOpen, activeModalOpen, activeDeleteTarget, setFocus]);

  const theme = useMemo(
    () => (spotlightedStream ? resolvePlatformTheme(spotlightedStream) : null),
    [spotlightedStream],
  );

  const accentColor = theme?.accent ?? "#38bdf8";
  const contrastColor = theme?.accentContrast ?? "#05070c";

  const brandDotStyle = useMemo(() => ({ backgroundColor: accentColor }), [accentColor]);
  const platformBadgeStyle = useMemo(
    () => ({ backgroundColor: accentColor, color: contrastColor }),
    [accentColor, contrastColor],
  );
  const watchBtnStyle = useMemo(
    () =>
      ({
        "--spotlight-accent": accentColor,
        "--spotlight-contrast": contrastColor,
      }) as CSSProperties,
    [accentColor, contrastColor],
  );

  const spotlightQualityOptions = useMemo(
    () =>
      spotlightedStream
        ? buildQualityOptions(
            spotlightedStream.last_metadata?.available_qualities,
            spotlightedStream.quality,
          )
        : [],
    [spotlightedStream],
  );

  const heroSubtitle = useMemo(() => {
    if (!spotlightedStream) {
      return "";
    }
    const title = spotlightedStream.last_metadata?.title?.trim();
    if (title) {
      return title;
    }
    const author = spotlightedStream.last_metadata?.author?.trim();
    if (author && author !== spotlightedStream.name) {
      return author;
    }
    return spotlightedStream.url;
  }, [spotlightedStream]);

  const heroFocusProps = (index: number) => ({
    ref: bindElement("hero-actions", index),
    onFocus: () => {
      if (
        modalOverlayOpenRef.current ||
        (focusedZoneStateRef.current.zoneId === "hero-actions" &&
          focusedZoneStateRef.current.index === index)
      ) {
        return;
      }
      focusHeroButton(index);
    },
    onMouseEnter: () => focusHeroButton(index),
  });

  const displayedError =
    actionError ?? (spotlightedStream?.is_offline ? "Stream is offline" : null);

  return (
    <div
      className={`tv-home${quickPlayStreams.length > 0 ? " tv-home--has-quickplay" : ""}`}
      data-platform={theme ? theme.key : "empty"}
    >
      {isZoneFocusEnabled && (
        <ChannelTuner streams={streams} previousId={previousId} onTune={onWatch} />
      )}
      <TvSpotlightBackdrop themes={allStreamThemes} activeTheme={theme} />

      <header className="tv-topbar">
        <div className="tv-topbar__left">
          <span className="tv-brand">
            <span className="tv-brand__dot" style={brandDotStyle} aria-hidden="true" />
            <span>streamlink-web</span>
          </span>
          <span className={`tv-conn-pill ${connected ? "is-connected" : "is-disconnected"}`}>
            {connected ? (
              <Wifi size={15} aria-hidden="true" />
            ) : (
              <WifiOff size={15} aria-hidden="true" />
            )}
            <span>{connected ? "Connected" : "Reconnecting"}</span>
          </span>
        </div>

        <div className="tv-topbar__right">
          <ModeToggle
            tvMode={tvMode}
            onToggle={onToggleTvMode}
            focused={isFocused("top-bar", 0)}
            buttonRef={bindElement("top-bar", 0)}
            onPointerFocus={() => {
              if (modalOverlayOpenRef.current) {
                return;
              }
              setQualityPickerOpen(false);
              if (
                focusedZoneStateRef.current.zoneId === "top-bar" &&
                focusedZoneStateRef.current.index === 0
              ) {
                return;
              }
              setFocus("top-bar", 0);
            }}
          />
          <time className="tv-clock" aria-label="Local time">
            {clockText}
          </time>
        </div>
      </header>

      {quickPlayStreams.length > 0 && (
        <section className="tv-quickplay" aria-label="Quick Play">
          <div className="tv-section-header">
            <h2 className="tv-section-title">
              <Zap size={16} aria-hidden="true" />
              <span>Quick Play</span>
            </h2>
            <span className="tv-section-count">{quickPlayStreams.length}</span>
          </div>
          <CarouselRail
            className="tv-qp-carousel"
            viewportClassName="tv-qp-list"
            trackClassName="tv-qp-list__track"
            itemCount={quickPlayCards.length}
            edgeMargin={56}
            endPad={16}
          >
            {quickPlayCards.map(({ stream, theme: qpTheme, cardStyle }, index) => (
              <TvQuickPlayCard
                key={stream.id}
                stream={stream}
                theme={qpTheme}
                cardStyle={cardStyle}
                index={index}
                focused={isFocused("quick-play-rail", index)}
                buttonRef={bindElement("quick-play-rail", index)}
                onWatch={onWatch}
                onCardFocus={handleQuickPlayCardFocus}
                onCardHover={handleQuickPlayCardHover}
              />
            ))}
          </CarouselRail>
        </section>
      )}

      <section className="tv-hero" aria-label="Spotlight">
        {spotlightedStream && theme ? (
          <>
            <div className="tv-hero__meta">
              <span className="tv-platform-badge" style={platformBadgeStyle}>
                {theme.label}
              </span>
              {spotlightedStream.channel_number != null && (
                <span className="tv-hero-pill">CH {spotlightedStream.channel_number}</span>
              )}
              {!spotlightedStream.is_favorite && (
                <span className="tv-hero-pill tv-hero-pill--qp">Quick Play</span>
              )}
              {spotlightedStream.last_metadata?.category && (
                <span className="tv-hero-pill">{spotlightedStream.last_metadata.category}</span>
              )}
              <span className="tv-hero-pill">{spotlightedStream.quality}</span>
              <span
                className={`tv-hero-pill${spotlightedStream.viewer_count > 0 ? " tv-hero-pill--live" : ""}`}
              >
                <Users size={15} aria-hidden="true" />
                <span>{spotlightedStream.viewer_count} watching</span>
              </span>
            </div>

            <h1 className="tv-hero__title">{spotlightedStream.name}</h1>
            <p className="tv-hero__subtitle">{heroSubtitle}</p>

            <div className="tv-hero__actions">
              <button
                {...heroFocusProps(0)}
                type="button"
                style={watchBtnStyle}
                className={`cinema-btn tv-hero__watch-btn cinema-focusable${isFocused("hero-actions", 0) ? " is-focused" : ""}`}
                onClick={() => {
                  focusHeroButton(0);
                  activateHeroAction(spotlightedStream, 0, false);
                }}
              >
                <Play size={18} aria-hidden="true" />
                <span>Watch Now</span>
              </button>

              <button
                {...heroFocusProps(1)}
                type="button"
                aria-expanded={activeQualityPickerOpen}
                aria-busy={busyAction === "quality"}
                className={`cinema-btn cinema-btn--secondary cinema-focusable${isFocused("hero-actions", 1) ? " is-focused" : ""}`}
                onClick={() => {
                  focusHeroButton(1);
                  activateHeroAction(spotlightedStream, 1, true);
                }}
              >
                <SlidersHorizontal size={18} aria-hidden="true" />
                <span>Quality: {spotlightedStream.quality}</span>
              </button>

              {spotlightedStream.is_favorite ? (
                <>
                  <button
                    {...heroFocusProps(2)}
                    type="button"
                    disabled={busyAction === "probe"}
                    aria-busy={busyAction === "probe"}
                    className={`cinema-btn cinema-btn--secondary cinema-focusable${isFocused("hero-actions", 2) ? " is-focused" : ""}`}
                    onClick={() => {
                      focusHeroButton(2);
                      activateHeroAction(spotlightedStream, 2, false);
                    }}
                  >
                    <RefreshCw size={18} aria-hidden="true" />
                    <span>Refresh</span>
                  </button>

                  <button
                    {...heroFocusProps(3)}
                    type="button"
                    className={`cinema-btn cinema-btn--secondary cinema-focusable${isFocused("hero-actions", 3) ? " is-focused" : ""}`}
                    onClick={() => {
                      focusHeroButton(3);
                      activateHeroAction(spotlightedStream, 3, false);
                    }}
                  >
                    <Pencil size={18} aria-hidden="true" />
                    <span>Edit</span>
                  </button>

                  <button
                    {...heroFocusProps(4)}
                    type="button"
                    aria-busy={busyAction === "delete"}
                    className={`cinema-btn cinema-btn--danger cinema-focusable${isFocused("hero-actions", 4) ? " is-focused" : ""}`}
                    onClick={() => {
                      focusHeroButton(4);
                      activateHeroAction(spotlightedStream, 4, false);
                    }}
                  >
                    <Trash2 size={18} aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    {...heroFocusProps(2)}
                    type="button"
                    aria-busy={busyAction === "promote"}
                    className={`cinema-btn cinema-btn--secondary cinema-focusable${isFocused("hero-actions", 2) ? " is-focused" : ""}`}
                    onClick={() => {
                      focusHeroButton(2);
                      activateHeroAction(spotlightedStream, 2, false);
                    }}
                  >
                    <BookmarkPlus size={18} aria-hidden="true" />
                    <span>Save as Favorite</span>
                  </button>

                  <button
                    {...heroFocusProps(3)}
                    type="button"
                    aria-busy={busyAction === "remove"}
                    className={`cinema-btn cinema-btn--danger cinema-focusable${isFocused("hero-actions", 3) ? " is-focused" : ""}`}
                    onClick={() => {
                      focusHeroButton(3);
                      activateHeroAction(spotlightedStream, 3, false);
                    }}
                  >
                    <Trash2 size={18} aria-hidden="true" />
                    <span>Remove</span>
                  </button>
                </>
              )}
            </div>

            {activeQualityPickerOpen && (
              <div className="tv-hero__quality-pills">
                <PillSelector
                  key={spotlightedStream.id}
                  label="Quality"
                  options={spotlightQualityOptions}
                  value={spotlightedStream.quality}
                  active={activeQualityPickerOpen && !activeModalOpen && !activeDeleteTarget}
                  onSelect={(nextQuality) => {
                    setQualityPickerOpen(false);
                    setFocus("hero-actions", 1);
                    if (nextQuality !== spotlightedStream.quality) {
                      void runStreamMutation(
                        spotlightedStream.id,
                        "quality",
                        "Failed to update quality",
                        () => updateStream(spotlightedStream.id, { quality: nextQuality }),
                      );
                    }
                  }}
                  onClose={() => {
                    setQualityPickerOpen(false);
                    setFocus("hero-actions", 1);
                  }}
                />
              </div>
            )}
          </>
        ) : (
          <>
            <div className="tv-hero__meta">
              <span className="tv-hero-pill tv-hero-pill--qp">Cinema Spotlight</span>
            </div>
            <h1 className="tv-hero__title">Add a Favorite Channel</h1>
            <p className="tv-hero__subtitle">
              {streams.length === 0
                ? "Press OK on + Add Favorite below to add a channel, or send a Quick Play stream from your phone or browser."
                : "Press OK on + Add Favorite below to configure a new channel URL and default quality."}
            </p>
            {lanUrls.length > 0 && (
              <div className="tv-lan-list">
                <span className="tv-lan-label">Open on phone or desktop:</span>
                {lanUrls.map((lanUrl) => (
                  <span key={lanUrl} className="tv-lan-badge">
                    {lanUrl}
                  </span>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      {displayedError && (
        <div role="alert" className="cinema-alert cinema-alert--error tv-home__error">
          <AlertCircle size={18} aria-hidden="true" />
          <span>{displayedError}</span>
        </div>
      )}

      <section className="tv-favorites" aria-label="Favorites">
        <div className="tv-section-header">
          <h2 className="tv-section-title">
            <span>Favorites</span>
          </h2>
          <span className="tv-section-count">{favorites.length}</span>
        </div>

        <CarouselRail
          className="tv-rail-carousel"
          viewportClassName="tv-rail"
          trackClassName="tv-rail__track"
          itemCount={favorites.length + 1}
          edgeMargin={64}
          endPad={18}
        >
          {favoriteCards.map(({ stream, theme: cardTheme, cardStyle }, index) => (
            <TvFavoriteCard
              key={stream.id}
              stream={stream}
              theme={cardTheme}
              cardStyle={cardStyle}
              index={index}
              focused={isFocused("favorites-rail", index)}
              buttonRef={bindElement("favorites-rail", index)}
              onWatch={onWatch}
              onCardFocus={handleFavoriteCardFocus}
              onCardHover={handleFavoriteCardHover}
            />
          ))}

          <button
            ref={bindElement("favorites-rail", favorites.length)}
            type="button"
            className={`tv-card tv-card--add cinema-focusable${isFocused("favorites-rail", favorites.length) ? " is-focused" : ""}`}
            onClick={() => {
              focusRailItem("favorites-rail", favorites.length, null);
              openAddModal();
            }}
            onFocus={() => {
              if (
                modalOverlayOpenRef.current ||
                (focusedZoneStateRef.current.zoneId === "favorites-rail" &&
                  focusedZoneStateRef.current.index === favorites.length)
              ) {
                return;
              }
              focusRailItem("favorites-rail", favorites.length, null);
            }}
            onMouseEnter={() => focusRailItem("favorites-rail", favorites.length, null)}
          >
            <span className="tv-card--add__icon" aria-hidden="true">
              <Plus size={22} />
            </span>
            <span className="tv-card--add__label">+ Add Favorite</span>
          </button>
        </CarouselRail>
      </section>

      <FavoriteModal
        favorites={favorites}
        opened={activeModalOpen}
        onClose={() => {
          modalModeRef.current = null;
          setModalOpen(false);
          setEditingStream(null);
        }}
        stream={editingStream}
        onSaved={(saved) => {
          if (editingStream !== null || modalModeRef.current === "edit") {
            return;
          }
          const savedIdx = latestCallbacksRef.current.favorites.findIndex(
            (stream) => stream.id === saved.id,
          );
          if (savedIdx >= 0) {
            pendingFocusIdRef.current = null;
            setSpotlightedStreamId(saved.id);
            setFocus("favorites-rail", savedIdx);
            return;
          }
          pendingFocusIdRef.current = saved.id;
        }}
        tvMode={true}
      />

      <ConfirmDialog
        opened={activeDeleteTarget !== null}
        title="Delete Favorite"
        message={`Delete "${activeDeleteTarget?.name ?? ""}"?`}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        danger={true}
        busy={busyAction === "delete"}
        onCancel={() => {
          if (busyAction !== "delete") {
            setDeleteTarget(null);
          }
        }}
        onConfirm={() => {
          const target = activeDeleteTarget;
          if (!target || busyAction === "delete") {
            return;
          }
          void (async () => {
            await runStreamMutation(target.id, "delete", "Failed to delete favorite", () =>
              deleteStream(target.id),
            );
            setDeleteTarget(null);
          })();
        }}
      />
    </div>
  );
}
