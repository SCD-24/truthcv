/**
 * Pure date-parsing, outcome classification, and normalization helpers for
 * outbound application analytics.
 */

import type { Application } from "../api/types";

export const DAY_MS = 86_400_000;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})/;

export type TimeRange = "30d" | "90d" | "all";
export type SeriesGranularity = "week" | "month";

export type OutcomeKind =
  | "draft"
  | "open"
  | "active_reply"
  | "waiting"
  | "interviewing"
  | "offer"
  | "rejected";

/** Map a TimeRange option to trailing days (undefined for all-time). */
export function timeRangeDays(range: TimeRange): number | undefined {
  if (range === "30d") return 30;
  if (range === "90d") return 90;
  return undefined;
}

export function safeRate(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

/** Parse a leading YYYY-MM-DD date string as UTC midnight epoch ms. */
export function parseIsoDay(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const m = ISO_DAY_RE.exec(raw.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d
  ) {
    return null;
  }
  return ms;
}

export function utcDayFloor(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Whole calendar days elapsed since an ISO date string, UTC-anchored. */
export function daysSince(dateStr: string | undefined | null, now: number): number | null {
  const ts = parseIsoDay(dateStr);
  if (ts === null) return null;
  return Math.floor((utcDayFloor(now) - ts) / DAY_MS);
}

export function hasDocument(app: Application): boolean {
  return app.cvDocument != null || app.coverLetterDocument != null;
}

/** Classify one application into its canonical outcome state. */
export function classifyOutcome(app: Application): OutcomeKind {
  const status = (app.status || "").trim().toLowerCase();
  if (!app.submitted || status === "draft") return "draft";
  if (status === "rejected" || status === "withdrawn") return "rejected";
  if (status === "offer") return "offer";
  if (status === "interviewing") return "interviewing";
  if (status === "waiting") return "waiting";
  if (app.responseReceived) return "active_reply";
  return "open";
}

export function isPositiveOutcome(kind: OutcomeKind): boolean {
  return (
    kind === "waiting" ||
    kind === "interviewing" ||
    kind === "offer" ||
    kind === "active_reply"
  );
}

export function isActiveOpenOutcome(kind: OutcomeKind): boolean {
  return kind !== "draft" && kind !== "rejected" && kind !== "offer";
}

function extractHost(url: string | undefined): string {
  if (!url || url === "N/A") return "";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Normalize channel/ATS from `ats`, `method`, and `applicationUrl` host. */
export function normalizeChannel(app: Application): string {
  const combined = `${app.ats || ""} ${app.method || ""}`.trim().toLowerCase();
  const host = extractHost(app.applicationUrl);
  const probe = `${combined} ${host}`;

  if (/\bashby\b|ashbyhq\.com/.test(probe)) return "Ashby";
  if (/\bgreenhouse\b|greenhouse\.io/.test(probe)) return "Greenhouse";
  if (/\blever\b|lever\.co/.test(probe)) return "Lever";
  if (/linkedin/.test(probe)) return "LinkedIn";
  if (/workday|myworkdayjobs/.test(probe)) return "Workday";
  if (/\bjoin\b|join\.com/.test(probe)) return "JOIN";
  if (/workable/.test(probe)) return "Workable";
  if (/personio/.test(probe)) return "Personio";
  if (/recruitee/.test(probe)) return "Recruitee";
  if (/smartrecruiters/.test(probe)) return "SmartRecruiters";
  if (/indeed/.test(probe)) return "Indeed";
  if (/avature/.test(probe)) return "Avature";
  if (/\bemail\b/.test(combined)) return "Email";
  if (/\bdirect\b|web_form|\bmanual\b/.test(combined) || host) return "Company site / Direct";
  return "Unspecified";
}

export function normalizeStatusLabel(app: Application): string {
  const raw = (app.status || "").trim();
  if (!raw) return app.submitted ? "Unset (submitted)" : "Draft";
  const lower = raw.toLowerCase();
  if (lower === "confirmed") return "Confirmed";
  if (lower === "applied") return "Applied";
  if (lower === "rejected") return "Rejected";
  if (lower === "waiting") return "Waiting";
  if (lower === "interviewing") return "Interviewing";
  if (lower === "offer") return "Offer";
  if (lower === "draft") return "Draft";
  return raw;
}

export function classifyApproach(app: Application): string {
  const subType = (app.submissionType || "").trim().toLowerCase();
  if (subType === "tailored" || hasDocument(app)) return "Tailored / Docs attached";
  if (subType === "posting") return "Posting (standard)";
  return "General / Direct";
}
