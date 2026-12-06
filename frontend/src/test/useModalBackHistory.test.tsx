import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useModalBackHistory } from "../navigation/useModalBackHistory";

describe("useModalBackHistory", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("pushes a tagged history entry when opened and closes modal on popstate without leaving the URL", () => {
    const onClose = vi.fn();
    const pushSpy = vi.spyOn(window.history, "pushState");
    const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});

    const { rerender } = renderHook(
      ({ opened }: { opened: boolean }) => useModalBackHistory({ opened, canClose: true, onClose }),
      { initialProps: { opened: false } },
    );

    expect(pushSpy).not.toHaveBeenCalled();

    rerender({ opened: true });
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(window.history.state).toEqual(
      expect.objectContaining({ __cinemaModal: expect.any(String) }),
    );
    expect(window.location.pathname).toBe("/");

    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender({ opened: false });
    expect(backSpy).not.toHaveBeenCalled();
  });

  it("re-pushes modal history entry and refuses to close on popstate when canClose is false", () => {
    const onClose = vi.fn();
    const pushSpy = vi.spyOn(window.history, "pushState");

    renderHook(() => useModalBackHistory({ opened: true, canClose: false, onClose }));
    expect(pushSpy).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(pushSpy).toHaveBeenCalledTimes(2);
    expect(window.history.state).toEqual(
      expect.objectContaining({ __cinemaModal: expect.any(String) }),
    );
  });

  it("pops synthetic history entry once when closed programmatically via Cancel/Escape", () => {
    const onClose = vi.fn();
    const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});

    const { rerender } = renderHook(
      ({ opened }: { opened: boolean }) => useModalBackHistory({ opened, canClose: true, onClose }),
      { initialProps: { opened: true } },
    );

    expect(backSpy).not.toHaveBeenCalled();

    rerender({ opened: false });
    expect(backSpy).toHaveBeenCalledTimes(1);
  });

  it("defers cleanup after hardware Back key so webOS native popstate does not double-navigate", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});

    const { result, rerender } = renderHook(
      ({ opened }: { opened: boolean }) => useModalBackHistory({ opened, canClose: true, onClose }),
      { initialProps: { opened: true } },
    );

    act(() => {
      result.current.notifyHardwareBackKeyClose();
    });
    rerender({ opened: false });

    // Hardware Back deferred cleanup must not fire synchronously
    expect(backSpy).not.toHaveBeenCalled();

    // Simulate webOS natively popping the modal entry right after keydown
    window.history.replaceState(null, "", "/");

    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(backSpy).not.toHaveBeenCalled();
  });

  it("cleans up synthetic entry after hardware Back key if browser did not natively pop state", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});

    const { result, rerender } = renderHook(
      ({ opened }: { opened: boolean }) => useModalBackHistory({ opened, canClose: true, onClose }),
      { initialProps: { opened: true } },
    );

    act(() => {
      result.current.notifyHardwareBackKeyClose();
    });
    rerender({ opened: false });
    expect(backSpy).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(backSpy).toHaveBeenCalledTimes(1);
  });
});
