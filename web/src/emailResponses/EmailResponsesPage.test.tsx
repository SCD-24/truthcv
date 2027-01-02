// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import {
  acceptGmailSuggestion,
  cleanupGmailSuggestions,
  dismissGmailSuggestions,
  getGmailStatus,
  getJevSettings,
  listGmailSuggestions,
  syncGmailResponses,
} from "../api/client";
import type { GmailSuggestion, GmailSuggestionCounts } from "../api/types";
import { EmailResponsesPage } from "./EmailResponsesPage";

vi.mock("../api/client", () => ({
  getJevSettings: vi.fn(),
  getGmailStatus: vi.fn(),
  listGmailSuggestions: vi.fn(),
  dismissGmailSuggestions: vi.fn(),
  cleanupGmailSuggestions: vi.fn(),
  acceptGmailSuggestion: vi.fn(),
  syncGmailResponses: vi.fn(),
}));

function makeItem(id: string, subject: string, over: Partial<GmailSuggestion> = {}): GmailSuggestion {
  return {
    id,
    application_id: "app1",
    application_label: "Acme — Engineer",
    sender: "Recruiter",
    sender_email: "r@acme.com",
    subject,
    date: "2024-01-02",
    snippet: "Thanks for applying to Acme.",
    classification: "rejection",
    suggested_status: "Rejected",
    match_confidence: "high",
    match_evidence: ["sender domain matched acme.com"],
    state: "pending",
    decision: "",
    current_status: "Applied",
    is_stale: false,
    is_noise: false,
    ...over,
  };
}

function makeCounts(over: Partial<GmailSuggestionCounts> = {}): GmailSuggestionCounts {
  return {
    pending: 1,
    actionable: 1,
    other: 0,
    stale: 0,
    noise: 0,
    applied: 0,
    ...over,
  };
}

function setup(on = true) {
  vi.mocked(getJevSettings).mockResolvedValue({
    keySet: true,
    useForScreening: false,
    useForEmailTracking: on,
    encryptionAvailable: true,
  });
  vi.mocked(getGmailStatus).mockResolvedValue({
    connected: true,
    email: "p@example.com",
    reauthRequired: false,
    trackingEnabled: on,
    refreshExpiresAt: null,
  });
}

async function renderRows(
  items = [makeItem("id", "Your application")],
  counts: GmailSuggestionCounts = makeCounts({
    pending: items.length,
    actionable: items.filter((i) => i.suggested_status).length,
    other: items.filter((i) => !i.suggested_status).length,
  }),
) {
  setup();
  vi.mocked(listGmailSuggestions).mockResolvedValue({
    items,
    total: items.length,
    counts,
    last_synced_at: 1798893342,
  });
  vi.mocked(dismissGmailSuggestions).mockResolvedValue({ dismissed: 1, pending: 0 });
  vi.mocked(acceptGmailSuggestion).mockResolvedValue({
    suggestion: items[0],
    pending: 0,
  });
  render(
    <MemoryRouter>
      <EmailResponsesPage />
    </MemoryRouter>,
  );
  await screen.findByText(items[0].subject);
}

