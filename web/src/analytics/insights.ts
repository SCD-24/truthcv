/**
 * Pure analytics layer over the outbound application ledger.
 *
 * Derives outcome-aware metrics, time-range slices, weekly/monthly activity
 * series, actionable follow-up queues, normalized channel/profile/approach
 * breakdowns, and active data hygiene gaps. No React, no API calls, no I/O.
 */

import type { Application } from "../api/types";
import {
  classifyApproach,
  classifyOutcome,
  DAY_MS,
  daysSince,
  hasDocument,
  isActiveOpenOutcome,
  isPositiveOutcome,
  normalizeChannel,
  normalizeStatusLabel,
  parseIsoDay,
  safeRate,
  timeRangeDays,
  utcDayFloor,
  type OutcomeKind,
  type SeriesGranularity,
  type TimeRange,
} from "./classify";

export {
  classifyOutcome,
  daysSince,
  normalizeChannel,
  parseIsoDay,
  timeRangeDays,
  type OutcomeKind,
  type SeriesGranularity,
  type TimeRange,
};

export const FOLLOW_UP_MIN_DAYS = 14;
export const GHOSTED_DAYS = 30;
export const NEEDS_ATTENTION_DAYS = FOLLOW_UP_MIN_DAYS;

export interface Totals {
  total: number;
  submitted: number;
  drafts: number;
  docsAttached: number;
  activeOpen: number;
  silentOpen: number;
  positive: number;
  interviewing: number;
  offers: number;
  rejected: number;
  anyReply: number;
  ghosted: number;
}

export interface Rates {
  anyReplyRate: number;
  positiveRate: number;
  interviewRate: number;
  rejectionRate: number;
  ghostedRate: number;
  outreachRate: number;
  docAttachRate: number;
}

export interface PaceStats {
  last7d: number;
  last30d: number;
  perWeek30d: number;
}

export interface FunnelStage {
  key: string;
  label: string;
  count: number;
  rate: number;
  tone: "neutral" | "positive" | "muted";
}

export interface SegmentOutcome {
  label: string;
  count: number;
  submitted: number;
  positive: number;
  rejected: number;
  open: number;
  anyReply: number;
  positiveRate: number;
  rejectionRate: number;
}

export interface OutreachComparison {
  withOutreach: SegmentOutcome;
  withoutOutreach: SegmentOutcome;
}

export interface ActivityBucket {
  key: string;
  label: string;
  applied: number;
  positive: number;
  open: number;
  rejected: number;
}

export interface FollowUpItem {
  app: Application;
  daysSilent: number;
}

export interface FollowUpQueues {
  freshCount: number;
  actionable: FollowUpItem[];
  ghostedRecent: FollowUpItem[];
  ghostedOlder: FollowUpItem[];
  ghostedTotal: number;
}

export interface ActiveHygieneGap {
  app: Application;
  missing: string[];
}

export interface HygieneSummary {
  activeGaps: ActiveHygieneGap[];
  missingUrl: number;
  missingWebsite: number;
  missingDocument: number;
  missingRole: number;
}

export interface InsightsOptions {
  now?: number;
  range?: TimeRange;
  screeningProfiles?: Record<string, string>;
}

export interface Insights {
  range: TimeRange;
  totalInLedger: number;
  totals: Totals;
  rates: Rates;
  pace: PaceStats;
  funnel: FunnelStage[];
  byChannel: SegmentOutcome[];
  byProfile: SegmentOutcome[];
  byApproach: SegmentOutcome[];
  byStatus: SegmentOutcome[];
  outreach: OutreachComparison;
  monthlySeries: ActivityBucket[];
  weeklySeries: ActivityBucket[];
  followUp: FollowUpQueues;
  hygiene: HygieneSummary;
}

function filterByRange(apps: Application[], range: TimeRange, now: number): Application[] {
  const days = timeRangeDays(range);
  if (days === undefined) return apps;
  const cutoffMs = utcDayFloor(now) - days * DAY_MS;
  return apps.filter((app) => {
    const ts = parseIsoDay(app.applicationDate) ?? parseIsoDay(app.createdAt);
    return ts !== null && ts >= cutoffMs;
  });
}

