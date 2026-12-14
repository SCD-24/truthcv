/**
 * Google `site:` dork handling for `harvest_postings` — recognises a Google
 * search-results page whose query targets a site, and extracts the result
 * links pointing at that site.
 */

import { hostsRelated, stripHash, type ResolvedLink } from './harvestLinks.js';
import type { HarvestedPosting } from './harvestTypes.js';

/** A dork's `site:` target. `pathPrefix` is `''` when no path was given. */
export interface DorkTarget {
  host: string;
  pathPrefix: string;
}

/** Google search hosts: google.<tld> or www.google.<tld>. */
export const GOOGLE_HOST_RE = /^(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;

/** Hosts owned by Google, never a dork result. */
const GOOGLE_OWNED_RE = /(?:^|\.)(?:google\.[a-z.]+|gstatic\.com|googleusercontent\.com|googleapis\.com)$/i;

/** First `site:` token in a query. */
const SITE_TOKEN_RE = /(?:^|\s)site:(\S+)/i;

/** A URL scheme prefix. */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Cap on dork postings returned. */
const MAX_DORK_POSTINGS = 50;

/** Parse a Google search URL's `site:` target, or null when not a dork. */
export function parseDorkTarget(pageUrl: string): DorkTarget | null {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return null;
  }
  if (!GOOGLE_HOST_RE.test(url.hostname) || url.pathname !== '/search') return null;
  const token = SITE_TOKEN_RE.exec(url.searchParams.get('q') ?? '');
  if (!token) return null;
  const bare = token[1].replace(SCHEME_RE, '').toLowerCase();
  const slash = bare.indexOf('/');
  const host = slash === -1 ? bare : bare.slice(0, slash);
  if (host === '') return null;
  const pathPrefix = slash === -1 ? '' : bare.slice(slash).replace(/\/+$/, '');
  return { host, pathPrefix };
}

/** Unwrap a `google.<tld>/url?q=<target>` redirect; else return `href`. */
export function unwrapGoogleRedirect(href: URL): URL {
  if (!GOOGLE_HOST_RE.test(href.hostname) || href.pathname !== '/url') return href;
  const target = href.searchParams.get('q') ?? href.searchParams.get('url');
  if (!target) return href;
  try {
    return new URL(target);
  } catch {
    return href;
  }
}

/** A LinkedIn single-job path: `/jobs/view/[slug-]<digits>`. */
const LINKEDIN_JOB_PATH_RE = /^\/jobs\/view\/(?:[^/]*-)?\d+$/;

/** Whether `host` is linkedin.com or a subdomain. */
function isLinkedInHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'linkedin.com' || lower.endsWith('.linkedin.com');
}

/** Workday tenant hosts: myworkdayjobs.com or a subdomain. */
const WORKDAY_HOST_RE = /(?:^|\.)myworkdayjobs\.com$/i;

/** Path segment of Workday's filter-refresh endpoint, lowercased. */
const WORKDAY_FACET_SEGMENT = 'refreshfacet';

/** Whether `url` is a Workday `/refreshFacet/` filter URL, not a posting. */
function isWorkdayFacetUrl(url: URL): boolean {
  return WORKDAY_HOST_RE.test(url.hostname) && url.pathname.toLowerCase().split('/').includes(WORKDAY_FACET_SEGMENT);
}

/** Whether `url` is a result for `target`. */
function matchesTarget(url: URL, target: DorkTarget): boolean {
  if (GOOGLE_OWNED_RE.test(url.hostname)) return false;
  if (isWorkdayFacetUrl(url)) return false;
  if (!hostsRelated(url.hostname, target.host)) return false;
  const path = url.pathname.toLowerCase().replace(/\/+$/, '');
  if (isLinkedInHost(url.hostname) && !LINKEDIN_JOB_PATH_RE.test(path)) return false;
  if (path === target.pathPrefix) return false;
  return target.pathPrefix === '' || path.startsWith(`${target.pathPrefix}/`);
}

/** Trailing `/apply` or `/application` path segment on ATS apply-form URLs. */
const TRAILING_APPLY_RE = /\/(?:apply|application)\/?$/i;

/** Strip a trailing `/apply` or `/application` segment so Google hits pointing
 * straight at an empty ATS application form resolve to the job posting itself. */
function normalizeDorkUrl(href: URL): URL {
  if (!TRAILING_APPLY_RE.test(href.pathname)) return href;
  const stripped = href.pathname.replace(TRAILING_APPLY_RE, '');
  if (!stripped || stripped === '/') return href;
  const normalized = new URL(href.href);
  normalized.pathname = stripped;
  return normalized;
}

/** Extract links pointing at the dork's `site:` target, deduped. */
export function extractDorkPostings(links: ResolvedLink[], target: DorkTarget): HarvestedPosting[] {
  const seen = new Set<string>();
  const postings: HarvestedPosting[] = [];
  for (const link of links) {
    const url = normalizeDorkUrl(unwrapGoogleRedirect(link.url));
    if (!matchesTarget(url, target)) continue;
    const key = stripHash(url.href);
    if (seen.has(key)) continue;
    seen.add(key);
    postings.push({ url: key, title: link.title.trim(), ats: 'dork-site' });
    if (postings.length >= MAX_DORK_POSTINGS) break;
  }
  return postings;
}
