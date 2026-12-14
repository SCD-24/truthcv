/**
 * Fetch one posting's readable text through the browser (navigate, snapshot,
 * settle while loading, wait a few times while the page is still a thin
 * client-rendered shell). The snapshot is pruned to plain posting text
 * (chrome, urls and refs removed) before measuring and returning. LinkedIn
 * and XING pages additionally wait until their job-details section renders
 * (LinkedIn's "Primary content" region; XING's "About this job" description
 * heading, which hydrates client-side behind a presentation-only consent
 * skeleton while "About the company" and "Similar jobs" already exceed 200
 * chars), and map sign-in redirects to login_required.
 * Returns the text, an explicit unreadable marker (page loaded but unusable),
 * or a failed marker (page could not be loaded at all); never throws.
 */
import { navigateAndSnapshot, settleIfLoading } from '../builtins/harvestNavigate.js';
import type { BrowserToolCall } from '../builtins/harvestTypes.js';
import { pruneSnapshot } from './snapshotPrune.js';
import { findOnwardUrl } from './followOnward.js';

/** A posting whose text could not be read, with the blocker to record. */
export interface UnreadablePosting {
  unreadable: true;
  /** `record_screening` screening_blocker value. */
  blocker: 'unreadable' | 'login_required' | 'not_found' | 'expired';
  reason: string;
}

/** A posting whose text was read. */
export interface ReadablePosting {
  unreadable?: false;
  text: string;
}

/** The posting could not be loaded at all (navigate/snapshot error, transport failure); a run error, not a screening blocker. */
export interface FailedFetch {
  unreadable?: false;
  failed: true;
  reason: string;
}

export type FetchedPosting = ReadablePosting | UnreadablePosting | FailedFetch;

/** Snapshots shorter than this carry no posting body. */
export const MIN_READABLE_CHARS = 200;

/** Phrases marking a sign-in wall instead of a posting. */
const LOGIN_WALL_RE = /\b(sign in to (?:view|continue|apply)|log in to (?:view|continue)|please (?:sign|log) in)\b/i;

/** Page URL header line of a Playwright MCP snapshot. */
const PAGE_URL_RE = /^- Page URL:\s*(\S+)/m;