function computeTotals(apps: Application[], now: number): Totals {
  let submitted = 0;
  let drafts = 0;
  let docsAttached = 0;
  let activeOpen = 0;
  let silentOpen = 0;
  let positive = 0;
  let interviewing = 0;
  let offers = 0;
  let rejected = 0;
  let anyReply = 0;
  let ghosted = 0;

  for (const app of apps) {
    if (hasDocument(app)) docsAttached += 1;
    const kind = classifyOutcome(app);
    if (kind === "draft") {
      drafts += 1;
      continue;
    }
    submitted += 1;
    if (isActiveOpenOutcome(kind)) activeOpen += 1;
    if (kind === "open") {
      silentOpen += 1;
      const age = daysSince(app.applicationDate, now);
      if (age !== null && age >= GHOSTED_DAYS) ghosted += 1;
    }
    if (isPositiveOutcome(kind)) {
      positive += 1;
      anyReply += 1;
    }
    if (kind === "interviewing") interviewing += 1;
    if (kind === "offer") offers += 1;
    if (kind === "rejected") {
      rejected += 1;
      anyReply += 1;
    }
  }

  return {
    total: apps.length,
    submitted,
    drafts,
    docsAttached,
    activeOpen,
    silentOpen,
    positive,
    interviewing,
    offers,
    rejected,
    anyReply,
    ghosted,
  };
}

function computeRates(apps: Application[], totals: Totals): Rates {
  const submittedApps = apps.filter((a) => classifyOutcome(a) !== "draft");
  const reachedOutSubmitted = submittedApps.filter((a) => a.reachedOut).length;
  const docsOnSubmitted = submittedApps.filter(hasDocument).length;
  return {
    anyReplyRate: safeRate(totals.anyReply, totals.submitted),
    positiveRate: safeRate(totals.positive, totals.submitted),
    interviewRate: safeRate(totals.interviewing + totals.offers, totals.submitted),
    rejectionRate: safeRate(totals.rejected, totals.submitted),
    ghostedRate: safeRate(totals.ghosted, totals.submitted),
    outreachRate: safeRate(reachedOutSubmitted, totals.submitted),
    docAttachRate: safeRate(docsOnSubmitted, totals.submitted),
  };
}

function computePace(allApps: Application[], now: number): PaceStats {
  let last7d = 0;
  let last30d = 0;
  for (const app of allApps) {
    if (classifyOutcome(app) === "draft") continue;
    const age = daysSince(app.applicationDate, now);
    if (age === null || age < 0) continue;
    if (age < 7) last7d += 1;
    if (age < 30) last30d += 1;
  }
  return {
    last7d,
    last30d,
    perWeek30d: Math.round((last30d / (30 / 7)) * 10) / 10,
  };
}

function computeFunnel(totals: Totals): FunnelStage[] {
  const sub = totals.submitted;
  return [
    { key: "submitted", label: "Submitted", count: sub, rate: sub > 0 ? 1 : 0, tone: "neutral" },
    {
      key: "any_reply",
      label: "Any reply (incl. rejections)",
      count: totals.anyReply,
      rate: safeRate(totals.anyReply, sub),
      tone: "muted",
    },
    {
      key: "positive",
      label: "Positive / Active reply",
      count: totals.positive,
      rate: safeRate(totals.positive, sub),
      tone: "positive",
    },
    {
      key: "interviewing",
      label: "Interviewing",
      count: totals.interviewing + totals.offers,
      rate: safeRate(totals.interviewing + totals.offers, sub),
      tone: "positive",
    },
    {
      key: "offer",
      label: "Offer",
      count: totals.offers,
      rate: safeRate(totals.offers, sub),
      tone: "positive",
    },
  ];
}

