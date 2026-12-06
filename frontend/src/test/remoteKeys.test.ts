import { describe, expect, it, vi } from "vitest";
import {
  computeCarouselScrollLeft,
  isTextInputTarget,
  normalizeRemoteKey,
  scrollFocusTargetIntoView,
} from "../navigation/remoteKeys";

describe("normalizeRemoteKey", () => {
  it("maps standard arrow, enter, escape, and media keys", () => {
    expect(normalizeRemoteKey({ key: "ArrowUp", code: "ArrowUp", keyCode: 38 })).toBe("up");
    expect(normalizeRemoteKey({ key: "ArrowDown", code: "ArrowDown", keyCode: 40 })).toBe("down");
    expect(normalizeRemoteKey({ key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 })).toBe("left");
    expect(normalizeRemoteKey({ key: "ArrowRight", code: "ArrowRight", keyCode: 39 })).toBe(
      "right",
    );
    expect(normalizeRemoteKey({ key: "Enter", code: "Enter", keyCode: 13 })).toBe("ok");
    expect(normalizeRemoteKey({ key: "Select", code: "", keyCode: 0 })).toBe("ok");
    expect(normalizeRemoteKey({ key: "Escape", code: "Escape", keyCode: 27 })).toBe("back");
    expect(normalizeRemoteKey({ key: "MediaPlayPause", code: "", keyCode: 0 })).toBe("play_pause");
    expect(normalizeRemoteKey({ key: "MediaPlay", code: "", keyCode: 0 })).toBe("play");
    expect(normalizeRemoteKey({ key: "MediaPause", code: "", keyCode: 0 })).toBe("pause");
    expect(normalizeRemoteKey({ key: "MediaStop", code: "", keyCode: 0 })).toBe("stop");
    expect(normalizeRemoteKey({ key: "ChannelUp", code: "", keyCode: 0 })).toBe("channel_up");
    expect(normalizeRemoteKey({ key: "ChannelDown", code: "", keyCode: 0 })).toBe("channel_down");
  });

  it("maps LG webOS legacy keyCodes for Back, Stop, Play, Pause, and Channel Up/Down", () => {
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 461 })).toBe("back");
    expect(normalizeRemoteKey({ key: "GoBack", code: "", keyCode: 0 })).toBe("back");
    expect(normalizeRemoteKey({ key: "BrowserBack", code: "", keyCode: 0 })).toBe("back");
    expect(normalizeRemoteKey({ key: "XF86Back", code: "", keyCode: 0 })).toBe("back");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 413 })).toBe("stop");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 415 })).toBe("play");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 19 })).toBe("pause");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 427 })).toBe("channel_up");
    expect(normalizeRemoteKey({ key: "PageUp", code: "PageUp", keyCode: 33 })).toBe("channel_up");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 428 })).toBe(
      "channel_down",
    );
    expect(normalizeRemoteKey({ key: "PageDown", code: "PageDown", keyCode: 34 })).toBe(
      "channel_down",
    );
  });

  it("returns null for unmapped keys", () => {
    expect(normalizeRemoteKey({ key: "a", code: "KeyA", keyCode: 65 })).toBeNull();
    expect(normalizeRemoteKey({ key: " ", code: "Space", keyCode: 32 })).toBeNull();
  });

  it("identifies text inputs and textareas without blocking buttons", () => {
    const input = document.createElement("input");
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    const checkboxInput = document.createElement("input");
    checkboxInput.type = "checkbox";
    const buttonInput = document.createElement("input");
    buttonInput.type = "button";
    const submitInput = document.createElement("input");
    submitInput.type = "submit";
    const radioInput = document.createElement("input");
    radioInput.type = "radio";
    const textarea = document.createElement("textarea");
    const button = document.createElement("button");
    const editableDiv = document.createElement("div");
    editableDiv.setAttribute("contenteditable", "true");
    Object.defineProperty(editableDiv, "isContentEditable", { value: true });

    expect(isTextInputTarget(input)).toBe(true);
    expect(isTextInputTarget(searchInput)).toBe(true);
    expect(isTextInputTarget(textarea)).toBe(true);
    expect(isTextInputTarget(editableDiv)).toBe(true);
    expect(isTextInputTarget(checkboxInput)).toBe(false);
    expect(isTextInputTarget(buttonInput)).toBe(false);
    expect(isTextInputTarget(submitInput)).toBe(false);
    expect(isTextInputTarget(radioInput)).toBe(false);
    expect(isTextInputTarget(button)).toBe(false);
    expect(isTextInputTarget(null)).toBe(false);
  });
});

