import "../styles/primitives.css";
import { AlertCircle, Search } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { createStream, probeUrl, updateStream } from "../api/client";
import type { StreamMetadata, StreamView } from "../api/types";
import {
  isTextInputTarget,
  normalizeRemoteKey,
  scrollFocusTargetIntoView,
} from "../navigation/remoteKeys";
import { useModalBackHistory } from "../navigation/useModalBackHistory";
import { previewChannel } from "./channelNumbers";
import { PillSelector } from "./PillSelector";
import { buildQualityOptions, getErrorMessage, resolveSupportedQuality } from "./streamHelpers";

export interface FavoriteModalProps {
  opened: boolean;
  onClose: () => void;
  stream?: StreamView | null;
  favorites?: readonly StreamView[];
  onSaved?: (stream: StreamView) => void;
  tvMode?: boolean;
}

type ModalRow = "url" | "name" | "channel" | "quality" | "actions";

const TV_ROW_ORDER: readonly ModalRow[] = ["url", "name", "channel", "quality", "actions"];

function clampIndex(index: number, count: number): number {
  if (count <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(index, count - 1));
}

function findSelectedIndex(options: readonly string[], value: string): number {
  const index = options.indexOf(value);
  return index >= 0 ? index : 0;
}

function focusElement(el: HTMLElement | null): void {
  if (!el) {
    return;
  }
  if (document.activeElement !== el) {
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
  }
  scrollFocusTargetIntoView(el);
}

/**
 * Mantine-free Cinema modal for adding and editing favorite streams in Standard and TV modes.
 */
