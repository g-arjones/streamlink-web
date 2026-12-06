// @vitest-environment node
import postcss from "postcss";
import { describe, expect, it } from "vitest";
import { postcssWebosCompat } from "../compat/postcssWebosCompat";

async function transform(css: string): Promise<string> {
  const result = await postcss([postcssWebosCompat()]).process(css, { from: undefined });
  return result.css;
}

describe("postcssWebosCompat", () => {
  it("unwraps simple, chained, and ancestor :where() selectors", async () => {
    const input = `
      .box:where([data-strategy='block']) { max-width: 1200px; }
      .box:where([data-strategy='block']):where([data-fluid]) { max-width: 100%; }
      :where([data-color-scheme='dark']) .card { background-color: #222; }
      .group :where(*):focus { z-index: 1; }
    `;
    const output = await transform(input);

    expect(output).not.toContain(":where(");
    expect(output).toContain(".box[data-strategy='block']");
    expect(output).toContain(".box[data-strategy='block'][data-fluid]");
    expect(output).toContain("[data-color-scheme='dark'] .card");
    expect(output).toContain(".group *:focus");
  });

  it("expands comma-separated selector lists inside :where() and multi-selector :not()", async () => {
    const input = `
      .badge:where([data-with-left-section], [data-variant='dot']) {
        grid-template-columns: auto 1fr;
      }
      .btn:where(:disabled:not([data-loading]), [data-disabled]:not([data-loading])) {
        cursor: not-allowed;
      }
      :where([data-color-scheme='dark']) .opt:hover:where(:not([data-selected], [data-disabled])) {
        background-color: #333;
      }
      .input[data-error]:not([data-variant='unstyled']) {
        border-color: red;
      }
    `;
    const output = await transform(input);

    expect(output).not.toContain(":where(");
    expect(output).not.toMatch(/:not\([^)]*,[^)]*\)/);
    expect(output).toContain(".badge[data-with-left-section], .badge[data-variant='dot']");
    expect(output).toContain(
      ".btn:disabled:not([data-loading]), .btn[data-disabled]:not([data-loading])",
    );
    expect(output).toContain(
      "[data-color-scheme='dark'] .opt:hover:not([data-selected]):not([data-disabled])",
    );
    expect(output).toContain(".input[data-error]:not([data-variant='unstyled'])");
  });

  it("splits :has() and :host selectors into separate rules so older Chromium keeps valid selectors", async () => {
    const input = `
      :root, :host { --ui-scale: 1; }
      :root[data-color-scheme='dark'], :host([data-color-scheme='dark']) { --bg: #000; }
      .item:where([data-disabled], :has(button:disabled)) { opacity: 0.5; }
    `;
    const output = await transform(input);
    const root = postcss.parse(output);

    const selectors: string[] = [];
    root.walkRules((rule) => {
      selectors.push(rule.selector);
    });

    expect(selectors).toContain(":root");
    expect(selectors).toContain(":root[data-color-scheme='dark']");
    expect(selectors).toContain(".item[data-disabled]");
    expect(selectors.every((s) => !(s.includes(":root") && s.includes(":host")))).toBe(true);
    expect(selectors.every((s) => !(s.includes(":has(") && s.includes(",")))).toBe(true);
  });

  it("converts CSS logical spacing, inset, border, radius, and sizing properties to physical equivalents", async () => {
    const input = `
      .el {
        padding-inline: calc(1rem * var(--s));
        padding-inline-start: 10px !important;
        padding-inline-end: 12px;
        padding-block: 4px 8px;
        margin-inline: auto;
        margin-inline-start: 6px;
        margin-inline-end: 8px;
        inset: calc(-1px * var(--s));
        inset-inline-start: var(--start);
        inset-inline-end: var(--end);
        inset-block: 2px 4px;
        border-inline-start: 1px solid red;
        border-inline-end-width: 2px;
        border-inline-width: 3px;
        border-start-start-radius: 4px;
        border-start-end-radius: 5px;
        border-end-start-radius: 6px;
        border-end-end-radius: 7px;
        min-inline-size: auto;
        transition: padding-inline-end 100ms;
      }
    `;
    const output = await transform(input);

    expect(output).not.toMatch(
      /\b(padding-inline|padding-block|margin-inline|margin-block|inset|inset-inline|inset-block|border-inline|border-block|border-start-|border-end-|min-inline-size)\b/,
    );
    expect(output).toContain("padding-left: calc(1rem * var(--s))");
    expect(output).toContain("padding-right: calc(1rem * var(--s))");
    expect(output).toContain("padding-left: 10px !important");
    expect(output).toContain("padding-right: 12px");
    expect(output).toContain("padding-top: 4px");
    expect(output).toContain("padding-bottom: 8px");
    expect(output).toContain("margin-left: auto");
    expect(output).toContain("margin-right: auto");
    expect(output).toContain("margin-left: 6px");
    expect(output).toContain("margin-right: 8px");
    expect(output).toContain("top: calc(-1px * var(--s))");
    expect(output).toContain("right: calc(-1px * var(--s))");
    expect(output).toContain("bottom: calc(-1px * var(--s))");
    expect(output).toContain("left: calc(-1px * var(--s))");
    expect(output).toContain("left: var(--start)");
    expect(output).toContain("right: var(--end)");
    expect(output).toContain("top: 2px");
    expect(output).toContain("bottom: 4px");
    expect(output).toContain("border-left: 1px solid red");
    expect(output).toContain("border-right-width: 2px");
    expect(output).toContain("border-left-width: 3px");
    expect(output).toContain("border-right-width: 3px");
    expect(output).toContain("border-top-left-radius: 4px");
    expect(output).toContain("border-top-right-radius: 5px");
    expect(output).toContain("border-bottom-left-radius: 6px");
    expect(output).toContain("border-bottom-right-radius: 7px");
    expect(output).toContain("min-width: auto");
    expect(output).toContain("transition: padding-right 100ms");
  });

  it("replaces dynamic viewport units (dvh/svh/lvh) with vh including inside custom properties", async () => {
    const input = `
      .modal {
        --modal-y-offset: 5dvh;
        height: 100dvh;
        min-height: 100svh;
        max-height: var(--modal-content-max-height, calc(100dvh - var(--modal-y-offset) * 2));
      }
    `;
    const output = await transform(input);

    expect(output).not.toMatch(/\d+(dvh|svh|lvh)\b/);
    expect(output).toContain("--modal-y-offset: 5vh");
    expect(output).toContain("height: 100vh");
    expect(output).toContain("min-height: 100vh");
    expect(output).toContain("calc(100vh - var(--modal-y-offset) * 2)");
  });

  it("downlevels a full multi-rule stylesheet fixture cleanly for Chromium 68", async () => {
    const fixture = `
      :root, :host {
        --ui-scale: 1;
        --modal-y-offset: 4dvh;
      }
      :root[data-color-scheme='dark'], :host([data-color-scheme='dark']) {
        --surface-bg: #0b0f18;
      }
      .shell:where([data-strategy='block']) {
        max-inline-size: 1280px;
        margin-inline: auto;
        padding-block: 16px 24px;
      }
      :where([data-color-scheme='dark']) .panel[data-with-border] {
        border-inline: 1px solid rgba(255, 255, 255, 0.14);
        border-start-start-radius: 12px;
        border-end-end-radius: 12px;
        transition: padding-inline-start 120ms ease-out;
      }
      .list-row:where([data-active], :has(.action-btn:focus)):hover:where(:not([data-disabled], [data-loading])) {
        background-color: #161d2b;
        inset: 0 8px;
      }
      .viewport-modal {
        min-block-size: 40svh;
        max-block-size: calc(100lvh - var(--modal-y-offset) * 2);
      }
      @keyframes pulse-fade {
        from { opacity: 0.4; }
        to { opacity: 1; }
      }
    `;
    const output = await transform(fixture);

    // Must parse cleanly as valid CSS
    const parsed = postcss.parse(output);

    expect(output).not.toContain(":where(");
    expect(output).not.toMatch(/:not\([^)]*,[^)]*\)/);
    expect(output).not.toMatch(/\d+(dvh|svh|lvh)\b/);
    expect(output).not.toMatch(
      /[{;\s](padding-inline|padding-block|margin-inline|margin-block|inset|inset-inline|inset-block|border-inline|border-block|border-start-|border-end-|min-inline-size|max-inline-size|inline-size|min-block-size|max-block-size|block-size)[a-z-]*\s*:/,
    );

    let mixedHostRootCount = 0;
    let mixedHasCount = 0;
    parsed.walkRules((rule) => {
      if (rule.selector.includes(":host") && rule.selector.includes(",")) {
        mixedHostRootCount += 1;
      }
      if (rule.selector.includes(":has(") && rule.selector.includes(",")) {
        mixedHasCount += 1;
      }
    });
    expect(mixedHostRootCount).toBe(0);
    expect(mixedHasCount).toBe(0);

    // Verify expected downleveled selectors and physical declarations survive intact
    expect(output).toContain(".shell[data-strategy='block']");
    expect(output).toContain("max-width: 1280px");
    expect(output).toContain("[data-color-scheme='dark'] .panel[data-with-border]");
    expect(output).toContain("transition: padding-left 120ms ease-out");
    expect(output).toContain(
      ".list-row[data-active]:hover:not([data-disabled]):not([data-loading])",
    );
    expect(output).toContain("min-height: 40vh");
    expect(output).toContain("max-height: calc(100vh - var(--modal-y-offset) * 2)");
  });
});
