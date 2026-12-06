import "../styles/primitives.css";
import { Tv } from "lucide-react";
import type { KeyboardEvent, Ref } from "react";
import { normalizeRemoteKey } from "../navigation/remoteKeys";

export interface ModeToggleProps {
  tvMode: boolean;
  onToggle: () => void;
  focused?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onPointerFocus?: () => void;
}

/**
 * Accessible switch toggling between TV Mode (10-foot Cinema UI) and Standard Mode.
 */
export function ModeToggle({
  tvMode,
  onToggle,
  focused = false,
  buttonRef,
  onPointerFocus,
}: ModeToggleProps) {
  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    if (normalizeRemoteKey(event) === "ok") {
      event.preventDefault();
      onToggle();
    }
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      role="switch"
      aria-checked={tvMode}
      aria-label="TV Mode"
      className={`cinema-mode-toggle cinema-focusable${focused ? " is-focused" : ""}${tvMode ? " is-on" : ""}`}
      onClick={onToggle}
      onKeyDown={handleKeyDown}
      onFocus={onPointerFocus}
      onMouseEnter={onPointerFocus}
    >
      <Tv size={16} aria-hidden="true" />
      <span className="cinema-mode-toggle__label">TV Mode</span>
      <span className="cinema-mode-toggle__track" aria-hidden="true">
        <span className="cinema-mode-toggle__thumb" />
      </span>
      <span className="cinema-mode-toggle__state">{tvMode ? "ON" : "OFF"}</span>
    </button>
  );
}
