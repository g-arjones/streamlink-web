import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TV_MODE_STORAGE_KEY, detectTvUserAgent, useTvMode } from "../mode/useTvMode";

describe("detectTvUserAgent", () => {
  it("returns true for LG webOS, Tizen, Android TV, Fire TV, and SmartTV user agents", () => {
    expect(
      detectTvUserAgent(
        "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 Chrome/68.0.3440.106",
      ),
    ).toBe(true);
    expect(detectTvUserAgent("Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0)")).toBe(true);
    expect(detectTvUserAgent("Mozilla/5.0 (Linux; Android 11; BRAVIA 4K) AppleWebKit/537.36")).toBe(
      true,
    );
    expect(detectTvUserAgent("Mozilla/5.0 (Linux; Android 9; AFTMM Build/NS6281)")).toBe(true);
  });

  it("returns false for desktop and mobile browsers", () => {
    expect(
      detectTvUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0"),
    ).toBe(false);
    expect(
      detectTvUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148"),
    ).toBe(false);
  });
});

describe("useTvMode", () => {
  const originalUa = navigator.userAgent;

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    Object.defineProperty(navigator, "userAgent", { value: originalUa, configurable: true });
    vi.restoreAllMocks();
  });

  it("defaults to UA detection and persists manual toggles to localStorage", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Web0S; Linux/SmartTV)",
      configurable: true,
    });
    const { result } = renderHook(() => useTvMode());
    expect(result.current.tvMode).toBe(true);

    act(() => result.current.toggleTvMode());
    expect(result.current.tvMode).toBe(false);
    expect(window.localStorage.getItem(TV_MODE_STORAGE_KEY)).toBe("standard");

    const { result: reloaded } = renderHook(() => useTvMode());
    expect(reloaded.current.tvMode).toBe(false);
  });

  it("honors stored tv override on desktop UA and supports setTvMode", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0",
      configurable: true,
    });
    const { result } = renderHook(() => useTvMode());
    expect(result.current.tvMode).toBe(false);

    act(() => result.current.setTvMode(true));
    expect(result.current.tvMode).toBe(true);
    expect(window.localStorage.getItem(TV_MODE_STORAGE_KEY)).toBe("tv");

    const { result: reloaded } = renderHook(() => useTvMode());
    expect(reloaded.current.tvMode).toBe(true);
  });

  it("falls back gracefully when localStorage throws", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Web0S; Linux/SmartTV)",
      configurable: true,
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    const { result } = renderHook(() => useTvMode());
    expect(result.current.tvMode).toBe(true);
    act(() => result.current.toggleTvMode());
    expect(result.current.tvMode).toBe(false);
  });
});
