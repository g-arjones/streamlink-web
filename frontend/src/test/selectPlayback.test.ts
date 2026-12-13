import { afterEach, describe, expect, it } from "vitest";
import {
  detectBrowserPlaybackEngine,
  isIosDevice,
  isWebOsUserAgent,
  selectPlaybackEngine,
} from "../playback/selectPlayback";

const IPHONE_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
const IPHONE_IOS17_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_MODE_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const LG_WEBOS_56_UA =
  "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36 WebAppManager";
const DESKTOP_CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const originalUserAgentDescriptor = Object.getOwnPropertyDescriptor(navigator, "userAgent");
const originalMaxTouchPointsDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "maxTouchPoints",
);

function mockNavigatorCapabilities(userAgent: string, maxTouchPoints: number): void {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    get: () => userAgent,
  });
  Object.defineProperty(navigator, "maxTouchPoints", {
    configurable: true,
    get: () => maxTouchPoints,
  });
}

function makeMockVideo(supportedTypes: Record<string, CanPlayTypeResult>): HTMLVideoElement {
  return {
    canPlayType(type: string): CanPlayTypeResult {
      return supportedTypes[type] ?? "";
    },
  } as HTMLVideoElement;
}

describe("selectPlayback", () => {
  afterEach(() => {
    if (originalUserAgentDescriptor) {
      Object.defineProperty(navigator, "userAgent", originalUserAgentDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).userAgent;
    }
    if (originalMaxTouchPointsDescriptor) {
      Object.defineProperty(navigator, "maxTouchPoints", originalMaxTouchPointsDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).maxTouchPoints;
    }
  });

  describe("isIosDevice", () => {
    it("matches iPhone, iPad, iPod, and desktop-mode iPadOS with touch points > 1", () => {
      expect(isIosDevice(IPHONE_SAFARI_UA, 5)).toBe(true);
      expect(isIosDevice("Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)", 5)).toBe(true);
      expect(isIosDevice("Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X)", 0)).toBe(
        true,
      );
      expect(isIosDevice(IPAD_DESKTOP_MODE_UA, 5)).toBe(true);
      expect(isIosDevice(IPAD_DESKTOP_MODE_UA, 2)).toBe(true);
      expect(isIosDevice(IPAD_DESKTOP_MODE_UA, 1)).toBe(false);
      expect(isIosDevice(IPAD_DESKTOP_MODE_UA, 0)).toBe(false);
      expect(isIosDevice(LG_WEBOS_56_UA, 0)).toBe(false);
      expect(isIosDevice(DESKTOP_CHROME_UA, 0)).toBe(false);
    });
  });

  describe("isWebOsUserAgent", () => {
    it("matches Web0S, webOS, and NetCast user agents case-insensitively", () => {
      expect(isWebOsUserAgent(LG_WEBOS_56_UA)).toBe(true);
      expect(isWebOsUserAgent("Mozilla/5.0 (compatible; LG Browser; webOS.TV-2021)")).toBe(true);
      expect(isWebOsUserAgent("Mozilla/5.0 (Linux; NetCast; U)")).toBe(true);
      expect(isWebOsUserAgent(DESKTOP_CHROME_UA)).toBe(false);
      expect(isWebOsUserAgent(IPHONE_SAFARI_UA)).toBe(false);
    });
  });

  describe("selectPlaybackEngine", () => {
    it("selects native_hls on iPhone Safari without MSE", () => {
      expect(
        selectPlaybackEngine({
          userAgent: IPHONE_SAFARI_UA,
          maxTouchPoints: 5,
          mseLivePlayback: false,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
        }),
      ).toBe("native_hls");
    });

    it("selects native_hls on iPhone iOS 17.1+ with ManagedMediaSource (mseLivePlayback: true)", () => {
      expect(
        selectPlaybackEngine({
          userAgent: IPHONE_IOS17_UA,
          maxTouchPoints: 5,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
        }),
      ).toBe("native_hls");
    });

    it("selects native_hls on iPad desktop-mode UA with maxTouchPoints > 1", () => {
      expect(
        selectPlaybackEngine({
          userAgent: IPAD_DESKTOP_MODE_UA,
          maxTouchPoints: 5,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
        }),
      ).toBe("native_hls");
    });

    it("selects mpegts on desktop macOS Safari (maxTouchPoints: 0) with MSE", () => {
      expect(
        selectPlaybackEngine({
          userAgent: IPAD_DESKTOP_MODE_UA,
          maxTouchPoints: 0,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
        }),
      ).toBe("mpegts");
    });

    it("selects native_ts on real LG webOS 5.6 supporting TS and HLS", () => {
      expect(
        selectPlaybackEngine({
          userAgent: LG_WEBOS_56_UA,
          maxTouchPoints: 0,
          mseLivePlayback: true,
          canPlayNativeTs: true,
          canPlayNativeHls: true,
        }),
      ).toBe("native_ts");
    });

    it("selects native_ts on real LG webOS 5.6 advertising HLS only", () => {
      expect(
        selectPlaybackEngine({
          userAgent: LG_WEBOS_56_UA,
          maxTouchPoints: 0,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
        }),
      ).toBe("native_ts");
    });

    it("selects mpegts on Playwright desktop Chromium spoofing LG webOS UA without native TS or HLS", () => {
      expect(
        selectPlaybackEngine({
          userAgent: LG_WEBOS_56_UA,
          maxTouchPoints: 0,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: false,
        }),
      ).toBe("mpegts");
    });

    it("selects mpegts on Playwright/desktop Chromium spoofing LG webOS UA when Chromium reports HLS maybe without native TS", () => {
      expect(
        selectPlaybackEngine({
          userAgent: LG_WEBOS_56_UA,
          maxTouchPoints: 0,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
          platform: "Linux x86_64",
          webdriver: true,
        }),
      ).toBe("mpegts");

      expect(
        selectPlaybackEngine({
          userAgent: LG_WEBOS_56_UA,
          maxTouchPoints: 0,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
          platform: "MacIntel",
          webdriver: false,
        }),
      ).toBe("mpegts");

      expect(
        selectPlaybackEngine({
          userAgent: LG_WEBOS_56_UA,
          maxTouchPoints: 0,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
          platform: "Linux armv7l",
          webdriver: false,
        }),
      ).toBe("native_ts");
    });

    it("selects mpegts on Desktop Chrome / Firefox with MSE", () => {
      expect(
        selectPlaybackEngine({
          userAgent: DESKTOP_CHROME_UA,
          maxTouchPoints: 0,
          mseLivePlayback: true,
          canPlayNativeTs: false,
          canPlayNativeHls: false,
        }),
      ).toBe("mpegts");
    });

    it("selects native_hls on non-iOS native-HLS-only browser without MSE", () => {
      expect(
        selectPlaybackEngine({
          userAgent: DESKTOP_CHROME_UA,
          maxTouchPoints: 0,
          mseLivePlayback: false,
          canPlayNativeTs: false,
          canPlayNativeHls: true,
        }),
      ).toBe("native_hls");
    });

    it("falls back to native_ts when neither MSE nor native HLS is available", () => {
      expect(
        selectPlaybackEngine({
          userAgent: DESKTOP_CHROME_UA,
          maxTouchPoints: 0,
          mseLivePlayback: false,
          canPlayNativeTs: false,
          canPlayNativeHls: false,
        }),
      ).toBe("native_ts");
    });
  });

  describe("detectBrowserPlaybackEngine", () => {
    it("reads video.canPlayType and navigator capabilities for iOS, webOS, and desktop", () => {
      mockNavigatorCapabilities(IPHONE_IOS17_UA, 5);
      expect(
        detectBrowserPlaybackEngine(
          makeMockVideo({ "application/vnd.apple.mpegurl": "maybe" }),
          true,
        ),
      ).toBe("native_hls");

      mockNavigatorCapabilities(IPAD_DESKTOP_MODE_UA, 5);
      expect(
        detectBrowserPlaybackEngine(
          makeMockVideo({ "application/vnd.apple.mpegurl": "probably" }),
          true,
        ),
      ).toBe("native_hls");

      mockNavigatorCapabilities(LG_WEBOS_56_UA, 0);
      expect(detectBrowserPlaybackEngine(makeMockVideo({ "video/mp2t": "probably" }), true)).toBe(
        "native_ts",
      );

      expect(detectBrowserPlaybackEngine(makeMockVideo({}), true)).toBe("mpegts");
      expect(detectBrowserPlaybackEngine(null, true)).toBe("mpegts");
    });
  });
});

it.each([LG_WEBOS_56_UA, IPHONE_IOS17_UA, DESKTOP_CHROME_UA])(
  "prefers local fMP4 HLS on %s",
  (userAgent) => {
    const caps = {
      userAgent,
      maxTouchPoints: 1,
      canPlayNativeHls: true,
      canPlayNativeTs: true,
      mseLivePlayback: true,
      localHlsAvailable: true,
    };
    expect(selectPlaybackEngine({ ...caps, hlsJsSupported: true })).toBe("hlsjs");
    expect(selectPlaybackEngine({ ...caps, hlsJsSupported: false })).toBe("native_hls");
  },
);
