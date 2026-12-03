// @vitest-environment node
import { readFileSync } from "node:fs";
import postcss from "postcss";
import { describe, expect, it } from "vitest";
import { postcssWebosCompat } from "../compat/postcssWebosCompat";

const mantineCoreCss = readFileSync(
  new URL("../../node_modules/@mantine/core/styles.css", import.meta.url),
  "utf8",
);
const mantineNotificationsCss = readFileSync(
  new URL("../../node_modules/@mantine/notifications/styles.css", import.meta.url),
  "utf8",
);

async function transform(css: string): Promise<string> {
  const result = await postcss([postcssWebosCompat()]).process(css, { from: undefined });
  return result.css;
}

describe("postcssWebosCompat", () => {
  it("unwraps simple, chained, and ancestor :where() selectors", async () => {
    const input = `
      .box:where([data-strategy='block']) { max-width: 1200px; }
      .box:where([data-strategy='block']):where([data-fluid]) { max-width: 100%; }
      :where([data-mantine-color-scheme='dark']) .card { background-color: #222; }
      .group :where(*):focus { z-index: 1; }
    `;
    const output = await transform(input);

    expect(output).not.toContain(":where(");
    expect(output).toContain(".box[data-strategy='block']");
    expect(output).toContain(".box[data-strategy='block'][data-fluid]");
    expect(output).toContain("[data-mantine-color-scheme='dark'] .card");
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
      :where([data-mantine-color-scheme='dark']) .opt:hover:where(:not([data-combobox-selected], [data-combobox-disabled])) {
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
      "[data-mantine-color-scheme='dark'] .opt:hover:not([data-combobox-selected]):not([data-combobox-disabled])",
    );
    expect(output).toContain(".input[data-error]:not([data-variant='unstyled'])");
  });

  it("splits :has() and :host selectors into separate rules so older Chromium keeps valid selectors", async () => {
    const input = `
      :root, :host { --mantine-scale: 1; }
      :root[data-mantine-color-scheme='dark'], :host([data-mantine-color-scheme='dark']) { --bg: #000; }
      .item:where([data-disabled], :has(button:disabled)) { opacity: 0.5; }
    `;
    const output = await transform(input);
    const root = postcss.parse(output);

    const selectors: string[] = [];
    root.walkRules((rule) => {
      selectors.push(rule.selector);
    });

    expect(selectors).toContain(":root");
    expect(selectors).toContain(":root[data-mantine-color-scheme='dark']");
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

  it("downlevels real Mantine v8 core and notifications stylesheets cleanly for Chromium 68", async () => {
    const output = await transform(`${mantineCoreCss}\n${mantineNotificationsCss}`);

    // Must parse cleanly as valid CSS
    const parsed = postcss.parse(output);

    expect(output).not.toContain(":where(");
    expect(output).not.toMatch(/:not\([^)]*,[^)]*\)/);
    expect(output).not.toMatch(/\d+(dvh|svh|lvh)\b/);
    expect(output).not.toMatch(
      /[{;\s](padding-inline|padding-block|margin-inline|margin-block|inset|inset-inline|inset-block|border-inline|border-block|border-start-|border-end-|min-inline-size|inline-size|block-size)[a-z-]*\s*:/,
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

    // Spot-check key Mantine component rules survive intact
    expect(output).toContain(".m_7485cace[data-strategy='block']");
    expect(output).toContain("grid-template-columns: auto 1fr");
    expect(output).toContain("[data-mantine-color-scheme='dark'] .m_e615b15f");
    expect(output).toContain(".m_1b7284a3[data-with-border]");
  });
});