export function FavoriteModal({
  opened,
  onClose,
  stream = null,
  favorites = [],
  onSaved,
  tvMode = false,
}: FavoriteModalProps) {
  const isEdit = stream !== null;
  const titleId = useId();
  const urlInputId = useId();
  const nameInputId = useId();
  const channelInputId = useId();
  const channelNoteId = useId();
  const channelInputRef = useRef<HTMLInputElement | null>(null);
  const [channelDraft, setChannelDraft] = useState<string | null>(null);
  const currentNumber = stream
    ? (favorites.find((item) => item.id === stream.id)?.channel_number ?? stream.channel_number)
    : null;
  const channel = channelDraft ?? (currentNumber == null ? "" : String(currentNumber));
  const {
    suggested,
    error: channelError,
    shifted,
  } = useMemo(
    () => previewChannel(opened ? favorites : [], stream?.id, channel),
    [opened, favorites, stream?.id, channel],
  );
  const qualitySelectId = useId();

  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [quality, setQuality] = useState("best");
  const [preview, setPreview] = useState<{ url: string; metadata: StreamMetadata } | null>(null);
  const probeGeneration = useRef(0);

  function getCreateMetadata(trimmedUrl: string): StreamMetadata | null {
    return preview?.url === trimmedUrl ? preview.metadata : null;
  }

  const probedMetadata = isEdit ? preview?.metadata : getCreateMetadata(url.trim());
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeRow, setActiveRow] = useState<ModalRow>("url");
  const [urlCol, setUrlCol] = useState<0 | 1>(0);
  const [actionsCol, setActionsCol] = useState<0 | 1>(0);
  const [qualityPillIndex, setQualityPillIndex] = useState(0);

  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const probeButtonRef = useRef<HTMLButtonElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const wasOpenedRef = useRef(false);

  const { notifyHardwareBackKeyClose } = useModalBackHistory({
    opened,
    canClose: !saving,
    onClose,
  });

  const qualityOptions = useMemo(
    () => buildQualityOptions(probedMetadata?.available_qualities, quality),
    [probedMetadata?.available_qualities, quality],
  );

  function invalidateAddProbe(): void {
    probeGeneration.current++;
    setProbing(false);
    setPreview(null);
    setError(null);
  }

  // Reset form state when modal opens.
  useEffect(() => {
    if (!opened) {
      return;
    }
    const nextQuality = stream?.quality ?? "best";
    const nextMeta = stream?.last_metadata ?? null;
    const nextQualityOptions = buildQualityOptions(nextMeta?.available_qualities, nextQuality);

    setUrl(stream?.url ?? "");
    setName(stream?.name ?? "");
    setChannelDraft(null);
    setQuality(nextQuality);
    setPreview(stream && nextMeta ? { url: stream.url, metadata: nextMeta } : null);
    setProbing(false);
    setError(null);
    setActiveRow("url");
    setUrlCol(0);
    setActionsCol(0);
    setQualityPillIndex(findSelectedIndex(nextQualityOptions, nextQuality));
    return () => {
      // A later session may start with the very same URL.
      probeGeneration.current++;
    };
  }, [opened, stream]);

  // Save/restore document.activeElement across open/close.
  useEffect(() => {
    if (opened && !wasOpenedRef.current) {
      wasOpenedRef.current = true;
      previousActiveRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      focusElement(urlInputRef.current);
    } else if (!opened && wasOpenedRef.current) {
      wasOpenedRef.current = false;
      const previous = previousActiveRef.current;
      previousActiveRef.current = null;
      if (previous && document.contains(previous)) {
        focusElement(previous);
      }
    }
  }, [opened]);

  // Restore focus if unmounted while still open.
  useEffect(() => {
    return () => {
      if (!wasOpenedRef.current) {
        return;
      }
      wasOpenedRef.current = false;
      const previous = previousActiveRef.current;
      previousActiveRef.current = null;
      if (previous && document.contains(previous)) {
        focusElement(previous);
      }
    };
  }, []);

  // Clamp pill indices if available qualities change after probe.
  useEffect(() => {
    if (!opened) {
      return;
    }
    setQualityPillIndex((prev) => clampIndex(prev, qualityOptions.length));
  }, [opened, qualityOptions.length]);

  // Keep DOM focus aligned with active TV row/column.
  useEffect(() => {
    if (!opened || !tvMode) {
      return;
    }
    if (activeRow === "url") {
      focusElement(urlCol === 0 ? urlInputRef.current : probeButtonRef.current);
      return;
    }
    if (activeRow === "name") {
      focusElement(nameInputRef.current);
      return;
    }
    if (activeRow === "channel") {
      focusElement(channelInputRef.current);
      return;
    }
    if (activeRow === "actions") {
      focusElement(actionsCol === 0 ? cancelButtonRef.current : saveButtonRef.current);
    }
  }, [opened, tvMode, activeRow, urlCol, actionsCol]);

  async function handleProbe() {
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Enter a stream URL before probing");
      return;
    }

    setError(null);
    const generation = ++probeGeneration.current;
    setProbing(true);
    try {
      const metadata = await probeUrl({ url: trimmed });
      if (generation !== probeGeneration.current) return;
      setPreview({ url: trimmed, metadata });
      const autoName = metadata.author?.trim() || metadata.title?.trim();
      if (autoName) {
        setName((current) => ((isEdit ? name : current).trim() ? current : autoName));
      }
      setQuality((current) => {
        const resolved = resolveSupportedQuality(current, metadata.available_qualities);
        const nextOptions = buildQualityOptions(metadata.available_qualities, resolved);
        setQualityPillIndex(findSelectedIndex(nextOptions, resolved));
        return resolved;
      });
    } catch (err) {
      if (generation !== probeGeneration.current) return;
      setError(getErrorMessage(err, "Failed to probe stream URL"));
    } finally {
      if (generation === probeGeneration.current) setProbing(false);
    }
  }

  async function submitFavorite() {
    if (channelError || saving) return;
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setError("Stream URL is required");
      return;
    }

    setError(null);
    setSaving(true);
    try {
      const metadata = isEdit ? null : getCreateMetadata(trimmedUrl);
      const payload = {
        ...(metadata && { last_metadata: metadata }),
        name: name.trim() || null,
        url: trimmedUrl,
        quality,
        ...(channelDraft !== null && channel && Number(channel) !== currentNumber
          ? { channel_number: Number(channel) }
          : {}),
      };
      const saved = isEdit ? await updateStream(stream.id, payload) : await createStream(payload);
      latestRef.current.onSaved?.(saved);
      latestRef.current.onClose();
    } catch (err) {
      setError(getErrorMessage(err, "Failed to save favorite"));
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitFavorite();
  }

  const latestRef = useRef({
    tvMode,
    saving,
    probing,
    activeRow,
    urlCol,
    actionsCol,
    onSaved,
    onClose,
    handleProbe,
    submitFavorite,
  });
  latestRef.current = {
    tvMode,
    saving,
    probing,
    activeRow,
    urlCol,
    actionsCol,
    onSaved,
    onClose,
    handleProbe,
    submitFavorite,
  };

  // Global modal keydown listener: Back closes in all modes; TV Mode handles row & button D-pad.
  useEffect(() => {
    if (!opened) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) {
        return;
      }

      const action = normalizeRemoteKey(event);
      if (!action) {
        return;
      }

      const {
        tvMode: isTvMode,
        saving: isSaving,
        probing: isProbing,
        activeRow: row,
        urlCol: currentUrlCol,
        actionsCol: currentActionsCol,
        onClose: closeCallback,
        handleProbe: probeCallback,
        submitFavorite: submitCallback,
      } = latestRef.current;

      if (action === "back") {
        event.preventDefault();
        if (!isSaving) {
          const isEscape = event.key === "Escape" || event.key === "Esc" || event.keyCode === 27;
          if (!isEscape) {
            notifyHardwareBackKeyClose();
          }
          closeCallback();
        }
        return;
      }

      if (!isTvMode) {
        return;
      }

      const inTextInput = isTextInputTarget(event.target);

      // Never hijack text cursor navigation or Enter submission inside text inputs.
      if (inTextInput && (action === "left" || action === "right" || action === "ok")) {
        return;
      }

      if (action === "up" || action === "down") {
        event.preventDefault();
        const currentIdx = TV_ROW_ORDER.indexOf(row);
        const delta = action === "down" ? 1 : -1;
        const nextRow = TV_ROW_ORDER[clampIndex(currentIdx + delta, TV_ROW_ORDER.length)];
        setActiveRow(nextRow);
        return;
      }

      if (action === "left" || action === "right") {
        if (row === "url" && !inTextInput) {
          event.preventDefault();
          setUrlCol(action === "left" ? 0 : 1);
          return;
        }
        if (row === "actions") {
          event.preventDefault();
          setActionsCol(action === "left" ? 0 : 1);
        }
        return;
      }

      if (action === "ok" && !inTextInput) {
        if (row === "url" && currentUrlCol === 1) {
          event.preventDefault();
          if (!isSaving && !isProbing) {
            void probeCallback();
          }
          return;
        }
        if (row === "actions") {
          event.preventDefault();
          if (isSaving) {
            return;
          }
          if (currentActionsCol === 0) {
            closeCallback();
          } else {
            void submitCallback();
          }
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [opened, notifyHardwareBackKeyClose]);

  if (!opened) {
    return null;
  }

  return (
    <div
      className="cinema-modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="cinema-modal">
        <div className="cinema-modal__header">
          <h2 id={titleId} className="cinema-modal__title">
            {isEdit ? "Edit Favorite" : "Add Favorite"}
          </h2>
        </div>

        <form onSubmit={handleSubmit} noValidate>
          <div className="cinema-modal__body">
            <div className="cinema-field">
              <label htmlFor={urlInputId} className="cinema-field__label">
                Stream URL
              </label>
              <div className="cinema-field__row">
                <input
                  ref={urlInputRef}
                  id={urlInputId}
                  type="text"
                  placeholder="https://twitch.tv/channel"
                  value={url}
                  onChange={(event) => {
                    const nextUrl = event.currentTarget.value;
                    if (isEdit) {
                      setPreview(null);
                    } else if (nextUrl.trim() !== url.trim()) {
                      invalidateAddProbe();
                    }
                    setUrl(nextUrl);
                  }}
                  onFocus={() => {
                    setActiveRow("url");
                    setUrlCol(0);
                  }}
                  required
                  disabled={saving}
                  className={`cinema-input cinema-focusable${tvMode && activeRow === "url" && urlCol === 0 ? " is-focused" : ""}`}
                />
                <button
                  ref={probeButtonRef}
                  type="button"
                  disabled={saving || probing}
                  aria-busy={probing}
                  onClick={() => void handleProbe()}
                  onFocus={() => {
                    setActiveRow("url");
                    setUrlCol(1);
                  }}
                  className={`cinema-btn cinema-btn--secondary cinema-focusable${tvMode && activeRow === "url" && urlCol === 1 ? " is-focused" : ""}`}
                >
                  <Search size={16} aria-hidden="true" />
                  <span>Probe</span>
                </button>
              </div>
            </div>

            {probedMetadata && (
              <div className="cinema-meta-strip">
                <span className="cinema-badge cinema-badge--accent">{probedMetadata.plugin}</span>
                {probedMetadata.author?.trim() && (
                  <span className="cinema-badge">{probedMetadata.author}</span>
                )}
                {probedMetadata.category && (
                  <span className="cinema-badge cinema-badge--muted">
                    {probedMetadata.category}
                  </span>
                )}
                {probedMetadata.title && (
                  <span className="cinema-meta-title">{probedMetadata.title}</span>
                )}
              </div>
            )}

            <div className="cinema-grid-2">
              <div className="cinema-field">
                <label htmlFor={nameInputId} className="cinema-field__label">
                  Name
                </label>
                <input
                  ref={nameInputRef}
                  id={nameInputId}
                  type="text"
                  placeholder="Auto-detected if left blank"
                  value={name}
                  onChange={(event) => setName(event.currentTarget.value)}
                  onFocus={() => setActiveRow("name")}
                  disabled={saving}
                  className={`cinema-input cinema-focusable${tvMode && activeRow === "name" ? " is-focused" : ""}`}
                />
              </div>

              <div className="cinema-field">
                <label htmlFor={channelInputId} className="cinema-field__label">
                  Channel number
                </label>
                <input
                  ref={channelInputRef}
                  id={channelInputId}
                  type="text"
                  inputMode="numeric"
                  pattern="[1-9][0-9]{0,3}"
                  value={channel}
                  placeholder={isEdit ? "1–9999" : `Auto (${suggested})`}
                  onChange={(event) => setChannelDraft(event.currentTarget.value)}
                  onFocus={(event) => {
                    setActiveRow("channel");
                    event.currentTarget.select();
                  }}
                  disabled={saving}
                  aria-invalid={!!channelError}
                  aria-describedby={channelError || shifted ? channelNoteId : undefined}
                  className={`cinema-input cinema-focusable${tvMode && activeRow === "channel" ? " is-focused" : ""}`}
                />
              </div>
            </div>
            {(channelError || shifted > 0) && (
              <div
                className={`cinema-alert${channelError ? " cinema-alert--error" : ""}`}
                id={channelNoteId}
                role={channelError ? "alert" : "status"}
              >
                <AlertCircle size={18} aria-hidden="true" />
                <span>
                  {channelError ||
                    `Channel ${channel} is taken. Saving will move ${shifted} ${shifted === 1 ? "channel" : "channels"} up by one.`}
                </span>
              </div>
            )}

            {tvMode ? (
              <div className="cinema-field">
                <span className="cinema-field__label">Quality</span>
                <PillSelector
                  label="Quality"
                  options={qualityOptions}
                  value={quality}
                  onSelect={(nextQuality) => {
                    setActiveRow("quality");
                    setQuality(nextQuality);
                  }}
                  focusedIndex={qualityPillIndex}
                  onFocusIndex={(index) => {
                    setActiveRow("quality");
                    setQualityPillIndex(index);
                  }}
                  active={tvMode && activeRow === "quality"}
                  disabled={saving}
                />
              </div>
            ) : (
              <div className="cinema-field">
                <label htmlFor={qualitySelectId} className="cinema-field__label">
                  Quality
                </label>
                <select
                  id={qualitySelectId}
                  value={quality}
                  onChange={(event) => setQuality(event.currentTarget.value)}
                  disabled={saving}
                  className="cinema-select cinema-focusable"
                >
                  {qualityOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {error && (
              <div role="alert" className="cinema-alert cinema-alert--error">
                <AlertCircle size={18} aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            <div className="cinema-modal__actions">
              <button
                ref={cancelButtonRef}
                type="button"
                disabled={saving}
                onClick={onClose}
                onFocus={() => {
                  setActiveRow("actions");
                  setActionsCol(0);
                }}
                onMouseEnter={() => {
                  setActiveRow("actions");
                  setActionsCol(0);
                }}
                className={`cinema-btn cinema-btn--subtle cinema-focusable${tvMode && activeRow === "actions" && actionsCol === 0 ? " is-focused" : ""}`}
              >
                Cancel
              </button>
              <button
                ref={saveButtonRef}
                type="submit"
                disabled={saving || !!channelError}
                aria-busy={saving}
                onFocus={() => {
                  setActiveRow("actions");
                  setActionsCol(1);
                }}
                onMouseEnter={() => {
                  setActiveRow("actions");
                  setActionsCol(1);
                }}
                className={`cinema-btn cinema-btn--primary cinema-focusable${tvMode && activeRow === "actions" && actionsCol === 1 ? " is-focused" : ""}`}
              >
                {isEdit ? "Save Changes" : "Save Favorite"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
