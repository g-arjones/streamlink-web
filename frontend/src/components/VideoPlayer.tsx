import "../styles/primitives.css";
import "../styles/video-player.css";
import { AlertCircle, ArrowLeft, Loader2, RotateCw, Volume2 } from "lucide-react";
import Hls from "hls.js";
import {
  liveSyncConfig,
  suspendLiveSync,
  restoreLiveSync,
  pauseExpired,
} from "../playback/liveSync";
import mpegts from "mpegts.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
} from "react";
import { probeStream } from "../api/client";
import type { StreamView } from "../api/types";
import { useFullscreen } from "../mode/useFullscreen";
import { isTextInputTarget, normalizeRemoteKey } from "../navigation/remoteKeys";
import { detectBrowserPlaybackEngine, type PlaybackEngine } from "../playback/selectPlayback";
import { resolvePlatformTheme } from "../theme/platformTheme";
import { ChannelTuner } from "./ChannelTuner";
import { orderChannels } from "./ChannelStrip";
import { PillSelector } from "./PillSelector";
import { PlayerOsd, buildOsdButtonOrder } from "./PlayerOsd";
import {
  ACTIVE_STALL_TIMEOUT_MS,
  HEALTHY_PLAYBACK_RESET_MS,
  HLS_STARTUP_STALL_TIMEOUT_MS,
  MAX_RECONNECT_ATTEMPTS,
  STARTUP_STALL_TIMEOUT_MS,
  type TerminalPlayerError,
  classifyMpegtsError,
  classifyPlaybackHttpStatus,
  classifyNativeProbeError,
  classifyNativeProbeQuality,
  computeReconnectDelayMs,
  findNextBufferedRangeStart,
  formatMpegtsError,
} from "./playerRecovery";
import { buildQualityOptions } from "./streamHelpers";

type MpegtsPlayer = ReturnType<typeof mpegts.createPlayer>;
type TerminalFocusRow = "quality" | "actions";

const OSD_AUTO_HIDE_MS = 5000;
const DEFAULT_OSD_FOCUS_INDEX = 1; // Pause / Play

export interface PlaybackStats {
  width: number;
  height: number;
  latencySeconds?: number;
  bufferedSeconds: number | null;
  speedKbps: number | null;
}

interface ReconnectState {
  attempt: number;
  reason: string;
}

export interface VideoPlayerProps {
  stream: StreamView;
  streams?: StreamView[];
  initialQuality?: string | null;
  tvMode?: boolean;
  onBack: () => void;
  previousId?: string | null;
  onSwitchStream?: (streamId: string) => void;
}

function getBufferedAhead(video: HTMLVideoElement): number | null {
  const { buffered, currentTime } = video;
  if (!buffered || buffered.length === 0) {
    return null;
  }
  for (let i = 0; i < buffered.length; i += 1) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (currentTime >= start - 0.5 && currentTime <= end + 0.5) {
      return Math.max(0, end - currentTime);
    }
  }
  return Math.max(0, buffered.end(buffered.length - 1) - currentTime);
}

function isNotAllowedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: unknown }).name === "NotAllowedError"
  );
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName.toLowerCase();
  if (
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    tag === "button" ||
    target.isContentEditable
  ) {
    return true;
  }
  return (
    target.closest("button, input, textarea, select, [role='option'], [role='listbox']") !== null
  );
}

function isRangeInputTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement && target.type.toLowerCase() === "range";
}

function destroyMpegtsPlayer(player: MpegtsPlayer): void {
  try {
    player.pause();
  } catch {
    // Ignore pause errors during teardown.
  }
  try {
    player.unload();
  } catch {
    // Ignore unload errors during teardown.
  }
  try {
    player.detachMediaElement();
  } catch {
    // Ignore detach errors during teardown.
  }
  try {
    player.destroy();
  } catch {
    // Ignore destroy errors during teardown.
  }
}

