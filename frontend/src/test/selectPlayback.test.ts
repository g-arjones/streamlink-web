import { expect, it } from "vitest";
import { selectPlaybackEngine } from "../playback/selectPlayback";

it("uses the same capability checks on every platform", () => {
  expect(selectPlaybackEngine(true, true)).toBe("hlsjs");
  expect(selectPlaybackEngine(true, false)).toBe("hlsjs");
  expect(selectPlaybackEngine(false, true)).toBe("native_hls");
  expect(selectPlaybackEngine(false, false)).toBe("unsupported");
});
