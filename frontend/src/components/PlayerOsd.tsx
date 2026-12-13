import "../styles/primitives.css";
import "../styles/video-player.css";
import {
  Home,
  Radio,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCw,
  SlidersHorizontal,
  Tv,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import type { StreamView } from "../api/types";
import { scrollFocusTargetIntoView } from "../navigation/remoteKeys";
import { resolvePlatformTheme } from "../theme/platformTheme";
import { ChannelStrip } from "./ChannelStrip";
import { PillSelector } from "./PillSelector";
import type { PlaybackStats } from "./VideoPlayer";

export type OsdButtonId =
  | "home"
  | "play_pause"
  | "mute"
  | "go_live"
  | "reload"
  | "quality"
  | "channels"
  | "fullscreen";

export interface PlayerOsdProps {
  stream: StreamView;
  channels: readonly StreamView[];
  stats: PlaybackStats;
  selectedQuality: string;
  qualityOptions: readonly string[];
  tvMode: boolean;
  visible: boolean;
  isPaused: boolean;
  isMuted: boolean;
  volume: number;
  isFullscreen: boolean;
  canFullscreen: boolean;
  needsUnmute: boolean;
  banner?: ReactNode;
  bannerFocused: boolean;
  qualityPickerOpen: boolean;
  channelStripOpen: boolean;
  focusedButtonIndex: number;
  onFocusedButtonIndexChange: (index: number) => void;
  onBack: () => void;
  onTogglePlayPause: () => void;
  onToggleMute: () => void;
  onVolumeChange: (nextVolume: number) => void;
  onGoLive?: () => void;
  onReload: () => void;
  onToggleQualityPicker: () => void;
  onSelectQuality: (quality: string) => void;
  onCloseQualityPicker: () => void;
  onToggleChannelStrip: () => void;
  onSelectChannel: (streamId: string) => void;
  onCloseChannelStrip: () => void;
  onToggleFullscreen: () => void;
  onUserActivity: () => void;
}

/**
 * Returns the ordered list of Main OSD Row action identifiers for the active capabilities.
 */
export function buildOsdButtonOrder(
  canSwitchChannels: boolean,
  canFullscreen: boolean,
  delayed = false,
): OsdButtonId[] {
  const buttons: OsdButtonId[] = ["home", "play_pause", "mute", "reload", "quality"];
  if (delayed) buttons.splice(3, 0, "go_live");
  if (canSwitchChannels) {
    buttons.push("channels");
  }
  if (canFullscreen) {
    buttons.push("fullscreen");
  }
  return buttons;
}

/**
 * Cinema Video Player On-Screen Display: top pointer-events-none info scrim,
 * bottom-docked control row, inline Quality pill selector, and Quick-Switch Channel Strip.
 */
export function PlayerOsd({
  stream,
  channels,
  stats,
  selectedQuality,
  qualityOptions,
  tvMode,
  visible,
  isPaused,
  isMuted,
  volume,
  isFullscreen,
  canFullscreen,
  needsUnmute,
  banner,
  bannerFocused,
  qualityPickerOpen,
  channelStripOpen,
  focusedButtonIndex,
  onFocusedButtonIndexChange,
  onBack,
  onTogglePlayPause,
  onToggleMute,
  onVolumeChange,
  onGoLive,
  onReload,
  onToggleQualityPicker,
  onSelectQuality,
  onCloseQualityPicker,
  onToggleChannelStrip,
  onSelectChannel,
  onCloseChannelStrip,
  onToggleFullscreen,
  onUserActivity,
}: PlayerOsdProps) {
  const theme = useMemo(() => resolvePlatformTheme(stream), [stream]);
  const canSwitchChannels = channels.length > 1;
  const buttonOrder = useMemo(
    () => buildOsdButtonOrder(canSwitchChannels, canFullscreen, Boolean(onGoLive)),
    [canSwitchChannels, canFullscreen, onGoLive],
  );
  const clampedIndex = Math.max(0, Math.min(focusedButtonIndex, buttonOrder.length - 1));
  const buttonRefs = useRef<Partial<Record<OsdButtonId, HTMLButtonElement | null>>>({});

  const mainRowFocusActive =
    visible && !needsUnmute && !bannerFocused && !qualityPickerOpen && !channelStripOpen;

  // Synchronize DOM focus onto the active Main OSD Row button when active.
  useEffect(() => {
    if (!mainRowFocusActive) {
      return;
    }
    const activeId = buttonOrder[clampedIndex];
    const target = activeId ? (buttonRefs.current[activeId] ?? null) : null;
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
  }, [mainRowFocusActive, buttonOrder, clampedIndex]);

  const statsItems: string[] = [];
  if (stats.width > 0 && stats.height > 0) {
    statsItems.push(`${stats.width}x${stats.height}`);
  }
  if (stats.latencySeconds != null) {
    statsItems.push(`delay ${stats.latencySeconds.toFixed(1)}s`);
  }
  if (stats.bufferedSeconds !== null) {
    statsItems.push(`buf ${stats.bufferedSeconds.toFixed(1)}s`);
  }
  if (stats.speedKbps !== null) {
    statsItems.push(`${stats.speedKbps} KB/s`);
  }

  const indexOf = (id: OsdButtonId): number => buttonOrder.indexOf(id);
  const isButtonFocused = (id: OsdButtonId): boolean =>
    mainRowFocusActive && buttonOrder[clampedIndex] === id;

  return (
    <>
      <div
        className={`cinema-player__scrim-top${visible ? " is-visible" : " is-hidden"}`}
        style={{ opacity: visible ? 1 : 0 }}
        aria-hidden={!visible}
      >
        <div className="cinema-player__scrim-identity">
          <div className="cinema-player__scrim-head">
            {stream.channel_number != null && <strong>CH {stream.channel_number}</strong>}
            <span className="cinema-player__platform-badge">{theme.label}</span>
            <h2 className="cinema-player__stream-name">{stream.name}</h2>
          </div>
          {stream.last_metadata?.title && (
            <p className="cinema-player__stream-title">{stream.last_metadata.title}</p>
          )}
        </div>

        <div className={`cinema-player__stats-pill${isPaused ? " is-paused" : ""}`}>
          <span className="cinema-player__live-dot" aria-hidden="true" />
          <span>
            {isPaused ? "PAUSED" : onGoLive ? "DELAYED" : "LIVE"}
            {statsItems.length > 0 ? ` · ${statsItems.join(" · ")}` : ""}
          </span>
        </div>
      </div>

      <div className="cinema-bottom-stack">
        {banner}

        <div
          data-testid="player-controls"
          className={`cinema-osd-dock${visible ? " is-visible" : " is-hidden"}`}
          style={{
            opacity: visible ? 1 : 0,
            pointerEvents: visible ? "auto" : "none",
          }}
          aria-hidden={!visible}
          onClick={(event) => {
            event.stopPropagation();
            onUserActivity();
          }}
        >
          {visible && qualityPickerOpen && (
            <div className="cinema-osd-quality">
              <span className="cinema-osd-quality__label">Quality</span>
              <PillSelector
                label="Stream quality"
                options={qualityOptions}
                value={selectedQuality}
                active={visible && qualityPickerOpen && !channelStripOpen}
                onSelect={onSelectQuality}
                onClose={onCloseQualityPicker}
              />
            </div>
          )}

          <div className="cinema-osd-row">
            <div className="cinema-osd-row__group">
              <button
                ref={(el) => {
                  buttonRefs.current.home = el;
                }}
                type="button"
                tabIndex={visible ? 0 : -1}
                className={`cinema-osd-btn cinema-focusable${isButtonFocused("home") ? " is-focused" : ""}`}
                onFocus={() => {
                  onFocusedButtonIndexChange(indexOf("home"));
                  onUserActivity();
                }}
                onMouseEnter={() => {
                  onFocusedButtonIndexChange(indexOf("home"));
                  onUserActivity();
                }}
                onClick={() => {
                  onFocusedButtonIndexChange(indexOf("home"));
                  onUserActivity();
                  onBack();
                }}
              >
                <Home size={18} aria-hidden="true" />
                <span>Home</span>
              </button>

              <button
                ref={(el) => {
                  buttonRefs.current.play_pause = el;
                }}
                type="button"
                tabIndex={visible ? 0 : -1}
                className={`cinema-osd-btn cinema-focusable${isButtonFocused("play_pause") ? " is-focused" : ""}`}
                onFocus={() => {
                  onFocusedButtonIndexChange(indexOf("play_pause"));
                  onUserActivity();
                }}
                onMouseEnter={() => {
                  onFocusedButtonIndexChange(indexOf("play_pause"));
                  onUserActivity();
                }}
                onClick={() => {
                  onFocusedButtonIndexChange(indexOf("play_pause"));
                  onUserActivity();
                  onTogglePlayPause();
                }}
              >
                {isPaused ? (
                  <Play size={18} aria-hidden="true" />
                ) : (
                  <Pause size={18} aria-hidden="true" />
                )}
                <span>{isPaused ? "Play" : "Pause"}</span>
              </button>

              <button
                ref={(el) => {
                  buttonRefs.current.mute = el;
                }}
                type="button"
                tabIndex={visible ? 0 : -1}
                className={`cinema-osd-btn cinema-focusable${isButtonFocused("mute") ? " is-focused" : ""}`}
                onFocus={() => {
                  onFocusedButtonIndexChange(indexOf("mute"));
                  onUserActivity();
                }}
                onMouseEnter={() => {
                  onFocusedButtonIndexChange(indexOf("mute"));
                  onUserActivity();
                }}
                onClick={() => {
                  onFocusedButtonIndexChange(indexOf("mute"));
                  onUserActivity();
                  onToggleMute();
                }}
              >
                {isMuted ? (
                  <VolumeX size={18} aria-hidden="true" />
                ) : (
                  <Volume2 size={18} aria-hidden="true" />
                )}
                <span>{isMuted ? "Unmute" : "Mute"}</span>
              </button>

              {!tvMode && (
                <label className="cinema-osd-volume">
                  <span className="sr-only">Volume</span>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    tabIndex={visible ? 0 : -1}
                    aria-label="Volume"
                    value={isMuted ? 0 : volume}
                    className="cinema-osd-volume__slider"
                    onFocus={() => onUserActivity()}
                    onChange={(event) => {
                      onUserActivity();
                      onVolumeChange(Number(event.target.value));
                    }}
                  />
                </label>
              )}

              {onGoLive && (
                <button
                  ref={(el) => {
                    buttonRefs.current.go_live = el;
                  }}
                  type="button"
                  tabIndex={visible ? 0 : -1}
                  className={`cinema-osd-btn cinema-focusable${isButtonFocused("go_live") ? " is-focused" : ""}`}
                  onFocus={() => {
                    onFocusedButtonIndexChange(indexOf("go_live"));
                    onUserActivity();
                  }}
                  onMouseEnter={() => {
                    onFocusedButtonIndexChange(indexOf("go_live"));
                    onUserActivity();
                  }}
                  onClick={onGoLive}
                >
                  <Radio size={18} aria-hidden="true" />
                  <span>Go Live</span>
                </button>
              )}
              <button
                ref={(el) => {
                  buttonRefs.current.reload = el;
                }}
                type="button"
                tabIndex={visible ? 0 : -1}
                className={`cinema-osd-btn cinema-focusable${isButtonFocused("reload") ? " is-focused" : ""}`}
                onFocus={() => {
                  onFocusedButtonIndexChange(indexOf("reload"));
                  onUserActivity();
                }}
                onMouseEnter={() => {
                  onFocusedButtonIndexChange(indexOf("reload"));
                  onUserActivity();
                }}
                onClick={() => {
                  onFocusedButtonIndexChange(indexOf("reload"));
                  onUserActivity();
                  onReload();
                }}
              >
                <RotateCw size={18} aria-hidden="true" />
                <span>Reload</span>
              </button>
            </div>

            <div className="cinema-osd-row__group">
              <button
                ref={(el) => {
                  buttonRefs.current.quality = el;
                }}
                type="button"
                tabIndex={visible ? 0 : -1}
                aria-expanded={qualityPickerOpen}
                className={`cinema-osd-btn cinema-focusable${qualityPickerOpen ? " is-active" : ""}${isButtonFocused("quality") ? " is-focused" : ""}`}
                onFocus={() => {
                  onFocusedButtonIndexChange(indexOf("quality"));
                  onUserActivity();
                }}
                onMouseEnter={() => {
                  onFocusedButtonIndexChange(indexOf("quality"));
                  onUserActivity();
                }}
                onClick={() => {
                  onFocusedButtonIndexChange(indexOf("quality"));
                  onUserActivity();
                  onToggleQualityPicker();
                }}
              >
                <SlidersHorizontal size={18} aria-hidden="true" />
                <span>Quality: {selectedQuality}</span>
              </button>

              {canSwitchChannels && (
                <button
                  ref={(el) => {
                    buttonRefs.current.channels = el;
                  }}
                  type="button"
                  tabIndex={visible ? 0 : -1}
                  aria-expanded={channelStripOpen}
                  className={`cinema-osd-btn cinema-focusable${channelStripOpen ? " is-active" : ""}${isButtonFocused("channels") ? " is-focused" : ""}`}
                  onFocus={() => {
                    onFocusedButtonIndexChange(indexOf("channels"));
                    onUserActivity();
                  }}
                  onMouseEnter={() => {
                    onFocusedButtonIndexChange(indexOf("channels"));
                    onUserActivity();
                  }}
                  onClick={() => {
                    onFocusedButtonIndexChange(indexOf("channels"));
                    onUserActivity();
                    onToggleChannelStrip();
                  }}
                >
                  <Tv size={18} aria-hidden="true" />
                  <span>Channels</span>
                </button>
              )}

              {canFullscreen && (
                <button
                  ref={(el) => {
                    buttonRefs.current.fullscreen = el;
                  }}
                  type="button"
                  tabIndex={visible ? 0 : -1}
                  className={`cinema-osd-btn cinema-focusable${isButtonFocused("fullscreen") ? " is-focused" : ""}`}
                  onFocus={() => {
                    onFocusedButtonIndexChange(indexOf("fullscreen"));
                    onUserActivity();
                  }}
                  onMouseEnter={() => {
                    onFocusedButtonIndexChange(indexOf("fullscreen"));
                    onUserActivity();
                  }}
                  onClick={() => {
                    onFocusedButtonIndexChange(indexOf("fullscreen"));
                    onUserActivity();
                    onToggleFullscreen();
                  }}
                >
                  {isFullscreen ? (
                    <Minimize size={18} aria-hidden="true" />
                  ) : (
                    <Maximize size={18} aria-hidden="true" />
                  )}
                  <span>{isFullscreen ? "Exit Fullscreen" : "Fullscreen"}</span>
                </button>
              )}
            </div>
          </div>

          {visible && channelStripOpen && canSwitchChannels && (
            <ChannelStrip
              streams={channels}
              activeStreamId={stream.id}
              active={visible && channelStripOpen}
              onSelectChannel={onSelectChannel}
              onClose={onCloseChannelStrip}
              onUserActivity={onUserActivity}
            />
          )}
        </div>
      </div>
    </>
  );
}
