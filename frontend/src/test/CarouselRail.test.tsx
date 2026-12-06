import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CarouselRail } from "../components/CarouselRail";

function configureViewportScroll(
  viewport: HTMLElement,
  geometry: { clientWidth: number; scrollWidth: number; scrollLeft: number },
) {
  let scrollLeftValue = geometry.scrollLeft;
  Object.defineProperty(viewport, "clientWidth", {
    value: geometry.clientWidth,
    configurable: true,
  });
  Object.defineProperty(viewport, "scrollWidth", {
    value: geometry.scrollWidth,
    configurable: true,
  });
  Object.defineProperty(viewport, "scrollLeft", {
    get: () => scrollLeftValue,
    set: (value: number) => {
      scrollLeftValue = value;
    },
    configurable: true,
  });
  const scrollToSpy = vi.fn((options?: ScrollToOptions | number) => {
    if (typeof options === "object" && options !== null && typeof options.left === "number") {
      scrollLeftValue = options.left;
    }
  });
  viewport.scrollTo = scrollToSpy as unknown as typeof viewport.scrollTo;
  return {
    getScrollLeft: () => scrollLeftValue,
    setScrollLeft: (value: number) => {
      scrollLeftValue = value;
    },
    scrollToSpy,
  };
}

describe("CarouselRail", () => {
  it("renders no edge fades when all items fit inside the viewport", () => {
    const { container } = render(
      <CarouselRail itemCount={3}>
        <button type="button">One</button>
        <button type="button">Two</button>
        <button type="button">Three</button>
      </CarouselRail>,
    );

    const viewport = container.querySelector<HTMLElement>('[data-carousel-rail="true"]');
    expect(viewport).not.toBeNull();
    configureViewportScroll(viewport!, { clientWidth: 1000, scrollWidth: 800, scrollLeft: 0 });
    fireEvent.scroll(viewport!);

    expect(container.querySelector(".cinema-carousel__edge--left")).toBeNull();
    expect(container.querySelector(".cinema-carousel__edge--right")).toBeNull();
  });

  it("shows only right fade at start, both fades in middle, and only left fade at end", () => {
    const { container } = render(
      <CarouselRail itemCount={6} edgeMargin={56} endPad={14}>
        <button type="button">Channel 1</button>
      </CarouselRail>,
    );

    const viewport = container.querySelector<HTMLElement>('[data-carousel-rail="true"]')!;
    const ctrl = configureViewportScroll(viewport, {
      clientWidth: 1000,
      scrollWidth: 1500,
      scrollLeft: 0,
    });

    fireEvent.scroll(viewport);
    expect(container.querySelector(".cinema-carousel__edge--left")).toBeNull();
    expect(container.querySelector(".cinema-carousel__edge--right")).not.toBeNull();

    // Clicking the right arrow nudges scroll forward
    const rightArrow = container.querySelector<HTMLElement>(
      ".cinema-carousel__edge--right .cinema-carousel__arrow",
    )!;
    fireEvent.click(rightArrow);
    expect(ctrl.scrollToSpy).toHaveBeenCalled();
    expect(ctrl.getScrollLeft()).toBeGreaterThan(0);

    // Middle scroll position shows both edge fades
    ctrl.setScrollLeft(250);
    fireEvent.scroll(viewport);
    expect(container.querySelector(".cinema-carousel__edge--left")).not.toBeNull();
    expect(container.querySelector(".cinema-carousel__edge--right")).not.toBeNull();

    // Scrolled to max shows only left fade
    ctrl.setScrollLeft(500);
    fireEvent.scroll(viewport);
    expect(container.querySelector(".cinema-carousel__edge--left")).not.toBeNull();
    expect(container.querySelector(".cinema-carousel__edge--right")).toBeNull();
  });

  it("re-aligns the focused card into view when the viewport resizes narrower", () => {
    const { container } = render(
      <CarouselRail itemCount={6} edgeMargin={56} endPad={14}>
        <button type="button" className="is-focused">
          Focused Card
        </button>
      </CarouselRail>,
    );

    const viewport = container.querySelector<HTMLElement>('[data-carousel-rail="true"]')!;
    const card = container.querySelector<HTMLElement>("button.is-focused")!;
    Object.defineProperty(card, "offsetLeft", { value: 974, configurable: true });
    Object.defineProperty(card, "offsetWidth", { value: 228, configurable: true });
    Object.defineProperty(card, "offsetParent", { value: viewport, configurable: true });

    const ctrl = configureViewportScroll(viewport, {
      clientWidth: 1184,
      scrollWidth: 1456,
      scrollLeft: 0,
    });

    fireEvent(window, new Event("resize"));
    expect(ctrl.getScrollLeft()).toBe(74);
  });
});
