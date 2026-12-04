import {
  Alert,
  Badge,
  Box,
  Button,
  Group,
  Loader,
  Paper,
  Select,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import {
  AlertCircle,
  ArrowLeft,
  Eye,
  EyeOff,
  Maximize,
  Minimize,
  RotateCw,
  Volume2,
} from "lucide-react";
import mpegts from "mpegts.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { startStream } from "../api/client";
import type { StreamView } from "../api/types";
import {
  ACTIVE_STALL_TIMEOUT_MS,
  HEALTHY_PLAYBACK_RESET_MS,
  STARTUP_STALL_TIMEOUT_MS,
  computeReconnectDelayMs,
  findNextBufferedRangeStart,
  formatMpegtsError,
} from "./playerRecovery";
import { STATE_COLOR_MAP, getErrorMessage } from "./streamHelpers";

type PlayerModeOption = "mpegts" | "native";
type MpegtsPlayer = ReturnType<typeof mpegts.createPlayer>;

interface PlaybackStats {
  width: number;
  height: number;
  bufferedSeconds: number | null;
  speedKbps: number | null;
}

interface ReconnectState {
  attempt: number;
  reason: string;
}

export interface VideoPlayerProps {
  stream: StreamView;
  onBack: () => void;
}

const MODE_OPTIONS = [
  { value: "mpegts", label: "MPEG-TS" },
  { value: "native", label: "Native" },
];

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
  return (
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    tag === "button" ||
    target.isContentEditable
  );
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

export function VideoPlayer({ stream, onBack }: VideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const unmuteButtonRef = useRef<HTMLButtonElement | null>(null);
  const modeDropdownOpenRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const sessionDeadRef = useRef(false);

  const [mode, setMode] = useState<PlayerModeOption>(
    stream.player_mode === "native" ? "native" : "mpegts",
  );
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [needsUnmute, setNeedsUnmute] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [reconnectState, setReconnectState] = useState<ReconnectState | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const [stats, setStats] = useState<PlaybackStats>({
    width: 0,
    height: 0,
    bufferedSeconds: null,
    speedKbps: null,
  });

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const triggerImmediateReconnect = useCallback(() => {
    clearReconnectTimer();
    reconnectAttemptRef.current = 0;
    sessionDeadRef.current = false;
    setPlayerError(null);
    setReconnectState(null);
    setReloadNonce((n) => n + 1);
  }, [clearReconnectTimer]);

  useEffect(() => {
    setMode(stream.player_mode === "native" ? "native" : "mpegts");
  }, [stream.id, stream.player_mode]);

  useEffect(() => {
    setRestartError(null);
  }, [stream.id, stream.runtime_state]);

  useEffect(() => {
    clearReconnectTimer();
    reconnectAttemptRef.current = 0;
    sessionDeadRef.current = false;
    setPlayerError(null);
    setReconnectState(null);
  }, [
    stream.id,
    stream.quality,
    stream.stream_url,
    stream.runtime_state,
    stream.pipeline,
    mode,
    clearReconnectTimer,
  ]);

  useEffect(() => {
    if (!controlsVisible || stream.runtime_state !== "running") {
      modeDropdownOpenRef.current = false;
    }
  }, [controlsVisible, stream.runtime_state]);

  const toggleFullscreen = useCallback(async () => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen?.();
      } else {
        await container.requestFullscreen?.();
      }
    } catch {
      // Fullscreen may be unavailable or blocked without user gesture.
    }
  }, []);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
    };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }

    let disposed = false;
    let mpegtsPlayer: MpegtsPlayer | null = null;
    clearReconnectTimer();
    sessionDeadRef.current = false;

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
      }));
    };

    const scheduleReconnect = (reason: string, fatalErrorMessage?: string) => {
      if (disposed || stream.runtime_state !== "running") {
        return;
      }
      sessionDeadRef.current = true;
      healthySince = null;
      if (fatalErrorMessage) {
        setPlayerError(fatalErrorMessage);
      }
      if (reconnectTimerRef.current !== null) {
        return;
      }
      const delay = computeReconnectDelayMs(reconnectAttemptRef.current);
      reconnectAttemptRef.current += 1;
      setReconnectState({ attempt: reconnectAttemptRef.current, reason });
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!disposed) {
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
      }
    };

    const canUseMpegts = mode === "mpegts" && Boolean(mpegts.getFeatureList?.().mseLivePlayback);

    const handleVolumeChange = () => {
      if (!video.muted) {
        setNeedsUnmute(false);
      }
    };

    const handleVideoError = () => {
      if (disposed) {
        return;
      }
      if (!canUseMpegts) {
        const errorMsg =
          mode === "native"
            ? "Native playback failed. Try MPEG-TS mode or reconnect."
            : "Native fallback playback failed. MSE live playback is unavailable in this browser.";
        scheduleReconnect("Playback error", errorMsg);
        return;
      }
      if (video.error) {
        const detail = video.error.message || `Video playback error (code ${video.error.code})`;
        scheduleReconnect("Playback error", detail);
      }
    };

    const handleVideoSeeked = () => {
      if (disposed || sessionDeadRef.current) {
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
      scheduleReconnect("Stream ended unexpectedly");
    };

    const handleVideoPlay = () => {
      if (disposed) {
        return;
      }
      if (sessionDeadRef.current || video.ended || reconnectTimerRef.current !== null) {
        triggerImmediateReconnect();
        return;
      }
      lastProgressAt = Date.now();
    };

    const handleVideoPlaying = () => {
      if (disposed || sessionDeadRef.current) {
        return;
      }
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
      if (disposed) {
        return;
      }
      healthySince = null;
      lastProgressAt = Date.now();
    };

    const handleTimeUpdate = () => {
      if (disposed) {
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
      if (disposed || stream.runtime_state !== "running") {
        return;
      }
      if (sessionDeadRef.current || reconnectTimerRef.current !== null) {
        triggerImmediateReconnect();
      }
    };

    setNeedsUnmute(false);
    setStats({ width: 0, height: 0, bufferedSeconds: null, speedKbps: null });

    if (stream.runtime_state !== "running") {
      setPlayerError(null);
      setReconnectState(null);
      video.pause();
      video.removeAttribute("src");
      video.load();
      return;
    }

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

    const statsTimer = window.setInterval(() => {
      if (disposed) {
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
        if (now - lastProgressAt >= STARTUP_STALL_TIMEOUT_MS) {
          scheduleReconnect("Stream startup timed out");
        }
        return;
      }
      if (now - lastProgressAt >= ACTIVE_STALL_TIMEOUT_MS) {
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
        if (disposed) {
          return;
        }
        if (isNotAllowedError(err)) {
          video.muted = true;
          setNeedsUnmute(true);
          try {
            await playOnce();
          } catch {
            // Muted autoplay may also be blocked in constrained environments.
          }
        }
      }
    };

    if (canUseMpegts) {
      mpegtsPlayer = mpegts.createPlayer(
        {
          type: "mpegts",
          isLive: true,
          url: stream.stream_url,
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
          scheduleReconnect("Playback error", formatMpegtsError(errorType, errorDetail, info));
        },
      );

      mpegtsPlayer.on(mpegts.Events.LOADING_COMPLETE, () => {
        scheduleReconnect("Stream connection closed");
      });

      mpegtsPlayer.on(mpegts.Events.STATISTICS_INFO, (rawInfo: unknown) => {
        if (disposed || typeof rawInfo !== "object" || rawInfo === null) {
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
    } else {
      video.src = stream.stream_url;
      video.load();
      void startPlayback(() => video.play());
    }

    return () => {
      disposed = true;
      clearReconnectTimer();
      window.clearInterval(statsTimer);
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

      if (mpegtsPlayer) {
        destroyMpegtsPlayer(mpegtsPlayer);
      } else {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
    };
  }, [
    stream.id,
    stream.quality,
    stream.stream_url,
    stream.runtime_state,
    stream.pipeline,
    mode,
    reloadNonce,
    clearReconnectTimer,
    triggerImmediateReconnect,
  ]);

  const isRunning = stream.runtime_state === "running";

  const handleUnmute = useCallback(() => {
    const video = videoRef.current;
    if (video) {
      video.muted = false;
      if (video.paused) {
        void video.play().catch(() => {});
      }
    }
    setNeedsUnmute(false);
  }, []);

  useEffect(() => {
    if (isRunning && needsUnmute) {
      unmuteButtonRef.current?.focus();
    }
  }, [isRunning, needsUnmute]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const video = videoRef.current;
      const key = event.key;
      const targetElement = event.target instanceof HTMLElement ? event.target : null;
      const dropdownExpanded =
        modeDropdownOpenRef.current ||
        targetElement?.getAttribute("data-expanded") === "true" ||
        targetElement?.getAttribute("aria-expanded") === "true";
      const unmuteButton = unmuteButtonRef.current;
      const isUnmuteButtonTarget =
        targetElement !== null && unmuteButton !== null && unmuteButton.contains(targetElement);
      const isOtherInteractiveTarget =
        targetElement !== null &&
        !isUnmuteButtonTarget &&
        (isInteractiveTarget(targetElement) ||
          targetElement.closest("button, input, textarea, select") !== null);

      if (
        key === "Enter" &&
        isRunning &&
        needsUnmute &&
        !dropdownExpanded &&
        !isOtherInteractiveTarget
      ) {
        event.preventDefault();
        handleUnmute();
        return;
      }

      if (event.keyCode === 413 || key === "MediaStop") {
        event.preventDefault();
        onBack();
        return;
      }

      if (event.keyCode === 415 || key === "MediaPlay") {
        event.preventDefault();
        if (
          isRunning &&
          (sessionDeadRef.current || video?.ended || reconnectTimerRef.current !== null)
        ) {
          triggerImmediateReconnect();
        } else if (video) {
          void video.play().catch(() => {});
        }
        return;
      }

      if (event.keyCode === 19 || key === "MediaPause") {
        event.preventDefault();
        if (video) {
          video.pause();
        }
        return;
      }

      if (key === "MediaPlayPause") {
        event.preventDefault();
        if (
          isRunning &&
          (sessionDeadRef.current || video?.ended || reconnectTimerRef.current !== null)
        ) {
          triggerImmediateReconnect();
        } else if (video) {
          if (video.paused) {
            void video.play().catch(() => {});
          } else {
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
          if (
            isRunning &&
            (sessionDeadRef.current || video.ended || reconnectTimerRef.current !== null)
          ) {
            triggerImmediateReconnect();
          } else if (video.paused) {
            void video.play().catch(() => {});
          } else {
            video.pause();
          }
        }
        return;
      }

      if ((key === "f" || key === "F") && !isInteractiveTarget(event.target)) {
        event.preventDefault();
        void toggleFullscreen();
        return;
      }

      if ((key === "h" || key === "H") && !isInteractiveTarget(event.target)) {
        event.preventDefault();
        setControlsVisible((prev) => !prev);
        return;
      }

      if (key === "Escape") {
        if (dropdownExpanded) {
          return;
        }
        event.preventDefault();
        setControlsVisible((prev) => !prev);
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handleUnmute, isRunning, needsUnmute, onBack, toggleFullscreen, triggerImmediateReconnect]);

  async function handleRestart() {
    setRestartError(null);
    setRestarting(true);
    try {
      await startStream(stream.id, { quality: stream.quality });
    } catch (err) {
      setRestartError(getErrorMessage(err, "Failed to restart stream"));
    } finally {
      setRestarting(false);
    }
  }

  const statusHeadline =
    stream.runtime_state === "starting"
      ? "Stream is starting..."
      : stream.runtime_state === "error"
        ? "Stream encountered an error"
        : "Stream is stopped";

  const statsItems: string[] = [];
  if (stats.width > 0 && stats.height > 0) {
    statsItems.push(`${stats.width}x${stats.height}`);
  }
  if (stats.bufferedSeconds !== null) {
    statsItems.push(`buf ${stats.bufferedSeconds.toFixed(1)}s`);
  }
  if (stats.speedKbps !== null) {
    statsItems.push(`${stats.speedKbps} KB/s`);
  }

  return (
    <Box
      ref={containerRef}
      style={{
        position: "relative",
        width: "100vw",
        height: "100vh",
        backgroundColor: "#000",
        overflow: "hidden",
      }}
    >
      <video
        ref={videoRef}
        controls
        playsInline
        style={{
          width: "100vw",
          height: "100vh",
          display: "block",
          objectFit: "contain",
          background: "#000",
        }}
      />

      {isRunning && needsUnmute && (
        <Box
          style={{
            position: "fixed",
            left: "50%",
            top: "50%",
            transform: "translate(-50%, -50%)",
            zIndex: 30,
          }}
        >
          <Button
            ref={unmuteButtonRef}
            size="xl"
            color="yellow"
            leftSection={<Volume2 size={22} />}
            onClick={handleUnmute}
          >
            Muted for autoplay — Click / Press OK to Unmute
          </Button>
        </Box>
      )}

      {isRunning && (playerError || reconnectState) && (
        <Box
          style={{
            position: "fixed",
            bottom: 168,
            left: 32,
            right: 32,
            zIndex: 25,
          }}
        >
          <Alert
            color={playerError ? "red" : "yellow"}
            icon={
              reconnectState && !playerError ? (
                <Loader size={18} color="dark" />
              ) : (
                <AlertCircle size={18} />
              )
            }
            styles={{
              wrapper: { alignItems: "center" },
              icon: { marginTop: 0, justifyContent: "center" },
            }}
            variant="filled"
          >
            <Group justify="space-between" align="center" wrap="wrap" gap="sm">
              <Text size="sm" fw={500} c={playerError ? undefined : "dark"}>
                {[
                  playerError ?? reconnectState?.reason ?? null,
                  reconnectState ? `Reconnecting (attempt ${reconnectState.attempt})...` : null,
                ]
                  .filter(Boolean)
                  .join(" — ")}
              </Text>
              <Button
                size="sm"
                variant="white"
                color="dark"
                leftSection={<RotateCw size={14} />}
                onClick={triggerImmediateReconnect}
              >
                Reconnect now
              </Button>
            </Group>
          </Alert>
        </Box>
      )}

      {!isRunning && (
        <Box
          style={{
            position: "fixed",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 32,
            backgroundColor: "rgba(5, 7, 10, 0.85)",
            zIndex: 30,
          }}
        >
          <Paper withBorder p="xl" radius="md" maw={520} w="100%">
            <Stack gap="md" align="center" ta="center">
              <Group gap="sm" justify="center">
                <Title order={2} size="h3">
                  {stream.name}
                </Title>
                <Badge color={STATE_COLOR_MAP[stream.runtime_state]} variant="light" size="lg">
                  {stream.runtime_state}
                </Badge>
              </Group>

              {stream.runtime_state === "starting" && <Loader size="md" />}

              <Text size="lg" fw={600}>
                {statusHeadline}
              </Text>

              {stream.error_message && (
                <Alert color="red" icon={<AlertCircle size={18} />} w="100%" ta="left">
                  {stream.error_message}
                </Alert>
              )}

              {restartError && (
                <Alert color="red" icon={<AlertCircle size={18} />} w="100%" ta="left">
                  {restartError}
                </Alert>
              )}

              <Group gap="md" justify="center" wrap="wrap">
                {stream.runtime_state !== "starting" && (
                  <Button
                    size="lg"
                    color="green"
                    leftSection={<RotateCw size={18} />}
                    loading={restarting}
                    onClick={handleRestart}
                  >
                    Restart
                  </Button>
                )}
                <Button
                  size="lg"
                  variant="light"
                  leftSection={<ArrowLeft size={18} />}
                  onClick={onBack}
                >
                  Back to Dashboard
                </Button>
              </Group>
            </Stack>
          </Paper>
        </Box>
      )}

      {isRunning && controlsVisible && (
        <Paper
          data-testid="player-controls"
          withBorder
          p="sm"
          radius="md"
          style={{
            position: "fixed",
            bottom: 88,
            left: 32,
            right: 32,
            zIndex: 20,
            backgroundColor: "rgba(15, 19, 26, 0.9)",
            backdropFilter: "blur(8px)",
          }}
        >
          <Group justify="space-between" align="center" wrap="wrap" gap="sm">
            <Group gap="sm" wrap="wrap" align="center">
              <Button
                size="md"
                variant="light"
                leftSection={<ArrowLeft size={18} />}
                onClick={onBack}
              >
                Back
              </Button>
              <Stack gap={0}>
                <Group gap="xs" wrap="wrap">
                  <Text fw={700} size="md">
                    {stream.name}
                  </Text>
                  <Badge variant="outline" color="blue" size="md">
                    {stream.quality}
                  </Badge>
                </Group>
                {stream.last_metadata?.title && (
                  <Text size="xs" c="dimmed" lineClamp={1}>
                    {stream.last_metadata.title}
                  </Text>
                )}
              </Stack>
            </Group>

            <Group gap="sm" wrap="wrap" align="center">
              {statsItems.length > 0 && (
                <Text size="sm" c="dimmed" ff="monospace">
                  {statsItems.join(" • ")}
                </Text>
              )}
              <Select
                aria-label="Playback mode"
                data={MODE_OPTIONS}
                value={mode}
                onChange={(value) => {
                  if (value === "mpegts" || value === "native") {
                    setMode(value);
                  }
                }}
                onDropdownOpen={() => {
                  modeDropdownOpenRef.current = true;
                }}
                onDropdownClose={() => {
                  modeDropdownOpenRef.current = false;
                }}
                allowDeselect={false}
                comboboxProps={{ transitionProps: { duration: 0 } }}
                size="md"
                w={136}
              />
              <Button
                size="md"
                variant="light"
                leftSection={<RotateCw size={18} />}
                onClick={triggerImmediateReconnect}
              >
                Reload
              </Button>
              <Button
                size="md"
                variant="light"
                leftSection={isFullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
                onClick={() => void toggleFullscreen()}
              >
                {isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
              </Button>
              <Button
                size="md"
                variant="subtle"
                leftSection={<EyeOff size={18} />}
                onClick={() => setControlsVisible(false)}
              >
                Hide
              </Button>
            </Group>
          </Group>
        </Paper>
      )}

      {isRunning && !controlsVisible && (
        <Button
          size="md"
          variant="light"
          leftSection={<Eye size={18} />}
          onClick={() => setControlsVisible(true)}
          style={{
            position: "fixed",
            bottom: 88,
            right: 32,
            zIndex: 20,
          }}
        >
          Controls
        </Button>
      )}
    </Box>
  );
}
