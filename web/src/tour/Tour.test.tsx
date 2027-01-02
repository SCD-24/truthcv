// @vitest-environment jsdom
/** The coach-mark guided tour overlay. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { Tour } from "./Tour";
import { TOUR_STEPS } from "./steps";

afterEach(cleanup);

const first = TOUR_STEPS[0];
const second = TOUR_STEPS[1];
const third = TOUR_STEPS[2];

describe("Tour", () => {
  it("renders the first step with progress counter", () => {
    render(
      <MemoryRouter>
        <div data-tour={first.anchor} />
        <Tour onDone={() => {}} />
      </MemoryRouter>,
    );
    expect(screen.getByText(first.title)).toBeTruthy();
    expect(screen.getByText(`Step 1 of ${TOUR_STEPS.length}`)).toBeTruthy();
  });

  it("advances with Next and returns cleanly with Back", async () => {
    render(
      <MemoryRouter>
        <div data-tour={first.anchor} />
        <div data-tour={second.anchor} />
        <Tour onDone={() => {}} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await waitFor(() => expect(screen.getByText(second.title)).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /back/i }));
    await waitFor(() => expect(screen.getByText(first.title)).toBeTruthy());
  });

  it("calls onDone('skip') when Skip is clicked or Escape is pressed", () => {
    const onDone = vi.fn();
    render(
      <MemoryRouter>
        <div data-tour={first.anchor} />
        <Tour onDone={onDone} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /skip/i }));
    expect(onDone).toHaveBeenCalledWith("skip");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onDone).toHaveBeenCalledTimes(2);
    expect(onDone).toHaveBeenLastCalledWith("skip");
  });

  it("supports ArrowRight and ArrowLeft keyboard navigation", async () => {
    render(
      <MemoryRouter>
        <div data-tour={first.anchor} />
        <div data-tour={second.anchor} />
        <Tour onDone={() => {}} />
      </MemoryRouter>,
    );
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByText(second.title)).toBeTruthy());

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => expect(screen.getByText(first.title)).toBeTruthy());
  });

  it("skips a missing anchor forward on Next and backward on Back without bounce loops", async () => {
    render(
      <MemoryRouter>
        {/* Only first and third anchors exist; second is missing. */}
        <div data-tour={first.anchor} />
        <div data-tour={third.anchor} />
        <Tour onDone={() => {}} />
      </MemoryRouter>,
    );
    expect(screen.getByText(first.title)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await waitFor(() => expect(screen.getByText(third.title)).toBeTruthy(), { timeout: 1500 });

    fireEvent.click(screen.getByRole("button", { name: /back/i }));
    await waitFor(() => expect(screen.getByText(first.title)).toBeTruthy(), { timeout: 1500 });
  });

  it("covers all core sidebar routes and carries navigateTo on every step", () => {
    expect(TOUR_STEPS.every((s) => Boolean(s.navigateTo))).toBe(true);
    const anchors = new Set(TOUR_STEPS.map((s) => s.anchor));
    for (const required of [
      "nav-truth-file",
      "nav-writing-style",
      "nav-manual",
      "nav-agents",
      "nav-model-routing",
      "nav-job-boards",
      "nav-screenings",
      "nav-company-research",
      "nav-approvals",
      "nav-applications",
      "nav-email-responses",
      "nav-analytics",
      "nav-settings",
    ]) {
      expect(anchors.has(required)).toBe(true);
    }
  });
});
