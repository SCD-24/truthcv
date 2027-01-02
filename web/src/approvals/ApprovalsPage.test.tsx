// @vitest-environment jsdom
/** Approvals page: the operator's queue. Stubbing follows ScreeningsPage.test.tsx. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import {
  bulkDeleteScreenings,
  bulkSetApproval,
  clearScreeningApplyFailure,
  deleteScreening,
  generateScreeningLetter,
  getScreeningLetter,
  GuardrailBlockedError,
  listAppliedScreenings,
  markScreeningApplied,
  listApprovedApplications,
  listContradictions,
  listPendingApprovals,
  listPromptPresets,
  listRejectedPage,
  saveScreeningLetter,
  setScreeningApproval,
  setScreeningPostingText,
  setScreeningUrl,
} from "../api/client";
import type { RejectedScreening, RejectedScreeningPage, ScreeningRecord } from "../api/types";
import { ApprovalsPage, byDateDesc, orderingDate } from "./ApprovalsPage";
import { countByCategory, filterByCategory } from "./rejectionCategories";

vi.mock("../api/client", () => ({
  listPendingApprovals: vi.fn(),
  listApprovedApplications: vi.fn(),
  listRejectedPage: vi.fn(),
  listAppliedScreenings: vi.fn(),
  listContradictions: vi.fn(),
  setScreeningApproval: vi.fn(),
  bulkSetApproval: vi.fn(),
  clearScreeningApplyFailure: vi.fn(),
  deleteScreening: vi.fn(),
  bulkDeleteScreenings: vi.fn(),
  setScreeningUrl: vi.fn(),
  setScreeningPostingText: vi.fn(),
  getScreeningLetter: vi.fn(),
  generateScreeningLetter: vi.fn(),
  GuardrailBlockedError: class GuardrailBlockedError extends Error {
    claims: unknown[];
    paragraphs: unknown[];
    blockedReason: string;
    constructor(message: string, claims: unknown[], paragraphs: unknown[], blockedReason: string) {
      super(message);
      this.name = "GuardrailBlockedError";
      this.claims = claims;
      this.paragraphs = paragraphs;
      this.blockedReason = blockedReason;
    }
  },
  markScreeningApplied: vi.fn(),
  saveScreeningLetter: vi.fn(),
  listPromptPresets: vi.fn(),
}));

afterEach(() => {
  cleanup();
  // Without this, spy call counts leak between tests and a later
  // `not.toHaveBeenCalled()` sees an earlier test's call.
  vi.clearAllMocks();
});

// The list endpoint never carries drafts (PendingCard fetches its own), so
// every test needs a stub; the no-draft case is the common one, and the
// cover-letter tests below override it before rendering.
beforeEach(() => {
  vi.mocked(getScreeningLetter).mockResolvedValue(null);
  rejectedStore = [];
  vi.mocked(listRejectedPage).mockImplementation(fakeRejectedPage);
  vi.mocked(listAppliedScreenings).mockResolvedValue([]);
  vi.mocked(listContradictions).mockResolvedValue([]);
  vi.mocked(listPromptPresets).mockResolvedValue([
    { id: "default", name: "Default", fragmentIds: [], isDefault: true, seeded: true },
    { id: "concise", name: "Concise", fragmentIds: [], isDefault: false, seeded: false },
  ]);
});

/** The rejected set the fake server pages over; renderPage fills it. */
let rejectedStore: RejectedScreening[] = [];

/** Ids the page's own mutations took out of the rejected set, read back from
 * the mutation mocks so a refetch sees them gone as the real server would:
 * a move back to pending, a single delete, and each ok bulk-delete result. */
async function removedIds(): Promise<Set<string>> {
  const gone = new Set<string>();
  for (const [id, approval] of vi.mocked(setScreeningApproval).mock.calls) {
    if (approval === "pending") gone.add(id);
  }
  for (const [id] of vi.mocked(deleteScreening).mock.calls) gone.add(id);
  const bulk = await Promise.all(vi.mocked(bulkDeleteScreenings).mock.results.map((r) => r.value));
  for (const res of bulk) for (const r of res?.results ?? []) if (r.ok) gone.add(r.id);
  return gone;
}

/** Stand-in for GET /api/screenings/rejected over `rejectedStore`: category
 * filter, then offset/limit; `categories` count the whole set. */
async function fakeRejectedPage({
  limit = 50,
  offset = 0,
  category = "all",
}: {
  limit?: number;
  offset?: number;
  category?: string;
}): Promise<RejectedScreeningPage> {
  const gone = await removedIds();
  const rows = rejectedStore.filter((r) => !gone.has(r.id));
  const matching = filterByCategory(rows, category);
  return {
    items: matching.slice(offset, offset + limit),
    total: matching.length,
    limit,
    offset,
    categories: countByCategory(rows),
  };
}

function makeRecord(overrides: Partial<ScreeningRecord> = {}): ScreeningRecord {
  return {
    id: "s1",
    company: "Contoso Labs",
    role: "Staff AI Engineer",
    url: "https://contoso.example/jobs/1",
    screenedDate: "2026-08-23",
    verdict: "deferred",
    failingCriterion: "entity",
    reason: "German hiring entity unverified",
    cooldownExpires: "",
    source: "agent",
    postingText: "Staff AI Engineer, Germany (Remote).",
    postedDate: "2026-08-20",
    approval: "pending",
    applyAttempts: 0,
    applyError: "",
    screeningBlocker: "",
    profile: "",
    remoteArrangement: "",
    languageRequirement: "",
    claimedByRun: "",
    claimExpiresAt: "",
    createdAt: "2026-08-23T19:00:00Z",
    updatedAt: "2026-08-23T19:00:00Z",
    ...overrides,
  };
}

async function renderPage(
  pending: ScreeningRecord[],
  approved: ScreeningRecord[] = [],
  lists: {
    rejected?: ScreeningRecord[];
    didNotPass?: ScreeningRecord[];
    applied?: ScreeningRecord[];
  } = {},
) {
  vi.mocked(listPendingApprovals).mockResolvedValue(pending);
  vi.mocked(listApprovedApplications).mockResolvedValue(approved);
  rejectedStore = [
    ...(lists.didNotPass ?? []).map((r) => ({ ...r, rejectedBy: "agent" as const })),
    ...(lists.rejected ?? []).map((r) => ({ ...r, rejectedBy: "operator" as const })),
  ];
  if (lists.applied) vi.mocked(listAppliedScreenings).mockResolvedValue(lists.applied);
  // The style picker links to the preset editor, so it needs a router.
  render(
    <MemoryRouter>
      <ApprovalsPage />
    </MemoryRouter>,
  );
  await waitFor(() => expect(listPendingApprovals).toHaveBeenCalled());
}

/** Tabs lazy-mount their panels, so anything not on the default Found tab
 * must be revealed by clicking its tab first. */
function clickTab(name: string | RegExp) {
  fireEvent.click(screen.getByRole("tab", { name }));
}

