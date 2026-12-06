import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import postcss, { type Root } from "postcss";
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

function parseStylesheet(file: string): Root {
  return postcss.parse(readFileSync(join(STYLES_DIR, file), "utf8"), { from: file });
}

function getRuleDecls(root: Root, targetSelector: string): Record<string, string> {
  const decls: Record<string, string> = {};
  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule") {
      return;
    }
    const selectors = rule.selector.split(",").map((s) => s.trim());
    if (selectors.includes(targetSelector)) {
      rule.walkDecls((decl) => {
        decls[decl.prop.toLowerCase()] = decl.value.trim();
      });
    }
  });
  return decls;
}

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

  it("renders focus rings with box-shadow instead of visible outlines that ignore border-radius on Chrome 68", () => {
    const cssFiles = readdirSync(STYLES_DIR).filter((file) => file.endsWith(".css"));

    for (const file of cssFiles) {
      const root = parseStylesheet(file);
      root.walkDecls((decl) => {
        const prop = decl.prop.toLowerCase();
        const value = decl.value.trim().toLowerCase();
        expect(
          prop,
          `${file} must not use outline-offset (Chrome <94 draws square outlines)`,
        ).not.toBe("outline-offset");
        if (prop === "outline") {
          expect(
            value === "none" || value === "0",
            `${file} must not use visible outline "${decl.value}" (use box-shadow so rings follow border-radius on Chrome 68)`,
          ).toBe(true);
        }
      });
    }

    const baseRoot = parseStylesheet("base.css");
    const focusDecls = getRuleDecls(baseRoot, ":focus");
    expect(focusDecls.outline).toBe("none");
    expect(focusDecls["box-shadow"]).toBeTruthy();

    const focusableDecls = getRuleDecls(baseRoot, ".cinema-focusable.is-focused");
    expect(focusableDecls.outline).toBe("none");
    expect(focusableDecls["box-shadow"]).toBeTruthy();

    const playerRoot = parseStylesheet("video-player.css");
    const unmuteFocusDecls = getRuleDecls(playerRoot, ".cinema-unmute-btn.is-focused");
    expect(unmuteFocusDecls.outline).toBe("none");
    expect(unmuteFocusDecls["box-shadow"]).toContain("0 18px 48px");
  });

  it("explicitly stretches column-flex button cards and their full-width rows against Chrome 68 button UA align-items", () => {
    const tvHomeRoot = parseStylesheet("tv-home.css");
    const tvCardDecls = getRuleDecls(tvHomeRoot, ".tv-card");
    expect(tvCardDecls["align-items"]).toBe("stretch");
    expect(tvCardDecls.width).toBeTruthy();

    for (const selector of [
      ".tv-card__body",
      ".tv-card__top",
      ".tv-card__name",
      ".tv-card__footer",
    ]) {
      expect(
        getRuleDecls(tvHomeRoot, selector).width,
        `tv-home.css ${selector} must declare width: 100%`,
      ).toBe("100%");
    }

    const playerRoot = parseStylesheet("video-player.css");
    const channelCardDecls = getRuleDecls(playerRoot, ".cinema-channel-card");
    expect(channelCardDecls["align-items"]).toBe("stretch");
    expect(channelCardDecls.width).toBeTruthy();

    for (const selector of [
      ".cinema-channel-card__top",
      ".cinema-channel-card__name",
      ".cinema-channel-card__meta",
    ]) {
      expect(
        getRuleDecls(playerRoot, selector).width,
        `video-player.css ${selector} must declare width: 100%`,
      ).toBe("100%");
    }
  });

  it("prevents margin: 0 child rules from clobbering parent > * + * spacing", () => {
    const baseRoot = parseStylesheet("base.css");
    for (const selector of [".cinema-status-card__title", ".cinema-status-card__text"]) {
      expect(
        getRuleDecls(baseRoot, selector).margin,
        `base.css ${selector} must not use shorthand margin that clobbers .cinema-status-card > * + *`,
      ).toBeUndefined();
    }

    const stdRoot = parseStylesheet("standard-dashboard.css");
    for (const selector of [".std-card__title", ".std-card__subtitle", ".std-card__meta-line"]) {
      expect(
        getRuleDecls(stdRoot, selector).margin,
        `standard-dashboard.css ${selector} must not use shorthand margin that clobbers .std-card__body > * + *`,
      ).toBeUndefined();
    }

    const playerRoot = parseStylesheet("video-player.css");
    for (const selector of [
      ".cinema-player__stream-name",
      ".cinema-terminal-card__title",
      ".cinema-terminal-card__headline",
    ]) {
      expect(
        getRuleDecls(playerRoot, selector).margin,
        `video-player.css ${selector} must not use shorthand margin that clobbers parent > * + *`,
      ).toBeUndefined();
    }

    const bannerDecls = getRuleDecls(playerRoot, ".cinema-reconnect-banner");
    expect(
      bannerDecls.position ?? "",
      "video-player.css .cinema-reconnect-banner must be positioned in normal flow relative to controls, not fixed/absolute",
    ).not.toMatch(/^(fixed|absolute)$/);

    const primitivesRoot = parseStylesheet("primitives.css");
    const metaTitleDecls = getRuleDecls(primitivesRoot, ".cinema-meta-strip > .cinema-meta-title");
    expect(metaTitleDecls["flex-basis"]).toBe("100%");
    expect(metaTitleDecls["margin-top"]).toBeTruthy();
  });

  it("hides horizontal scrollbars and uses an inline-flex carousel track so Chrome 68 preserves right padding", () => {
    const primitivesRoot = parseStylesheet("primitives.css");
    const viewportDecls = getRuleDecls(primitivesRoot, ".cinema-carousel__viewport");
    expect(viewportDecls["overflow-x"]).toBe("auto");
    expect(viewportDecls["scrollbar-width"]).toBe("none");

    const webkitScrollbarDecls = getRuleDecls(
      primitivesRoot,
      ".cinema-carousel__viewport::-webkit-scrollbar",
    );
    expect(webkitScrollbarDecls.display).toBe("none");

    const trackDecls = getRuleDecls(primitivesRoot, ".cinema-carousel__track");
    expect(trackDecls.display).toBe("inline-flex");
  });
});
