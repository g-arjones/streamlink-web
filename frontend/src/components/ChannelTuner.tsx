import { useEffect, useRef, useState } from "react";
import type { StreamView } from "../api/types";
import { isTextInputTarget, normalizeRemoteKey, remoteDigit } from "../navigation/remoteKeys";

interface ChannelTunerProps {
  streams: readonly StreamView[];
  previousId?: string | null;
  onTune: (id: string) => void;
}

const ENTRY_MS = 1500;

/** Mounted only where the TV remote can tune. Never takes focus from the D-pad. */
export function ChannelTuner(props: ChannelTunerProps) {
  const latest = useRef(props);
  latest.current = props;
  const [display, setDisplay] = useState<{ digits: string; error?: string } | null>(null);

  useEffect(() => {
    let digits = "";
    let timer: number | undefined;
    let focusTimer: number | undefined;
    let entryFocus: Element | null = null;
    let blurPending = false;
    function clear() {
      window.clearTimeout(timer);
      window.clearTimeout(focusTimer);
      entryFocus = null;
      blurPending = false;
      digits = "";
      setDisplay(null);
    }

    function commit() {
      if (blurPending && entryFocus?.isConnected && document.activeElement !== entryFocus) {
        return clear();
      }
      const { streams, previousId, onTune } = latest.current;
      const entered = digits;
      clear();
      const target =
        entered === "0"
          ? streams.find((s) => s.id === previousId)
          : streams.find((s) => s.is_favorite && s.channel_number === Number(entered));
      if (target) {
        onTune(target.id);
      } else {
        setDisplay({
          digits: entered,
          error: entered === "0" ? "No previous channel" : "Channel not found",
        });
        timer = window.setTimeout(clear, ENTRY_MS);
      }
    }

    function keyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.shiftKey ||
        event.isComposing ||
        isTextInputTarget(event.target)
      ) {
        return;
      }
      const digit = remoteDigit(event);
      if (digit !== null) {
        event.preventDefault();
        if (event.repeat) return;
        window.clearTimeout(timer);
        if (!digits || !entryFocus?.isConnected) entryFocus = document.activeElement;
        digits += digit;
        const hasMore = latest.current.streams.some(
          (s) =>
            s.is_favorite &&
            s.channel_number != null &&
            String(s.channel_number).startsWith(digits) &&
            String(s.channel_number) !== digits,
        );
        const exact = latest.current.streams.some(
          (s) => s.is_favorite && s.channel_number === Number(digits),
        );
        // Keep invalid prefixes together so a trailing zero cannot recall another stream.
        if (digits === "0" || digits.length === 4 || (exact && !hasMore)) return commit();
        setDisplay({ digits });
        timer = window.setTimeout(commit, ENTRY_MS);
        return;
      }
      const action = normalizeRemoteKey(event);
      if (!action) return;
      if (digits && (action === "ok" || action === "back")) {
        event.preventDefault();
        if (action === "ok") commit();
        else clear();
      } else clear();
    }

    function onBlur(event: FocusEvent) {
      if (event.target === event.currentTarget) return clear();
      if (!digits) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && !target.isConnected) return;
      blurPending = true;
      // A live reorder may move focus through several cards before restoring
      // the same element. Compare once the focus transition has settled.
      window.clearTimeout(focusTimer);
      focusTimer = window.setTimeout(() => {
        blurPending = false;
        if (target && !target.isConnected) return;
        if (document.activeElement !== entryFocus) clear();
      }, 0);
    }

    // Consume pending OK/Back before the home, player or channel strip handles it.
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("mousedown", clear, true);
    // Element blur does not bubble when a remote pointer moves focus between cards.
    window.addEventListener("blur", onBlur, true);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("mousedown", clear, true);
      window.removeEventListener("blur", onBlur, true);
    };
  }, []);

  if (!display) return null;
  const match = props.streams.find(
    (s) => s.is_favorite && s.channel_number === Number(display.digits),
  );
  return (
    <div className="cinema-tuner" role="status">
      <strong>CH {display.digits}</strong>
      <span>{display.error ?? match?.name ?? "Enter channel"}</span>
    </div>
  );
}