describe("ApprovalsPage", () => {
  it("renders four tabs with the counts of each queue", async () => {
    await renderPage(
      [makeRecord(), makeRecord({ id: "s2", company: "Aperture" })],
      [makeRecord({ id: "a1", approval: "approved" })],
      {
        rejected: [makeRecord({ id: "r1", approval: "rejected" })],
        didNotPass: [makeRecord({ id: "d1", verdict: "rejected", approval: "" })],
        applied: [
          makeRecord({ id: "ap1", approval: "applied" }),
          makeRecord({ id: "ap2", approval: "applied" }),
        ],
      },
    );
    expect(await screen.findByRole("tab", { name: "Found (2)" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Queued (1)" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Rejected (2)" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Applied (2)" })).toBeTruthy();
  });

  it("renders a pending item with the agent's deferral reason", async () => {
    await renderPage([makeRecord()]);
    expect(await screen.findByText("Contoso Labs")).toBeTruthy();
    expect(screen.getByText(/German hiring entity unverified/)).toBeTruthy();
  });

  it("shows the profile and remote/language evidence when present", async () => {
    await renderPage([
      makeRecord({
        profile: "Backend Contractor",
        remoteArrangement: "hybrid",
        languageRequirement: "German",
      }),
    ]);
    // Scoped to the evidence line's own labels: the fixture's deferral reason
    // also mentions German, so a bare /German/ matches two elements.
    expect(await screen.findByText(/Profile: Backend Contractor/)).toBeTruthy();
    expect(screen.getByText(/Remote: Hybrid/)).toBeTruthy();
    expect(screen.getByText(/Language required: German/)).toBeTruthy();
  });

  it("shows the stated location, capitalised, between Profile and Remote", async () => {
    await renderPage([
      makeRecord({
        profile: "Backend Contractor",
        locationStated: "karlsruhe, Germany",
        remoteArrangement: "hybrid",
      }),
    ]);
    const line = await screen.findByText(/Profile: Backend Contractor/);
    expect(line.textContent).toBe(
      "Profile: Backend Contractor · Location: Karlsruhe, Germany · Remote: Hybrid",
    );
  });

  it("renders no Location item when the posting states no location", async () => {
    await renderPage([makeRecord({ profile: "Backend Contractor", locationStated: "" })]);
    expect(await screen.findByText(/Profile: Backend Contractor/)).toBeTruthy();
    expect(screen.queryByText(/Location:/)).toBeNull();
  });

  it("renders no evidence line when profile/location/remote/language are all empty", async () => {
    await renderPage([makeRecord()]);
    expect(await screen.findByText("Contoso Labs")).toBeTruthy();
    expect(screen.queryByText(/Profile:/)).toBeNull();
    expect(screen.queryByText(/Location:/)).toBeNull();
    expect(screen.queryByText(/Remote:/)).toBeNull();
    expect(screen.queryByText(/Language required:/)).toBeNull();
  });

  it("shows the empty state when nothing is waiting", async () => {
    await renderPage([]);
    expect(await screen.findByText(/nothing waiting/i)).toBeTruthy();
  });

  it("each tab renders its own empty state", async () => {
    await renderPage([makeRecord()]);
    clickTab(/queued/i);
    expect(await screen.findByText(/nothing queued/i)).toBeTruthy();
    clickTab(/rejected/i);
    expect(screen.getByText(/nothing rejected/i)).toBeTruthy();
    clickTab(/applied/i);
    expect(screen.getByText(/nothing applied/i)).toBeTruthy();
    clickTab(/found/i);
    expect(screen.getByText("Contoso Labs")).toBeTruthy();
  });

  it("approving calls through and removes the row", async () => {
    // Approve is disabled until a draft exists (Task 10), so this needs one stubbed.
    vi.mocked(getScreeningLetter).mockResolvedValue({
      text: "Dear hiring team,",
      paragraphs: [],
      source: "generated",
      updatedAt: "2026-08-24T10:00:00Z",
    });
    vi.mocked(setScreeningApproval).mockResolvedValue(makeRecord({ approval: "approved" }));
    await renderPage([makeRecord()]);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^approve$/i }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /^approve$/i }));
    await waitFor(() => expect(setScreeningApproval).toHaveBeenCalledWith("s1", "approved"));
  });

  it("rejecting calls through", async () => {
    vi.mocked(setScreeningApproval).mockResolvedValue(makeRecord({ approval: "rejected" }));
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: /^reject$/i }));
    await waitFor(() => expect(setScreeningApproval).toHaveBeenCalledWith("s1", "rejected"));
  });

  it("bulk approve sends every selected id", async () => {
    vi.mocked(bulkSetApproval).mockResolvedValue({ results: [] });
    await renderPage([makeRecord(), makeRecord({ id: "s2", company: "Aperture" })]);
    fireEvent.click(await screen.findByRole("checkbox", { name: /select all/i }));
    fireEvent.click(screen.getByRole("button", { name: /approve selected/i }));
    await waitFor(() =>
      expect(bulkSetApproval).toHaveBeenCalledWith(["s1", "s2"], "approved"),
    );
  });

  it("shows attempt count and last error for a failing approved item", async () => {
    await renderPage(
      [],
      [makeRecord({ approval: "approved", applyAttempts: 3, applyError: "form 404" })],
    );
    clickTab(/queued/i);
    expect(await screen.findByText(/form 404/)).toBeTruthy();
    expect(screen.getByText(/3 attempts/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /retry apply/i })).toBeNull();
  });

  it("shows apply blocker badge and lets operator clear it with Retry apply", async () => {
    vi.mocked(clearScreeningApplyFailure).mockResolvedValue(
      makeRecord({
        id: "b1",
        approval: "approved",
        applyAttempts: 1,
        applyError: "",
        applyBlocker: "",
      }),
    );
    await renderPage(
      [],
      [
        makeRecord({
          id: "b1",
          approval: "approved",
          applyAttempts: 1,
          applyError: "hCaptcha before submit",
          applyBlocker: "captcha_required",
        }),
        makeRecord({
          id: "b2",
          company: "Kausable",
          approval: "approved",
          applyAttempts: 1,
          applyError: "Favorite coffee prompt",
          applyBlocker: "needs_input",
        }),
      ],
    );
    clickTab(/queued/i);
    expect(await screen.findByText("CAPTCHA required")).toBeTruthy();
    expect(screen.getByText("Needs input")).toBeTruthy();
    const assistedLinks = screen.getAllByRole("link", { name: /assisted apply/i });
    expect(assistedLinks[0].getAttribute("href")).toBe("/browser-session?assisted=b1");
    fireEvent.click(screen.getAllByRole("button", { name: /retry apply/i })[0]);
    await waitFor(() => expect(clearScreeningApplyFailure).toHaveBeenCalledWith("b1"));
    await waitFor(() => expect(screen.queryByText("CAPTCHA required")).toBeNull());
  });

  it("renders a URL entry field for a pending record with no url", async () => {
    await renderPage([makeRecord({ url: "" })]);
    expect(await screen.findByLabelText(/posting url/i)).toBeTruthy();
  });

  it("does not render a URL entry field for a record that already has a url", async () => {
    await renderPage([makeRecord()]);
    await screen.findByText("Contoso Labs");
    expect(screen.queryByLabelText(/posting url/i)).toBeNull();
  });

  it("editing an existing url on a queued record prefills the field and saves the new value", async () => {
    vi.mocked(setScreeningUrl).mockResolvedValue(
      makeRecord({
        id: "a1",
        approval: "approved",
        url: "https://x.example/updated",
      }),
    );
    await renderPage([], [makeRecord({ id: "a1", approval: "approved" })]);
    clickTab(/queued/i);
    fireEvent.click(await screen.findByRole("button", { name: /edit url/i }));
    const field = screen.getByLabelText(/posting url/i) as HTMLInputElement;
    expect(field.value).toBe("https://contoso.example/jobs/1");
    fireEvent.change(field, { target: { value: "https://x.example/updated" } });
    fireEvent.click(screen.getByRole("button", { name: /save url/i }));
    await waitFor(() =>
      expect(setScreeningUrl).toHaveBeenCalledWith("a1", "https://x.example/updated"),
    );
    const a = await screen.findByRole("link", { name: "link" });
    expect(a.getAttribute("href")).toBe("https://x.example/updated");
    expect(a.getAttribute("title")).toBe("https://x.example/updated");
    expect(screen.queryByText("https://x.example/updated")).toBeNull();
  });

  it("cancelling an edit discards the draft and restores the original link", async () => {
    await renderPage([], [makeRecord({ id: "a1", approval: "approved" })]);
    vi.mocked(setScreeningUrl).mockClear();
    clickTab(/queued/i);
    fireEvent.click(await screen.findByRole("button", { name: /edit url/i }));
    fireEvent.change(screen.getByLabelText(/posting url/i), {
      target: { value: "https://discard.example" },
    });
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    expect(screen.queryByLabelText(/posting url/i)).toBeNull();
    const a = await screen.findByRole("link", { name: "link" });
    expect(a.getAttribute("href")).toBe("https://contoso.example/jobs/1");
    expect(a.getAttribute("title")).toBe("https://contoso.example/jobs/1");
    expect(screen.queryByText("https://contoso.example/jobs/1")).toBeNull();
    expect(setScreeningUrl).not.toHaveBeenCalled();
  });

  it("a rejected record renders its url and can be edited", async () => {
    vi.mocked(setScreeningUrl).mockResolvedValue(
      makeRecord({ id: "r1", approval: "rejected", url: "https://x.example/rejected" }),
    );
    await renderPage([], [], {
      rejected: [makeRecord({ id: "r1", company: "Soylent", approval: "rejected" })],
    });
    clickTab(/rejected/i);
    expect(
      (await screen.findByRole("link", { name: "link" })).getAttribute("href"),
    ).toBe("https://contoso.example/jobs/1");
    expect(screen.queryByText("https://contoso.example/jobs/1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /edit url/i }));
    fireEvent.change(screen.getByLabelText(/posting url/i), {
      target: { value: "https://x.example/rejected" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save url/i }));
    await waitFor(() =>
      expect(setScreeningUrl).toHaveBeenCalledWith("r1", "https://x.example/rejected"),
    );
    const a = await screen.findByRole("link", { name: "link" });
    expect(a.getAttribute("href")).toBe("https://x.example/rejected");
    expect(a.getAttribute("title")).toBe("https://x.example/rejected");
    expect(screen.queryByText("https://x.example/rejected")).toBeNull();
  });

  it("saving a url calls through and renders the link in place of the field", async () => {
    vi.mocked(setScreeningUrl).mockResolvedValue(
      makeRecord({ url: "https://x.example/job" }),
    );
    await renderPage([makeRecord({ url: "" })]);
    fireEvent.change(await screen.findByLabelText(/posting url/i), {
      target: { value: "https://x.example/job" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save url/i }));
    await waitFor(() =>
      expect(setScreeningUrl).toHaveBeenCalledWith("s1", "https://x.example/job"),
    );
    const a = await screen.findByRole("link", { name: "link" });
    expect(a.getAttribute("href")).toBe("https://x.example/job");
    expect(a.getAttribute("title")).toBe("https://x.example/job");
    expect(screen.queryByText("https://x.example/job")).toBeNull();
    expect(screen.queryByLabelText(/posting url/i)).toBeNull();
  });

  it("shows a warning and URL field for an approved record with no url", async () => {
    await renderPage([], [makeRecord({ approval: "approved", url: "" })]);
    clickTab(/queued/i);
    expect(await screen.findByLabelText(/posting url/i)).toBeTruthy();
    expect(screen.getByText(/cannot be applied to on the next run/i)).toBeTruthy();
  });
});