function toSegment(label: string, rows: Application[]): SegmentOutcome {
  let submitted = 0;
  let positive = 0;
  let rejected = 0;
  let open = 0;
  for (const app of rows) {
    const kind = classifyOutcome(app);
    if (kind === "draft") continue;
    submitted += 1;
    if (kind === "rejected") rejected += 1;
    else if (isPositiveOutcome(kind)) positive += 1;
    else open += 1;
  }
  return {
    label,
    count: rows.length,
    submitted,
    positive,
    rejected,
    open,
    anyReply: positive + rejected,
    positiveRate: safeRate(positive, submitted),
    rejectionRate: safeRate(rejected, submitted),
  };
}

function breakdownBy(
  apps: Application[],
  key: (app: Application) => string,
  submittedOnly = true,
): SegmentOutcome[] {
  const groups = new Map<string, Application[]>();
  for (const app of apps) {
    if (submittedOnly && classifyOutcome(app) === "draft") continue;
    const label = key(app) || "Unspecified";
    const list = groups.get(label) ?? [];
    list.push(app);
    groups.set(label, list);
  }
  return [...groups.entries()]
    .map(([label, rows]) => toSegment(label, rows))
    .sort((a, b) => b.submitted - a.submitted || b.count - a.count || a.label.localeCompare(b.label));
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatMonthLabel(ym: string): string {
  const [y, m] = ym.split("-");
  const idx = Number(m) - 1;
  return idx >= 0 && idx < 12 ? `${MONTH_NAMES[idx]} '${y.slice(2)}` : ym;
}

function formatShortDay(ms: number): string {
  const d = new Date(ms);
  return `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function weekStartMs(ms: number): number {
  const d = new Date(ms);
  return ms - ((d.getUTCDay() + 6) % 7) * DAY_MS;
}

function isoDayFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addOutcomeToBucket(bucket: ActivityBucket, kind: OutcomeKind): void {
  bucket.applied += 1;
  if (kind === "rejected") bucket.rejected += 1;
  else if (isPositiveOutcome(kind)) bucket.positive += 1;
  else bucket.open += 1;
}

function computeMonthlySeries(apps: Application[]): ActivityBucket[] {
  const map = new Map<string, ActivityBucket>();
  for (const app of apps) {
    const kind = classifyOutcome(app);
    if (kind === "draft") continue;
    const ts = parseIsoDay(app.applicationDate);
    if (ts === null) continue;
    const key = isoDayFromMs(ts).slice(0, 7);
    const bucket = map.get(key) ?? {
      key,
      label: formatMonthLabel(key),
      applied: 0,
      positive: 0,
      open: 0,
      rejected: 0,
    };
    addOutcomeToBucket(bucket, kind);
    map.set(key, bucket);
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function computeWeeklySeries(apps: Application[]): ActivityBucket[] {
  const map = new Map<string, ActivityBucket>();
  let minWeek: number | null = null;
  let maxWeek: number | null = null;

  for (const app of apps) {
    const kind = classifyOutcome(app);
    if (kind === "draft") continue;
    const ts = parseIsoDay(app.applicationDate);
    if (ts === null) continue;
    const wMs = weekStartMs(ts);
    if (minWeek === null || wMs < minWeek) minWeek = wMs;
    if (maxWeek === null || wMs > maxWeek) maxWeek = wMs;
    const key = isoDayFromMs(wMs);
    const bucket = map.get(key) ?? {
      key,
      label: formatShortDay(wMs),
      applied: 0,
      positive: 0,
      open: 0,
      rejected: 0,
    };
    addOutcomeToBucket(bucket, kind);
    map.set(key, bucket);
  }

  if (minWeek === null || maxWeek === null) return [];

  const start = Math.max(minWeek, maxWeek - 15 * 7 * DAY_MS);
  const series: ActivityBucket[] = [];
  for (let w = start; w <= maxWeek; w += 7 * DAY_MS) {
    const key = isoDayFromMs(w);
    series.push(
      map.get(key) ?? {
        key,
        label: formatShortDay(w),
        applied: 0,
        positive: 0,
        open: 0,
        rejected: 0,
      },
    );
  }
  return series;
}

function computeFollowUpQueues(apps: Application[], now: number): FollowUpQueues {
  let freshCount = 0;
  const actionable: FollowUpItem[] = [];
  const ghostedRecent: FollowUpItem[] = [];
  const ghostedOlder: FollowUpItem[] = [];

  for (const app of apps) {
    if (classifyOutcome(app) !== "open") continue;
    const age = daysSince(app.applicationDate, now);
    if (age === null) continue;
    if (age < FOLLOW_UP_MIN_DAYS) freshCount += 1;
    else if (age < GHOSTED_DAYS) actionable.push({ app, daysSilent: age });
    else if (age < 60) ghostedRecent.push({ app, daysSilent: age });
    else ghostedOlder.push({ app, daysSilent: age });
  }

  actionable.sort((a, b) => b.daysSilent - a.daysSilent);
  ghostedRecent.sort((a, b) => a.daysSilent - b.daysSilent);
  ghostedOlder.sort((a, b) => a.daysSilent - b.daysSilent);

  return {
    freshCount,
    actionable,
    ghostedRecent,
    ghostedOlder,
    ghostedTotal: ghostedRecent.length + ghostedOlder.length,
  };
}

function computeHygiene(apps: Application[]): HygieneSummary {
  const activeGaps: ActiveHygieneGap[] = [];
  let missingUrl = 0;
  let missingWebsite = 0;
  let missingDocument = 0;
  let missingRole = 0;

  for (const app of apps) {
    if (!app.applicationUrl || app.applicationUrl === "N/A") missingUrl += 1;
    if (!app.website) missingWebsite += 1;
    if (!hasDocument(app)) missingDocument += 1;
    if (!(app.role || "").trim()) missingRole += 1;

    if (!isActiveOpenOutcome(classifyOutcome(app))) continue;
    const missing: string[] = [];
    if (!(app.status || "").trim()) missing.push("status");
    if (!(app.role || "").trim()) missing.push("role");
    if (missing.length > 0) activeGaps.push({ app, missing });
  }

  return { activeGaps, missingUrl, missingWebsite, missingDocument, missingRole };
}

/**
 * Derive the full analytics snapshot from the application ledger.
 *
 * Pure and deterministic for a fixed `now`. `screeningProfiles` optionally
 * supplies `{ [screeningId]: profileName }` from the backend pipeline endpoint
 * so linked applications inherit their target profile when `app.profile` is blank.
 */
export function computeInsights(
  allApps: Application[],
  options: InsightsOptions = {},
): Insights {
  const now = options.now ?? Date.now();
  const range = options.range ?? "all";
  const screeningProfiles = options.screeningProfiles ?? {};
  const scoped = filterByRange(allApps, range, now);
  const totals = computeTotals(scoped, now);

  const profileOf = (app: Application): string => {
    const direct = (app.profile || "").trim();
    if (direct) return direct;
    const sid = (app.screeningId || "").trim();
    if (sid && screeningProfiles[sid]) return screeningProfiles[sid];
    return "Unassigned";
  };

  return {
    range,
    totalInLedger: allApps.length,
    totals,
    rates: computeRates(scoped, totals),
    pace: computePace(allApps, now),
    funnel: computeFunnel(totals),
    byChannel: breakdownBy(scoped, normalizeChannel),
    byProfile: breakdownBy(scoped, profileOf),
    byApproach: breakdownBy(scoped, classifyApproach),
    byStatus: breakdownBy(scoped, normalizeStatusLabel, false),
    outreach: {
      withOutreach: toSegment("With outreach", scoped.filter((a) => a.reachedOut)),
      withoutOutreach: toSegment("Without outreach", scoped.filter((a) => !a.reachedOut)),
    },
    monthlySeries: computeMonthlySeries(scoped),
    weeklySeries: computeWeeklySeries(scoped),
    followUp: computeFollowUpQueues(allApps, now),
    hygiene: computeHygiene(scoped),
  };
}