export function VideoPlayer({
  stream,
  streams = [],
  initialQuality,
  tvMode = false,
  onBack,
  onSwitchStream,
  previousId,
}: VideoPlayerProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const unmuteButtonRef = useRef<HTMLButtonElement | null>(null);
  const reconnectNowButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const terminalBackButtonRef = useRef<HTMLButtonElement | null>(null);

  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const sessionDeadRef = useRef(false);
  const terminalErrorRef = useRef<TerminalPlayerError | null>(null);
  const nativeProbedRef = useRef(false);
  const streamQualityRef = useRef(stream.quality);
  streamQualityRef.current = stream.quality;
  const lastMouseMoveAtRef = useRef(0);

  const [selectedQuality, setSelectedQuality] = useState<string>(
    () => initialQuality?.trim() || stream.quality.trim() || "best",
  );
  const [probedQualities, setProbedQualities] = useState<string[] | null>(null);
  const [osdVisible, setOsdVisible] = useState(true);
  const [qualityPickerOpen, setQualityPickerOpen] = useState(false);
  const [channelStripOpen, setChannelStripOpen] = useState(false);
  const [osdFocusIndex, setOsdFocusIndex] = useState(DEFAULT_OSD_FOCUS_INDEX);
  const [bannerFocused, setBannerFocused] = useState(false);
  const [osdActivityTick, setOsdActivityTick] = useState(0);

  const [delayed, setDelayed] = useState(false);
  const goLiveRef = useRef<(() => void) | null>(null);
  const handleGoLive = useCallback(() => goLiveRef.current?.(), []);
  const [isPaused, setIsPaused] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const { isFullscreen, fullscreenEnabled, toggleFullscreen } = useFullscreen();
  const [needsUnmute, setNeedsUnmute] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [reconnectState, setReconnectState] = useState<ReconnectState | null>(null);
  const [terminalError, setTerminalError] = useState<TerminalPlayerError | null>(null);
  const [terminalFocusRow, setTerminalFocusRow] = useState<TerminalFocusRow>("actions");
  const [terminalActionIndex, setTerminalActionIndex] = useState<0 | 1>(0);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [stats, setStats] = useState<PlaybackStats>({
    width: 0,
    height: 0,
    bufferedSeconds: null,
    speedKbps: null,
  });

  const theme = useMemo(() => resolvePlatformTheme(stream), [stream]);
  const playerStyle = useMemo(
    () =>
      ({
        "--player-accent": theme.accent,
        "--player-contrast": theme.accentContrast,
        "--player-glow": theme.glowTint,
      }) as CSSProperties,
    [theme],
  );

  const orderedChannels = useMemo(() => {
    if (streams.length === 0) {
      return [stream];
    }
    const ordered = orderChannels(streams);
    return ordered.some((candidate) => candidate.id === stream.id) ? ordered : [stream, ...ordered];
  }, [streams, stream]);

  const canSwitchChannels = orderedChannels.length > 1;
  const canFullscreen = fullscreenEnabled || !tvMode;
  const osdButtonOrder = useMemo(
    () => buildOsdButtonOrder(canSwitchChannels, canFullscreen, delayed),
    [canSwitchChannels, canFullscreen, delayed],
  );

  const bumpOsdActivity = useCallback(() => {
    setOsdActivityTick((tick) => tick + 1);
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const resetRecoveryState = useCallback(() => {
    clearReconnectTimer();
    reconnectAttemptRef.current = 0;
    sessionDeadRef.current = false;
    terminalErrorRef.current = null;
    nativeProbedRef.current = false;
    setProbedQualities(null);
    setPlayerError(null);
    setReconnectState(null);
    setTerminalError(null);
    setTerminalActionIndex(0);
    setTerminalFocusRow("actions");
    setBannerFocused(false);
  }, [clearReconnectTimer]);

  const triggerImmediateReconnect = useCallback(() => {
    resetRecoveryState();
    setIsPaused(false);
    setReloadNonce((n) => n + 1);
  }, [resetRecoveryState]);

  const prevRouteRef = useRef({
    streamId: stream.id,
    initialQuality: initialQuality ?? null,
  });
  useEffect(() => {
    const nextInitial = initialQuality ?? null;
    if (
      prevRouteRef.current.streamId !== stream.id ||
      prevRouteRef.current.initialQuality !== nextInitial
    ) {
      prevRouteRef.current = { streamId: stream.id, initialQuality: nextInitial };
      setSelectedQuality(nextInitial?.trim() || streamQualityRef.current.trim() || "best");
    }
  }, [stream.id, initialQuality]);

  useEffect(() => {
    setProbedQualities(null);
  }, [stream.id, stream.last_metadata?.probed_at]);

  // Reset OSD/drawer state if stream changes in-place without unmounting.
  useEffect(() => {
    setOsdVisible(true);
    setQualityPickerOpen(false);
    setChannelStripOpen(false);
    setOsdFocusIndex(DEFAULT_OSD_FOCUS_INDEX);
    setBannerFocused(false);
    setIsPaused(false);
    bumpOsdActivity();
  }, [stream.id, bumpOsdActivity]);

  useEffect(() => {
    resetRecoveryState();
  }, [stream.id, stream.stream_url, stream.hls_url, selectedQuality, resetRecoveryState]);

  // Reset sub-drawers when OSD hides or terminal error takes over.
  useEffect(() => {
    if (!osdVisible || terminalError !== null) {
      setQualityPickerOpen(false);
      setChannelStripOpen(false);
      setBannerFocused(false);
    }
  }, [osdVisible, terminalError]);

  // If the channel list shrinks to 1 over WebSocket, close any open Channel Strip.
  useEffect(() => {
    if (!canSwitchChannels && channelStripOpen) {
      setChannelStripOpen(false);
    }
  }, [canSwitchChannels, channelStripOpen]);

  // Keep focused button index clamped if optional buttons appear/disappear.
  useEffect(() => {
    setOsdFocusIndex((prev) => Math.max(0, Math.min(prev, osdButtonOrder.length - 1)));
  }, [osdButtonOrder.length]);

  // Clear DOM focus out of hidden OSD controls so Enter/Space never click hidden buttons.
  useEffect(() => {
    if (!osdVisible && terminalError === null && !needsUnmute) {
      const container = containerRef.current;
      const activeEl = document.activeElement;
      if (container && activeEl instanceof HTMLElement && activeEl !== container) {
        activeEl.blur();
      }
    }
  }, [osdVisible, terminalError, needsUnmute]);

  // Auto-hide OSD after 5s of active unpaused playback without open drawers/overlays.
  const hasReconnectBanner = Boolean(playerError || reconnectState);
  const shouldPinOsd =
    terminalError !== null ||
    isPaused ||
    qualityPickerOpen ||
    channelStripOpen ||
    needsUnmute ||
    hasReconnectBanner;

  useEffect(() => {
    if (!hasReconnectBanner && bannerFocused) {
      setBannerFocused(false);
    }
  }, [hasReconnectBanner, bannerFocused]);

  useEffect(() => {
    if (!osdVisible || shouldPinOsd) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOsdVisible(false);
    }, OSD_AUTO_HIDE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [osdVisible, shouldPinOsd, osdActivityTick]);

  useEffect(() => {
    if (terminalError === null || terminalFocusRow !== "actions") {
      return;
    }
    const target =
      terminalActionIndex === 0 ? retryButtonRef.current : terminalBackButtonRef.current;
    if (target && document.activeElement !== target) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
    }
  }, [terminalError, terminalFocusRow, terminalActionIndex]);

  useEffect(() => {
    if (terminalError === null && bannerFocused && hasReconnectBanner) {
      const target = reconnectNowButtonRef.current;
      if (target && document.activeElement !== target) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
      }
    }
  }, [terminalError, bannerFocused, hasReconnectBanner]);

  // Playback & recovery engine (auto-selected MPEG-TS MSE / native TS / native HLS + 5-attempt backoff + stall watchdog).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }

    let disposed = false;
    let hlsPlayer: Hls | null = null;
    let timeShifted = false;
    let pausePosition: number | null = null;
    let mpegtsPlayer: MpegtsPlayer | null = null;
    let statsTimer: number | null = null;
    let probingNativeError = false;
    let hlsReleased = false;
    let releaseUrl: string | null = null;
    clearReconnectTimer();
    sessionDeadRef.current = false;

    const engine: PlaybackEngine = detectBrowserPlaybackEngine(
      video,
      Boolean(mpegts.getFeatureList?.().mseLivePlayback),
      stream.hls_live_sync_seconds === undefined
        ? undefined
        : stream.hls_live_sync_seconds !== null,
      Hls.isSupported(),
    );
    const isMpegtsEngine = engine === "mpegts";
    const startupStallTimeoutMs =
      engine === "native_hls" || engine === "hlsjs"
        ? HLS_STARTUP_STALL_TIMEOUT_MS
        : STARTUP_STALL_TIMEOUT_MS;
    const encodedQuality = encodeURIComponent(selectedQuality);
    const tsStreamUrl = `${stream.stream_url}${stream.stream_url.includes("?") ? "&" : "?"}quality=${encodedQuality}`;

    const releaseHls = () => {
      if (hlsReleased || releaseUrl === null) {
        return;
      }
      hlsReleased = true;
      let sent = false;
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        try {
          sent = navigator.sendBeacon(releaseUrl);
        } catch {
          sent = false;
        }
      }
      if (!sent && typeof fetch === "function") {
        void fetch(releaseUrl, { method: "POST", keepalive: true }).catch(() => {});
      }
    };

    let hasPlayed = false;
    let lastTime = video.currentTime || 0;
    let lastProgressAt = Date.now();
    let healthySince: number | null = null;
    let lastGapJumpStart: number | null = null;

    const updateVideoStats = () => {
      if (disposed) {
        return;
      }
      const bufferedSeconds = getBufferedAhead(video);
      setStats((prev) => ({
        ...prev,
        width: video.videoWidth || prev.width,
        height: video.videoHeight || prev.height,
        bufferedSeconds,
        latencySeconds: hlsPlayer?.latency,
      }));
    };

    const handleTerminalError = (err: TerminalPlayerError) => {
      if (disposed || terminalErrorRef.current !== null) {
        return;
      }
      clearReconnectTimer();
      if (statsTimer !== null) {
        window.clearInterval(statsTimer);
        statsTimer = null;
      }
      sessionDeadRef.current = true;
      terminalErrorRef.current = err;
      healthySince = null;
      if (hlsPlayer) {
        hlsPlayer.destroy();
        hlsPlayer = null;
      } else if (mpegtsPlayer) {
        const active = mpegtsPlayer;
        mpegtsPlayer = null;
        destroyMpegtsPlayer(active);
      } else {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      releaseHls();
      setNeedsUnmute(false);
      setPlayerError(null);
      setReconnectState(null);
      setTerminalActionIndex(0);
      setTerminalFocusRow(err.kind === "quality_unavailable" ? "quality" : "actions");
      setTerminalError(err);
    };

    const scheduleReconnect = (reason: string, fatalErrorMessage?: string) => {
      if (disposed || terminalErrorRef.current !== null) {
        return;
      }
      sessionDeadRef.current = true;
      healthySince = null;
      if (pausePosition !== null && video.paused) return;
      if (reconnectTimerRef.current !== null) {
        if (fatalErrorMessage) {
          setPlayerError(fatalErrorMessage);
        }
        return;
      }
      if (reconnectAttemptRef.current >= MAX_RECONNECT_ATTEMPTS) {
        const baseMessage = fatalErrorMessage ?? reason;
        const offlineSuffix =
          typeof navigator !== "undefined" && navigator.onLine === false
            ? " (Network appears offline — will retry automatically when back online.)"
            : "";
        handleTerminalError({
          kind: "retry_exhausted",
          headline: "Could not connect to stream",
          message: `${baseMessage} — Stopped retrying after ${MAX_RECONNECT_ATTEMPTS} attempts.${offlineSuffix}`,
        });
        return;
      }
      if (fatalErrorMessage) {
        setPlayerError(fatalErrorMessage);
      }
      const delay = computeReconnectDelayMs(reconnectAttemptRef.current);
      reconnectAttemptRef.current += 1;
      setReconnectState({ attempt: reconnectAttemptRef.current, reason });
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!disposed && terminalErrorRef.current === null) {
          setReloadNonce((n) => n + 1);
        }
      }, delay);
    };

    const notePlaybackProgress = (now: number, currentTime: number) => {
      lastTime = currentTime;
      lastProgressAt = now;
      lastGapJumpStart = null;
      if (!hasPlayed) {
        hasPlayed = true;
        setPlayerError(null);
        setReconnectState(null);
      }
      if (healthySince === null) {
        healthySince = now;
      } else if (now - healthySince >= HEALTHY_PLAYBACK_RESET_MS) {
        reconnectAttemptRef.current = 0;
        nativeProbedRef.current = false;
      }
    };

    const handleVolumeChange = () => {
      setIsMuted(video.muted);
      if (typeof video.volume === "number" && Number.isFinite(video.volume)) {
        setVolume(video.volume);
      }
      if (!video.muted) {
        setNeedsUnmute(false);
      }
    };

    const handleVideoError = () => {
      if (disposed || terminalErrorRef.current !== null) {
        return;
      }
      if (!isMpegtsEngine && engine !== "hlsjs") {
        const errorMsg = "Stream playback failed. Try reloading or switching quality.";
        if (probingNativeError) {
          return;
        }
        if (!nativeProbedRef.current) {
          nativeProbedRef.current = true;
          probingNativeError = true;
          sessionDeadRef.current = true;
          healthySince = null;
          Promise.resolve(probeStream(stream.id))
            .then((updated) => {
              probingNativeError = false;
              if (disposed || terminalErrorRef.current !== null) {
                return;
              }
              if (updated?.last_metadata) {
                const terminal = classifyNativeProbeQuality(
                  updated.last_metadata.available_qualities,
                  selectedQuality,
                );
                if (terminal) {
                  setProbedQualities(updated.last_metadata.available_qualities);
                  handleTerminalError(terminal);
                  return;
                }
              }
              scheduleReconnect("Playback error", errorMsg);
            })
            .catch((err: unknown) => {
              probingNativeError = false;
              if (disposed || terminalErrorRef.current !== null) {
                return;
              }
              const terminal = classifyNativeProbeError(err);
              if (terminal) {
                handleTerminalError(terminal);
                return;
              }
              scheduleReconnect("Playback error", errorMsg);
            });
          return;
        }
        scheduleReconnect("Playback error", errorMsg);
        return;
      }
      if (video.error) {
        const detail = video.error.message || `Video playback error (code ${video.error.code})`;
        scheduleReconnect("Playback error", detail);
      }
    };

    const handleVideoSeeked = () => {
      if (disposed || sessionDeadRef.current || terminalErrorRef.current !== null) {
        return;
      }
      const currentTime = video.currentTime;
      if (lastGapJumpStart !== null && Math.abs(currentTime - (lastGapJumpStart + 0.05)) > 0.2) {
        lastGapJumpStart = null;
      }
      lastTime = currentTime;
      lastProgressAt = Date.now();
    };

    const handleVideoEnded = () => {
      if (disposed || terminalErrorRef.current !== null) {
        return;
      }
      scheduleReconnect("Stream ended unexpectedly");
    };

    const returnToLive = () => {
      if (!hlsPlayer || disposed) return;
      timeShifted = false;
      pausePosition = null;
      setDelayed(false);
      restoreLiveSync(hlsPlayer, video);
      lastProgressAt = Date.now();
    };

    goLiveRef.current = () => {
      if (sessionDeadRef.current) {
        triggerImmediateReconnect();
        return;
      }
      returnToLive();
      if (video.paused) void video.play().catch(() => {});
    };

    const handleVideoPlay = () => {
      if (disposed || terminalErrorRef.current !== null) {
        return;
      }
      setIsPaused(false);
      if (sessionDeadRef.current || video.ended || reconnectTimerRef.current !== null) {
        triggerImmediateReconnect();
        return;
      }
      if (hlsPlayer && timeShifted && pausePosition !== null) {
        // hls.js may already have moved an expired playhead on playlist refresh.
        if (Math.abs(video.currentTime - pausePosition) > 0.5 || pauseExpired(hlsPlayer, video)) {
          returnToLive();
        }
        pausePosition = null;
      }
      lastProgressAt = Date.now();
    };

    const handleVideoPlaying = () => {
      if (disposed || sessionDeadRef.current || terminalErrorRef.current !== null) {
        return;
      }
      setIsPaused(false);
      const now = Date.now();
      hasPlayed = true;
      lastTime = video.currentTime;
      lastProgressAt = now;
      if (healthySince === null) {
        healthySince = now;
      }
      setPlayerError(null);
      setReconnectState(null);
    };

    const handleVideoPause = () => {
      if (disposed || terminalErrorRef.current !== null) {
        return;
      }
      if (hlsPlayer && hasPlayed && !sessionDeadRef.current && !video.ended && !video.error) {
        timeShifted = true;
        pausePosition = video.currentTime;
        suspendLiveSync(hlsPlayer, video);
        setDelayed(true);
      }
      setIsPaused(true);
      healthySince = null;
      lastProgressAt = Date.now();
    };

    const handleTimeUpdate = () => {
      if (disposed || terminalErrorRef.current !== null) {
        return;
      }
      updateVideoStats();
      if (sessionDeadRef.current || video.paused || video.ended) {
        return;
      }
      const currentTime = video.currentTime;
      if (currentTime > lastTime + 0.01) {
        notePlaybackProgress(Date.now(), currentTime);
      }
    };

    const handleWindowOnline = () => {
      if (disposed) {
        return;
      }
      if (
        terminalErrorRef.current !== null &&
        terminalErrorRef.current.kind !== "retry_exhausted"
      ) {
        return;
      }
      if (
        sessionDeadRef.current ||
        reconnectTimerRef.current !== null ||
        terminalErrorRef.current?.kind === "retry_exhausted"
      ) {
        triggerImmediateReconnect();
      }
    };

    setNeedsUnmute(false);
    setIsMuted(false);
    setIsPaused(false);
    setDelayed(false);
    video.playbackRate = 1;
    setStats({ width: 0, height: 0, bufferedSeconds: null, speedKbps: null });

    video.addEventListener("volumechange", handleVolumeChange);
    video.addEventListener("loadedmetadata", updateVideoStats);
    video.addEventListener("resize", updateVideoStats);
    video.addEventListener("progress", updateVideoStats);
    video.addEventListener("timeupdate", handleTimeUpdate);
    video.addEventListener("play", handleVideoPlay);
    video.addEventListener("playing", handleVideoPlaying);
    video.addEventListener("pause", handleVideoPause);
    video.addEventListener("seeked", handleVideoSeeked);
    video.addEventListener("ended", handleVideoEnded);
    video.addEventListener("error", handleVideoError);
    window.addEventListener("online", handleWindowOnline);

    statsTimer = window.setInterval(() => {
      if (disposed || terminalErrorRef.current !== null) {
        return;
      }
      updateVideoStats();
      if (sessionDeadRef.current || video.ended) {
        return;
      }
      const now = Date.now();
      if (video.paused) {
        lastProgressAt = now;
        healthySince = null;
        return;
      }
      const currentTime = video.currentTime;
      if (currentTime > lastTime + 0.01) {
        notePlaybackProgress(now, currentTime);
        return;
      }
      if (!hasPlayed) {
        if (now - lastProgressAt >= startupStallTimeoutMs) {
          scheduleReconnect("Stream startup timed out");
        }
        return;
      }
      if (
        now - lastProgressAt >=
        (hlsPlayer ? HLS_STARTUP_STALL_TIMEOUT_MS : ACTIVE_STALL_TIMEOUT_MS)
      ) {
        healthySince = null;
        const nextStart = findNextBufferedRangeStart(video.buffered, currentTime);
        if (nextStart !== null && lastGapJumpStart !== nextStart) {
          lastGapJumpStart = nextStart;
          video.currentTime = nextStart + 0.05;
          lastTime = video.currentTime;
          lastProgressAt = now;
          return;
        }
        scheduleReconnect("Playback stalled");
      }
    }, 1000);

    const startPlayback = async (invokePlay: () => Promise<void> | void) => {
      video.muted = false;
      setIsMuted(false);
      const playOnce = async () => {
        const result = invokePlay();
        if (result && typeof (result as Promise<void>).then === "function") {
          await result;
        } else {
          await video.play();
        }
      };

      try {
        await playOnce();
      } catch (err) {
        if (disposed || terminalErrorRef.current !== null) {
          return;
        }
        if (isNotAllowedError(err)) {
          video.muted = true;
          setIsMuted(true);
          setNeedsUnmute(true);
          try {
            await playOnce();
          } catch {
            // Muted autoplay may also be blocked in constrained environments.
          }
        }
      }
    };

    if (engine === "mpegts") {
      mpegtsPlayer = mpegts.createPlayer(
        {
          type: "mpegts",
          isLive: true,
          url: tsStreamUrl,
        },
        {
          enableWorker: false,
          enableStashBuffer: true,
          stashInitialSize: 384 * 1024,
          liveBufferLatencyChasing: false,
          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 30,
          autoCleanupMinBackwardDuration: 15,
        },
      );

      mpegtsPlayer.on(
        mpegts.Events.ERROR,
        (errorType: unknown, errorDetail: unknown, info: unknown) => {
          if (disposed || terminalErrorRef.current !== null) {
            return;
          }
          const terminal = classifyMpegtsError(errorType, errorDetail, info, selectedQuality);
          if (terminal) {
            handleTerminalError(terminal);
            return;
          }
          scheduleReconnect("Playback error", formatMpegtsError(errorType, errorDetail, info));
        },
      );

      mpegtsPlayer.on(mpegts.Events.LOADING_COMPLETE, () => {
        if (disposed || terminalErrorRef.current !== null) {
          return;
        }
        scheduleReconnect("Stream connection closed");
      });

      mpegtsPlayer.on(mpegts.Events.STATISTICS_INFO, (rawInfo: unknown) => {
        if (
          disposed ||
          terminalErrorRef.current !== null ||
          typeof rawInfo !== "object" ||
          rawInfo === null
        ) {
          return;
        }
        const speedVal = (rawInfo as { speed?: unknown }).speed;
        if (typeof speedVal === "number" && Number.isFinite(speedVal)) {
          setStats((prev) => ({
            ...prev,
            width: video.videoWidth || prev.width,
            height: video.videoHeight || prev.height,
            bufferedSeconds: getBufferedAhead(video),
            speedKbps: Math.round(speedVal),
          }));
        }
      });

      mpegtsPlayer.attachMediaElement(video);
      mpegtsPlayer.load();
      const activePlayer = mpegtsPlayer;
      void startPlayback(() => activePlayer.play());
    } else if (engine === "native_hls" || engine === "hlsjs") {
      const clientId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const encodedClientId = encodeURIComponent(clientId);
      const hlsBase = stream.hls_url || `/streams/${encodeURIComponent(stream.id)}/index.m3u8`;
      const hlsUrl = `${hlsBase}${hlsBase.includes("?") ? "&" : "?"}quality=${encodedQuality}&client=${encodedClientId}`;
      releaseUrl = `/streams/${encodeURIComponent(stream.id)}/hls/release?quality=${encodedQuality}&client=${encodedClientId}`;
      window.addEventListener("pagehide", releaseHls);
      if (engine === "hlsjs") {
        hlsPlayer = new Hls({
          ...liveSyncConfig(stream.hls_live_sync_seconds ?? 6),
          manifestLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: HLS_STARTUP_STALL_TIMEOUT_MS,
              maxLoadTimeMs: HLS_STARTUP_STALL_TIMEOUT_MS,
              timeoutRetry: null,
              errorRetry: null,
            },
          },
        });
        hlsPlayer.on(Hls.Events.ERROR, (_event, data) => {
          if (disposed || !data.fatal || terminalErrorRef.current) return;
          // A missing fragment can expire normally. Only classify playlist responses.
          if (
            data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR
          ) {
            const terminal = classifyPlaybackHttpStatus(data.response?.code, selectedQuality);
            if (terminal) {
              handleTerminalError(terminal);
              return;
            }
          }
          scheduleReconnect("Playback error", data.details);
        });
        hlsPlayer.loadSource(hlsUrl);
        hlsPlayer.attachMedia(video);
      } else {
        video.src = hlsUrl;
        video.load();
      }
      void startPlayback(() => video.play());
    } else {
      video.src = tsStreamUrl;
      video.load();
      void startPlayback(() => video.play());
    }

    return () => {
      disposed = true;
      goLiveRef.current = null;
      clearReconnectTimer();
      if (statsTimer !== null) {
        window.clearInterval(statsTimer);
        statsTimer = null;
      }
      video.removeEventListener("volumechange", handleVolumeChange);
      video.removeEventListener("loadedmetadata", updateVideoStats);
      video.removeEventListener("resize", updateVideoStats);
      video.removeEventListener("progress", updateVideoStats);
      video.removeEventListener("timeupdate", handleTimeUpdate);
      video.removeEventListener("play", handleVideoPlay);
      video.removeEventListener("playing", handleVideoPlaying);
      video.removeEventListener("pause", handleVideoPause);
      video.removeEventListener("seeked", handleVideoSeeked);
      video.removeEventListener("ended", handleVideoEnded);
      video.removeEventListener("error", handleVideoError);
      window.removeEventListener("online", handleWindowOnline);
      window.removeEventListener("pagehide", releaseHls);

      if (hlsPlayer) {
        hlsPlayer.destroy();
        hlsPlayer = null;
      } else if (mpegtsPlayer) {
        destroyMpegtsPlayer(mpegtsPlayer);
        mpegtsPlayer = null;
      } else if (terminalErrorRef.current === null) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      releaseHls();
    };
  }, [
    stream.id,
    stream.stream_url,
    stream.hls_url,
    stream.hls_live_sync_seconds,
    selectedQuality,
    reloadNonce,
    clearReconnectTimer,
    triggerImmediateReconnect,
  ]);

  const handleUnmute = useCallback(() => {
    const video = videoRef.current;
    if (video) {
      video.muted = false;
      setIsMuted(false);
      if (video.paused) {
        void video.play().catch(() => {});
      }
    }
    setNeedsUnmute(false);
  }, []);

  const handleTogglePlayPause = useCallback(() => {
    const video = videoRef.current;
    if (
      terminalErrorRef.current !== null ||
      sessionDeadRef.current ||
      video?.ended ||
      reconnectTimerRef.current !== null
    ) {
      triggerImmediateReconnect();
      return;
    }
    if (!video) {
      return;
    }
    if (isPaused) {
      setIsPaused(false);
      void video.play().catch(() => {});
    } else {
      setIsPaused(true);
      video.pause();
    }
  }, [isPaused, triggerImmediateReconnect]);

  const handleToggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    const nextMuted = !isMuted;
    video.muted = nextMuted;
    setIsMuted(nextMuted);
    if (!nextMuted) {
      if (video.volume === 0) {
        video.volume = 1;
        setVolume(1);
      }
      setNeedsUnmute(false);
    }
  }, [isMuted]);

  const handleVolumeChange = useCallback((nextVolume: number) => {
    const clamped = Math.max(0, Math.min(1, nextVolume));
    const video = videoRef.current;
    if (video) {
      video.volume = clamped;
      video.muted = clamped === 0;
    }
    setVolume(clamped);
    setIsMuted(clamped === 0);
    if (clamped > 0) {
      setNeedsUnmute(false);
    }
  }, []);

  const handleQualityChange = useCallback(
    (value: string | null) => {
      if (!value) {
        return;
      }
      const cleaned = value.trim();
      if (!cleaned) {
        return;
      }
      if (cleaned === selectedQuality && terminalErrorRef.current === null) {
        return;
      }
      resetRecoveryState();
      setSelectedQuality(cleaned);
      if (cleaned === selectedQuality) {
        setReloadNonce((n) => n + 1);
      }
    },
    [resetRecoveryState, selectedQuality],
  );

  const switchToStream = useCallback(
    (targetId: string) => {
      if (!onSwitchStream || targetId === stream.id) {
        return;
      }
      clearReconnectTimer();
      setChannelStripOpen(false);
      setQualityPickerOpen(false);
      setBannerFocused(false);
      setOsdVisible(true);
      bumpOsdActivity();
      onSwitchStream(targetId);
    },
    [onSwitchStream, stream.id, clearReconnectTimer, bumpOsdActivity],
  );

  const stepChannel = useCallback(
    (direction: "prev" | "next") => {
      if (!canSwitchChannels || !onSwitchStream) {
        return;
      }
      const currentIdx = orderedChannels.findIndex((candidate) => candidate.id === stream.id);
      const safeIdx = currentIdx >= 0 ? currentIdx : 0;
      const offset = direction === "prev" ? -1 : 1;
      const nextIdx = (safeIdx + offset + orderedChannels.length) % orderedChannels.length;
      const target = orderedChannels[nextIdx];
      if (target) {
        switchToStream(target.id);
      }
    },
    [canSwitchChannels, onSwitchStream, orderedChannels, stream.id, switchToStream],
  );

  const activateOsdButton = useCallback(
    (index: number) => {
      const buttonId = osdButtonOrder[index];
      if (!buttonId) {
        return;
      }
      switch (buttonId) {
        case "home":
          onBack();
          return;
        case "play_pause":
          handleTogglePlayPause();
          return;
        case "mute":
          handleToggleMute();
          return;
        case "go_live":
          handleGoLive();
          return;
        case "reload":
          triggerImmediateReconnect();
          return;
        case "quality":
          setChannelStripOpen(false);
          setQualityPickerOpen((open) => !open);
          return;
        case "channels":
          if (canSwitchChannels) {
            setQualityPickerOpen(false);
            setChannelStripOpen((open) => !open);
          }
          return;
        case "fullscreen":
          void toggleFullscreen();
          return;
      }
    },
    [
      osdButtonOrder,
      onBack,
      handleTogglePlayPause,
      handleToggleMute,
      handleGoLive,
      triggerImmediateReconnect,
      canSwitchChannels,
      toggleFullscreen,
    ],
  );

  useEffect(() => {
    if (terminalError === null && needsUnmute) {
      unmuteButtonRef.current?.focus();
    }
  }, [terminalError, needsUnmute]);

  const stateRef = useRef({
    osdVisible,
    qualityPickerOpen,
    channelStripOpen,
    osdFocusIndex,
    bannerFocused,
    hasReconnectBanner,
    needsUnmute,
    canSwitchChannels,
    osdButtonOrder,
    terminalFocusRow,
    terminalActionIndex,
    onBack,
    handleUnmute,
    triggerImmediateReconnect,
    toggleFullscreen,
    activateOsdButton,
    stepChannel,
    bumpOsdActivity,
  });
  stateRef.current = {
    osdVisible,
    qualityPickerOpen,
    channelStripOpen,
    osdFocusIndex,
    bannerFocused,
    hasReconnectBanner,
    needsUnmute,
    canSwitchChannels,
    osdButtonOrder,
    terminalFocusRow,
    terminalActionIndex,
    onBack,
    handleUnmute,
    triggerImmediateReconnect,
    toggleFullscreen,
    activateOsdButton,
    stepChannel,
    bumpOsdActivity,
  };

  // Global D-pad, webOS remote, media keys, channel zap, and layered Back state machine.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) {
        return;
      }

      const s = stateRef.current;
      const video = videoRef.current;
      const key = event.key;
      const action = normalizeRemoteKey(event);
      const targetElement = event.target instanceof HTMLElement ? event.target : null;
      const unmuteButton = unmuteButtonRef.current;
      const isUnmuteButtonTarget =
        targetElement !== null && unmuteButton !== null && unmuteButton.contains(targetElement);
      const isOtherInteractiveTarget =
        targetElement !== null && !isUnmuteButtonTarget && isInteractiveTarget(targetElement);

      // MediaStop (413) always returns to Home immediately.
      if (action === "stop") {
        event.preventDefault();
        s.onBack();
        return;
      }

      // CH+ / CH- (427 / 428 / PageUp / PageDown) zap channels with wrap-around,
      // including from offline and other terminal error screens.
      if (action === "channel_up") {
        if (s.canSwitchChannels) {
          event.preventDefault();
          s.stepChannel("next");
        }
        return;
      }
      if (action === "channel_down") {
        if (s.canSwitchChannels) {
          event.preventDefault();
          s.stepChannel("prev");
        }
        return;
      }

      // Terminal Error Overlay keyboard & D-pad navigation.
      const currentTerminalError = terminalErrorRef.current;
      if (currentTerminalError !== null) {
        if (
          currentTerminalError.kind === "quality_unavailable" &&
          s.terminalFocusRow === "quality"
        ) {
          if (action === "down") {
            event.preventDefault();
            setTerminalFocusRow("actions");
            setTerminalActionIndex(0);
          } else if (action === "up") {
            event.preventDefault();
          }
          return;
        }

        if (action === "back") {
          event.preventDefault();
          s.onBack();
          return;
        }
        if (action === "up" && currentTerminalError.kind === "quality_unavailable") {
          event.preventDefault();
          setTerminalFocusRow("quality");
          return;
        }
        if (action === "left") {
          event.preventDefault();
          setTerminalActionIndex(0);
          return;
        }
        if (action === "right") {
          event.preventDefault();
          setTerminalActionIndex(1);
          return;
        }
        if (action === "ok") {
          event.preventDefault();
          if (s.terminalActionIndex === 0) {
            s.triggerImmediateReconnect();
          } else {
            s.onBack();
          }
        }
        return;
      }

      // Enter/OK unmutes immediately when awaiting autoplay unmute (unless focus is on another button).
      if (
        action === "ok" &&
        s.needsUnmute &&
        !s.qualityPickerOpen &&
        !s.channelStripOpen &&
        !isOtherInteractiveTarget
      ) {
        event.preventDefault();
        s.handleUnmute();
        return;
      }

      // Global media transport keys.
      if (action === "play") {
        event.preventDefault();
        s.bumpOsdActivity();
        if (sessionDeadRef.current || video?.ended || reconnectTimerRef.current !== null) {
          s.triggerImmediateReconnect();
        } else if (video) {
          setIsPaused(false);
          void video.play().catch(() => {});
        }
        return;
      }

      if (action === "pause") {
        event.preventDefault();
        s.bumpOsdActivity();
        if (video) {
          setIsPaused(true);
          video.pause();
        }
        return;
      }

      if (action === "play_pause") {
        event.preventDefault();
        s.bumpOsdActivity();
        if (sessionDeadRef.current || video?.ended || reconnectTimerRef.current !== null) {
          s.triggerImmediateReconnect();
        } else if (video) {
          if (video.paused) {
            setIsPaused(false);
            void video.play().catch(() => {});
          } else {
            setIsPaused(true);
            video.pause();
          }
        }
        return;
      }

      if (key === " " || event.code === "Space") {
        if (isInteractiveTarget(event.target)) {
          return;
        }
        if (video) {
          event.preventDefault();
          s.bumpOsdActivity();
          if (sessionDeadRef.current || video.ended || reconnectTimerRef.current !== null) {
            s.triggerImmediateReconnect();
          } else if (video.paused) {
            setIsPaused(false);
            void video.play().catch(() => {});
          } else {
            setIsPaused(true);
            video.pause();
          }
        }
        return;
      }

      if ((key === "f" || key === "F") && !isTextInputTarget(event.target)) {
        event.preventDefault();
        s.bumpOsdActivity();
        void s.toggleFullscreen();
        return;
      }

      if ((key === "h" || key === "H") && !isTextInputTarget(event.target)) {
        event.preventDefault();
        s.bumpOsdActivity();
        setOsdVisible((prev) => {
          const next = !prev;
          if (next) {
            setOsdFocusIndex(DEFAULT_OSD_FOCUS_INDEX);
          } else {
            setQualityPickerOpen(false);
            setChannelStripOpen(false);
            setBannerFocused(false);
          }
          return next;
        });
        return;
      }

      // Channel Strip handles its own Left/Right/OK/Up/Back keys when open.
      if (s.osdVisible && s.channelStripOpen) {
        return;
      }

      // Quality PillSelector handles Left/Right/OK/Back when open; ArrowDown returns to Quality button.
      if (s.osdVisible && s.qualityPickerOpen) {
        if (action === "down") {
          event.preventDefault();
          s.bumpOsdActivity();
          setQualityPickerOpen(false);
          const qualityIdx = s.osdButtonOrder.indexOf("quality");
          if (qualityIdx >= 0) {
            setOsdFocusIndex(qualityIdx);
          }
        } else if (action === "up") {
          event.preventDefault();
          s.bumpOsdActivity();
        }
        return;
      }

      // When OSD is hidden: wake Main OSD Row on Up/Left/Right/OK, open Channel Strip on Down, exit on Back.
      if (!s.osdVisible) {
        if (action === "back") {
          event.preventDefault();
          s.onBack();
          return;
        }
        if (action === "down") {
          event.preventDefault();
          s.bumpOsdActivity();
          setOsdVisible(true);
          if (s.canSwitchChannels) {
            setChannelStripOpen(true);
          } else {
            setOsdFocusIndex(DEFAULT_OSD_FOCUS_INDEX);
          }
          return;
        }
        if (action === "up" || action === "left" || action === "right" || action === "ok") {
          event.preventDefault();
          s.bumpOsdActivity();
          setOsdVisible(true);
          setOsdFocusIndex(DEFAULT_OSD_FOCUS_INDEX);
        }
        return;
      }

      // Reconnect banner focus row when user navigated Up from Main OSD Row.
      if (s.bannerFocused && s.hasReconnectBanner) {
        if (action === "down") {
          event.preventDefault();
          s.bumpOsdActivity();
          setBannerFocused(false);
          return;
        }
        if (action === "ok") {
          event.preventDefault();
          s.bumpOsdActivity();
          setBannerFocused(false);
          s.triggerImmediateReconnect();
          return;
        }
        if (action === "back") {
          event.preventDefault();
          setBannerFocused(false);
          setOsdVisible(false);
          return;
        }
        if (action === "up" || action === "left" || action === "right") {
          event.preventDefault();
          s.bumpOsdActivity();
        }
        return;
      }

      // Main OSD Row is open.
      if (action === "back") {
        event.preventDefault();
        setOsdVisible(false);
        return;
      }

      if (action === "left") {
        if (isRangeInputTarget(event.target)) {
          s.bumpOsdActivity();
          return;
        }
        event.preventDefault();
        s.bumpOsdActivity();
        setOsdFocusIndex((prev) => Math.max(0, prev - 1));
        return;
      }

      if (action === "right") {
        if (isRangeInputTarget(event.target)) {
          s.bumpOsdActivity();
          return;
        }
        event.preventDefault();
        s.bumpOsdActivity();
        setOsdFocusIndex((prev) => Math.min(s.osdButtonOrder.length - 1, prev + 1));
        return;
      }

      if (action === "down") {
        event.preventDefault();
        s.bumpOsdActivity();
        if (s.canSwitchChannels) {
          setChannelStripOpen(true);
        }
        return;
      }

      if (action === "up") {
        event.preventDefault();
        s.bumpOsdActivity();
        if (s.hasReconnectBanner) {
          setBannerFocused(true);
        }
        return;
      }

      if (action === "ok") {
        if (isRangeInputTarget(event.target) || isRangeInputTarget(document.activeElement)) {
          s.bumpOsdActivity();
          return;
        }
        event.preventDefault();
        s.bumpOsdActivity();
        s.activateOsdButton(s.osdFocusIndex);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const qualityOptions = buildQualityOptions(
    probedQualities ?? stream.last_metadata?.available_qualities,
    selectedQuality,
  );

  const handleVideoCanvasClick = () => {
    if (terminalError !== null) {
      return;
    }
    if (qualityPickerOpen) {
      setQualityPickerOpen(false);
      bumpOsdActivity();
      return;
    }
    if (channelStripOpen) {
      setChannelStripOpen(false);
      bumpOsdActivity();
      return;
    }
    setOsdVisible((prev) => {
      const next = !prev;
      if (next) {
        setOsdFocusIndex(DEFAULT_OSD_FOCUS_INDEX);
        bumpOsdActivity();
      }
      return next;
    });
  };

  const handlePointerMove = () => {
    const now = Date.now();
    if (now - lastMouseMoveAtRef.current < 350) {
      return;
    }
    lastMouseMoveAtRef.current = now;
    if (osdVisible) {
      bumpOsdActivity();
    }
  };

  const reconnectBanner =
    terminalError === null && hasReconnectBanner ? (
      <div
        role="alert"
        className={`cinema-reconnect-banner${playerError ? " is-error" : ""}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="cinema-reconnect-banner__body">
          <span className="cinema-reconnect-banner__icon" aria-hidden="true">
            {reconnectState && !playerError ? (
              <Loader2 size={18} className="cinema-reconnect-banner__spinner" />
            ) : (
              <AlertCircle size={18} />
            )}
          </span>
          <span className="cinema-reconnect-banner__text">
            {[
              playerError ?? reconnectState?.reason ?? null,
              reconnectState
                ? `Reconnecting (attempt ${reconnectState.attempt} of ${MAX_RECONNECT_ATTEMPTS})...`
                : null,
            ]
              .filter(Boolean)
              .join(" — ")}
          </span>
        </div>

        <button
          ref={reconnectNowButtonRef}
          type="button"
          className={`cinema-osd-btn cinema-reconnect-banner__action cinema-focusable${bannerFocused ? " is-focused" : ""}`}
          onFocus={() => {
            setBannerFocused(true);
            bumpOsdActivity();
          }}
          onMouseEnter={() => {
            setBannerFocused(true);
            bumpOsdActivity();
          }}
          onClick={() => {
            setBannerFocused(false);
            triggerImmediateReconnect();
          }}
        >
          <RotateCw size={18} aria-hidden="true" />
          <span>Reconnect now</span>
        </button>
      </div>
    ) : null;

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      style={playerStyle}
      className={`cinema-player${tvMode ? " cinema-player--tv" : ""}`}
      onMouseMove={handlePointerMove}
      onClick={handleVideoCanvasClick}
    >
      {tvMode && onSwitchStream && !qualityPickerOpen && (
        <ChannelTuner streams={orderedChannels} previousId={previousId} onTune={switchToStream} />
      )}
      <video ref={videoRef} playsInline className="cinema-player__video" />

      {terminalError === null && needsUnmute && (
        <div className="cinema-unmute-wrap" onClick={(event) => event.stopPropagation()}>
          <button
            ref={unmuteButtonRef}
            type="button"
            className="cinema-unmute-btn cinema-focusable is-focused"
            onClick={handleUnmute}
          >
            <Volume2 size={22} aria-hidden="true" />
            <span>Muted for autoplay — Click / Press OK to Unmute</span>
          </button>
        </div>
      )}

      {terminalError !== null && (
        <div className="cinema-terminal-overlay" onClick={(event) => event.stopPropagation()}>
          <div role="dialog" aria-modal="true" className="cinema-terminal-card">
            <div className="cinema-terminal-card__head">
              <span className="cinema-player__platform-badge">{theme.label}</span>
              <h2 className="cinema-terminal-card__title">{stream.name}</h2>
              <p className="cinema-terminal-card__headline">{terminalError.headline}</p>
            </div>

            <div role="alert" className="cinema-alert cinema-alert--error">
              <AlertCircle size={18} aria-hidden="true" />
              <span>{terminalError.message}</span>
            </div>

            {terminalError.kind === "quality_unavailable" && (
              <div
                className="cinema-terminal-card__quality"
                onFocus={() => setTerminalFocusRow("quality")}
              >
                <span className="cinema-terminal-card__quality-label">Switch quality</span>
                <PillSelector
                  label="Stream quality"
                  options={qualityOptions}
                  value={selectedQuality}
                  active={terminalFocusRow === "quality"}
                  onSelect={handleQualityChange}
                  onClose={onBack}
                />
              </div>
            )}

            <div className="cinema-terminal-card__actions">
              <button
                ref={retryButtonRef}
                type="button"
                className={`cinema-btn cinema-btn--primary cinema-focusable${terminalFocusRow === "actions" && terminalActionIndex === 0 ? " is-focused" : ""}`}
                onFocus={() => {
                  setTerminalFocusRow("actions");
                  setTerminalActionIndex(0);
                }}
                onMouseEnter={() => {
                  setTerminalFocusRow("actions");
                  setTerminalActionIndex(0);
                }}
                onClick={triggerImmediateReconnect}
              >
                <RotateCw size={18} aria-hidden="true" />
                <span>Retry</span>
              </button>
              <button
                ref={terminalBackButtonRef}
                type="button"
                className={`cinema-btn cinema-btn--secondary cinema-focusable${terminalFocusRow === "actions" && terminalActionIndex === 1 ? " is-focused" : ""}`}
                onFocus={() => {
                  setTerminalFocusRow("actions");
                  setTerminalActionIndex(1);
                }}
                onMouseEnter={() => {
                  setTerminalFocusRow("actions");
                  setTerminalActionIndex(1);
                }}
                onClick={onBack}
              >
                <ArrowLeft size={18} aria-hidden="true" />
                <span>Back to Home</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {terminalError === null && (
        <PlayerOsd
          stream={stream}
          channels={orderedChannels}
          stats={stats}
          selectedQuality={selectedQuality}
          qualityOptions={qualityOptions}
          tvMode={tvMode}
          visible={osdVisible}
          isPaused={isPaused}
          isMuted={isMuted}
          volume={volume}
          isFullscreen={isFullscreen}
          canFullscreen={canFullscreen}
          needsUnmute={needsUnmute}
          banner={reconnectBanner}
          bannerFocused={bannerFocused}
          qualityPickerOpen={qualityPickerOpen}
          channelStripOpen={channelStripOpen}
          focusedButtonIndex={osdFocusIndex}
          onFocusedButtonIndexChange={(index) => {
            setBannerFocused(false);
            setOsdFocusIndex(index);
          }}
          onBack={onBack}
          onTogglePlayPause={handleTogglePlayPause}
          onToggleMute={handleToggleMute}
          onVolumeChange={handleVolumeChange}
          onGoLive={delayed ? handleGoLive : undefined}
          onReload={triggerImmediateReconnect}
          onToggleQualityPicker={() => {
            setChannelStripOpen(false);
            setQualityPickerOpen((open) => !open);
          }}
          onSelectQuality={(quality) => {
            setQualityPickerOpen(false);
            handleQualityChange(quality);
          }}
          onCloseQualityPicker={() => {
            setQualityPickerOpen(false);
            const qualityIdx = osdButtonOrder.indexOf("quality");
            if (qualityIdx >= 0) {
              setOsdFocusIndex(qualityIdx);
            }
          }}
          onToggleChannelStrip={() => {
            if (canSwitchChannels) {
              setQualityPickerOpen(false);
              setChannelStripOpen((open) => !open);
            }
          }}
          onSelectChannel={switchToStream}
          onCloseChannelStrip={() => {
            setChannelStripOpen(false);
            const channelsIdx = osdButtonOrder.indexOf("channels");
            if (channelsIdx >= 0 && osdFocusIndex === channelsIdx) {
              setOsdFocusIndex(channelsIdx);
            }
          }}
          onToggleFullscreen={() => void toggleFullscreen()}
          onUserActivity={bumpOsdActivity}
        />
      )}
    </div>
  );
}