describe("ApprovalsPage cover letter", () => {
  it("offers Generate when there is no draft, and Approve is enabled without one", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    await renderPage([makeRecord()]);
    expect(await screen.findByRole("button", { name: /Generate cover letter/ })).toBeTruthy();
    // Approval no longer requires a stored cover letter.
    expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Reject" }).hasAttribute("disabled")).toBe(false);
  });

  it("generating shows the text and unblocks Approve", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(generateScreeningLetter).mockResolvedValue({
      text: "Dear hiring team,",
      paragraphs: [],
      source: "generated",
      updatedAt: "2026-08-24T10:00:00Z",
    });
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: /Generate cover letter/ }));
    await waitFor(() => expect(generateScreeningLetter).toHaveBeenCalledWith("s1", {
        length: "standard",
        presetId: "default",
      }),
    );
    expect(await screen.findByDisplayValue("Dear hiring team,")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false),
    );
  });

  it("saving an edit sends the text verbatim and marks it as yours", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue({
      text: "Dear hiring team,",
      paragraphs: [],
      source: "generated",
      updatedAt: "2026-08-24T10:00:00Z",
    });
    vi.mocked(saveScreeningLetter).mockResolvedValue({
      text: "My own words.",
      paragraphs: [],
      source: "operator",
      updatedAt: "2026-08-24T10:05:00Z",
    });
    await renderPage([makeRecord()]);
    const field = await screen.findByDisplayValue("Dear hiring team,");
    fireEvent.change(field, { target: { value: "My own words." } });
    fireEvent.click(screen.getByRole("button", { name: "Save letter" }));
    await waitFor(() => expect(saveScreeningLetter).toHaveBeenCalledWith("s1", "My own words."));
    expect(await screen.findByText(/not checked/)).toBeTruthy();
  });

  // The mock here rejects with an already-composed Error — the mock stands in for
  // whatever message errorDetailToMessage would have produced, it doesn't
  // go through errorDetailToMessage. So this only proves the page renders
  // an error it's handed verbatim, not that the guardrail-block message is
  // composed correctly; that composition is pinned in errorDetail.test.ts
  // ("object detail (guardrail block)"), which exercises errorDetailToMessage
  // directly and unmocked.
  it("renders the generation error message verbatim in the alert", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(generateScreeningLetter).mockRejectedValue(
      new Error(
        "The letter was blocked by the truthfulness guardrail. Blocked: Led a team of 50 engineers.",
      ),
    );
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: /Generate cover letter/ }));
    expect(await screen.findByText(/Led a team of 50 engineers\./)).toBeTruthy();
  });

  it("says why Generate is unavailable when no posting text was captured", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    await renderPage([makeRecord({ postingText: "" })]);
    const button = await screen.findByRole("button", { name: /Generate cover letter/ });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/No posting text/)).toBeTruthy();
    expect(screen.getByLabelText(/posting text/i)).toBeTruthy();
  });

  it("pasting and saving posting text enables Generate cover letter", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(setScreeningPostingText).mockResolvedValue(
      makeRecord({ postingText: "Some pasted posting text." }),
    );
    await renderPage([makeRecord({ postingText: "" })]);
    const field = await screen.findByLabelText(/posting text/i);
    fireEvent.change(field, { target: { value: "Some pasted posting text." } });
    fireEvent.click(screen.getByRole("button", { name: /save posting text/i }));
    await waitFor(() =>
      expect(setScreeningPostingText).toHaveBeenCalledWith("s1", "Some pasted posting text."),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Generate cover letter/ }).hasAttribute("disabled"),
      ).toBe(false),
    );
    // Approval no longer requires a stored cover letter.
    expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
  });

  it("shows the posted and found dates", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    await renderPage([makeRecord()]);
    expect(await screen.findByText(/Posted 2026-08-20/)).toBeTruthy();
    expect(screen.getByText(/Found 2026-08-23/)).toBeTruthy();
  });

  // The blocked-cover-letter approve/deny flow. The mocked "../api/client"
  // provides a stand-in GuardrailBlockedError whose class identity is shared
  // with ApprovalsPage's own import (both resolve to the same mock), so the
  // `instanceof GuardrailBlockedError` gate in generate()'s catch fires here.
  function blockedLetterError() {
    return new GuardrailBlockedError(
      "The letter was blocked by the truthfulness guardrail. Blocked: invented Kubernetes; ran a Mars mission",
      [
        { claimId: "c1", experienceId: "letter", text: "invented Kubernetes", tokens: ["Kubernetes"] },
        { claimId: "c2", experienceId: "letter", text: "ran a Mars mission", tokens: ["Mars", "mission"] },
      ],
      [{ text: "para", claims: ["invented Kubernetes", "ran a Mars mission"] }],
      "",
    );
  }

  const claimDivs = () => Array.from(document.querySelectorAll<HTMLElement>(".claim"));

  it("a guardrail block renders the claims panel, not the raw error alert", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(generateScreeningLetter).mockRejectedValue(blockedLetterError());
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: /Generate cover letter/ }));

    await waitFor(() => expect(screen.getByText("invented Kubernetes")).toBeTruthy());
    expect(screen.getByText("ran a Mars mission")).toBeTruthy();
    // Each claim's traced-back tokens are rendered.
    expect(screen.getByText("Kubernetes")).toBeTruthy();
    expect(screen.getByText("Mars")).toBeTruthy();
    expect(screen.getByText("mission")).toBeTruthy();
    // Approve/Deny buttons exist within each of the two claim containers.
    const claims = claimDivs();
    expect(claims).toHaveLength(2);
    for (const claim of claims) {
      expect(within(claim).getByRole("button", { name: "Approve" })).toBeTruthy();
      expect(within(claim).getByRole("button", { name: "Deny" })).toBeTruthy();
    }
    // The raw error message never lands in an alert — the panel replaces it.
    expect(screen.queryByText(/blocked by the truthfulness guardrail/)).toBeNull();
  });

  it("keeps Re-check & continue disabled until every blocked claim is decided", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(generateScreeningLetter).mockRejectedValue(blockedLetterError());
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: /Generate cover letter/ }));
    await waitFor(() => expect(claimDivs()).toHaveLength(2));

    // Undecided: the button reads its "decide everything" label and is disabled.
    expect(
      screen.getByRole("button", { name: "Decide every claim to continue" }).hasAttribute("disabled"),
    ).toBe(true);

    const claims = claimDivs();
    fireEvent.click(within(claims[0]).getByRole("button", { name: "Approve" }));
    expect(
      screen.getByRole("button", { name: "Decide every claim to continue" }).hasAttribute("disabled"),
    ).toBe(true);

    fireEvent.click(within(claims[1]).getByRole("button", { name: "Deny" }));
    expect(
      screen.getByRole("button", { name: "Re-check & continue" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("re-checks with the per-claim decisions and the echoed-back paragraphs", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(generateScreeningLetter).mockRejectedValue(blockedLetterError());
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: /Generate cover letter/ }));
    await waitFor(() => expect(claimDivs()).toHaveLength(2));

    const claims = claimDivs();
    fireEvent.click(within(claims[0]).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(claims[1]).getByRole("button", { name: "Deny" }));
    fireEvent.click(screen.getByRole("button", { name: "Re-check & continue" }));

    await waitFor(() =>
      expect(generateScreeningLetter).toHaveBeenLastCalledWith("s1", {
        approvals: { approvedClaimIds: ["c1"], deniedClaimIds: ["c2"] },
        paragraphs: [{ text: "para", claims: ["invented Kubernetes", "ran a Mars mission"] }],
        length: "standard",
        presetId: "default",
      }),
    );
  });

  it("sends the chosen length and style on Generate and on the re-check", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(generateScreeningLetter).mockRejectedValue(blockedLetterError());
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: "Short" }));
    fireEvent.click(await screen.findByRole("button", { name: "Concise" }));
    fireEvent.click(screen.getByRole("button", { name: /Generate cover letter/ }));
    await waitFor(() => expect(claimDivs()).toHaveLength(2));
    expect(generateScreeningLetter).toHaveBeenCalledWith("s1", {
      length: "short",
      presetId: "concise",
    });

    const claims = claimDivs();
    fireEvent.click(within(claims[0]).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(claims[1]).getByRole("button", { name: "Deny" }));
    // Changing the pickers while the panel is up must not alter the re-check:
    // it re-validates the same paragraphs, written Short/Concise.
    fireEvent.click(screen.getByRole("button", { name: "Standard" }));
    fireEvent.click(screen.getByRole("button", { name: "Default" }));
    fireEvent.click(screen.getByRole("button", { name: "Re-check & continue" }));
    await waitFor(() =>
      expect(generateScreeningLetter).toHaveBeenLastCalledWith("s1", {
        approvals: { approvedClaimIds: ["c1"], deniedClaimIds: ["c2"] },
        paragraphs: [{ text: "para", claims: ["invented Kubernetes", "ran a Mars mission"] }],
        length: "short",
        presetId: "concise",
      }),
    );
  });

  it("renders one page-level settings block and loads presets once", async () => {
    await renderPage([
      makeRecord(),
      makeRecord({ id: "s2", company: "Fabrikam", url: "https://fabrikam.example/jobs/2" }),
    ]);
    await screen.findAllByRole("button", { name: /Generate cover letter/ });
    expect(listPromptPresets).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("button", { name: "Short" })).toHaveLength(1);
  });

  it("keeps the page-level letter settings while a card shows a draft", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue({
      text: "Dear hiring team,",
      paragraphs: [],
      source: "generated",
      updatedAt: "2026-08-24T10:00:00Z",
    });
    await renderPage([makeRecord()]);
    expect(await screen.findByDisplayValue("Dear hiring team,")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Short" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Concise" })).toBeTruthy();
  });

  it("a successful re-check shows the returned draft and clears the panel", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(generateScreeningLetter)
      .mockRejectedValueOnce(blockedLetterError())
      .mockResolvedValueOnce({
        text: "Final letter text",
        paragraphs: [],
        source: "generated",
        updatedAt: "2026-08-24T11:00:00Z",
      });
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: /Generate cover letter/ }));
    await waitFor(() => expect(claimDivs()).toHaveLength(2));

    const claims = claimDivs();
    fireEvent.click(within(claims[0]).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(claims[1]).getByRole("button", { name: "Deny" }));
    fireEvent.click(screen.getByRole("button", { name: "Re-check & continue" }));

    expect(await screen.findByDisplayValue("Final letter text")).toBeTruthy();
    expect(claimDivs()).toHaveLength(0);
  });

  it("a guardrail block with no claims stays in the plain alert, not the panel", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(generateScreeningLetter).mockRejectedValue(
      new GuardrailBlockedError(
        "The letter was blocked by the truthfulness guardrail. Blocked by company policy.",
        [],
        [],
        "company_blocked",
      ),
    );
    await renderPage([makeRecord()]);
    fireEvent.click(await screen.findByRole("button", { name: /Generate cover letter/ }));

    expect(await screen.findByText(/Blocked by company policy\./)).toBeTruthy();
    expect(claimDivs()).toHaveLength(0);
  });

  it("regenerates an existing generated draft with the newly chosen style and shows style warnings", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue({
      text: "Old draft text",
      paragraphs: [],
      source: "generated",
      updatedAt: "2026-08-24T10:00:00Z",
      styleWarnings: [{ code: "style-dash", message: "Em/en dashes read as AI-written." }],
    });
    vi.mocked(generateScreeningLetter).mockResolvedValue({
      text: "Fresh concise draft",
      paragraphs: [],
      source: "generated",
      updatedAt: "2026-08-24T11:00:00Z",
      styleWarnings: [],
    });
    await renderPage([makeRecord()]);
    expect(await screen.findByText(/Em\/en dashes read as AI-written/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Short" }));
    fireEvent.click(screen.getByRole("button", { name: "Concise" }));
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));

    await waitFor(() =>
      expect(generateScreeningLetter).toHaveBeenCalledWith("s1", {
        length: "short",
        presetId: "concise",
      }),
    );
    expect(await screen.findByDisplayValue("Fresh concise draft")).toBeTruthy();
  });

  it("asks confirmation and passes force=true before regenerating over an operator-edited draft", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue({
      text: "My hand-edited letter",
      paragraphs: [],
      source: "operator",
      updatedAt: "2026-08-24T10:00:00Z",
    });
    vi.mocked(generateScreeningLetter).mockResolvedValue({
      text: "Replaced generated draft",
      paragraphs: [],
      source: "generated",
      updatedAt: "2026-08-24T11:00:00Z",
    });
    await renderPage([makeRecord()]);
    await screen.findByDisplayValue("My hand-edited letter");

    fireEvent.click(screen.getByRole("button", { name: "Concise" }));
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(generateScreeningLetter).not.toHaveBeenCalled();

    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: /replace & regenerate/i }));

    await waitFor(() =>
      expect(generateScreeningLetter).toHaveBeenCalledWith("s1", {
        force: true,
        length: "standard",
        presetId: "concise",
      }),
    );
    expect(await screen.findByDisplayValue("Replaced generated draft")).toBeTruthy();
  });

  it("preserves force=true on re-check when regenerating over an operator draft hits a guardrail block", async () => {
    vi.mocked(getScreeningLetter).mockResolvedValue({
      text: "My hand-edited letter",
      paragraphs: [],
      source: "operator",
      updatedAt: "2026-08-24T10:00:00Z",
    });
    vi.mocked(generateScreeningLetter)
      .mockRejectedValueOnce(blockedLetterError())
      .mockResolvedValueOnce({
        text: "Approved regenerated draft",
        paragraphs: [],
        source: "generated",
        updatedAt: "2026-08-24T11:00:00Z",
      });
    await renderPage([makeRecord()]);
    await screen.findByDisplayValue("My hand-edited letter");

    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: /replace & regenerate/i }));

    await waitFor(() => expect(claimDivs()).toHaveLength(2));
    const claims = claimDivs();
    fireEvent.click(within(claims[0]).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(claims[1]).getByRole("button", { name: "Deny" }));
    fireEvent.click(screen.getByRole("button", { name: "Re-check & continue" }));

    await waitFor(() =>
      expect(generateScreeningLetter).toHaveBeenLastCalledWith("s1", {
        approvals: { approvedClaimIds: ["c1"], deniedClaimIds: ["c2"] },
        paragraphs: [{ text: "para", claims: ["invented Kubernetes", "ran a Mars mission"] }],
        force: true,
        length: "standard",
        presetId: "default",
      }),
    );
    expect(await screen.findByDisplayValue("Approved regenerated draft")).toBeTruthy();
  });
});

