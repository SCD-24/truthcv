// @vitest-environment jsdom
/** ClearRejectedButton: confirm dialog in front of the clear-rejected API. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { clearRejected } from "../api/client";
import { ClearRejectedButton } from "./ClearRejectedButton";

vi.mock("../api/client", () => ({ clearRejected: vi.fn() }));

const BUTTON = /delete all rejections/i;

function setup(props: Partial<React.ComponentProps<typeof ClearRejectedButton>> = {}) {
  const onCleared = vi.fn();
  render(<ClearRejectedButton category="all" count={7} onCleared={onCleared} {...props} />);
  return { onCleared };
}

function openDialog() {
  fireEvent.click(screen.getByRole("button", { name: BUTTON }));
  return screen.getByRole("dialog");
}

/** The text of the element the dialog's aria-labelledby points at. */
function dialogTitleText(dialog: HTMLElement): string | null {
  const id = dialog.getAttribute("aria-labelledby") ?? "";
  return document.getElementById(id)?.textContent ?? null;
}

beforeEach(() => {
  vi.mocked(clearRejected).mockReset();
  vi.mocked(clearRejected).mockResolvedValue({ cleared: 7 });
});

afterEach(cleanup);

describe("ClearRejectedButton", () => {
  it("opens the dialog without calling the API", () => {
    setup();
    const dialog = openDialog();
    expect(dialogTitleText(dialog)).toBe("Delete all 7 rejections?");
    expect(dialog.textContent).toContain(
      "This empties the Rejected list. These jobs stay blocked and will not come back to your approval queue. You cannot undo this.",
    );
    expect(clearRejected).not.toHaveBeenCalled();
  });

  it("Cancel closes and calls nothing", async () => {
    const { onCleared } = setup();
    openDialog();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(clearRejected).not.toHaveBeenCalled();
    expect(onCleared).not.toHaveBeenCalled();
  });

  it("Escape closes and calls nothing", async () => {
    const { onCleared } = setup();
    const dialog = openDialog();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(clearRejected).not.toHaveBeenCalled();
    expect(onCleared).not.toHaveBeenCalled();
  });

  it("confirm clears everything with no category, then refetches", async () => {
    const { onCleared } = setup();
    openDialog();
    fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(clearRejected).toHaveBeenCalledWith(undefined);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("names the category and its count, and clears only that category", async () => {
    const { onCleared } = setup({ category: "salary", categoryLabel: "Salary", count: 3 });
    const dialog = openDialog();
    expect(dialogTitleText(dialog)).toBe("Delete all 3 Salary rejections?");
    fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(clearRejected).toHaveBeenCalledWith("salary");
  });

  it("is disabled when nothing is rejected", () => {
    setup({ count: 0 });
    expect(screen.getByRole("button", { name: BUTTON }).hasAttribute("disabled")).toBe(true);
  });

  it("is disabled while the clear is in flight", async () => {
    vi.mocked(clearRejected).mockReturnValue(new Promise(() => {}));
    setup();
    openDialog();
    fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: BUTTON, hidden: true }).hasAttribute("disabled"),
      ).toBe(true),
    );
  });

  it("shows the error and leaves the list alone when the call fails", async () => {
    vi.mocked(clearRejected).mockRejectedValue(new Error("boom"));
    const { onCleared } = setup();
    openDialog();
    fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
    expect((await screen.findByRole("alert")).textContent).toContain("boom");
    expect(onCleared).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: BUTTON }).hasAttribute("disabled")).toBe(false);
  });
});