describe("scrollFocusTargetIntoView", () => {
  it("calls scrollIntoView with nearest options and falls back to no-arg on error", () => {
    const el = document.createElement("button");
    const scrollMock = vi.fn();
    el.scrollIntoView = scrollMock;

    scrollFocusTargetIntoView(el);
    expect(scrollMock).toHaveBeenCalledWith({
      behavior: "auto",
      block: "nearest",
      inline: "nearest",
    });

    const fallbackMock = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new TypeError("Unsupported options");
      })
      .mockImplementationOnce(() => {});
    el.scrollIntoView = fallbackMock;

    scrollFocusTargetIntoView(el);
    expect(fallbackMock).toHaveBeenCalledTimes(2);
    expect(fallbackMock).toHaveBeenLastCalledWith();

    expect(() => scrollFocusTargetIntoView(null)).not.toThrow();
  });

  it("scrolls carousel rail horizontally with constant margin instead of calling scrollIntoView", () => {
    const rail = document.createElement("div");
    rail.dataset.carouselRail = "true";
    rail.dataset.carouselEdgeMargin = "56";
    rail.dataset.carouselEndPad = "14";

    const track = document.createElement("div");
    const cards = Array.from({ length: 6 }, (_, index) => {
      const btn = document.createElement("button");
      const left = 14 + index * 240;
      Object.defineProperty(btn, "offsetLeft", { value: left, configurable: true });
      Object.defineProperty(btn, "offsetWidth", { value: 228, configurable: true });
      Object.defineProperty(btn, "offsetParent", { value: rail, configurable: true });
      btn.scrollIntoView = vi.fn();
      track.appendChild(btn);
      return btn;
    });
    rail.appendChild(track);
    document.body.appendChild(rail);

    Object.defineProperty(rail, "clientWidth", { value: 1184, configurable: true });
    Object.defineProperty(rail, "scrollWidth", { value: 1456, configurable: true });
    let scrollLeftValue = 0;
    Object.defineProperty(rail, "scrollLeft", {
      get: () => scrollLeftValue,
      set: (value: number) => {
        scrollLeftValue = value;
      },
      configurable: true,
    });
    const scrollToSpy = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === "object" && options !== null && typeof options.left === "number") {
        scrollLeftValue = options.left;
      }
    });
    rail.scrollTo = scrollToSpy as unknown as typeof rail.scrollTo;

    try {
      // Initial focus on card 4 (index 4: [974, 1202]) snaps with behavior "auto" so it sits 56px clear of right edge
      scrollFocusTargetIntoView(cards[4]);
      expect(cards[4].scrollIntoView).not.toHaveBeenCalled();
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 74, behavior: "auto" });
      expect(scrollLeftValue).toBe(74);

      // Moving to last card (index 5: [1214, 1442]) glides smoothly to maxScroll (272) for exact 14px right margin
      scrollFocusTargetIntoView(cards[5]);
      expect(cards[5].scrollIntoView).not.toHaveBeenCalled();
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 272, behavior: "smooth" });
      expect(scrollLeftValue).toBe(272);

      // Moving back to card 1 (index 1: [254, 482]) glides smoothly so it sits 56px clear of left edge
      scrollFocusTargetIntoView(cards[1]);
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 198, behavior: "smooth" });
      expect(scrollLeftValue).toBe(198);

      // Moving to first card (index 0: [14, 242]) glides smoothly to 0 for exact 14px left margin
      scrollFocusTargetIntoView(cards[0]);
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 0, behavior: "smooth" });
      expect(scrollLeftValue).toBe(0);
    } finally {
      rail.remove();
    }
  });
});

describe("computeCarouselScrollLeft", () => {
  const base = {
    itemWidth: 228,
    clientWidth: 1184,
    scrollWidth: 1456,
    edgeMargin: 56,
    endPadLeft: 14,
    endPadRight: 14,
  };

  it("returns 0 when content fits without horizontal overflow", () => {
    expect(
      computeCarouselScrollLeft({
        ...base,
        scrollWidth: 1000,
        itemLeft: 500,
        currentScrollLeft: 0,
      }),
    ).toBe(0);
  });

  it("keeps first and last cards flush to constant end padding and interior cards clear of edge fades", () => {
    expect(computeCarouselScrollLeft({ ...base, itemLeft: 14, currentScrollLeft: 200 })).toBe(0);
    expect(computeCarouselScrollLeft({ ...base, itemLeft: 1214, currentScrollLeft: 0 })).toBe(272);
    expect(computeCarouselScrollLeft({ ...base, itemLeft: 494, currentScrollLeft: 0 })).toBe(0);
    expect(computeCarouselScrollLeft({ ...base, itemLeft: 974, currentScrollLeft: 0 })).toBe(74);
    expect(computeCarouselScrollLeft({ ...base, itemLeft: 254, currentScrollLeft: 272 })).toBe(198);
  });

  it("caps safe edge margin cleanly on narrow viewports so scroll target never oscillates", () => {
    expect(
      computeCarouselScrollLeft({
        itemLeft: 300,
        itemWidth: 228,
        clientWidth: 260,
        scrollWidth: 900,
        currentScrollLeft: 0,
        edgeMargin: 64,
        endPadLeft: 14,
        endPadRight: 14,
      }),
    ).toBe(284);
  });
});
