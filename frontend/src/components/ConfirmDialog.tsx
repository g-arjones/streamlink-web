import "../styles/primitives.css";
import { useEffect, useId, useRef, useState } from "react";
import { normalizeRemoteKey } from "../navigation/remoteKeys";
import { useModalBackHistory } from "../navigation/useModalBackHistory";

export interface ConfirmDialogProps {
  opened: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

type DialogAction = "cancel" | "confirm";

/**
 * Centered Cinema confirmation modal that defaults focus to Cancel and restores focus on close.
 */
export function ConfirmDialog({
  opened,
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const messageId = useId();
  const [focusedAction, setFocusedAction] = useState<DialogAction>("cancel");
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const wasOpenedRef = useRef(false);

  const { notifyHardwareBackKeyClose } = useModalBackHistory({
    opened,
    canClose: !busy,
    onClose: onCancel,
  });

  const latestRef = useRef({ focusedAction, busy, onConfirm, onCancel });
  latestRef.current = { focusedAction, busy, onConfirm, onCancel };

  // Save/restore focus across open/close transitions and default focus to Cancel.
  useEffect(() => {
    if (opened && !wasOpenedRef.current) {
      wasOpenedRef.current = true;
      previousActiveRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setFocusedAction("cancel");
    } else if (!opened && wasOpenedRef.current) {
      wasOpenedRef.current = false;
      const previous = previousActiveRef.current;
      previousActiveRef.current = null;
      if (previous && document.contains(previous)) {
        try {
          previous.focus({ preventScroll: true });
        } catch {
          previous.focus();
        }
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
        try {
          previous.focus({ preventScroll: true });
        } catch {
          previous.focus();
        }
      }
    };
  }, []);

  // Synchronize DOM focus with the active action button while open.
  useEffect(() => {
    if (!opened) {
      return;
    }
    const target = focusedAction === "cancel" ? cancelButtonRef.current : confirmButtonRef.current;
    if (target && document.activeElement !== target) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
    }
  }, [opened, focusedAction]);

  // Capture D-pad navigation while open.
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
        focusedAction: currentAction,
        busy: isBusy,
        onConfirm: confirmCallback,
        onCancel: cancelCallback,
      } = latestRef.current;

      if (action === "left") {
        event.preventDefault();
        setFocusedAction("cancel");
        return;
      }

      if (action === "right") {
        event.preventDefault();
        setFocusedAction("confirm");
        return;
      }

      if (action === "up" || action === "down") {
        event.preventDefault();
        return;
      }

      if (action === "back") {
        event.preventDefault();
        if (!isBusy) {
          const isEscape = event.key === "Escape" || event.key === "Esc" || event.keyCode === 27;
          if (!isEscape) {
            notifyHardwareBackKeyClose();
          }
          cancelCallback();
        }
        return;
      }

      if (action === "ok") {
        event.preventDefault();
        if (isBusy) {
          return;
        }
        if (currentAction === "cancel") {
          cancelCallback();
        } else {
          confirmCallback();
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
        if (event.target === event.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        className="cinema-modal cinema-modal--confirm"
      >
        <div className="cinema-modal__header">
          <h2 id={titleId} className="cinema-modal__title">
            {title}
          </h2>
        </div>

        <p id={messageId} className="cinema-modal__message">
          {message}
        </p>

        <div className="cinema-modal__actions">
          <button
            ref={cancelButtonRef}
            type="button"
            disabled={busy}
            className={`cinema-btn cinema-btn--secondary cinema-focusable${focusedAction === "cancel" ? " is-focused" : ""}`}
            onClick={onCancel}
            onFocus={() => setFocusedAction("cancel")}
            onMouseEnter={() => setFocusedAction("cancel")}
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmButtonRef}
            type="button"
            disabled={busy}
            className={`cinema-btn ${danger ? "cinema-btn--danger" : "cinema-btn--primary"} cinema-focusable${focusedAction === "confirm" ? " is-focused" : ""}`}
            onClick={onConfirm}
            onFocus={() => setFocusedAction("confirm")}
            onMouseEnter={() => setFocusedAction("confirm")}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
