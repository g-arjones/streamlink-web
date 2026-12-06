import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ModeToggle } from "../components/ModeToggle";
import { PillSelector } from "../components/PillSelector";
import { ToastContainer } from "../components/Toast";

describe("ModeToggle", () => {
  it("renders role=switch with aria-checked and invokes onToggle on click and Enter", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const onPointerFocus = vi.fn();
    const buttonRef = vi.fn();

    const { rerender } = render(
      <ModeToggle
        tvMode={false}
        onToggle={onToggle}
        focused={false}
        buttonRef={buttonRef}
        onPointerFocus={onPointerFocus}
      />,
    );

    const switchEl = screen.getByRole("switch", { name: /tv mode/i });
    expect(switchEl).toHaveAttribute("aria-checked", "false");
    expect(switchEl).not.toHaveClass("is-focused");
    expect(buttonRef).toHaveBeenCalledWith(switchEl);

    fireEvent.mouseEnter(switchEl);
    expect(onPointerFocus).toHaveBeenCalledTimes(1);

    fireEvent.focus(switchEl);
    expect(onPointerFocus).toHaveBeenCalledTimes(2);

    await user.click(switchEl);
    expect(onToggle).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(switchEl, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onToggle).toHaveBeenCalledTimes(2);

    rerender(
      <ModeToggle
        tvMode={true}
        onToggle={onToggle}
        focused={true}
        buttonRef={buttonRef}
        onPointerFocus={onPointerFocus}
      />,
    );

    expect(switchEl).toHaveAttribute("aria-checked", "true");
    expect(switchEl).toHaveClass("is-focused");
  });
});

describe("PillSelector", () => {
  it("highlights selected and focused pills, navigates with ArrowRight + Enter, and closes on Escape/461", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <PillSelector
        label="Quality"
        options={["1080p60", "720p60", "best"]}
        value="1080p60"
        onSelect={onSelect}
        onClose={onClose}
      />,
    );

    const p1080 = screen.getByRole("button", { name: "1080p60" });
    const p720 = screen.getByRole("button", { name: "720p60" });
    const pBest = screen.getByRole("button", { name: "best" });

    expect(p1080).toHaveAttribute("aria-pressed", "true");
    expect(p1080).toHaveClass("is-selected", "is-focused");
    expect(p720).toHaveAttribute("aria-pressed", "false");

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(p720).toHaveClass("is-focused");
    expect(p1080).not.toHaveClass("is-focused");

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onSelect).toHaveBeenCalledWith("720p60");

    await user.click(pBest);
    expect(onSelect).toHaveBeenCalledWith("best");

    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("supports label/value option objects and respects active=false", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <PillSelector
        label="Pipeline"
        options={[
          { value: "direct_ts", label: "Direct MPEG-TS" },
          { value: "hls", label: "HLS" },
        ]}
        value="direct_ts"
        active={false}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );

    const directBtn = screen.getByRole("button", { name: "Direct MPEG-TS" });
    expect(directBtn).toHaveClass("is-selected");
    expect(directBtn).not.toHaveClass("is-focused");

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("ConfirmDialog", () => {
  it("focuses Cancel by default, closes on Escape and keyCode 461, and confirms via ArrowRight + Enter", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    render(
      <ConfirmDialog
        opened={true}
        title="Delete Favorite"
        message='Delete "Channel One"?'
        confirmLabel="Delete"
        cancelLabel="Cancel"
        danger={true}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByRole("dialog", { name: /delete favorite/i })).toBeInTheDocument();
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    const deleteBtn = screen.getByRole("button", { name: "Delete" });

    expect(cancelBtn).toHaveFocus();
    expect(cancelBtn).toHaveClass("is-focused");

    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(onCancel).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Unidentified", code: "", keyCode: 461 });
    expect(onCancel).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 });
    expect(deleteBtn).toHaveFocus();
    expect(deleteBtn).toHaveClass("is-focused");
    expect(cancelBtn).not.toHaveClass("is-focused");

    fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("restores focus when closed and renders nothing when opened=false", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open";
    document.body.appendChild(trigger);
    trigger.focus();

    const { rerender } = render(
      <ConfirmDialog
        opened={true}
        title="Remove"
        message="Are you sure?"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();

    rerender(
      <ConfirmDialog
        opened={false}
        title="Remove"
        message="Are you sure?"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it("synchronizes focusedAction on Tab and Shift+Tab so Enter invokes the actually focused button", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    render(
      <ConfirmDialog
        opened={true}
        title="Delete Favorite"
        message='Delete "Channel One"?'
        confirmLabel="Delete"
        cancelLabel="Cancel"
        danger={true}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    const deleteBtn = screen.getByRole("button", { name: "Delete" });
    expect(cancelBtn).toHaveFocus();
    expect(cancelBtn).toHaveClass("is-focused");

    await user.tab();
    expect(deleteBtn).toHaveFocus();
    expect(deleteBtn).toHaveClass("is-focused");
    expect(cancelBtn).not.toHaveClass("is-focused");

    await user.keyboard("{Enter}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();

    await user.tab({ shift: true });
    expect(cancelBtn).toHaveFocus();
    expect(cancelBtn).toHaveClass("is-focused");
    expect(deleteBtn).not.toHaveClass("is-focused");

    await user.keyboard("{Enter}");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("closes on browser/TV remote Back popstate when idle and stays open while busy", () => {
    const onCancel = vi.fn();
    window.history.replaceState(null, "", "/");

    const { rerender } = render(
      <ConfirmDialog
        opened={true}
        title="Delete Favorite"
        message='Delete "Channel One"?'
        busy={true}
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />,
    );

    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    expect(onCancel).not.toHaveBeenCalled();

    rerender(
      <ConfirmDialog
        opened={true}
        title="Delete Favorite"
        message='Delete "Channel One"?'
        busy={false}
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />,
    );

    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("ToastContainer", () => {
  it("renders active toasts with status/alert roles and invokes onDismiss", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();

    render(
      <ToastContainer
        toasts={[
          { id: "t1", message: "Quick Play ready: Gaules", tone: "info" },
          { id: "t2", message: "Stream offline", tone: "error" },
          { id: "t3", message: "Saved favorite", tone: "success" },
        ]}
        onDismiss={onDismiss}
      />,
    );

    const statusToasts = screen.getAllByRole("status");
    expect(statusToasts).toHaveLength(2);
    expect(statusToasts[0]).toHaveTextContent("Quick Play ready: Gaules");
    expect(statusToasts[1]).toHaveTextContent("Saved favorite");

    const alertToast = screen.getByRole("alert");
    expect(alertToast).toHaveTextContent("Stream offline");

    const dismissButtons = screen.getAllByRole("button", { name: /dismiss/i });
    await user.click(dismissButtons[0]);
    expect(onDismiss).toHaveBeenCalledWith("t1");
  });
});
