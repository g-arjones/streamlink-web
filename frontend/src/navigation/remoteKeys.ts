export type RemoteAction =
  | "up"
  | "down"
  | "left"
  | "right"
  | "ok"
  | "back"
  | "play"
  | "pause"
  | "play_pause"
  | "stop"
  | "channel_up"
  | "channel_down";

const KEY_MAP: Readonly<Record<string, RemoteAction>> = {
  ArrowUp: "up",
  Up: "up",
  ArrowDown: "down",
  Down: "down",
  ArrowLeft: "left",
  Left: "left",
  ArrowRight: "right",
  Right: "right",
  Enter: "ok",
  Select: "ok",
  Accept: "ok",
  Escape: "back",
  Esc: "back",
  GoBack: "back",
  BrowserBack: "back",
  XF86Back: "back",
  Back: "back",
  MediaPlay: "play",
  MediaPause: "pause",
  MediaPlayPause: "play_pause",
  MediaStop: "stop",
  ChannelUp: "channel_up",
  PageUp: "channel_up",
  ChannelDown: "channel_down",
  PageDown: "channel_down",
};

const CODE_MAP: Readonly<Record<string, RemoteAction>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Enter: "ok",
  NumpadEnter: "ok",
  Escape: "back",
  PageUp: "channel_up",
  PageDown: "channel_down",
};

// Includes LG webOS 5 / Chrome 68 legacy keyCodes alongside standard codes.
const KEY_CODE_MAP: Readonly<Record<number, RemoteAction>> = {
  38: "up",
  40: "down",
  37: "left",
  39: "right",
  13: "ok",
  27: "back",
  461: "back",
  415: "play",
  19: "pause",
  413: "stop",
  33: "channel_up",
  427: "channel_up",
  34: "channel_down",
  428: "channel_down",
};

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "radio",
  "submit",
  "reset",
  "image",
  "file",
  "range",
  "color",
]);

/**
 * Normalizes standard DOM keyboard events and LG webOS remote keyCodes into a semantic RemoteAction.
 */
export function normalizeRemoteKey(
  event: Pick<KeyboardEvent, "key" | "code" | "keyCode">,
): RemoteAction | null {
  if (event.key && event.key !== "Unidentified") {
    const mappedByKey = KEY_MAP[event.key];
    if (mappedByKey) {
      return mappedByKey;
    }
  }

  if (event.code) {
    const mappedByCode = CODE_MAP[event.code];
    if (mappedByCode) {
      return mappedByCode;
    }
  }

  return KEY_CODE_MAP[event.keyCode] ?? null;
}

/**
 * Returns true when the event target is a text-entry control that needs left/right/ok keystrokes.
 */
export function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  const tagName = target.tagName.toUpperCase();
  if (tagName === "TEXTAREA") {
    return true;
  }

  if (tagName === "INPUT") {
    const inputType = ((target as HTMLInputElement).type || "").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }

  return Boolean(target.isContentEditable);
}

/**
 * Scrolls a newly focused element into view while tolerating older Chrome 68 scrollIntoView signatures.
 */
export function scrollFocusTargetIntoView(element: HTMLElement | null): void {
  if (!element || typeof element.scrollIntoView !== "function") {
    return;
  }

  try {
    element.scrollIntoView({
      behavior: "auto",
      block: "nearest",
      inline: "nearest",
    });
  } catch {
    element.scrollIntoView();
  }
}
