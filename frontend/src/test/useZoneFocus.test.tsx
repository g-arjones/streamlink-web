import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { useZoneFocus, type ZoneConfig } from "../navigation/useZoneFocus";

interface HarnessProps {
  zones: readonly ZoneConfig[];
  initialZone?: string;
  initialIndex?: number;
  enabled?: boolean;
  onActivate?: (zoneId: string, index: number) => void;
  onBack?: () => void;
  onFocusChange?: (zoneId: string, index: number) => void;
}

function ZoneFocusHarness({
  zones,
  initialZone = "actions",
  initialIndex = 0,
  enabled = true,
  onActivate,
  onBack,
  onFocusChange,
}: HarnessProps) {
  const { activeZone, activeIndex, registerElement, isFocused, setFocus } = useZoneFocus({
    zones,
    initialZone,
    initialIndex,
    enabled,
    onActivate,
    onBack,
    onFocusChange,
  });

  return (
    <div>
      <div data-testid="active-state">
        {activeZone}:{activeIndex}
      </div>
      {zones.map((zone) => (
        <div key={zone.id} data-testid={`zone-${zone.id}`}>
          {Array.from({ length: zone.count }, (_, idx) => (
            <button
              key={idx}
              type="button"
              ref={registerElement(zone.id, idx)}
              data-testid={`${zone.id}-${idx}`}
              data-focused={isFocused(zone.id, idx) ? "true" : "false"}
            >
              {zone.id} {idx}
            </button>
          ))}
        </div>
      ))}
      <button type="button" data-testid="jump-rail-2" onClick={() => setFocus("rail", 2)}>
        Jump
      </button>
      <input data-testid="text-input" type="text" />
    </div>
  );
}

const defaultZones: ZoneConfig[] = [
  { id: "actions", count: 2, nextDown: "rail" },
  { id: "rail", count: 4, nextUp: "actions" },
];

