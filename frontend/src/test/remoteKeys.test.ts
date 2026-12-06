import { describe, expect, it, vi } from "vitest";
import {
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
});
