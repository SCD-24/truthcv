import { describe, expect, it } from "vitest";
import type { Application, ApplicationDocument } from "../api/types";
import {
  classifyOutcome,
  computeInsights,
  FOLLOW_UP_MIN_DAYS,
  GHOSTED_DAYS,
  normalizeChannel,
  parseIsoDay,
} from "./insights";

const NOW = Date.parse("2027-01-02T14:00:00Z");

function makeApp(overrides: Partial<Application> = {}): Application {
  return {
    id: Math.random().toString(36).slice(2, 14),
    company: "Acme GmbH",
    role: "Senior Data Engineer",
    website: "acme.example",
    applicationUrl: "https://jobs.ashbyhq.com/acme/123",
    submitted: true,
    submissionType: "Posting",
    reachedOut: false,
    toWho: "",
    responseReceived: false,
    method: "",
    ats: "",
    posting: "",
    applicationDate: "2026-12-20",
    status: "Applied",
    notes: "",
    profile: "",
    screeningId: "",
    cvDocument: null,
    coverLetterDocument: null,
    createdAt: "2026-12-20T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

function doc(): ApplicationDocument {
  return { source: "<p>cv</p>", pdfUrl: null, docxUrl: null, updatedAt: "" };
}

function daysAgo(days: number): string {
  return new Date(NOW - days * 86_400_000).toISOString().slice(0, 10);
}

describe("parseIsoDay", () => {
  it("parses valid YYYY-MM-DD as UTC midnight and rejects invalid calendar dates", () => {
    expect(parseIsoDay("2027-01-02")).toBe(Date.UTC(2027, 0, 2));
    expect(parseIsoDay("2026-02-30")).toBeNull();
    expect(parseIsoDay("not-a-date")).toBeNull();
    expect(parseIsoDay("")).toBeNull();
  });
});

describe("classifyOutcome", () => {
  it("separates drafts, rejections, positive outcomes, active replies, and open apps", () => {
    expect(classifyOutcome(makeApp({ submitted: false, status: "Applied" }))).toBe("draft");
    expect(classifyOutcome(makeApp({ status: "Draft" }))).toBe("draft");
    expect(classifyOutcome(makeApp({ status: "Rejected", responseReceived: false }))).toBe("rejected");
    expect(classifyOutcome(makeApp({ status: "Waiting", responseReceived: false }))).toBe("waiting");
    expect(classifyOutcome(makeApp({ status: "Interviewing" }))).toBe("interviewing");
    expect(classifyOutcome(makeApp({ status: "Offer" }))).toBe("offer");
    expect(classifyOutcome(makeApp({ status: "Applied", responseReceived: true }))).toBe("active_reply");
    expect(classifyOutcome(makeApp({ status: "confirmed", responseReceived: false }))).toBe("open");
  });
});

describe("computeInsights — empty input", () => {
  it("returns zeroed totals and rates without divide-by-zero", () => {
    const insights = computeInsights([], { now: NOW });
    expect(insights.totals.total).toBe(0);
    expect(insights.totals.submitted).toBe(0);
    expect(insights.rates.positiveRate).toBe(0);
    expect(insights.rates.anyReplyRate).toBe(0);
    expect(insights.rates.rejectionRate).toBe(0);
    expect(insights.pace).toEqual({ last7d: 0, last30d: 0, perWeek30d: 0 });
    expect(insights.monthlySeries).toEqual([]);
    expect(insights.weeklySeries).toEqual([]);
    expect(insights.followUp.actionable).toEqual([]);
    expect(insights.hygiene.activeGaps).toEqual([]);
  });
});

describe("computeInsights — outcome math & rejected-without-flag fix", () => {
  it("counts Rejected with responseReceived=false as rejected & anyReply, NOT positive or follow-up", () => {
    const apps = [
      makeApp({ status: "Rejected", responseReceived: false, applicationDate: daysAgo(45) }),
      makeApp({ status: "Rejected", responseReceived: true, applicationDate: daysAgo(20) }),
      makeApp({ status: "Waiting", responseReceived: true, applicationDate: daysAgo(15) }),
      makeApp({ status: "Interviewing", responseReceived: true, applicationDate: daysAgo(10) }),
      makeApp({ status: "Applied", responseReceived: false, applicationDate: daysAgo(18) }),
      makeApp({ submitted: false, status: "Draft", applicationDate: daysAgo(40) }),
    ];

    const insights = computeInsights(apps, { now: NOW });
    expect(insights.totals.submitted).toBe(5);
    expect(insights.totals.drafts).toBe(1);
    expect(insights.totals.rejected).toBe(2);
    expect(insights.totals.positive).toBe(2); // Waiting + Interviewing
    expect(insights.totals.anyReply).toBe(4); // 2 rejected + 2 positive
    expect(insights.totals.activeOpen).toBe(3); // Waiting + Interviewing + Applied
    expect(insights.totals.silentOpen).toBe(1);
    expect(insights.rates.positiveRate).toBeCloseTo(2 / 5);
    expect(insights.rates.rejectionRate).toBeCloseTo(2 / 5);
    expect(insights.rates.anyReplyRate).toBeCloseTo(4 / 5);

    // Only the 18-day silent Applied record appears in follow-up; Rejected rows are excluded.
    expect(insights.followUp.actionable).toHaveLength(1);
    expect(insights.followUp.actionable[0].daysSilent).toBe(18);
    expect(insights.followUp.ghostedTotal).toBe(0);
  });
});

describe("computeInsights — time-range slicing and pace", () => {
  it("filters KPIs and series to 30d while computing live pace across full ledger", () => {
    const apps = [
      makeApp({ applicationDate: daysAgo(2), status: "Applied" }),
      makeApp({ applicationDate: daysAgo(5), status: "Waiting", responseReceived: true }),
      makeApp({ applicationDate: daysAgo(20), status: "Rejected", responseReceived: true }),
      makeApp({ applicationDate: daysAgo(70), status: "Rejected", responseReceived: true }),
    ];

    const view30 = computeInsights(apps, { now: NOW, range: "30d" });
    expect(view30.totalInLedger).toBe(4);
    expect(view30.totals.submitted).toBe(3);
    expect(view30.totals.rejected).toBe(1);
    expect(view30.pace.last7d).toBe(2);
    expect(view30.pace.last30d).toBe(3);
    expect(view30.pace.perWeek30d).toBeCloseTo(0.7, 1);

    const view90 = computeInsights(apps, { now: NOW, range: "90d" });
    expect(view90.totals.submitted).toBe(4);
  });
});

describe("computeInsights — channel normalization, profiles, and approach", () => {
  it("normalizes mixed-case ats, method, and URL hosts into canonical channels", () => {
    expect(normalizeChannel(makeApp({ ats: "ashby", method: "", applicationUrl: "" }))).toBe("Ashby");
    expect(normalizeChannel(makeApp({ ats: "", method: "Ashby ATS", applicationUrl: "" }))).toBe("Ashby");
    expect(
      normalizeChannel(makeApp({ ats: "", method: "", applicationUrl: "https://job-boards.greenhouse.io/x/1" })),
    ).toBe("Greenhouse");
    expect(normalizeChannel(makeApp({ ats: "", method: "LinkedIn Easy Apply", applicationUrl: "" }))).toBe("LinkedIn");
    expect(normalizeChannel(makeApp({ ats: "", method: "Email", applicationUrl: "" }))).toBe("Email");
    expect(normalizeChannel(makeApp({ ats: "", method: "", applicationUrl: "https://careers.acme.de/1" }))).toBe(
      "Company site / Direct",
    );
    expect(normalizeChannel(makeApp({ ats: "", method: "", applicationUrl: "" }))).toBe("Unspecified");
  });

  it("attributes applications to profiles via screeningProfiles when app.profile is blank", () => {
    const apps = [
      makeApp({ profile: "", screeningId: "scr-1", status: "Waiting", responseReceived: true }),
      makeApp({ profile: "Data Engineer", screeningId: "", status: "Rejected" }),
      makeApp({ profile: "", screeningId: "", status: "Applied" }),
    ];
    const insights = computeInsights(apps, {
      now: NOW,
      screeningProfiles: { "scr-1": "Agentic Engineer" },
    });
    const map = Object.fromEntries(insights.byProfile.map((r) => [r.label, r]));
    expect(map["Agentic Engineer"].positive).toBe(1);
    expect(map["Data Engineer"].rejected).toBe(1);
    expect(map["Unassigned"].open).toBe(1);
  });

  it("separates tailored/doc-attached submissions from standard postings", () => {
    const apps = [
      makeApp({ submissionType: "Posting", cvDocument: doc(), status: "Waiting" }),
      makeApp({ submissionType: "Tailored", cvDocument: null, status: "Applied" }),
      makeApp({ submissionType: "Posting", cvDocument: null, status: "Rejected" }),
      makeApp({ submissionType: "General", cvDocument: null, status: "Applied" }),
    ];
    const insights = computeInsights(apps, { now: NOW });
    const map = Object.fromEntries(insights.byApproach.map((r) => [r.label, r]));
    expect(map["Tailored / Docs attached"].submitted).toBe(2);
    expect(map["Tailored / Docs attached"].positive).toBe(1);
    expect(map["Posting (standard)"].rejected).toBe(1);
    expect(map["General / Direct"].open).toBe(1);
  });
});

describe("computeInsights — series, follow-up aging, and active hygiene", () => {
  it("stacks positive, open, and rejected counts per month and week", () => {
    const apps = [
      makeApp({ applicationDate: "2026-12-08", status: "Waiting", responseReceived: true }),
      makeApp({ applicationDate: "2026-12-10", status: "Applied" }),
      makeApp({ applicationDate: "2026-12-22", status: "Rejected" }),
      makeApp({ applicationDate: "", status: "Applied" }),
    ];
    const insights = computeInsights(apps, { now: NOW });
    expect(insights.monthlySeries).toHaveLength(1);
    expect(insights.monthlySeries[0]).toMatchObject({
      key: "2026-12",
      applied: 3,
      positive: 1,
      open: 1,
      rejected: 1,
    });
    // Weekly series fills the gap week between Dec 7 and Dec 21.
    expect(insights.weeklySeries.map((w) => w.key)).toEqual(["2026-12-07", "2026-12-14", "2026-12-21"]);
    expect(insights.weeklySeries[0].applied).toBe(2);
    expect(insights.weeklySeries[1].applied).toBe(0);
    expect(insights.weeklySeries[2].rejected).toBe(1);
  });

  it("buckets silent open apps into fresh (<14d), follow-up (14-29d), and ghosted (30-59d / 60d+)", () => {
    const apps = [
      makeApp({ company: "Fresh", applicationDate: daysAgo(FOLLOW_UP_MIN_DAYS - 1) }),
      makeApp({ company: "Follow1", applicationDate: daysAgo(FOLLOW_UP_MIN_DAYS) }),
      makeApp({ company: "Follow2", applicationDate: daysAgo(GHOSTED_DAYS - 1) }),
      makeApp({ company: "Ghosted40", applicationDate: daysAgo(40) }),
      makeApp({ company: "Ghosted90", applicationDate: daysAgo(90) }),
    ];
    const { followUp } = computeInsights(apps, { now: NOW });
    expect(followUp.freshCount).toBe(1);
    expect(followUp.actionable.map((i) => i.app.company)).toEqual(["Follow2", "Follow1"]);
    expect(followUp.ghostedRecent.map((i) => i.app.company)).toEqual(["Ghosted40"]);
    expect(followUp.ghostedOlder.map((i) => i.app.company)).toEqual(["Ghosted90"]);
    expect(followUp.ghostedTotal).toBe(2);
  });

  it("flags active hygiene gaps only on active open applications", () => {
    const apps = [
      makeApp({ company: "ActiveBlank", status: "", role: "" }),
      makeApp({ company: "RejectedBlankRole", status: "Rejected", role: "" }),
    ];
    const { hygiene } = computeInsights(apps, { now: NOW });
    expect(hygiene.activeGaps).toHaveLength(1);
    expect(hygiene.activeGaps[0].app.company).toBe("ActiveBlank");
    expect(hygiene.activeGaps[0].missing).toEqual(["status", "role"]);
    expect(hygiene.missingRole).toBe(2);
  });
});
