import { useCallback, useEffect, useRef, useState } from "react";
import {
  isTextInputTarget,
  normalizeRemoteKey,
  scrollFocusTargetIntoView,
  type RemoteAction,
} from "./remoteKeys";

export interface ZoneConfig {
  id: string;
  count: number;
  orientation?: "horizontal" | "vertical";
  nextUp?: string | (() => string | null);
  nextDown?: string | (() => string | null);
  nextLeft?: string | (() => string | null);
  nextRight?: string | (() => string | null);
}

export interface UseZoneFocusOptions {
  zones: readonly ZoneConfig[];
  initialZone: string;
  initialIndex?: number;
  enabled?: boolean;
  onActivate?: (zoneId: string, index: number) => void;
  onBack?: () => void;
  onFocusChange?: (zoneId: string, index: number) => void;
}

export interface UseZoneFocusResult {
  activeZone: string;
  activeIndex: number;
  setFocus: (zoneId: string, index?: number) => void;
  getZoneMemory: (zoneId: string) => number;
  registerElement: (zoneId: string, index: number) => (el: HTMLElement | null) => void;
  isFocused: (zoneId: string, index: number) => boolean;
}

interface FocusPosition {
  zoneId: string;
  index: number;
}

function clampIndex(index: number, count: number): number {
  if (count <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(index, count - 1));
}

function elementKey(zoneId: string, index: number): string {
  return `${zoneId}\0${index}`;
}

function resolveZoneTarget(target: string | (() => string | null) | undefined): string | null {
  if (typeof target === "function") {
    return target();
  }
  return target ?? null;
}

function getDirectionalResolver(
  zone: ZoneConfig,
  action: Extract<RemoteAction, "up" | "down" | "left" | "right">,
): string | (() => string | null) | undefined {
  switch (action) {
    case "up":
      return zone.nextUp;
    case "down":
      return zone.nextDown;
    case "left":
      return zone.nextLeft;
    case "right":
      return zone.nextRight;
  }
}

function findFallbackZone(
  zones: readonly ZoneConfig[],
  failedZoneId: string,
  initialZoneId: string,
): ZoneConfig | null {
  const failedZone = zones.find((zone) => zone.id === failedZoneId);
  if (failedZone) {
    const neighborResolvers = [
      failedZone.nextUp,
      failedZone.nextDown,
      failedZone.nextLeft,
      failedZone.nextRight,
    ];
    for (const resolver of neighborResolvers) {
      const candidateId = resolveZoneTarget(resolver);
      if (!candidateId) {
        continue;
      }
      const candidate = zones.find((zone) => zone.id === candidateId && zone.count > 0);
      if (candidate) {
        return candidate;
      }
    }
  }

  const initial = zones.find((zone) => zone.id === initialZoneId && zone.count > 0);
  if (initial) {
    return initial;
  }

  return zones.find((zone) => zone.count > 0) ?? null;
}

function focusElementWithoutScroll(element: HTMLElement): void {
  try {
    element.focus({ preventScroll: true });
  } catch {
    element.focus();
  }
}

/**
 * Deterministic zone-based D-pad focus engine with per-zone memory and DOM focus synchronization.
 */