describe("useZoneFocus", () => {
  it("moves horizontally within a rail, clamps at bounds, and updates DOM focus", () => {
    render(<ZoneFocusHarness zones={defaultZones} initialZone="rail" initialIndex={0} />);

    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:0");
    expect(document.activeElement).toBe(screen.getByTestId("rail-0"));

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:0");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:1");
    expect(document.activeElement).toBe(screen.getByTestId("rail-1"));

    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:3");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:3");
    expect(document.activeElement).toBe(screen.getByTestId("rail-3"));
  });

  it("preserves per-zone focus memory across vertical zone transitions", () => {
    render(<ZoneFocusHarness zones={defaultZones} initialZone="rail" initialIndex={0} />);

    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:2");

    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("actions:0");
    expect(document.activeElement).toBe(screen.getByTestId("actions-0"));

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("actions:1");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:2");
    expect(document.activeElement).toBe(screen.getByTestId("rail-2"));

    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("actions:1");
  });

  it("supports dynamic function resolvers for conditional zone transitions", () => {
    let hasQuickPlay = false;
    const zones: ZoneConfig[] = [
      { id: "actions", count: 2, nextDown: () => (hasQuickPlay ? "quick" : "rail") },
      { id: "quick", count: 2, nextUp: "actions", nextDown: "rail" },
      { id: "rail", count: 3, nextUp: () => (hasQuickPlay ? "quick" : "actions") },
    ];

    render(<ZoneFocusHarness zones={zones} initialZone="actions" initialIndex={0} />);

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:0");

    hasQuickPlay = true;
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("quick:0");
  });

  it("clamps active index when count shrinks and jumps to fallback zone when active zone empties", () => {
    const { rerender } = render(
      <ZoneFocusHarness
        zones={[
          { id: "actions", count: 2, nextDown: "rail" },
          { id: "rail", count: 3, nextUp: "actions" },
        ]}
        initialZone="rail"
        initialIndex={2}
      />,
    );

    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:2");

    rerender(
      <ZoneFocusHarness
        zones={[
          { id: "actions", count: 2, nextDown: "rail" },
          { id: "rail", count: 2, nextUp: "actions" },
        ]}
        initialZone="rail"
        initialIndex={2}
      />,
    );
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:1");
    expect(document.activeElement).toBe(screen.getByTestId("rail-1"));

    rerender(
      <ZoneFocusHarness
        zones={[
          { id: "actions", count: 2, nextDown: "rail" },
          { id: "rail", count: 0, nextUp: "actions" },
        ]}
        initialZone="rail"
        initialIndex={2}
      />,
    );
    expect(screen.getByTestId("active-state")).toHaveTextContent("actions:0");
    expect(document.activeElement).toBe(screen.getByTestId("actions-0"));
  });

  it("suspends key interception when enabled is false and resumes focus on re-enable", () => {
    const onActivate = vi.fn();
    const { rerender } = render(
      <ZoneFocusHarness
        zones={defaultZones}
        initialZone="rail"
        initialIndex={2}
        enabled={true}
        onActivate={onActivate}
      />,
    );

    expect(document.activeElement).toBe(screen.getByTestId("rail-2"));

    rerender(
      <ZoneFocusHarness
        zones={defaultZones}
        initialZone="rail"
        initialIndex={2}
        enabled={false}
        onActivate={onActivate}
      />,
    );

    const externalInput = screen.getByTestId("text-input");
    externalInput.focus();
    expect(document.activeElement).toBe(externalInput);

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:2");
    expect(onActivate).not.toHaveBeenCalled();

    rerender(
      <ZoneFocusHarness
        zones={defaultZones}
        initialZone="rail"
        initialIndex={2}
        enabled={true}
        onActivate={onActivate}
      />,
    );

    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:2");
    expect(document.activeElement).toBe(screen.getByTestId("rail-2"));
  });

  it("invokes onActivate on Enter and onBack on Escape or webOS Back (461)", () => {
    const onActivate = vi.fn();
    const onBack = vi.fn();
    render(
      <ZoneFocusHarness
        zones={defaultZones}
        initialZone="rail"
        initialIndex={1}
        onActivate={onActivate}
        onBack={onBack}
      />,
    );

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onActivate).toHaveBeenCalledWith("rail", 1);

    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(onBack).toHaveBeenCalledTimes(2);
  });

  it("ignores left, right, and ok keys when target is a text input", () => {
    const onActivate = vi.fn();
    render(
      <ZoneFocusHarness
        zones={defaultZones}
        initialZone="rail"
        initialIndex={1}
        onActivate={onActivate}
      />,
    );

    const input = screen.getByTestId("text-input");
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    fireEvent.keyDown(input, { key: "ArrowRight" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:1");
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("supports vertical orientation, setFocus, getZoneMemory, and onFocusChange", () => {
    const onFocusChange = vi.fn();
    const zones: ZoneConfig[] = [
      { id: "menu", count: 3, orientation: "vertical", nextRight: "detail" },
      { id: "detail", count: 2, nextLeft: "menu" },
    ];

    function MemoryHarness() {
      const { activeZone, activeIndex, registerElement, isFocused, setFocus, getZoneMemory } =
        useZoneFocus({
          zones,
          initialZone: "menu",
          initialIndex: 0,
          onFocusChange,
        });

      return (
        <div>
          <div data-testid="active-state">
            {activeZone}:{activeIndex}:mem={getZoneMemory("menu")}
          </div>
          {zones.map((zone) => (
            <div key={zone.id}>
              {Array.from({ length: zone.count }, (_, idx) => (
                <button
                  key={idx}
                  type="button"
                  ref={registerElement(zone.id, idx)}
                  data-testid={`${zone.id}-${idx}`}
                  data-focused={isFocused(zone.id, idx) ? "true" : "false"}
                >
                  {zone.id} {idx}
                </button>
              ))}
            </div>
          ))}
          <button type="button" data-testid="set-detail" onClick={() => setFocus("detail", 1)}>
            Set Detail
          </button>
          <button type="button" data-testid="restore-menu" onClick={() => setFocus("menu")}>
            Restore Menu
          </button>
        </div>
      );
    }

    render(<MemoryHarness />);

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("menu:2:mem=2");
    expect(onFocusChange).toHaveBeenLastCalledWith("menu", 2);

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("active-state")).toHaveTextContent("detail:0:mem=2");
    expect(document.activeElement).toBe(screen.getByTestId("detail-0"));

    fireEvent.click(screen.getByTestId("set-detail"));
    expect(screen.getByTestId("active-state")).toHaveTextContent("detail:1:mem=2");

    fireEvent.click(screen.getByTestId("restore-menu"));
    expect(screen.getByTestId("active-state")).toHaveTextContent("menu:2:mem=2");
    expect(document.activeElement).toBe(screen.getByTestId("menu-2"));
  });

  it("focuses the first element once an initially empty zone loads items", () => {
    const { rerender } = render(
      <ZoneFocusHarness zones={[{ id: "rail", count: 0 }]} initialZone="rail" />,
    );
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:0");

    rerender(<ZoneFocusHarness zones={[{ id: "rail", count: 2 }]} initialZone="rail" />);
    expect(screen.getByTestId("active-state")).toHaveTextContent("rail:0");
    expect(document.activeElement).toBe(screen.getByTestId("rail-0"));
  });

  it("returns stable ref callbacks from registerElement across re-renders", () => {
    const observedRefs: Array<(el: HTMLElement | null) => void> = [];

    function RefStabilityHarness() {
      const { activeIndex, registerElement } = useZoneFocus({
        zones: [{ id: "rail", count: 2 }],
        initialZone: "rail",
      });
      const firstRef = registerElement("rail", 0);
      observedRefs.push(firstRef);
      return (
        <div>
          <button type="button" ref={firstRef}>
            Item 0 ({activeIndex})
          </button>
          <button type="button" ref={registerElement("rail", 1)}>
            Item 1
          </button>
        </div>
      );
    }

    render(<RefStabilityHarness />);
    fireEvent.keyDown(window, { key: "ArrowRight" });

    expect(observedRefs.length).toBeGreaterThanOrEqual(2);
    expect(observedRefs[1]).toBe(observedRefs[0]);
  });

  it("batches synchronous onFocusChange state updates into a single render per keypress", () => {
    let renderCount = 0;

    function BatchedSpotlightHarness() {
      renderCount += 1;
      const [selectedIndex, setSelectedIndex] = useState(0);
      const { activeIndex, registerElement } = useZoneFocus({
        zones: [{ id: "rail", count: 3 }],
        initialZone: "rail",
        onFocusChange: (_zoneId, index) => {
          setSelectedIndex(index);
        },
      });

      return (
        <div>
          <div data-testid="synced-state">
            {activeIndex}:{selectedIndex}
          </div>
          {[0, 1, 2].map((idx) => (
            <button key={idx} type="button" ref={registerElement("rail", idx)}>
              Card {idx}
            </button>
          ))}
        </div>
      );
    }

    render(<BatchedSpotlightHarness />);
    const rendersBeforeKey = renderCount;

    fireEvent.keyDown(window, { key: "ArrowRight" });

    expect(screen.getByTestId("synced-state")).toHaveTextContent("1:1");
    expect(renderCount - rendersBeforeKey).toBe(1);
  });
});
