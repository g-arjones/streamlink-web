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
import { PillSelector } from "./PillSelector";
import {
  PIPELINE_OPTIONS,
  buildQualityOptions,
  getErrorMessage,
  resolveSupportedQuality,
} from "./streamHelpers";

export interface FavoriteModalProps {
  opened: boolean;
  onClose: () => void;
  stream?: StreamView | null;
  onSaved?: (stream: StreamView) => void;
  tvMode?: boolean;
}

type ModalRow = "url" | "name" | "quality" | "pipeline" | "actions";

const TV_ROW_ORDER: readonly ModalRow[] = ["url", "name", "quality", "pipeline", "actions"];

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
  onSaved,
  tvMode = false,
}: FavoriteModalProps) {
  const isEdit = stream !== null;
  const titleId = useId();
  const urlInputId = useId();
  const nameInputId = useId();
  const qualitySelectId = useId();
  const pipelineSelectId = useId();

  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [quality, setQuality] = useState("best");
  const [pipeline, setPipeline] = useState("direct_ts");
  const [probedMetadata, setProbedMetadata] = useState<StreamMetadata | null>(null);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeRow, setActiveRow] = useState<ModalRow>("url");
  const [urlCol, setUrlCol] = useState<0 | 1>(0);
  const [actionsCol, setActionsCol] = useState<0 | 1>(0);
  const [qualityPillIndex, setQualityPillIndex] = useState(0);
  const [pipelinePillIndex, setPipelinePillIndex] = useState(0);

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

  // Reset form state when modal opens.
  useEffect(() => {
    if (!opened) {
      return;
    }
    const nextQuality = stream?.quality ?? "best";
    const nextPipeline = stream?.pipeline ?? "direct_ts";
    const nextMeta = stream?.last_metadata ?? null;
    const nextQualityOptions = buildQualityOptions(nextMeta?.available_qualities, nextQuality);
    const nextPipelineValues = PIPELINE_OPTIONS.map((option) => option.value);

    setUrl(stream?.url ?? "");
    setName(stream?.name ?? "");
    setQuality(nextQuality);
    setPipeline(nextPipeline);
    setProbedMetadata(nextMeta);
    setError(null);
    setActiveRow("url");
    setUrlCol(0);
    setActionsCol(0);
    setQualityPillIndex(findSelectedIndex(nextQualityOptions, nextQuality));
    setPipelinePillIndex(findSelectedIndex(nextPipelineValues, nextPipeline));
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
    setQualityPillIndex((prev) => clampIndex(prev, qualityOptions.length));
  }, [qualityOptions.length]);

  useEffect(() => {
    setPipelinePillIndex((prev) => clampIndex(prev, PIPELINE_OPTIONS.length));
  }, []);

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
    setProbing(true);
    try {
      const metadata = await probeUrl({ url: trimmed });
      setProbedMetadata(metadata);
      if (!name.trim()) {
        const autoName = metadata.author?.trim() || metadata.title?.trim() || "";
        if (autoName) {
          setName(autoName);
        }
      }
      setQuality((current) => {
        const resolved = resolveSupportedQuality(current, metadata.available_qualities);
        const nextOptions = buildQualityOptions(metadata.available_qualities, resolved);
        setQualityPillIndex(findSelectedIndex(nextOptions, resolved));
        return resolved;
      });
    } catch (err) {
      setError(getErrorMessage(err, "Failed to probe stream URL"));
    } finally {
      setProbing(false);
    }
  }

  async function submitFavorite() {
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setError("Stream URL is required");
      return;
    }

    setError(null);
    setSaving(true);
    try {
      const trimmedName = name.trim();
      const saved = isEdit
        ? await updateStream(stream.id, {
            name: trimmedName || null,
            url: trimmedUrl,
            quality,
            pipeline,
          })
        : await createStream({
            name: trimmedName || null,
            url: trimmedUrl,
            quality,
            pipeline,
          });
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
                    setUrl(event.currentTarget.value);
                    if (probedMetadata) {
                      setProbedMetadata(null);
                    }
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
                {probedMetadata.author && (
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

            {tvMode ? (
              <>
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

                <div className="cinema-field">
                  <span className="cinema-field__label">Pipeline</span>
                  <PillSelector
                    label="Pipeline"
                    options={PIPELINE_OPTIONS}
                    value={pipeline}
                    onSelect={(nextPipeline) => {
                      setActiveRow("pipeline");
                      setPipeline(nextPipeline);
                    }}
                    focusedIndex={pipelinePillIndex}
                    onFocusIndex={(index) => {
                      setActiveRow("pipeline");
                      setPipelinePillIndex(index);
                    }}
                    active={tvMode && activeRow === "pipeline"}
                    disabled={saving}
                  />
                </div>
              </>
            ) : (
              <div className="cinema-grid-2">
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

                <div className="cinema-field">
                  <label htmlFor={pipelineSelectId} className="cinema-field__label">
                    Pipeline
                  </label>
                  <select
                    id={pipelineSelectId}
                    value={pipeline}
                    onChange={(event) => setPipeline(event.currentTarget.value)}
                    disabled={saving}
                    className="cinema-select cinema-focusable"
                  >
                    {PIPELINE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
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
                disabled={saving}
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
