// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  getAgentConfig,
  getGmailStatus,
  getJevSettings,
  getOnboarding,
  updateOnboarding,
} from "../api/client";
import type { AgentConfig } from "../api/types";
import { WizardProvider } from "../wizard/store";
import { SettingsModal } from "./SettingsModal";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    getOnboarding: vi.fn(),
    updateOnboarding: vi.fn(),
    getAgentConfig: vi.fn(),
    getJevSettings: vi.fn(),
    getGmailStatus: vi.fn(),
    extractTruth: vi.fn().mockResolvedValue({
      experiences: [],
      education: [],
      skills: [],
      hobbies: [],
      profile: { name: "", email: "", phone: "", location: "", links: [], summary: "" },
    }),
  };
});

beforeEach(() => {
  vi.mocked(getAgentConfig).mockResolvedValue({
    cooldownDays: 90,
    cooldownDaysSameRole: null,
    cooldownDaysSameCompany: null,
  } as AgentConfig);
  vi.mocked(getJevSettings).mockResolvedValue({
    keySet: false,
    useForScreening: false,
    useForEmailTracking: false,
    encryptionAvailable: true,
  });
  vi.mocked(getGmailStatus).mockResolvedValue({
    connected: false,
    email: null,
    reauthRequired: false,
    trackingEnabled: false,
    refreshExpiresAt: null,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SettingsModal Replay tour", () => {
  it("disables Replay tour with an explanation when onboarding is incomplete", async () => {
    vi.mocked(getOnboarding).mockResolvedValue({
      providerDone: true,
      hasProfile: false,
      cvReviewedAt: null,
      tourSeenAt: null,
      complete: false,
    });

    render(
      <WizardProvider>
        <SettingsModal onClose={vi.fn()} />
      </WizardProvider>,
    );

    expect(
      await screen.findByText("Complete first-run onboarding before replaying the tour."),
    ).toBeTruthy();
    const btn = screen.getByRole("button", { name: "Replay tour" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it("shows an inline error and stays open when resetting tour state fails", async () => {
    vi.mocked(getOnboarding).mockResolvedValue({
      providerDone: true,
      hasProfile: true,
      cvReviewedAt: "2024-01-01T00:00:00Z",
      tourSeenAt: "2024-01-01T00:00:00Z",
      complete: true,
    });
    vi.mocked(updateOnboarding).mockRejectedValueOnce(new Error("Server unreachable"));
    const onClose = vi.fn();
    const onReplayTour = vi.fn();

    render(
      <WizardProvider>
        <SettingsModal onClose={onClose} onReplayTour={onReplayTour} />
      </WizardProvider>,
    );

    const btn = await screen.findByRole("button", { name: "Replay tour" });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);

    expect(await screen.findByText("Server unreachable")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(onReplayTour).not.toHaveBeenCalled();
  });

  it("resets tourSeenAt and calls onReplayTour on success", async () => {
    vi.mocked(getOnboarding).mockResolvedValue({
      providerDone: true,
      hasProfile: true,
      cvReviewedAt: "2024-01-01T00:00:00Z",
      tourSeenAt: "2024-01-01T00:00:00Z",
      complete: true,
    });
    vi.mocked(updateOnboarding).mockResolvedValueOnce({
      providerDone: true,
      hasProfile: true,
      cvReviewedAt: "2024-01-01T00:00:00Z",
      tourSeenAt: null,
      complete: true,
    });
    const onReplayTour = vi.fn();

    render(
      <WizardProvider>
        <SettingsModal onClose={vi.fn()} onReplayTour={onReplayTour} />
      </WizardProvider>,
    );

    const btn = await screen.findByRole("button", { name: "Replay tour" });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);

    await waitFor(() => expect(updateOnboarding).toHaveBeenCalledWith({ tourSeenAt: null }));
    await waitFor(() => expect(onReplayTour).toHaveBeenCalledTimes(1));
  });
});
