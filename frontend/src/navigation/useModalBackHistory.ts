import { useCallback, useEffect, useRef } from "react";

const MODAL_HISTORY_KEY = "__cinemaModal";
let modalHistorySeq = 0;

interface ModalHistoryState {
  [key: string]: unknown;
  [MODAL_HISTORY_KEY]?: string;
}

function readCurrentHistoryState(): ModalHistoryState {
  const raw: unknown = window.history.state;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as ModalHistoryState;
  }
  return {};
}

function extractModalToken(raw: unknown): string | null {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const value = (raw as ModalHistoryState)[MODAL_HISTORY_KEY];
    return typeof value === "string" ? value : null;
  }
  return null;
}

function getCurrentModalToken(): string | null {
  return extractModalToken(window.history.state);
}

function pushModalState(token: string): boolean {
  try {
    const prev = readCurrentHistoryState();
    const next: ModalHistoryState = { ...prev, [MODAL_HISTORY_KEY]: token };
    window.history.pushState(next, "", window.location.href);
    return true;
  } catch {
    return false;
  }
}

function popModalStateIfTop(token: string): void {
  if (getCurrentModalToken() !== token) {
    return;
  }
  try {
    window.history.back();
  } catch {
    // Ignore history navigation errors in restricted browser environments.
  }
}

export interface UseModalBackHistoryOptions {
  opened: boolean;
  canClose: boolean;
  onClose: () => void;
}

/**
 * Integrates modal open/close lifecycle with the browser History API so LG webOS TV
 * remote Back presses (which dispatch popstate / history.back()) close the open modal
 * instead of navigating away from the current page.
 */
export function useModalBackHistory({ opened, canClose, onClose }: UseModalBackHistoryOptions): {
  notifyHardwareBackKeyClose: () => void;
} {
  const tokenRef = useRef<string | null>(null);
  const closedByHardwareBackRef = useRef(false);
  const deferredPopTimerRef = useRef<number | null>(null);
  const canCloseRef = useRef(canClose);
  const onCloseRef = useRef(onClose);

  canCloseRef.current = canClose;
  onCloseRef.current = onClose;

  const cancelDeferredPop = useCallback(() => {
    if (deferredPopTimerRef.current !== null) {
      window.clearTimeout(deferredPopTimerRef.current);
      deferredPopTimerRef.current = null;
    }
  }, []);

  const notifyHardwareBackKeyClose = useCallback(() => {
    closedByHardwareBackRef.current = true;
  }, []);

  // Push a synthetic history entry on open, and pop it cleanly on programmatic close.
  useEffect(() => {
    cancelDeferredPop();

    if (opened) {
      closedByHardwareBackRef.current = false;
      if (tokenRef.current === null) {
        modalHistorySeq += 1;
        const token = `cinema-modal-${modalHistorySeq}`;
        if (pushModalState(token)) {
          tokenRef.current = token;
        }
      }

      const handlePopState = (event: PopStateEvent) => {
        const activeToken = tokenRef.current;
        if (activeToken === null) {
          return;
        }
        if (extractModalToken(event.state) === activeToken) {
          return;
        }
        if (!canCloseRef.current) {
          pushModalState(activeToken);
          return;
        }
        tokenRef.current = null;
        closedByHardwareBackRef.current = false;
        cancelDeferredPop();
        onCloseRef.current();
      };

      window.addEventListener("popstate", handlePopState);
      return () => {
        window.removeEventListener("popstate", handlePopState);
      };
    }

    const activeToken = tokenRef.current;
    if (activeToken !== null) {
      tokenRef.current = null;
      const deferred = closedByHardwareBackRef.current;
      closedByHardwareBackRef.current = false;
      if (deferred) {
        deferredPopTimerRef.current = window.setTimeout(() => {
          deferredPopTimerRef.current = null;
          popModalStateIfTop(activeToken);
        }, 0);
      } else {
        popModalStateIfTop(activeToken);
      }
    }
  }, [opened, cancelDeferredPop]);

  // Clean up synthetic history entry if unmounted while still open (deferred to stay StrictMode-safe).
  useEffect(() => {
    cancelDeferredPop();
    return () => {
      const activeToken = tokenRef.current;
      if (activeToken === null) {
        return;
      }
      deferredPopTimerRef.current = window.setTimeout(() => {
        deferredPopTimerRef.current = null;
        if (tokenRef.current === activeToken) {
          tokenRef.current = null;
          popModalStateIfTop(activeToken);
        }
      }, 0);
    };
  }, [cancelDeferredPop]);

  return { notifyHardwareBackKeyClose };
}