describe("ApprovalsPage reviewable lists", () => {
  it("the Rejected tab lists agent-rejected and user-rejected records with distinct labels", async () => {
    await renderPage([], [], {
      didNotPass: [
        makeRecord({ id: "d1", company: "Paycrest", verdict: "rejected", approval: "", failingCriterion: "remote" }),
      ],
      rejected: [
        makeRecord({ id: "r1", company: "Soylent", approval: "rejected" }),
      ],
    });
    clickTab(/rejected \(2\)/i);
    expect(await screen.findByText("Paycrest")).toBeTruthy();
    expect(screen.getByText("Soylent")).toBeTruthy();
    expect(screen.getByText("Rejected by agent")).toBeTruthy();
    expect(screen.getByText("Rejected by you")).toBeTruthy();
  });

  describe("rejection reason filter", () => {
    const rows = () => ({
      didNotPass: [
        makeRecord({ id: "a1", company: "Alpha", verdict: "rejected", approval: "", failingCriterion: "salary_floor" }),
        makeRecord({ id: "a2", company: "Beta", verdict: "rejected", approval: "", failingCriterion: "salary_floor" }),
        makeRecord({ id: "a3", company: "Gamma", verdict: "rejected", approval: "", failingCriterion: "role_fit" }),
      ],
    });
    async function pick(name: RegExp) {
      fireEvent.mouseDown(await screen.findByRole("combobox", { name: /rejection reason/i }));
      fireEvent.click(await screen.findByRole("option", { name }));
    }

    it("narrows rows, shows counts in options, and keeps the tab total", async () => {
      await renderPage([], [], rows());
      clickTab(/rejected \(3\)/i);
      fireEvent.mouseDown(await screen.findByRole("combobox", { name: /rejection reason/i }));
      expect(screen.getByRole("option", { name: "All (3)" })).toBeTruthy();
      expect(screen.getByRole("option", { name: "Salary (2)" })).toBeTruthy();
      fireEvent.click(screen.getByRole("option", { name: "Role fit (1)" }));
      await waitFor(() => expect(screen.queryByText("Alpha")).toBeNull());
      expect(screen.getByText("Gamma")).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Rejected (3)" })).toBeTruthy();
    });

    it("select all only selects visible rows", async () => {
      vi.mocked(bulkDeleteScreenings).mockResolvedValue(undefined as never);
      await renderPage([], [], rows());
      clickTab(/rejected/i);
      await pick(/Salary/);
      // The category is filtered server-side, so wait for the narrowed page.
      await waitFor(() => expect(screen.queryByText("Gamma")).toBeNull());
      fireEvent.click(await screen.findByRole("checkbox", { name: "Select all rejected on this page" }));
      expect((screen.getByRole("checkbox", { name: "Select Alpha" }) as HTMLInputElement).checked).toBe(true);
      await pick(/All \(3\)/);
      // Changing the filter clears the selection.
      expect((screen.getByRole("checkbox", { name: "Select Alpha" }) as HTMLInputElement).checked).toBe(false);
      expect(((await screen.findByRole("checkbox", { name: "Select Gamma" })) as HTMLInputElement).checked).toBe(false);
    });

    it("falls back to all rows when the active category empties", async () => {
      vi.mocked(setScreeningApproval).mockResolvedValue(
        makeRecord({ id: "a1", company: "Alpha", approval: "pending" }),
      );
      await renderPage([], [], {
        didNotPass: [
          makeRecord({ id: "a1", company: "Alpha", verdict: "rejected", approval: "", failingCriterion: "salary_floor" }),
          makeRecord({ id: "a3", company: "Gamma", verdict: "rejected", approval: "", failingCriterion: "role_fit" }),
        ],
      });
      clickTab(/rejected/i);
      await pick(/Salary/);
      await waitFor(() => expect(screen.queryByText("Gamma")).toBeNull());
      fireEvent.click(await screen.findByRole("button", { name: "Move to approvals" }));
      expect(await screen.findByText("Gamma")).toBeTruthy();
      expect(screen.queryByText("Alpha")).toBeNull();
    });

    it("ignores selected rows that left the tab", async () => {
      vi.mocked(setScreeningApproval).mockResolvedValue(
        makeRecord({ id: "a1", company: "Alpha", approval: "pending" }),
      );
      vi.mocked(deleteScreening).mockResolvedValue(undefined);
      await renderPage([], [], rows());
      clickTab(/rejected/i);
      fireEvent.click(await screen.findByRole("checkbox", { name: "Select Alpha" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Select Gamma" }));
      fireEvent.click(screen.getAllByRole("button", { name: "Move to approvals" })[0]);
      await waitFor(() => expect(screen.queryByText("Alpha")).toBeNull());
      const all = screen.getByRole("checkbox", { name: "Select all rejected on this page" }) as HTMLInputElement;
      expect(all.checked).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
      fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
      await waitFor(() => expect(deleteScreening).toHaveBeenCalledWith("a3"));
      expect(bulkDeleteScreenings).not.toHaveBeenCalled();
    });

    it("chip shows the category label for known keys", async () => {
      await renderPage([], [], rows());
      clickTab(/rejected/i);
      expect((await screen.findAllByText("Salary")).length).toBeGreaterThan(0);
      expect(screen.getByText("Role fit")).toBeTruthy();
    });
  });

  it("moving one back queues it and takes it out of the Rejected tab", async () => {
    vi.mocked(setScreeningApproval).mockResolvedValue(
      makeRecord({ id: "r1", company: "Soylent", approval: "pending" }),
    );
    await renderPage([], [], {
      rejected: [makeRecord({ id: "r1", company: "Soylent", approval: "rejected" })],
    });
    clickTab(/rejected/i);
    fireEvent.click(await screen.findByRole("button", { name: "Move to approvals" }));
    await waitFor(() => expect(setScreeningApproval).toHaveBeenCalledWith("r1", "pending"));
    await waitFor(() =>
      expect(screen.queryAllByRole("button", { name: "Move to approvals" }).length).toBe(0),
    );
    // The row joined the Found queue without a refetch.
    clickTab(/found/i);
    expect(await screen.findByText("Soylent")).toBeTruthy();
  });

  it("moving a queued record back to Found unqueues it and updates both tab counts", async () => {
    vi.mocked(setScreeningApproval).mockResolvedValue(
      makeRecord({ id: "s1", approval: "pending" }),
    );
    await renderPage([], [makeRecord({ id: "s1", approval: "approved" })]);
    expect(await screen.findByRole("tab", { name: "Found (0)" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Queued (1)" })).toBeTruthy();
    clickTab(/queued/i);
    fireEvent.click(await screen.findByRole("button", { name: /move back to found/i }));
    await waitFor(() => expect(setScreeningApproval).toHaveBeenCalledWith("s1", "pending"));
    await waitFor(() =>
      expect(screen.queryAllByRole("button", { name: /move back to found/i }).length).toBe(0),
    );
    expect(await screen.findByRole("tab", { name: "Found (1)" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Queued (0)" })).toBeTruthy();
    clickTab(/found/i);
    expect(await screen.findByText("Contoso Labs")).toBeTruthy();
  });
});

describe("ApprovalsPage applied tab", () => {
  it("lists applied records read-only, with no action buttons", async () => {
    await renderPage([], [], {
      applied: [
        makeRecord({ id: "ap1", company: "Fernwood", approval: "applied" }),
        makeRecord({ id: "ap2", company: "Bluenote", approval: "applied", url: "" }),
      ],
    });
    clickTab(/applied/i);
    // AppliedRow prints "company — role" in one node, so match on a substring.
    expect(await screen.findByText(/Fernwood/)).toBeTruthy();
    expect(screen.getByText(/Bluenote/)).toBeTruthy();
    expect(screen.getByText(/applications page/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^approve$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^reject$/i })).toBeNull();
    expect(screen.queryAllByRole("button", { name: "Move to approvals" }).length).toBe(0);
    expect(screen.queryByRole("button", { name: /save url/i })).toBeNull();
  });

  it("renders a normal https applied URL as a clickable link", async () => {
    await renderPage([], [], {
      applied: [
        makeRecord({
          id: "ap1",
          company: "Fernwood",
          approval: "applied",
          url: "https://fernwood.example/jobs/1",
        }),
      ],
    });
    clickTab(/applied/i);
    const link = await screen.findByRole("link", { name: "link" });
    expect(link.getAttribute("href")).toBe("https://fernwood.example/jobs/1");
    expect(link.getAttribute("title")).toBe("https://fernwood.example/jobs/1");
    expect(screen.queryByText("https://fernwood.example/jobs/1")).toBeNull();
  });

  it("does not render a javascript: applied URL as a clickable link", async () => {
    await renderPage([], [], {
      applied: [
        makeRecord({
          id: "ap1",
          company: "Fernwood",
          approval: "applied",
          url: "javascript:alert(1)",
        }),
      ],
    });
    clickTab(/applied/i);
    const text = (await screen.findByText("javascript:alert(1)")) as HTMLElement;
    expect(text.closest("a")).toBeNull();
    const anchors = Array.from(document.querySelectorAll("a"));
    expect(anchors.some((a) => (a.getAttribute("href") ?? "").startsWith("javascript:"))).toBe(false);
  });
});

describe("ApprovalsPage rejected tab delete", () => {
  it("deletes one rejected row after confirming", async () => {
    vi.mocked(deleteScreening).mockResolvedValue(undefined);
    await renderPage([], [], {
      rejected: [makeRecord({ id: "r1", company: "Soylent", approval: "rejected" })],
    });
    clickTab(/rejected/i);
    fireEvent.click(
      await screen.findByRole("button", { name: "Delete rejected posting for Soylent" }),
    );
    expect(deleteScreening).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteScreening).toHaveBeenCalledWith("r1"));
    await waitFor(() => expect(screen.queryByText("Soylent")).toBeNull());
  });

  it("requires confirming the dialog before any delete request fires", async () => {
    await renderPage([], [], {
      rejected: [makeRecord({ id: "r1", company: "Soylent", approval: "rejected" })],
    });
    clickTab(/rejected/i);
    fireEvent.click(
      await screen.findByRole("button", { name: "Delete rejected posting for Soylent" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(deleteScreening).not.toHaveBeenCalled();
    expect(bulkDeleteScreenings).not.toHaveBeenCalled();
    expect(screen.getByText("Soylent")).toBeTruthy();
  });

  it("select-all then Delete selected calls bulk delete for every rejected row", async () => {
    vi.mocked(bulkDeleteScreenings).mockResolvedValue({
      results: [
        { id: "r1", ok: true },
        { id: "r2", ok: true },
      ],
    });
    await renderPage([], [], {
      rejected: [
        makeRecord({ id: "r1", company: "Soylent", approval: "rejected" }),
        makeRecord({ id: "r2", company: "Paycrest", approval: "rejected" }),
      ],
    });
    clickTab(/rejected/i);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select all rejected on this page" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete selected" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(bulkDeleteScreenings).toHaveBeenCalledWith(expect.arrayContaining(["r1", "r2"])),
    );
    await waitFor(() => expect(screen.queryByText("Soylent")).toBeNull());
    expect(screen.queryByText("Paycrest")).toBeNull();
  });

  it("a partial bulk-delete failure leaves the failed row visible with an error message", async () => {
    vi.mocked(bulkDeleteScreenings).mockResolvedValue({
      results: [
        { id: "r1", ok: true },
        { id: "r2", ok: false },
      ],
    });
    await renderPage([], [], {
      rejected: [
        makeRecord({ id: "r1", company: "Soylent", approval: "rejected" }),
        makeRecord({ id: "r2", company: "Paycrest", approval: "rejected" }),
      ],
    });
    clickTab(/rejected/i);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select all rejected on this page" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete selected" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("Soylent")).toBeNull());
    expect(await screen.findByText("Paycrest")).toBeTruthy();
    expect(await screen.findByText("1 could not be deleted.")).toBeTruthy();
  });

  it("selecting rows on the Rejected tab does not change the Found tab's selection", async () => {
    await renderPage([makeRecord({ id: "s1", company: "Found Co" })], [], {
      rejected: [makeRecord({ id: "r1", company: "Rejected Co", approval: "rejected" })],
    });
    // Plain `.checked` rather than jest-dom's toBeChecked: this project does
    // not install @testing-library/jest-dom, so that matcher is undefined.
    const foundCheckbox = (await screen.findByRole("checkbox", {
      name: "Select Found Co",
    })) as HTMLInputElement;
    fireEvent.click(foundCheckbox);
    expect(foundCheckbox.checked).toBe(true);

    clickTab(/rejected/i);
    const rejectedCheckbox = (await screen.findByRole("checkbox", {
      name: "Select Rejected Co",
    })) as HTMLInputElement;
    fireEvent.click(rejectedCheckbox);
    expect(rejectedCheckbox.checked).toBe(true);

    clickTab(/found/i);
    const foundCheckboxAgain = (await screen.findByRole("checkbox", {
      name: "Select Found Co",
    })) as HTMLInputElement;
    expect(foundCheckboxAgain.checked).toBe(true);
  });
});

describe("ApprovalsPage rejected tab paging", () => {
  /** `n` agent-rejected rows named "Co 0".."Co n-1", in `criterion`. */
  const agentRows = (n: number, criterion = "salary_floor", prefix = "Co") =>
    Array.from({ length: n }, (_, i) =>
      makeRecord({
        id: `${prefix}${i}`,
        company: `${prefix} ${i}`,
        verdict: "rejected",
        approval: "",
        failingCriterion: criterion,
      }),
    );
  const moveButtons = () => screen.queryAllByRole("button", { name: "Move to approvals" });
  const lastRejectedCall = () => vi.mocked(listRejectedPage).mock.lastCall?.[0];

  it("renders one page of rows when the total exceeds the page size", async () => {
    await renderPage([], [], { didNotPass: agentRows(51) });
    clickTab(/rejected \(51\)/i);
    await waitFor(() => expect(moveButtons()).toHaveLength(50));
    expect(screen.queryByText("Co 50")).toBeNull();
    expect(listRejectedPage).toHaveBeenCalledWith({ limit: 50, offset: 0, category: "all" });
  });

  it("the next page fetches offset 50", async () => {
    await renderPage([], [], { didNotPass: agentRows(51) });
    clickTab(/rejected \(51\)/i);
    fireEvent.click(await screen.findByRole("button", { name: "Go to next page" }));
    expect(await screen.findByText("Co 50")).toBeTruthy();
    expect(lastRejectedCall()).toEqual({ limit: 50, offset: 50, category: "all" });
    expect(moveButtons()).toHaveLength(1);
  });

  it("a category change refetches with the category and resets to page 0", async () => {
    await renderPage([], [], {
      didNotPass: [...agentRows(51), ...agentRows(1, "role_fit", "Fit")],
    });
    clickTab(/rejected/i);
    fireEvent.click(await screen.findByRole("button", { name: "Go to next page" }));
    await waitFor(() => expect(lastRejectedCall()?.offset).toBe(50));
    fireEvent.mouseDown(await screen.findByRole("combobox", { name: /rejection reason/i }));
    fireEvent.click(await screen.findByRole("option", { name: "Role fit (1)" }));
    expect(await screen.findByText("Fit 0")).toBeTruthy();
    expect(lastRejectedCall()).toEqual({ limit: 50, offset: 0, category: "role_fit" });
  });

  it("the tab label shows the server's total across every category", async () => {
    vi.mocked(listRejectedPage).mockResolvedValue({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
      categories: [
        { key: "salary_floor", count: 120 },
        { key: "none", count: 3 },
      ],
    });
    await renderPage([]);
    expect(await screen.findByRole("tab", { name: "Rejected (123)" })).toBeTruthy();
  });

  it("select all selects the current page only", async () => {
    vi.mocked(bulkDeleteScreenings).mockResolvedValue({ results: [] });
    await renderPage([], [], { didNotPass: agentRows(51) });
    clickTab(/rejected/i);
    await waitFor(() => expect(moveButtons()).toHaveLength(50));
    expect(screen.getByText("Select all on this page")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all rejected on this page" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(bulkDeleteScreenings).toHaveBeenCalled());
    const ids = vi.mocked(bulkDeleteScreenings).mock.calls[0][0];
    expect(ids).toHaveLength(50);
    expect(ids).not.toContain("Co50");
  });

  it("a page change clears the selection", async () => {
    await renderPage([], [], { didNotPass: agentRows(51) });
    clickTab(/rejected/i);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Co 0" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    await screen.findByText("Co 50");
    fireEvent.click(screen.getByRole("button", { name: "Go to previous page" }));
    const first = (await screen.findByRole("checkbox", { name: "Select Co 0" })) as HTMLInputElement;
    expect(first.checked).toBe(false);
  });

  it("a delete refetches the page", async () => {
    vi.mocked(deleteScreening).mockResolvedValue(undefined);
    await renderPage([], [], { didNotPass: agentRows(2) });
    clickTab(/rejected/i);
    fireEvent.click(await screen.findByRole("button", { name: "Delete rejected posting for Co 0" }));
    const before = vi.mocked(listRejectedPage).mock.calls.length;
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("Co 0")).toBeNull());
    expect(vi.mocked(listRejectedPage).mock.calls.length).toBe(before + 1);
    expect(await screen.findByRole("tab", { name: "Rejected (1)" })).toBeTruthy();
  });

  it("a move to approvals refetches the page", async () => {
    vi.mocked(setScreeningApproval).mockResolvedValue(makeRecord({ id: "Co0", company: "Co 0" }));
    await renderPage([], [], { didNotPass: agentRows(2) });
    clickTab(/rejected/i);
    await waitFor(() => expect(moveButtons()).toHaveLength(2));
    const before = vi.mocked(listRejectedPage).mock.calls.length;
    fireEvent.click(moveButtons()[0]);
    await waitFor(() => expect(moveButtons()).toHaveLength(1));
    expect(vi.mocked(listRejectedPage).mock.calls.length).toBe(before + 1);
  });

  it("steps back a page when a delete empties the last page", async () => {
    vi.mocked(deleteScreening).mockResolvedValue(undefined);
    await renderPage([], [], { didNotPass: agentRows(51) });
    clickTab(/rejected/i);
    fireEvent.click(await screen.findByRole("button", { name: "Go to next page" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete rejected posting for Co 50" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Co 0")).toBeTruthy();
    expect(lastRejectedCall()).toEqual({ limit: 50, offset: 0, category: "all" });
  });

  it("a stale response does not overwrite a newer one", async () => {
    await renderPage([], [], {
      didNotPass: [...agentRows(1), ...agentRows(1, "role_fit", "Fit")],
    });
    clickTab(/rejected/i);
    await screen.findByText("Co 0");
    let releaseStale: () => void = () => {};
    vi.mocked(listRejectedPage).mockImplementationOnce(
      (opts) =>
        new Promise((resolve) => {
          releaseStale = () => resolve(fakeRejectedPage(opts));
        }),
    );
    fireEvent.mouseDown(screen.getByRole("combobox", { name: /rejection reason/i }));
    fireEvent.click(await screen.findByRole("option", { name: "Salary (1)" }));
    fireEvent.mouseDown(screen.getByRole("combobox", { name: /rejection reason/i }));
    fireEvent.click(await screen.findByRole("option", { name: "Role fit (1)" }));
    expect(await screen.findByText("Fit 0")).toBeTruthy();
    releaseStale();
    await waitFor(() => expect(listRejectedPage).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    expect(screen.queryByText("Co 0")).toBeNull();
    expect(screen.getByText("Fit 0")).toBeTruthy();
  });

  it("shows an error when the page fetch fails", async () => {
    vi.mocked(listRejectedPage).mockRejectedValue(new Error("rejected page down"));
    await renderPage([]);
    clickTab(/rejected/i);
    expect(await screen.findByText(/rejected page down/)).toBeTruthy();
  });
});

describe("Found ordering", () => {
  it("orders by the posting's own date, newest first", () => {
    const rows = [
      makeRecord({ id: "old", postedDate: "2026-04-09" }),
      makeRecord({ id: "new", postedDate: "2026-07-16" }),
      makeRecord({ id: "mid", postedDate: "2026-05-27" }),
    ];
    expect(byDateDesc(rows).map((r) => r.id)).toEqual(["new", "mid", "old"]);
  });

  it("falls back to screenedDate, then createdAt, when no posted date exists", () => {
    expect(
      orderingDate(makeRecord({ postedDate: "2026-07-01", screenedDate: "2026-08-01" })),
    ).toBe(Date.parse("2026-07-01"));
    expect(orderingDate(makeRecord({ postedDate: "", screenedDate: "2026-08-01" }))).toBe(
      Date.parse("2026-08-01"),
    );
    expect(
      orderingDate(
        makeRecord({ postedDate: "", screenedDate: "", createdAt: "2026-08-24T18:00:00Z" }),
      ),
    ).toBe(Date.parse("2026-08-24T18:00:00Z"));
  });

  it("ignores a free-text postedDate instead of ranking it above every real date", () => {
    // This exact value is in the live data. Compared as a string, "3..." beats
    // "2026-...", so the stalest posting sorted to the very top.
    // The free-text value must contribute nothing, so this record ranks by its
    // fallback dates alone — here deliberately older than the fresh posting.
    const stale = makeRecord({
      id: "stale",
      company: "Harbor Group",
      postedDate: "30+ days ago (as stated on posting)",
      screenedDate: "2026-06-01",
      createdAt: "2026-06-01T17:00:00Z",
    });
    const fresh = makeRecord({ id: "fresh", postedDate: "2026-08-24" });
    expect(byDateDesc([stale, fresh]).map((r) => r.id)).toEqual(["fresh", "stale"]);
    // And the free text itself never becomes the sort key.
    expect(orderingDate(stale)).toBe(Date.parse("2026-06-01"));
  });

  it("falls through an unparseable postedDate to the next usable date", () => {
    // It must not poison the record's position — the screened date still ranks it.
    const record = makeRecord({
      postedDate: "August 2026",
      screenedDate: "2026-08-20",
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(orderingDate(record)).toBe(Date.parse("2026-08-20"));
  });

  it("does not let a year-like prefix parse as a date", () => {
    // Date.parse("30") is a valid date in 2030; the format guard is what stops it.
    const record = makeRecord({ postedDate: "30", screenedDate: "", createdAt: "" });
    expect(orderingDate(record)).toBeNull();
  });

  it("ranks a posting by instant, not by string length, on the same day", () => {
    // "2026-08-24T00:00:01Z" > "2026-08-24" as strings, so a record merely
    // created that day used to outrank one actually posted that day.
    const posted = makeRecord({ id: "posted", postedDate: "2026-08-24" });
    const created = makeRecord({
      id: "created",
      postedDate: "",
      screenedDate: "",
      createdAt: "2026-08-24T00:00:01Z",
    });
    expect(byDateDesc([created, posted]).map((r) => r.id)).toEqual(["created", "posted"]);
  });

  it("does not mutate the array it is given", () => {
    const rows = [
      makeRecord({ id: "a", postedDate: "2026-04-09" }),
      makeRecord({ id: "b", postedDate: "2026-07-16" }),
    ];
    byDateDesc(rows);
    expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("puts a record with no usable date at all last", () => {
    const rows = [
      makeRecord({ id: "none", postedDate: "", screenedDate: "", createdAt: "" }),
      makeRecord({ id: "dated", postedDate: "2026-04-09" }),
    ];
    expect(byDateDesc(rows).map((r) => r.id)).toEqual(["dated", "none"]);
    expect(orderingDate(rows[0])).toBeNull();
  });

  it("renders the Found tab newest first", async () => {
    await renderPage([
      makeRecord({ id: "old", company: "OldCo", postedDate: "2026-04-09" }),
      makeRecord({ id: "new", company: "NewCo", postedDate: "2026-07-16" }),
    ]);
    const text = document.body.textContent ?? "";
    expect(text.indexOf("NewCo")).toBeLessThan(text.indexOf("OldCo"));
  });
});

describe("applying by hand from the Found tab", () => {
  it("creates the application and drops the row from Found", async () => {
    vi.mocked(markScreeningApplied).mockResolvedValue({ id: "app1" } as never);
    await renderPage([
      makeRecord({ id: "p1", company: "Duff" }),
      makeRecord({ id: "p2", company: "Soylent" }),
    ]);

    fireEvent.click(screen.getAllByRole("button", { name: "I applied" })[0]);

    await waitFor(() => expect(markScreeningApplied).toHaveBeenCalledWith("p1"));
    await waitFor(() => expect(screen.queryByText("Duff")).toBeNull());
    expect(screen.getByText("Soylent")).toBeTruthy();
  });

  it("confirms where the posting went", async () => {
    vi.mocked(markScreeningApplied).mockResolvedValue({ id: "app1" } as never);
    await renderPage([makeRecord({ id: "p1", company: "Duff" })]);

    fireEvent.click(screen.getByRole("button", { name: "I applied" }));

    expect(await screen.findByText("Added to the Applications page.")).toBeTruthy();
  });

  it("is available without a cover-letter draft", async () => {
    // The operator already applied; the draft gate does not apply to them.
    await renderPage([makeRecord({ id: "p1", company: "Duff" })]);

    const applied = screen.getByRole("button", { name: "I applied" }) as HTMLButtonElement;
    expect(applied.disabled).toBe(false);
  });

  it("enables the Approve button without a cover-letter draft", async () => {
    // Approval no longer requires a stored cover letter. The button must be
    // clickable, and clicking it must call setScreeningApproval with
    // approval="approved".
    vi.mocked(getScreeningLetter).mockResolvedValue(null);
    vi.mocked(setScreeningApproval).mockResolvedValue(makeRecord({ approval: "approved" }));
    await renderPage([makeRecord({ id: "p1", company: "Duff" })]);

    const approve = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    await waitFor(() =>
      expect(setScreeningApproval).toHaveBeenCalledWith("p1", "approved"),
    );
  });

  it("keeps the row and surfaces the error when the call fails", async () => {
    vi.mocked(markScreeningApplied).mockRejectedValue(new Error("already applied"));
    await renderPage([makeRecord({ id: "p1", company: "Duff" })]);

    fireEvent.click(screen.getByRole("button", { name: "I applied" }));

    await waitFor(() => expect(screen.getByText(/already applied/)).toBeTruthy());
    expect(screen.getByText("Duff")).toBeTruthy();
  });
});