beforeEach(() => {
  vi.mocked(listGmailSuggestions).mockResolvedValue({
    items: [],
    total: 0,
    counts: makeCounts({ pending: 0, actionable: 0 }),
    last_synced_at: null,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("EmailResponsesPage", () => {
  it("renders cards with snippet, evidence, current status, and company link", async () => {
    await renderRows([
      makeItem("id", "Your application", {
        current_status: "Rejected",
        is_stale: true,
      }),
    ]);
    expect(screen.getByRole("link", { name: "Acme — Engineer" }).getAttribute("href")).toBe(
      "/applications?q=Acme",
    );
    expect(screen.getByText("Thanks for applying to Acme.")).toBeTruthy();
    expect(screen.getByText("sender domain matched acme.com")).toBeTruthy();
    expect(screen.getByText("Rejection · high confidence")).toBeTruthy();
    expect(screen.getByText("Current: Rejected")).toBeTruthy();
    expect(screen.getByText("Already handled")).toBeTruthy();
  });

  it("accept applies, reloads and announces", async () => {
    await renderRows();
    vi.mocked(listGmailSuggestions).mockResolvedValue({
      items: [],
      total: 0,
      counts: makeCounts({ pending: 0, actionable: 0, applied: 1 }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Mark Rejected: Your application" }));
    await waitFor(() => expect(acceptGmailSuggestion).toHaveBeenCalledWith("id", undefined));
    await waitFor(() => expect(listGmailSuggestions).toHaveBeenCalledTimes(2));
    await screen.findByText("No email responses to review.");
    expect(screen.getByText("Marked Acme as Rejected")).toBeTruthy();
  });

  it("keeps the company when it contains a separator", async () => {
    await renderRows([makeItem("id", "Hi", { application_label: "Acme — Labs — Engineer" })]);
    fireEvent.click(screen.getByRole("button", { name: "Mark Rejected: Hi" }));
    await screen.findByText("Marked Acme — Labs as Rejected");
  });

  it("reloads after a failed accept", async () => {
    await renderRows();
    vi.mocked(acceptGmailSuggestion).mockRejectedValue(new Error("Already handled"));
    fireEvent.click(screen.getByRole("button", { name: "Mark Rejected: Your application" }));
    await screen.findByText("Already handled");
    await waitFor(() => expect(listGmailSuggestions).toHaveBeenCalledTimes(2));
  });

  it("shows only the error when the initial load fails", async () => {
    setup();
    vi.mocked(listGmailSuggestions).mockRejectedValue(new Error("Load boom"));
    render(
      <MemoryRouter>
        <EmailResponsesPage />
      </MemoryRouter>,
    );
    await screen.findByText("Load boom");
    expect(screen.queryByText("No email responses to review.")).toBeNull();
  });

  it("offers quick status override buttons on unclassified 'other' emails", async () => {
    await renderRows([
      makeItem("id", "Assessment invite", { classification: "other", suggested_status: "" }),
    ]);
    expect(screen.queryByRole("button", { name: /^Mark / })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set Waiting: Assessment invite" }));
    await waitFor(() => expect(acceptGmailSuggestion).toHaveBeenCalledWith("id", "Waiting"));
    await screen.findByText("Marked Acme as Waiting");
  });

  it("triggers force sync from Sync now button and reloads", async () => {
    await renderRows();
    vi.mocked(syncGmailResponses).mockResolvedValue({
      skipped: false,
      last_synced_at: 1798893999,
      processed: 4,
      suggestions: 1,
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(syncGmailResponses).toHaveBeenCalled());
    await screen.findByText("Synced Gmail: checked 4 new messages.");
    await waitFor(() => expect(listGmailSuggestions).toHaveBeenCalledTimes(2));
  });

  it("switches views and shows read-only badges in Auto-applied tab", async () => {
    await renderRows(
      [makeItem("id", "Pending item")],
      makeCounts({ pending: 2, actionable: 1, other: 1, applied: 3 }),
    );
    vi.mocked(listGmailSuggestions).mockResolvedValue({
      items: [
        makeItem("app-1", "Auto rejected mail", {
          state: "applied",
          decision: "confirmed",
          suggested_status: "Rejected",
        }),
      ],
      total: 1,
      counts: makeCounts({ pending: 2, actionable: 1, other: 1, applied: 3 }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Auto-applied (3)" }));
    await waitFor(() =>
      expect(listGmailSuggestions).toHaveBeenLastCalledWith(20, 0, {
        view: "applied",
        q: undefined,
      }),
    );
    await screen.findByText("Auto rejected mail");
    expect(screen.getByText("Applied: Rejected")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Dismiss/ })).toBeNull();
  });

  it("runs confirmed quick cleanup for noise and stale suggestions", async () => {
    await renderRows(
      [makeItem("id", "Pending item")],
      makeCounts({ pending: 5, actionable: 1, other: 4, noise: 3, stale: 2 }),
    );
    vi.mocked(cleanupGmailSuggestions).mockResolvedValue({
      dismissed: 3,
      pending: 2,
      counts: makeCounts({ pending: 2, actionable: 1, other: 1, noise: 0, stale: 2 }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear job-alert noise (3)" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Clear job-alert noise?")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear" }));

    await waitFor(() => expect(cleanupGmailSuggestions).toHaveBeenCalledWith("noise"));
    await screen.findByText("Cleared 3 email responses.");
  });

  it("per-row dismiss calls dismiss and reloads", async () => {
    await renderRows();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: Your application" }));
    await waitFor(() => expect(dismissGmailSuggestions).toHaveBeenCalledWith(["id"]));
    await waitFor(() => expect(listGmailSuggestions).toHaveBeenCalledTimes(2));
  });

  it("bulk dismiss requires confirmation and warns about status changes", async () => {
    await renderRows();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss all on this page" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Dismiss 1 email response?")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "1 of these would change an application's status. Dismissing them means you'll update those applications yourself.",
      ),
    ).toBeTruthy();
    expect(dismissGmailSuggestions).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(dismissGmailSuggestions).toHaveBeenCalledWith(["id"]));
  });

  it("bulk dialog shows plain text when no item has a suggested status", async () => {
    await renderRows([makeItem("id", "Note", { classification: "other", suggested_status: "" })]);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss all on this page" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("These email responses will no longer be shown.")).toBeTruthy();
  });

  it("steps back a page when the server reports no rows left", async () => {
    setup();
    vi.mocked(listGmailSuggestions).mockImplementation(async (_l, offset) =>
      offset === 0
        ? { items: [makeItem("a", "Page one")], total: 21, counts: makeCounts({ pending: 21, actionable: 21 }) }
        : { items: [makeItem("b", "Page two")], total: 21, counts: makeCounts({ pending: 21, actionable: 21 }) },
    );
    vi.mocked(dismissGmailSuggestions).mockResolvedValue({ dismissed: 1, pending: 20 });
    render(
      <MemoryRouter>
        <EmailResponsesPage />
      </MemoryRouter>,
    );
    await screen.findByText("Page one");
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    await screen.findByText("Page two");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: Page two" }));
    await screen.findByText("Page one");
    expect(listGmailSuggestions).toHaveBeenLastCalledWith(20, 0, {
      view: "actionable",
      q: undefined,
    });
  });

  it("tracking off shows the explanation and a Settings link", async () => {
    setup(false);
    const onOpen = vi.fn();
    render(
      <MemoryRouter>
        <EmailResponsesPage onOpenSettings={onOpen} />
      </MemoryRouter>,
    );
    await screen.findByText("Email response tracking is off");
    fireEvent.click(screen.getByText("Open Settings"));
    expect(onOpen).toHaveBeenCalled();
    expect(listGmailSuggestions).not.toHaveBeenCalled();
  });

  it("empty list shows the empty state", async () => {
    setup();
    render(
      <MemoryRouter>
        <EmailResponsesPage />
      </MemoryRouter>,
    );
    await screen.findByText("No email responses to review.");
  });
});