export function useZoneFocus(options: UseZoneFocusOptions): UseZoneFocusResult {
  const {
    zones,
    initialZone,
    initialIndex = 0,
    enabled = true,
    onActivate,
    onBack,
    onFocusChange,
  } = options;

  const [active, setActive] = useState<FocusPosition>(() => {
    const startZone = zones.find((zone) => zone.id === initialZone);
    if (startZone && startZone.count > 0) {
      return {
        zoneId: startZone.id,
        index: clampIndex(initialIndex, startZone.count),
      };
    }
    const fallback = findFallbackZone(zones, initialZone, initialZone);
    if (fallback) {
      return {
        zoneId: fallback.id,
        index: clampIndex(initialIndex, fallback.count),
      };
    }
    return { zoneId: initialZone, index: 0 };
  });

  const memoryRef = useRef<Map<string, number>>(new Map([[active.zoneId, active.index]]));
  const elementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const activeRef = useRef<FocusPosition>(active);
  const prevNotifiedRef = useRef<FocusPosition>(active);
  const latestRef = useRef({
    zones,
    initialZone,
    onActivate,
    onBack,
    onFocusChange,
  });

  latestRef.current = {
    zones,
    initialZone,
    onActivate,
    onBack,
    onFocusChange,
  };
  activeRef.current = active;

  const commitFocus = useCallback((zoneId: string, index: number) => {
    memoryRef.current.set(zoneId, index);
    const prev = activeRef.current;
    if (prev.zoneId === zoneId && prev.index === index) {
      return;
    }
    const next = { zoneId, index };
    activeRef.current = next;
    setActive(next);
  }, []);

  const getZoneMemory = useCallback((zoneId: string): number => {
    const saved = memoryRef.current.get(zoneId) ?? 0;
    const zone = latestRef.current.zones.find((candidate) => candidate.id === zoneId);
    if (!zone) {
      return saved;
    }
    return clampIndex(saved, zone.count);
  }, []);

  const setFocus = useCallback(
    (zoneId: string, index?: number) => {
      const zone = latestRef.current.zones.find((candidate) => candidate.id === zoneId);
      if (!zone || zone.count <= 0) {
        return;
      }
      const targetIndex = index !== undefined ? index : (memoryRef.current.get(zoneId) ?? 0);
      commitFocus(zone.id, clampIndex(targetIndex, zone.count));
    },
    [commitFocus],
  );

  const registerElement = useCallback(
    (zoneId: string, index: number) => (el: HTMLElement | null) => {
      const key = elementKey(zoneId, index);
      if (el) {
        elementsRef.current.set(key, el);
      } else {
        elementsRef.current.delete(key);
      }
    },
    [],
  );

  const isFocused = useCallback(
    (zoneId: string, index: number) => active.zoneId === zoneId && active.index === index,
    [active.index, active.zoneId],
  );

  // Clamp or recover focus whenever dynamic zone counts shrink or empty out.
  useEffect(() => {
    const current = activeRef.current;
    const currentZone = zones.find((zone) => zone.id === current.zoneId);

    if (currentZone && currentZone.count > 0) {
      const clamped = clampIndex(current.index, currentZone.count);
      if (clamped !== current.index) {
        commitFocus(currentZone.id, clamped);
      }
      return;
    }

    const fallback = findFallbackZone(zones, current.zoneId, initialZone);
    if (fallback) {
      const saved = memoryRef.current.get(fallback.id) ?? 0;
      commitFocus(fallback.id, clampIndex(saved, fallback.count));
      return;
    }

    if (current.index !== 0) {
      commitFocus(current.zoneId, 0);
    }
  }, [zones, initialZone, commitFocus]);

  const hasActiveZoneItems = (zones.find((zone) => zone.id === active.zoneId)?.count ?? 0) > 0;

  // Synchronize real DOM focus and scroll position when active focus changes or engine re-enables.
  useEffect(() => {
    if (!enabled || !hasActiveZoneItems) {
      return;
    }
    const el = elementsRef.current.get(elementKey(active.zoneId, active.index));
    if (!el) {
      return;
    }
    if (document.activeElement !== el) {
      focusElementWithoutScroll(el);
    }
    scrollFocusTargetIntoView(el);
  }, [active.zoneId, active.index, hasActiveZoneItems, enabled]);

  // Notify listener once per actual focus position change.
  useEffect(() => {
    const prev = prevNotifiedRef.current;
    if (prev.zoneId !== active.zoneId || prev.index !== active.index) {
      prevNotifiedRef.current = active;
      latestRef.current.onFocusChange?.(active.zoneId, active.index);
    }
  }, [active]);

  // Attach a single global keydown listener while focus navigation is enabled.
  useEffect(() => {
    if (!enabled) {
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

      if (
        isTextInputTarget(event.target) &&
        (action === "left" || action === "right" || action === "ok")
      ) {
        return;
      }

      const {
        zones: currentZones,
        onActivate: activateCallback,
        onBack: backCallback,
      } = latestRef.current;
      const current = activeRef.current;
      const currentZone = currentZones.find((zone) => zone.id === current.zoneId);

      if (action === "ok") {
        if (activateCallback && currentZone && currentZone.count > 0) {
          event.preventDefault();
          activateCallback(current.zoneId, clampIndex(current.index, currentZone.count));
        }
        return;
      }

      if (action === "back") {
        if (backCallback) {
          event.preventDefault();
          backCallback();
        }
        return;
      }

      if (action !== "up" && action !== "down" && action !== "left" && action !== "right") {
        return;
      }

      if (!currentZone) {
        return;
      }

      event.preventDefault();

      const orientation = currentZone.orientation ?? "horizontal";
      const isForward =
        (orientation === "horizontal" && action === "right") ||
        (orientation === "vertical" && action === "down");
      const isBackward =
        (orientation === "horizontal" && action === "left") ||
        (orientation === "vertical" && action === "up");

      if (isForward && currentZone.count > 0 && current.index < currentZone.count - 1) {
        commitFocus(currentZone.id, current.index + 1);
        return;
      }

      if (isBackward && currentZone.count > 0 && current.index > 0) {
        commitFocus(currentZone.id, current.index - 1);
        return;
      }

      const nextZoneId = resolveZoneTarget(getDirectionalResolver(currentZone, action));
      if (!nextZoneId || nextZoneId === currentZone.id) {
        return;
      }

      const nextZone = currentZones.find((zone) => zone.id === nextZoneId);
      if (!nextZone || nextZone.count <= 0) {
        return;
      }

      const nextIndex = clampIndex(memoryRef.current.get(nextZone.id) ?? 0, nextZone.count);
      commitFocus(nextZone.id, nextIndex);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [enabled, commitFocus]);

  return {
    activeZone: active.zoneId,
    activeIndex: active.index,
    setFocus,
    getZoneMemory,
    registerElement,
    isFocused,
  };
}
