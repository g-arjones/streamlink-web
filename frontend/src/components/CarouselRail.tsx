import "../styles/primitives.css";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { scrollCarouselItemIntoView } from "../navigation/remoteKeys";

export interface CarouselRailProps {
  children: ReactNode;
  className?: string;
  viewportClassName?: string;
  trackClassName?: string;
  itemCount: number;
  edgeMargin?: number;
  endPad?: number;
}

interface OverflowState {
  left: boolean;
  right: boolean;
}

/**
 * Horizontal TV carousel viewport with hidden scrollbars, Chrome 68-safe inline-flex
 * track padding, and subtle edge fades/arrows when items overflow off-screen.
 */
export function CarouselRail({
  children,
  className,
  viewportClassName,
  trackClassName,
  itemCount,
  edgeMargin = 56,
  endPad = 16,
}: CarouselRailProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState<OverflowState>({ left: false, right: false });
  const overflowRef = useRef<OverflowState>(overflow);
  overflowRef.current = overflow;

  const updateOverflow = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }
    const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    const nextLeft = maxScroll > 2 && viewport.scrollLeft > 2;
    const nextRight = maxScroll > 2 && viewport.scrollLeft < maxScroll - 2;

    if (overflowRef.current.left === nextLeft && overflowRef.current.right === nextRight) {
      return;
    }
    const next = { left: nextLeft, right: nextRight };
    overflowRef.current = next;
    setOverflow(next);
  }, []);

  useEffect(() => {
    updateOverflow();
  }, [itemCount, updateOverflow]);

  const handleResize = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }
    const activeCard =
      viewport.querySelector<HTMLElement>(".is-focused") ??
      (document.activeElement instanceof HTMLElement && viewport.contains(document.activeElement)
        ? document.activeElement
        : null);
    if (activeCard) {
      scrollCarouselItemIntoView(viewport, activeCard, { instant: true });
    }
    updateOverflow();
  }, [updateOverflow]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport) {
      return;
    }

    window.addEventListener("resize", handleResize);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        handleResize();
      });
      observer.observe(viewport);
      if (track) {
        observer.observe(track);
      }
    }

    return () => {
      window.removeEventListener("resize", handleResize);
      observer?.disconnect();
    };
  }, [handleResize]);

  const nudgeScroll = useCallback(
    (direction: -1 | 1) => {
      const viewport = viewportRef.current;
      if (!viewport) {
        return;
      }
      const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      if (maxScroll <= 1) {
        return;
      }
      const step = Math.max(220, Math.round(viewport.clientWidth * 0.65));
      let next = viewport.scrollLeft + direction * step;
      if (next <= endPad + 2) {
        next = 0;
      } else if (maxScroll - next <= endPad + 2) {
        next = maxScroll;
      } else {
        next = Math.max(0, Math.min(maxScroll, next));
      }

      if (typeof viewport.scrollTo === "function") {
        try {
          viewport.scrollTo({ left: next, behavior: "smooth" });
          return;
        } catch {
          // Fall back to direct assignment on engines without ScrollToOptions.
        }
      }
      viewport.scrollLeft = next;
    },
    [endPad],
  );

  return (
    <div className={`cinema-carousel${className ? ` ${className}` : ""}`}>
      <div
        ref={viewportRef}
        className={`cinema-carousel__viewport${viewportClassName ? ` ${viewportClassName}` : ""}`}
        data-carousel-rail="true"
        data-carousel-edge-margin={String(edgeMargin)}
        data-carousel-end-pad={String(endPad)}
        onScroll={updateOverflow}
      >
        <div
          ref={trackRef}
          className={`cinema-carousel__track${trackClassName ? ` ${trackClassName}` : ""}`}
        >
          {children}
        </div>
      </div>

      {overflow.left && (
        <div className="cinema-carousel__edge cinema-carousel__edge--left" aria-hidden="true">
          <span
            className="cinema-carousel__arrow"
            onClick={(event) => {
              event.stopPropagation();
              nudgeScroll(-1);
            }}
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </span>
        </div>
      )}

      {overflow.right && (
        <div className="cinema-carousel__edge cinema-carousel__edge--right" aria-hidden="true">
          <span
            className="cinema-carousel__arrow"
            onClick={(event) => {
              event.stopPropagation();
              nudgeScroll(1);
            }}
          >
            <ChevronRight size={18} aria-hidden="true" />
          </span>
        </div>
      )}
    </div>
  );
}
