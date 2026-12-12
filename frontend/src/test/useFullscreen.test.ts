import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enterAppFullscreen, useFullscreen } from "../mode/useFullscreen";

function restoreProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor);
  } else {
    delete (target as Record<PropertyKey, unknown>)[key];
  }
}

describe("useFullscreen", () => {
  let originalFullscreenElement: PropertyDescriptor | undefined;
  let originalFullscreenEnabled: PropertyDescriptor | undefined;
  let originalExitFullscreen: PropertyDescriptor | undefined;
  let originalRequestFullscreen: PropertyDescriptor | undefined;

  function setFullscreenState(element: Element | null, enabled: boolean) {
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: element,
    });
    Object.defineProperty(document, "fullscreenEnabled", {
      configurable: true,
      value: enabled,
    });
  }

  function setFullscreenApis(
    requestFullscreen: (() => Promise<void>) | undefined,
    exitFullscreen: (() => Promise<void>) | undefined,
  ) {
    Object.defineProperty(document.documentElement, "requestFullscreen", {
      configurable: true,
      writable: true,
      value: requestFullscreen,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      writable: true,
      value: exitFullscreen,
    });
  }

  beforeEach(() => {
    originalFullscreenElement = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    originalFullscreenEnabled = Object.getOwnPropertyDescriptor(document, "fullscreenEnabled");
    originalExitFullscreen = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
    originalRequestFullscreen = Object.getOwnPropertyDescriptor(
      document.documentElement,
      "requestFullscreen",
    );
  });

  afterEach(() => {
    restoreProperty(document, "fullscreenElement", originalFullscreenElement);
    restoreProperty(document, "fullscreenEnabled", originalFullscreenEnabled);
    restoreProperty(document, "exitFullscreen", originalExitFullscreen);
    restoreProperty(document.documentElement, "requestFullscreen", originalRequestFullscreen);
    vi.restoreAllMocks();
  });

  it("initializes isFullscreen from document.fullscreenElement on mount and reflects fullscreenEnabled", () => {
    setFullscreenState(null, false);
    const { result: inactive, unmount } = renderHook(() => useFullscreen());
    expect(inactive.current.isFullscreen).toBe(false);
    expect(inactive.current.fullscreenEnabled).toBe(false);
    unmount();

    setFullscreenState(document.documentElement, true);
    const { result: active } = renderHook(() => useFullscreen());
    expect(active.current.isFullscreen).toBe(true);
    expect(active.current.fullscreenEnabled).toBe(true);
  });

  it("requests fullscreen on document.documentElement when inactive and calls document.exitFullscreen when active", async () => {
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    const exitFullscreen = vi.fn().mockResolvedValue(undefined);
    setFullscreenApis(requestFullscreen, exitFullscreen);
    setFullscreenState(null, true);

    const { result } = renderHook(() => useFullscreen());
    await act(async () => {
      await result.current.toggleFullscreen();
    });
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(exitFullscreen).not.toHaveBeenCalled();

    setFullscreenState(document.documentElement, true);
    act(() => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(result.current.isFullscreen).toBe(true);

    await act(async () => {
      await result.current.toggleFullscreen();
    });
    expect(exitFullscreen).toHaveBeenCalledTimes(1);

    setFullscreenState(null, true);
    act(() => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(result.current.isFullscreen).toBe(false);
  });

  it("removes the fullscreenchange listener on unmount", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const { unmount } = renderHook(() => useFullscreen());
    const handler = addSpy.mock.calls.find(([ev]) => ev === "fullscreenchange")?.[1];
    expect(handler).toBeTypeOf("function");

    unmount();
    expect(removeSpy).toHaveBeenCalledWith("fullscreenchange", handler);
  });

  it("swallows rejected or throwing Fullscreen API calls and safely no-ops when methods are missing", async () => {
    setFullscreenApis(undefined, undefined);
    setFullscreenState(null, false);
    const { result, unmount } = renderHook(() => useFullscreen());
    await expect(result.current.toggleFullscreen()).resolves.toBeUndefined();
    expect(result.current.isFullscreen).toBe(false);
    unmount();

    setFullscreenApis(
      vi.fn().mockRejectedValue(new Error("blocked")),
      vi.fn(() => {
        throw new Error("exit failed");
      }),
    );
    setFullscreenState(null, true);
    const { result: r2, unmount: unmount2 } = renderHook(() => useFullscreen());
    await expect(r2.current.toggleFullscreen()).resolves.toBeUndefined();
    expect(r2.current.isFullscreen).toBe(false);
    unmount2();

    setFullscreenState(document.documentElement, true);
    const { result: r3 } = renderHook(() => useFullscreen());
    await expect(r3.current.toggleFullscreen()).resolves.toBeUndefined();
    expect(r3.current.isFullscreen).toBe(true);
  });

  describe("enterAppFullscreen", () => {
    it("requests fullscreen on document.documentElement when not already fullscreen", async () => {
      const requestFullscreen = vi.fn().mockResolvedValue(undefined);
      const exitFullscreen = vi.fn().mockResolvedValue(undefined);
      setFullscreenApis(requestFullscreen, exitFullscreen);
      setFullscreenState(null, true);

      await expect(enterAppFullscreen()).resolves.toBeUndefined();
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(exitFullscreen).not.toHaveBeenCalled();
    });

    it("is a no-op when document.fullscreenElement is already set", async () => {
      const requestFullscreen = vi.fn().mockResolvedValue(undefined);
      const exitFullscreen = vi.fn().mockResolvedValue(undefined);
      setFullscreenApis(requestFullscreen, exitFullscreen);
      setFullscreenState(document.documentElement, true);

      await expect(enterAppFullscreen()).resolves.toBeUndefined();
      expect(requestFullscreen).not.toHaveBeenCalled();
      expect(exitFullscreen).not.toHaveBeenCalled();
    });

    it("safely no-ops when requestFullscreen is missing, rejects, or throws synchronously", async () => {
      setFullscreenApis(undefined, undefined);
      setFullscreenState(null, false);
      await expect(enterAppFullscreen()).resolves.toBeUndefined();

      setFullscreenApis(vi.fn().mockRejectedValue(new Error("blocked")), undefined);
      setFullscreenState(null, true);
      await expect(enterAppFullscreen()).resolves.toBeUndefined();

      setFullscreenApis(
        vi.fn(() => {
          throw new Error("sync failure");
        }),
        undefined,
      );
      await expect(enterAppFullscreen()).resolves.toBeUndefined();
    });
  });
});
