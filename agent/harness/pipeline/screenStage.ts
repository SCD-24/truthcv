/**
 * The screening stage: for each candidate, fetch + extract, then screen and
 * persist one record per profile (one per posting per profile), stopping at
 * the first actionable pass or when the server reports the posting already
 * covered. Unreadable postings record a screening_blocker instead of a verdict.
 */
import { persistEvidence, type RecordScreeningCall } from '../builtins/screenAndRecordPosting.js';
import { screenPosting } from '../builtins/screenPosting.js';
import type { ProviderAdapter } from '../providers/types.js';
import type { Sleep } from '../providers/retry.js';
import { extractMeta } from './extractMeta.js';
import type { FetchedPosting } from './fetchPosting.js';
import type { Candidate } from './types.js';
import { CandidateQueue } from './candidateQueue.js';
import { classifyStored, pickOutcome, type Classified, type ProfileClassified, type UrlOutcome } from './outcomes.js';
import { BLOCKER_COMPANY_FALLBACK, BLOCKER_ROLE_FALLBACK, companyFromUrl, roleForBlocker } from './blockerIdentity.js';

export { BLOCKER_COMPANY_FALLBACK, BLOCKER_ROLE_FALLBACK, companyFromUrl };

/** How many candidates are screened at once. */
export const SCREEN_CONCURRENCY = 3;

/** Consecutive extract/screening provider failures that mark the provider as unavailable. */
export const PROVIDER_OUTAGE_THRESHOLD = 5;

/** Consecutive HTTP-error navigation failures on one host before pausing further fetches to it for this run. */
export const HOST_HTTP_ERROR_TRIP = 5;

const HTTP_BLOCK_ERROR_RE = /ERR_HTTP_RESPONSE_CODE_FAILURE|\bHTTP\s+(?:403|429|503)\b/i;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

interface HostCircuit {
  consecutive: Map<string, number>;
  tripped: Set<string>;
  skipped: Map<string, number>;
}

type StageFetchResult = FetchedPosting | { failed: true; reason: string; skippedHost: string };

/** A posting that passed screening and awaits an apply session. */
export interface ActionablePass {
  url: string;
  title: string;
  role: string;
  company: string;
  profile: string;
  posted_date: string;
  channel: string;
}

/** Everything the stage needs, injected so tests can mock each piece. */
export interface ScreenStageDeps {
  runId: string;
  /** Profile name to its full criteria text. */
  criteria: Record<string, string>;
  fetch: (url: string) => Promise<FetchedPosting>;
  extractAdapter: ProviderAdapter;
  screeningAdapter: ProviderAdapter;
  record: RecordScreeningCall;
  concurrency?: number;
  /** Retry-backoff sleep for the extract and screening calls; defaults to a real timer. */
  sleep?: Sleep;
}

/** Stage outcome. */
export interface ScreenStageResult {
  passes: ActionablePass[];
  blockers: number;
  /** Screening/recording errors; a non-empty list means the stage was not clean. */
  errors: string[];
  /** Exactly one outcome per candidate screened. */
  outcomes: UrlOutcome[];
  /** Run-level failures (e.g. a provider outage); non-empty means the run should fail. */
  systemicErrors: string[];
}

/** Consecutive provider failures shared by all workers. */
interface ProviderHealth {
  consecutive: number;
  systemicErrors: string[];
}

/** Count a provider failure; the first time the threshold is reached, record one systemic error. */
function noteProviderFailure(h: ProviderHealth, reason: string): void {
  h.consecutive += 1;
  if (h.consecutive === PROVIDER_OUTAGE_THRESHOLD) {
    h.systemicErrors.push(
      `screening provider unavailable: ${h.consecutive} consecutive extract/screening provider failures (last: ${reason})`,
    );
  }
}

interface Meta { role: string; company: string; posted_date: string }

