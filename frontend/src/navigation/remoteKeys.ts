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

export interface CarouselScrollGeometry {
  itemLeft: number;
  itemWidth: number;
  clientWidth: number;
  scrollWidth: number;
  currentScrollLeft: number;
  edgeMargin: number;
  endPadLeft: number;
  endPadRight: number;
}

/**
 * Computes the horizontal scrollLeft that keeps a focused carousel card fully visible:
 * - First and last items align flush to their symmetric track end padding (no edge clipping).
 * - Interior items stay clear of edge fades and focus glow by at least `edgeMargin` px on both sides.
 */
export function computeCarouselScrollLeft({
  itemLeft,
  itemWidth,
  clientWidth,
  scrollWidth,
  currentScrollLeft,
  edgeMargin,
  endPadLeft,
  endPadRight,
}: CarouselScrollGeometry): number {
  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  if (maxScroll <= 1 || clientWidth <= 0) {
    return 0;
  }

  const itemRight = itemLeft + itemWidth;

  if (itemLeft <= endPadLeft + 2) {
    return 0;
  }

  if (itemRight >= scrollWidth - endPadRight - 2) {
    return maxScroll;
  }

  const maxSafeMargin = Math.max(0, Math.floor((clientWidth - itemWidth) / 2));
  const safeMargin = Math.min(edgeMargin, maxSafeMargin);

  let target = currentScrollLeft;
  if (itemLeft < currentScrollLeft + safeMargin) {
    target = itemLeft - safeMargin;
  } else if (itemRight > currentScrollLeft + clientWidth - safeMargin) {
    target = itemRight - clientWidth + safeMargin;
  }

  if (target <= endPadLeft + 2) {
    return 0;
  }
  if (maxScroll - target <= endPadRight + 2) {
    return maxScroll;
  }

  return Math.max(0, Math.min(maxScroll, Math.round(target)));
}

function findCarouselRail(element: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = element.parentElement;
  while (current) {
    if (current.dataset.carouselRail === "true") {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function getLayoutOffsetLeft(element: HTMLElement, container: HTMLElement): number {
  let offset = 0;
  let current: HTMLElement | null = element;
  let guard = 0;
  while (current && current !== container && guard < 16) {
    offset += current.offsetLeft;
    const parent: Element | null = current.offsetParent;
    if (!(parent instanceof HTMLElement)) {
      break;
    }
    current = parent;
    guard += 1;
  }
  return offset;
}

function parseNonNegativePx(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function scrollCarouselItemIntoView(
  rail: HTMLElement,
  element: HTMLElement,
  options?: { instant?: boolean },
): void {
  const clientWidth = rail.clientWidth;
  const scrollWidth = rail.scrollWidth;
  if (clientWidth <= 0 || scrollWidth <= clientWidth) {
    rail.dataset.carouselInitialized = "true";
    return;
  }

  const edgeMargin = parseNonNegativePx(rail.dataset.carouselEdgeMargin, 56);
  const endPad = parseNonNegativePx(rail.dataset.carouselEndPad, 16);
  const itemLeft = getLayoutOffsetLeft(element, rail);
  const itemWidth = element.offsetWidth;

  const targetScrollLeft = computeCarouselScrollLeft({
    itemLeft,
    itemWidth,
    clientWidth,
    scrollWidth,
    currentScrollLeft: rail.scrollLeft,
    edgeMargin,
    endPadLeft: endPad,
    endPadRight: endPad,
  });

  const isFirstScroll = rail.dataset.carouselInitialized !== "true";
  rail.dataset.carouselInitialized = "true";

  if (Math.abs(targetScrollLeft - rail.scrollLeft) <= 1) {
    return;
  }

  const behavior: ScrollBehavior = options?.instant || isFirstScroll ? "auto" : "smooth";
  if (typeof rail.scrollTo === "function") {
    try {
      rail.scrollTo({ left: targetScrollLeft, behavior });
      return;
    } catch {
      // Fall back to direct scrollLeft assignment on older engines lacking ScrollToOptions.
    }
  }
  rail.scrollLeft = targetScrollLeft;
}

/**
 * Scrolls a newly focused element into view. Elements inside a horizontal carousel rail
 * (`[data-carousel-rail="true"]`) glide horizontally with constant edge clearance rather than
 * clipping flush via `scrollIntoView`.
 */
export function scrollFocusTargetIntoView(element: HTMLElement | null): void {
  if (!element) {
    return;
  }

  const carouselRail = findCarouselRail(element);
  if (carouselRail) {
    scrollCarouselItemIntoView(carouselRail, element);
    return;
  }

  if (typeof element.scrollIntoView !== "function") {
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

/** TV browsers sometimes supply only a legacy keyCode. */
export function remoteDigit(event: Pick<KeyboardEvent, "key" | "code" | "keyCode">): string | null {
  if (/^[0-9]$/.test(event.key)) return event.key;
  const match = /^(?:Digit|Numpad)([0-9])$/.exec(event.code);
  if (match) return match[1];
  for (const base of [48, 96]) {
    if (event.keyCode >= base && event.keyCode <= base + 9) return String(event.keyCode - base);
  }
  return null;
}
