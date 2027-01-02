// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { Application, PipelineAnalytics } from "../api/types";
import {
  getPipelineAnalytics,
  listApplications,
  updateApplication,
} from "../api/client";
import { AnalyticsPage } from "./AnalyticsPage";

vi.mock("../api/client", () => ({
  listApplications: vi.fn(),
  getPipelineAnalytics: vi.fn(),
  updateApplication: vi.fn(),
}));

const EMPTY_PIPELINE: PipelineAnalytics = {
  days: null,
  funnel: {
    total: 0,
    evaluated: 0,
    unreadable: 0,
    passed: 0,
    deferred: 0,
    rejected: 0,
    pendingApproval: 0,
    approvedQueued: 0,
    applied: 0,
    operatorRejected: 0,
  },
  rejectionReasons: [],
  sources: [],
  screeningBlockers: [],
  activeApplyBlockers: [],
  screeningProfiles: {},
};

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function makeApp(overrides: Partial<Application> = {}): Application {
  return {
    id: "app-1",
    company: "Acme AI",
    role: "Agentic Engineer",
    website: "acme.ai",
    applicationUrl: "https://jobs.ashbyhq.com/acme/1",
    submitted: true,
    submissionType: "Posting",
    reachedOut: false,
    toWho: "",
    responseReceived: false,
    method: "",
    ats: "ashby",
    posting: "",
    applicationDate: daysAgoIso(20),
    status: "Applied",
    notes: "",
    profile: "",
    screeningId: "scr-1",
    cvDocument: null,
    coverLetterDocument: null,
    createdAt: `${daysAgoIso(20)}T10:00:00Z`,
    updatedAt: `${daysAgoIso(20)}T10:00:00Z`,
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(listApplications).mockResolvedValue([]);
  vi.mocked(getPipelineAnalytics).mockResolvedValue(EMPTY_PIPELINE);
  vi.mocked(updateApplication).mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderAnalytics() {
  return render(
    <MemoryRouter initialEntries={["/analytics"]}>
      <AnalyticsPage />
    </MemoryRouter>,
  );
}

describe("AnalyticsPage", () => {
  it("renders KPIs, pipeline panel, and excludes rejected rows from Follow-up queue", async () => {
    const openFollowUp = makeApp({
      id: "open-1",
      company: "OpenTarget GmbH",
      role: "Senior LLM Engineer",
      status: "Applied",
      responseReceived: false,
      applicationDate: daysAgoIso(18),
    });
    const rejectedNoFlag = makeApp({
      id: "rej-1",
      company: "AlreadyRejected AG",
      status: "Rejected",
      responseReceived: false,
      applicationDate: daysAgoIso(22),
    });

    vi.mocked(listApplications).mockResolvedValue([openFollowUp, rejectedNoFlag]);
    vi.mocked(getPipelineAnalytics).mockResolvedValue({
      days: null,
      funnel: {
        total: 120,
        evaluated: 100,
        unreadable: 20,
        passed: 8,
        deferred: 12,
        rejected: 80,
        pendingApproval: 2,
        approvedQueued: 1,
        applied: 5,
        operatorRejected: 12,
      },
      rejectionReasons: [{ key: "remote_model", count: 50 }],
      sources: [{ source: "direct", total: 90, evaluated: 80, surfaced: 15, applied: 4, unreadable: 10 }],
      screeningBlockers: [{ key: "unreadable", count: 20 }],
      activeApplyBlockers: [{ key: "login_required", count: 1 }],
      screeningProfiles: { "scr-1": "Agentic Engineer" },
    });

    renderAnalytics();

    expect(await screen.findByText("OpenTarget GmbH")).toBeTruthy();
    expect(screen.queryByText("AlreadyRejected AG")).toBeNull();
    expect(screen.getByText("Screening & discovery pipeline")).toBeTruthy();
    expect(screen.getByText("Remote model")).toBeTruthy();
    expect(screen.getByText("Agentic Engineer")).toBeTruthy();
    expect(screen.getByText("Login required: 1")).toBeTruthy();
  });

  it("updates application status from the follow-up queue and removes it from actionable list", async () => {
    const openFollowUp = makeApp({
      id: "open-2",
      company: "FollowMe Co",
      status: "Applied",
      responseReceived: false,
      applicationDate: daysAgoIso(16),
    });
    vi.mocked(listApplications).mockResolvedValue([openFollowUp]);
    vi.mocked(updateApplication).mockResolvedValue({
      ...openFollowUp,
      status: "Rejected",
      responseReceived: true,
    });

    renderAnalytics();

    expect(await screen.findByText("FollowMe Co")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark rejected" }));

    await waitFor(() => {
      expect(updateApplication).toHaveBeenCalledWith("open-2", {
        status: "Rejected",
        responseReceived: true,
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "FollowMe Co" })).toBeNull();
    });
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();

    // Undo restores exact prior status and responseReceived flag.
    vi.mocked(updateApplication).mockResolvedValueOnce(openFollowUp);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => {
      expect(updateApplication).toHaveBeenLastCalledWith("open-2", {
        status: "Applied",
        responseReceived: false,
      });
    });
    expect(await screen.findByRole("link", { name: "FollowMe Co" })).toBeTruthy();
  });

  it("refetches pipeline analytics when switching time range and toggles weekly/monthly chart", async () => {
    vi.mocked(listApplications).mockResolvedValue([makeApp()]);
    renderAnalytics();

    expect(await screen.findByText("Applications per week")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Monthly" }));
    expect(screen.getByText("Applications per month")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Last 30d" }));
    await waitFor(() => {
      expect(getPipelineAnalytics).toHaveBeenCalledWith(30, expect.any(AbortSignal));
    });
  });

  it("degrades quietly without showing an error alert when pipeline fetch fails", async () => {
    vi.mocked(listApplications).mockResolvedValue([makeApp()]);
    vi.mocked(getPipelineAnalytics).mockRejectedValue(new Error("boom"));

    renderAnalytics();

    expect(await screen.findByText("Outcome funnel")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("expands active hygiene gaps on demand", async () => {
    vi.mocked(listApplications).mockResolvedValue([
      makeApp({
        id: "gap-1",
        company: "Qonto",
        status: "",
        role: "",
        applicationDate: daysAgoIso(5),
      }),
    ]);

    renderAnalytics();

    const inspectBtn = await screen.findByRole("button", { name: /Inspect active \(1\)/i });
    fireEvent.click(inspectBtn);
    expect(screen.getByText("Qonto")).toBeTruthy();
    expect(screen.getByText("missing status")).toBeTruthy();
    expect(screen.getByText("missing role")).toBeTruthy();
  });
});
