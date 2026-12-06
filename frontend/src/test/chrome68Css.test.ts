import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const STYLES_DIR = resolve(__dirname, "../styles");
const FORBIDDEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [":focus-visible", /:focus-visible\b/],
  ["aspect-ratio", /\baspect-ratio\s*:/],
  ["backdrop-filter", /\bbackdrop-filter\s*:/],
  ["color-mix()", /\bcolor-mix\s*\(/],
  [":where()", /:where\s*\(/],
  [":has()", /:has\s*\(/],
  [
    "logical inset/padding/margin",
    /\b(?:inset|padding-inline|padding-block|margin-inline|margin-block)(?:-(?:start|end))?\s*:/,
  ],
  ["dynamic viewport units", /\b\d+(?:\.\d+)?(?:d|s|l)vh\b/],
  [
    "unprefixed gap (use grid-gap on Grid or margins on Flex)",
    /(?:^|[;\s{])(?:row-|column-)?gap\s*:/,
  ],
];

describe("Chrome 68 CSS compatibility audit", () => {
  it("forbids Chrome 68 incompatible CSS features across all stylesheets", () => {
    const cssFiles = readdirSync(STYLES_DIR).filter((file) => file.endsWith(".css"));
    expect(cssFiles.length).toBeGreaterThan(0);

    for (const file of cssFiles) {
      const css = readFileSync(join(STYLES_DIR, file), "utf8");
      for (const [name, pattern] of FORBIDDEN_PATTERNS) {
        expect(css, `${file} must not use ${name}`).not.toMatch(pattern);
      }
    }
  });
});
