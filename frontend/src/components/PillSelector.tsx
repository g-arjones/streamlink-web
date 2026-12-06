import "../styles/primitives.css";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  isTextInputTarget,
  normalizeRemoteKey,
  scrollFocusTargetIntoView,
} from "../navigation/remoteKeys";

export type PillOption = string | { value: string; label: string };

export interface PillSelectorProps {
  label: string;
  options: readonly PillOption[];
  value: string;
  onSelect: (value: string) => void;
  focusedIndex?: number;
  onFocusIndex?: (index: number) => void;
  onClose?: () => void;
  active?: boolean;
  disabled?: boolean;
}

interface NormalizedOption {
  value: string;
  label: string;
}

function normalizeOptions(options: readonly PillOption[]): NormalizedOption[] {
  return options.map((option) =>
    typeof option === "string" ? { value: option, label: option } : option,
  );
}

function clampIndex(index: number, count: number): number {
  if (count <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(index, count - 1));
}

function findInitialIndex(options: readonly NormalizedOption[], value: string): number {
  const matched = options.findIndex((option) => option.value === value);
  return matched >= 0 ? matched : 0;
}

/**
 * Horizontal pill selector supporting D-pad Left/Right/Enter/Back navigation and pointer clicks.
 */
export function PillSelector({
  label,
  options,
  value,
  onSelect,
  focusedIndex,
  onFocusIndex,
  onClose,
  active = true,
  disabled = false,
}: PillSelectorProps) {
  const normalizedOptions = useMemo(() => normalizeOptions(options), [options]);
  const isControlled = focusedIndex !== undefined;
  const [internalIndex, setInternalIndex] = useState<number>(() =>
    findInitialIndex(normalizedOptions, value),
  );
  const pillRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const resolvedIndex = clampIndex(
    isControlled ? focusedIndex : internalIndex,
    normalizedOptions.length,
  );

  // Sync uncontrolled focus index when options shrink or value changes externally while inactive.
  useEffect(() => {
    if (isControlled) {
      return;
    }
    setInternalIndex((prev) => {
      if (!active) {
        return findInitialIndex(normalizedOptions, value);
      }
      return clampIndex(prev, normalizedOptions.length);
    });
  }, [active, isControlled, normalizedOptions, value]);

  const latestRef = useRef({
    normalizedOptions,
    resolvedIndex,
    isControlled,
    onFocusIndex,
    onSelect,
    onClose,
  });
  latestRef.current = {
    normalizedOptions,
    resolvedIndex,
    isControlled,
    onFocusIndex,
    onSelect,
    onClose,
  };

  // Focus the active pill element when this selector is active.
  useEffect(() => {
    if (!active || disabled || normalizedOptions.length === 0) {
      return;
    }
    const target = pillRefs.current[resolvedIndex] ?? null;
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
  }, [active, disabled, normalizedOptions.length, resolvedIndex]);

  // Handle D-pad Left/Right/OK and optional Back while active.
  useEffect(() => {
    if (!active || disabled) {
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
        normalizedOptions: opts,
        resolvedIndex: idx,
        isControlled: controlled,
        onFocusIndex: notifyFocusIndex,
        onSelect: selectCallback,
        onClose: closeCallback,
      } = latestRef.current;

      if (action === "back") {
        if (closeCallback) {
          event.preventDefault();
          closeCallback();
        }
        return;
      }

      if (isTextInputTarget(event.target)) {
        return;
      }

      if (opts.length === 0) {
        return;
      }

      if (action === "left") {
        event.preventDefault();
        const nextIdx = clampIndex(idx - 1, opts.length);
        if (!controlled) {
          setInternalIndex(nextIdx);
        }
        notifyFocusIndex?.(nextIdx);
        return;
      }

      if (action === "right") {
        event.preventDefault();
        const nextIdx = clampIndex(idx + 1, opts.length);
        if (!controlled) {
          setInternalIndex(nextIdx);
        }
        notifyFocusIndex?.(nextIdx);
        return;
      }

      if (action === "ok") {
        event.preventDefault();
        const selected = opts[clampIndex(idx, opts.length)];
        if (selected) {
          selectCallback(selected.value);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [active, disabled]);

  return (
    <div role="group" aria-label={label} className="cinema-pill-group">
      {normalizedOptions.map((option, index) => {
        const isSelected = option.value === value;
        const isFocused = active && !disabled && index === resolvedIndex;
        return (
          <button
            key={option.value}
            ref={(el) => {
              pillRefs.current[index] = el;
            }}
            type="button"
            disabled={disabled}
            aria-pressed={isSelected}
            className={`cinema-pill cinema-focusable${isSelected ? " is-selected" : ""}${isFocused ? " is-focused" : ""}`}
            onFocus={() => {
              if (disabled) {
                return;
              }
              if (!isControlled) {
                setInternalIndex(index);
              }
              onFocusIndex?.(index);
            }}
            onClick={() => {
              if (disabled) {
                return;
              }
              if (!isControlled) {
                setInternalIndex(index);
              }
              onFocusIndex?.(index);
              onSelect(option.value);
            }}
            onMouseEnter={() => {
              if (disabled || !active) {
                return;
              }
              if (!isControlled) {
                setInternalIndex(index);
              }
              onFocusIndex?.(index);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