/** Page URL header of a snapshot that landed on a LinkedIn sign-in page. */
const LINKEDIN_SIGNED_OUT_RE = /^- Page URL:\s*https?:\/\/(?:[\w-]+\.)*linkedin\.com\/(?:(?:authwall|login|uas\/login|signup)(?:[/?#]|\s*$)|checkpoint\/)/im;

/** Page URL header of a snapshot that landed on a XING sign-in page. */
const XING_SIGNED_OUT_RE = /^- Page URL:\s*https?:\/\/(?:login\.xing\.com(?:[/?#]|\s*$)|(?:[\w-]+\.)*xing\.com\/(?:login|start\/signup)(?:[/?#]|\s*$))/im;

/**
 * Whether a raw snapshot's page URL is a LinkedIn sign-in/authwall page.
 *
 * @param snapshot Raw snapshot text.
 */
export function linkedInSignedOut(snapshot: string): boolean {
  return LINKEDIN_SIGNED_OUT_RE.test(snapshot);
}

/**
 * Whether a raw snapshot's page URL is a XING sign-in/signup page.
 *
 * @param snapshot Raw snapshot text.
 */
export function xingSignedOut(snapshot: string): boolean {
  return XING_SIGNED_OUT_RE.test(snapshot);
}

/** Max extra snapshot retries while a page body is still thin. */
export const THIN_SETTLE_ATTEMPTS = 4;

/** Seconds to wait before each thin-page retry. */
export const THIN_SETTLE_SECONDS = 2;

/** Whole-line header markers and column-0 header fields of a Playwright MCP snapshot. */
const HEADER_LINE_RE = /^(?:(?:### Page|### Snapshot|```\w*)\s*$|- (?:Page URL|Page Title|Console):)/;

/**
 * The posting body of a Playwright MCP snapshot: header lines (`### Page`,
 * `### Snapshot`, page URL/title/console lines, code fences) dropped, every
 * `[ref=…]` token stripped, whitespace collapsed. Role/name text is kept.
 *
 * @param snapshot Raw snapshot text.
 */
export function postingBodyText(snapshot: string): string {
  return snapshot
    .split('\n')
    .filter((line) => !HEADER_LINE_RE.test(line))
    .join('\n')
    .replace(/\[ref=[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Line opening LinkedIn's job-details region (localized across common EU locales). */
const PRIMARY_CONTENT_RE = /^(\s*)-\s*region "(?:Primary content|Hauptinhalt|Contenu principal|Contenido principal|Hoofdinhoud|Contenuto principale)"/i;

/** Markers of LinkedIn's job description still loading. */
const LINKEDIN_LOADING_RE = /(?:loading (?:the )?job (?:description|details)|stellenbeschreibung wird geladen|jobdetails werden geladen)/i;

/** Narrow phrases unambiguously indicating a closed or expired job posting. */
const EXPIRED_POSTING_RE = /\b(?:no longer accepting applications|es werden keine bewerbungen mehr angenommen|this (?:job|position|role) (?:has expired|is no longer (?:available|open)|has been (?:closed|filled|removed))|position (?:has been filled|is no longer (?:available|open))|diese stelle ist (?:leider )?nicht mehr verfügbar|diese stellenanzeige ist (?:leider )?nicht mehr (?:aktuell|verfügbar)|bewerbungsfrist ist abgelaufen)\b/i;

/** Narrow phrases unambiguously indicating a 404 / removed posting page. */
const NOT_FOUND_POSTING_RE = /\b(?:404\s*(?:not found|error|page not found)|page not found|job (?:posting )?not found|seite nicht gefunden|we couldn't find (?:the|this) (?:page|job)|the job you(?:'re| are) looking for (?:doesn't exist|could not be found|was not found))\b/i;

/** Reason recorded when a LinkedIn job never rendered. */
const LINKEDIN_UNREADY_REASON = 'LinkedIn job details did not load';

/** Heading opening XING's job-description module in pruned text (English or German UI). */
const XING_DESCRIPTION_HEADING_RE = /^(?:#{1,6}\s+|-\s*'heading\s+")(?:About this job|Über diesen Job|Über diese Stelle|Stellenbeschreibung|Jobbeschreibung):?(?:"|\s*$)/i;

/** Section headings that immediately follow XING's job description slot when it is empty. */
const XING_NEXT_SECTION_RE = /^#{1,6}\s+(?:About the company|Unternehmens-Details|Similar jobs|Ähnliche Jobs|Related jobs|Verwandte Jobs)\b/i;

/** Reason recorded when a XING job description never hydrated past its consent skeleton. */
const XING_UNREADY_REASON = 'XING job details did not load';

type PostingSite = 'linkedin' | 'xing' | null;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** Whether `url` is on `domain` or one of its subdomains. */
function isHost(url: string, domain: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

/**
 * Effective site-specific readiness profile for a snapshot.
 *
 * Uses the snapshot's landed `- Page URL:` when present so redirects off
 * XING/LinkedIn to an employer ATS are not gated on XING/LinkedIn markers,
 * and non-XING redirectors (e.g. aggregators) landing on XING still wait for
 * XING's description to hydrate. Keeps LinkedIn gated on `requestedUrl` so
 * a non-LinkedIn page is never misclassified by an unrelated Page URL line.
 */
function effectiveSite(snapshot: string, requestedUrl: string): PostingSite {
  const landed = PAGE_URL_RE.exec(snapshot)?.[1];
  if (landed && isHost(landed, 'xing.com')) return 'xing';
  if (isHost(requestedUrl, 'xing.com')) return landed ? null : 'xing';
  if (isHost(requestedUrl, 'linkedin.com')) return landed && !isHost(landed, 'linkedin.com') ? null : 'linkedin';
  return null;
}

/**
 * Whether a LinkedIn snapshot has a filled `region "Primary content"` (a more
 * indented line follows it) and no job-details loading marker.
 *
 * @param snapshot Raw snapshot text.
 */
export function linkedInJobReady(snapshot: string): boolean {
  if (LINKEDIN_LOADING_RE.test(snapshot)) return false;
  const lines = snapshot.split('\n');
  const at = lines.findIndex((l) => PRIMARY_CONTENT_RE.test(l));
  if (at === -1) return false;
  const next = lines[at + 1];
  return next !== undefined && next.trim() !== '' && indentOf(next) > indentOf(lines[at]);
}

/**
 * Whether a pruned XING snapshot includes the job description heading with
 * body content underneath it, rather than only the SSR header, "About the
 * company", and "Similar jobs" cards while `[data-testid="third-party-consent-loading"]`
 * is still hydrating.
 *
 * @param pruned Pruned snapshot text (from {@link pruneSnapshot}).
 */
export function xingJobReady(pruned: string): boolean {
  const lines = pruned.split('\n');
  const at = lines.findIndex((l) => XING_DESCRIPTION_HEADING_RE.test(l.trim()));
  if (at === -1) return false;
  const next = lines.slice(at + 1).find((l) => l.trim() !== '');
  return next !== undefined && !XING_NEXT_SECTION_RE.test(next.trim());
}

function siteSignedOut(snapshot: string, site: PostingSite): boolean {
  if (site === 'linkedin') return linkedInSignedOut(snapshot);
  if (site === 'xing') return xingSignedOut(snapshot);
  return false;
}

function siteJobReady(raw: string, pruned: string, site: PostingSite): boolean {
  if (site === 'linkedin') return linkedInJobReady(raw);
  if (site === 'xing') return xingJobReady(pruned);
  return true;
}

function siteUnreadyReason(site: Exclude<PostingSite, null>): string {
  return site === 'linkedin' ? LINKEDIN_UNREADY_REASON : XING_UNREADY_REASON;
}

/** Length of pruned text with whitespace runs collapsed (the API's measure). */
function readableLength(pruned: string): number {
  return pruned.replace(/\s+/g, ' ').trim().length;
}

/** Detect compact, unambiguous 404 or expired posting pages so we stop waiting and record an accurate blocker. */
function detectTerminalPosting(pruned: string): UnreadablePosting | null {
  const length = readableLength(pruned);
  if (length < MIN_READABLE_CHARS * 6 && EXPIRED_POSTING_RE.test(pruned)) {
    return { unreadable: true, blocker: 'expired', reason: 'posting is closed or expired' };
  }
  if (length < MIN_READABLE_CHARS * 4 && NOT_FOUND_POSTING_RE.test(pruned)) {
    return { unreadable: true, blocker: 'not_found', reason: 'posting page not found (404)' };
  }
  return null;
}

/** Whether `pruned` is an unambiguous sign-in wall that should stop waiting. */
function isShortSignInWall(pruned: string, site: PostingSite): boolean {
  if (!LOGIN_WALL_RE.test(pruned)) return false;
  const length = readableLength(pruned);
  return site === null ? length < MIN_READABLE_CHARS * 5 : length < MIN_READABLE_CHARS;
}

/** Whether the page text is settled enough to stop waiting. */
function isSettled(raw: string, pruned: string, site: PostingSite): boolean {
  if (readableLength(pruned) < MIN_READABLE_CHARS) return false;
  return siteJobReady(raw, pruned, site);
}

/**
 * Re-snapshot a thin (or unready LinkedIn/XING), non-login page up to THIN_SETTLE_ATTEMPTS times.
 * Returns the settled text, or `{ error }` when a retry snapshot errors or a call throws.
 */
async function settleIfThin(call: BrowserToolCall, snapshot: string, requestedUrl: string): Promise<string | { error: string }> {
  let text = snapshot;
  for (let i = 0; i < THIN_SETTLE_ATTEMPTS; i++) {
    const site = effectiveSite(text, requestedUrl);
    if (siteSignedOut(text, site)) return text;
    const pruned = pruneSnapshot(text);
    if (detectTerminalPosting(pruned) || isShortSignInWall(pruned, site) || isSettled(text, pruned, site)) break;
    try {
      await call('browser_wait_for', { time: THIN_SETTLE_SECONDS });
      const snap = await call('browser_snapshot', {});
      if (snap.isError) return { error: snap.content };
      text = snap.content;
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return text;
}

const signInWall: UnreadablePosting = { unreadable: true, blocker: 'login_required', reason: 'sign-in wall' };

/** Classify the settled raw snapshot as readable text or an unreadable marker. */
function judgePosting(raw: string, requestedUrl: string): FetchedPosting {
  const site = effectiveSite(raw, requestedUrl);
  if (siteSignedOut(raw, site)) return signInWall;
  const text = pruneSnapshot(raw);
  const terminal = detectTerminalPosting(text);
  if (terminal) return terminal;
  const wall = LOGIN_WALL_RE.test(text);
  const length = readableLength(text);
  if (length < MIN_READABLE_CHARS && wall) return signInWall;
  if (site !== null && !siteJobReady(raw, text, site)) {
    return { unreadable: true, blocker: 'unreadable', reason: siteUnreadyReason(site) };
  }
  if (length < MIN_READABLE_CHARS) {
    return { unreadable: true, blocker: 'unreadable', reason: 'page had no readable posting text' };
  }
  return wall && length < MIN_READABLE_CHARS * 5 ? signInWall : { text };
}

/** Reason for a thin page whose onward link could not be found or followed. */
const NO_ONWARD_REASON = 'page had no readable posting text (intermediate page; onward link not found)';

/** Reason `judgePosting` gives a thin generic page. */
const THIN_REASON = 'page had no readable posting text';

/**
 * For a thin page, follow its onward link ONCE and judge the landing page;
 * on no link or any failure return the unreadable result with {@link NO_ONWARD_REASON}.
 */
async function followOnwardOnce(call: BrowserToolCall, raw: string, url: string, thin: UnreadablePosting): Promise<FetchedPosting> {
  const failed = { ...thin, reason: NO_ONWARD_REASON };
  const target = findOnwardUrl(raw, url);
  if (!target) return failed;
  const nav = await navigateAndSnapshot(call, target);
  if ('error' in nav) return failed;
  const next = await settleIfThin(call, await settleIfLoading(call, nav.snapshot), target);
  return typeof next === 'string' ? judgePosting(next, target) : failed;
}

/**
 * Navigate to `url` and return its readable text.
 *
 * @param call Browser tool caller (allow-listed by tools.ts in production).
 * @param url The posting URL.
 */
export async function fetchPosting(call: BrowserToolCall, url: string): Promise<FetchedPosting> {
  try {
    const nav = await navigateAndSnapshot(call, url);
    if ('error' in nav) return { failed: true, reason: nav.error };
    const raw = await settleIfThin(call, await settleIfLoading(call, nav.snapshot), url);
    if (typeof raw !== 'string') return { failed: true, reason: raw.error };
    const judged = judgePosting(raw, url);
    if (judged.unreadable && judged.blocker === 'unreadable' && judged.reason === THIN_REASON) {
      return await followOnwardOnce(call, raw, url, judged);
    }
    return judged;
  } catch (err) {
    return { failed: true, reason: err instanceof Error ? err.message : String(err) };
  }
}