/** Serialize async work (one shared browser tab must never interleave). */
export function createMutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** Record a screening_blocker for a posting we could not use. */
async function recordBlocker(d: ScreenStageDeps, c: Candidate, blocker: string, reason: string, res: ScreenStageResult): Promise<void> {
  try {
    const profile = c.profiles.find((p) => d.criteria[p]) ?? c.profiles[0] ?? '';
    const out = await d.record({
      run_id: d.runId, url: c.url, role: roleForBlocker(c.title), company: companyFromUrl(c.url),
      profile, verdict: '', screening_blocker: blocker, reason,
    });
    if (out.isError) failOutcome(res, c, `record_screening failed for ${c.url}`);
    else {
      res.blockers += 1;
      const created = !createdFalse(out.content);
      const verdict: Classified = created ? { outcome: 'blocked', detail: blocker } : classifyStored(out.content, profile);
      res.outcomes.push({ url: c.url, ...verdict });
    }
  } catch (err) {
    failOutcome(res, c, `record_screening failed for ${c.url}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** True when a record_screening reply reports an existing record (`created: false`), parsed not pattern-matched. */
function createdFalse(content: string): boolean {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === 'object' && parsed !== null && (parsed as { created?: unknown }).created === false;
  } catch {
    return false;
  }
}

/** Record a candidate-level failure as both an error and the candidate's outcome. */
function failOutcome(res: ScreenStageResult, c: Candidate, text: string): void {
  res.errors.push(text);
  res.outcomes.push({ url: c.url, outcome: 'failed', detail: text });
}

/** One profile's result: its classified outcome and whether later profiles are unnecessary. */
interface ProfileResult {
  stop: boolean;
  verdict: Classified;
}

/** A failed profile result; the text is also pushed to the stage errors. */
function failedProfile(res: ScreenStageResult, text: string): ProfileResult {
  res.errors.push(text);
  return { stop: false, verdict: { outcome: 'failed', detail: text } };
}

/** Parse the screening result into evidence, or return the error text. */
function parseEvidence(screened: { content: string; isError: boolean }): Record<string, unknown> | string {
  if (screened.isError) return screened.content;
  try {
    return JSON.parse(screened.content) as Record<string, unknown>;
  } catch {
    return 'invalid screening evidence';
  }
}

/** Screen one profile and persist its evidence; `stop` is true when no further profiles are needed. */
async function screenProfile(d: ScreenStageDeps, c: Candidate, text: string, meta: Meta, profile: string, res: ScreenStageResult, h: ProviderHealth): Promise<ProfileResult> {
  const args: Record<string, unknown> = {
    url: c.url, role: meta.role, company: meta.company, postingText: text, profile, criteria: d.criteria[profile],
    run_id: d.runId, source: c.channel,
  };
  if (meta.posted_date) args.posted_date = meta.posted_date;
  const screened = await screenPosting(args, d.screeningAdapter, { sleep: d.sleep });
  if (screened.isError && screened.providerFailure) noteProviderFailure(h, screened.content);
  else h.consecutive = 0;
  const evidence = parseEvidence(screened);
  if (typeof evidence === 'string') return failedProfile(res, `${c.url} [${profile}]: ${evidence}`);
  const out = await persistEvidence(args, evidence, d.record);
  if (out.isError) return failedProfile(res, `${c.url} [${profile}]: ${out.content}`);
  const verdict = classifyStored(out.content, profile);
  if (verdict.outcome === 'for_review') res.passes.push({ url: c.url, title: c.title, ...meta, profile, channel: c.channel });
  return { stop: verdict.outcome === 'for_review' || verdict.outcome === 'previously_screened', verdict };
}

/** Screen and record each profile with criteria in order, until a pass or existing coverage. */
async function screenProfiles(d: ScreenStageDeps, c: Candidate, text: string, meta: Meta, res: ScreenStageResult, h: ProviderHealth): Promise<void> {
  const results: ProfileClassified[] = [];
  let current = '';
  try {
    for (const profile of c.profiles) {
      if (!d.criteria[profile]) continue;
      current = profile;
      const r = await screenProfile(d, c, text, meta, profile, res, h);
      results.push({ ...r.verdict, profile });
      if (r.stop) break;
    }
  } catch (err) {
    results.push({ ...failedProfile(res, `${c.url}: ${err instanceof Error ? err.message : String(err)}`).verdict, profile: current });
  }
  const picked = pickOutcome(results, `no criteria for profiles: ${c.profiles.join(', ')}`);
  res.outcomes.push({ url: c.url, ...picked });
}

/** Minimum length of an inline API-feed description to skip Chromium page fetch. */
export const MIN_INLINE_DESCRIPTION_CHARS = 400;

/** Process one candidate end to end. */
async function processCandidate(
  d: ScreenStageDeps,
  fetchOne: (url: string) => Promise<StageFetchResult>,
  c: Candidate,
  res: ScreenStageResult,
  h: ProviderHealth,
): Promise<void> {
  const inline = c.description?.trim() ?? '';
  const fetched: StageFetchResult = inline.length >= MIN_INLINE_DESCRIPTION_CHARS ? { text: inline } : await fetchOne(c.url);
  if ('failed' in fetched) {
    if ('skippedHost' in fetched) {
      res.outcomes.push({ url: c.url, outcome: 'failed', detail: fetched.reason });
      return;
    }
    failOutcome(res, c, `${c.url}: posting could not be loaded: ${fetched.reason}`);
    return;
  }
  if (fetched.unreadable) return recordBlocker(d, c, fetched.blocker, fetched.reason, res);
  const meta = await extractMeta(d.extractAdapter, fetched.text, c.title, { sleep: d.sleep });
  if (!meta.ok && 'failed' in meta) {
    if (meta.provider) noteProviderFailure(h, meta.reason);
    else h.consecutive = 0;
    failOutcome(res, c, `${c.url}: ${meta.reason}`);
    return;
  }
  if (!meta.ok) return recordBlocker(d, c, meta.screening_blocker, meta.reason, res);
  await screenProfiles(d, c, fetched.text, meta.meta, res, h);
}

/**
 * Screen all candidates with bounded concurrency. Browser fetches are
 * serialized; extraction/screening LLM calls run concurrently. With a
 * {@link CandidateQueue}, workers wait while it is empty but still open and
 * finish once it is closed and drained.
 *
 * @param candidates A fixed list, or a queue that may still grow.
 * @returns Actionable passes (in candidate order), blocker count and errors.
 */
export async function screenCandidates(candidates: Candidate[] | CandidateQueue, d: ScreenStageDeps): Promise<ScreenStageResult> {
  const queue = Array.isArray(candidates) ? new CandidateQueue(candidates, false) : candidates;
  const perCandidate: ScreenStageResult[] = [];
  const health: ProviderHealth = { consecutive: 0, systemicErrors: [] };
  const hosts: HostCircuit = { consecutive: new Map(), tripped: new Set(), skipped: new Map() };
  const exclusive = createMutex();
  const fetchOne = (url: string): Promise<StageFetchResult> => exclusive(async () => {
    const host = hostOf(url);
    if (host && hosts.tripped.has(host)) {
      hosts.skipped.set(host, (hosts.skipped.get(host) ?? 0) + 1);
      return { failed: true, skippedHost: host, reason: `host ${host} paused after ${HOST_HTTP_ERROR_TRIP} consecutive HTTP errors` };
    }
    const fetched = await d.fetch(url);
    if (host) {
      if ('failed' in fetched && HTTP_BLOCK_ERROR_RE.test(fetched.reason)) {
        const count = (hosts.consecutive.get(host) ?? 0) + 1;
        hosts.consecutive.set(host, count);
        if (count >= HOST_HTTP_ERROR_TRIP) hosts.tripped.add(host);
      } else {
        hosts.consecutive.set(host, 0);
      }
    }
    return fetched;
  });
  const worker = async (): Promise<void> => {
    for (let c = await queue.take(); c; c = await queue.take()) {
      const res: ScreenStageResult = { passes: [], blockers: 0, errors: [], outcomes: [], systemicErrors: [] };
      perCandidate.push(res);
      try {
        await processCandidate(d, fetchOne, c, res, health);
      } catch (err) {
        const text = `${c.url}: ${err instanceof Error ? err.message : String(err)}`;
        if (res.outcomes.length) res.errors.push(text);
        else failOutcome(res, c, text);
      }
    }
  };
  const cap = d.concurrency ?? SCREEN_CONCURRENCY;
  const width = Math.max(1, queue.isOpen ? cap : Math.min(cap, queue.size));
  await Promise.all(Array.from({ length: width }, worker));
  const hostPauseErrors = [...hosts.skipped.entries()].map(
    ([host, count]) => `${host}: skipped ${count} remaining candidates after ${HOST_HTTP_ERROR_TRIP} consecutive HTTP fetch errors`,
  );
  return {
    passes: perCandidate.flatMap((r) => r.passes),
    blockers: perCandidate.reduce((n, r) => n + r.blockers, 0),
    errors: [...perCandidate.flatMap((r) => r.errors), ...hostPauseErrors],
    outcomes: perCandidate.flatMap((r) => r.outcomes),
    systemicErrors: health.systemicErrors,
  };
}
