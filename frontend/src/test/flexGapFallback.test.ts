import { afterEach, describe, expect, it, vi } from "vitest";
import { applyFlexGapFallbackClass, supportsFlexGap } from "../compat/flexGapFallback";

describe("flexGapFallback", () => {
  afterEach(() => {
    document.documentElement.classList.remove("no-flex-gap");
    vi.restoreAllMocks();
  });

  it("adds html.no-flex-gap when the browser ignores Flexbox row-gap", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(0);

    expect(supportsFlexGap(document)).toBe(false);
    expect(applyFlexGapFallbackClass(document)).toBe(true);
    expect(document.documentElement.classList.contains("no-flex-gap")).toBe(true);
  });

  it("does not add html.no-flex-gap when Flexbox row-gap is supported", () => {
    document.documentElement.classList.add("no-flex-gap");
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(10);

    expect(supportsFlexGap(document)).toBe(true);
    expect(applyFlexGapFallbackClass(document)).toBe(false);
    expect(document.documentElement.classList.contains("no-flex-gap")).toBe(false);
  });

  it("cleans up its temporary probe element from document.body", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(10);
    const beforeCount = document.body.children.length;

    supportsFlexGap(document);

    expect(document.body.children.length).toBe(beforeCount);
  });
});
