import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { harvestPostings, harvestPostingsTool, type BrowserToolCall, type BrowserToolResult } from '../harvestPostings.js';

/** A greenhouse-shaped posting link line, as `browser_snapshot` might render it. */
const GREENHOUSE_LINK =
  '- link "Senior Backend Engineer" [ref=e10]: https://boards.greenhouse.io/acme/jobs/123456';
/** A lever-shaped posting link line. */
const LEVER_LINK = '- link "Product Manager" [ref=e11]: https://jobs.lever.co/acme/abc-123-def';
/** An ashby-shaped posting link line. */
const ASHBY_LINK = '- link "Staff Designer" [ref=e12]: https://jobs.ashbyhq.com/acme/xyz-789';
/** A personio-shaped posting link line. */
const PERSONIO_LINK = '- link "Data Analyst" [ref=e13]: https://acme.jobs.personio.de/job/9001';
/** A link whose URL matches no known ATS shape — must never be extracted. */
const UNKNOWN_LINK = '- link "Mystery Role" [ref=e14]: https://example.com/careers/mystery-role';

/** Silence (and reset) the module's `harvest_postings.mode` stderr line
 * around every test, so a real harness run's stderr stays readable — the
 * tests that check the mode line install their own local spy on top. */
beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Build a stub {@link BrowserToolCall} from a map of toolName -> canned result
 * (or a function of the call args), recording every call made. */
function stubBrowserCall(
  handlers: Record<string, BrowserToolResult | ((args: Record<string, unknown>) => BrowserToolResult)>,
  calls: { toolName: string; args: Record<string, unknown> }[] = [],
): BrowserToolCall {
  return async (toolName, args) => {
    calls.push({ toolName, args });
    const handler = handlers[toolName];
    if (!handler) return { content: `no stub for ${toolName}`, isError: true };
    return typeof handler === 'function' ? handler(args) : handler;
  };
}

/** A single-board request with no keyword typing needed. */
function board(name: string, url: string): { board: string; url: string } {
  return { board: name, url };
}

/** The standard tab-tool stub set for a single, uncontested board: one tab,
 * index 0, that never closes mid-test. `browser_tab_list` reports the same
 * (parseable) content on every call, including this invocation's own
 * upfront tab-listing probe. */
function singleTabHandlers(snapshotContent: string): Record<string, BrowserToolResult> {
  return {
    browser_navigate: { content: 'ok', isError: false },
    browser_snapshot: { content: snapshotContent, isError: false },
  };
}

describe('harvestPostingsTool definition', () => {
  it('is named harvest_postings and requires boards', () => {
    expect(harvestPostingsTool.name).toBe('harvest_postings');
    expect(harvestPostingsTool.inputSchema.required).toEqual(['boards']);
  });

  it('accepts a location argument', () => {
    const properties = harvestPostingsTool.inputSchema.properties as { boards?: { items?: { properties?: object } } };
    expect(properties.boards?.items?.properties).toHaveProperty('location');
  });
});

describe('harvestPostings: postings found (outcome "searched", matches record_discovery_coverage status)', () => {
  it('extracts postings from a stubbed browser tool surface by URL shape', async () => {
    const snapshot = [GREENHOUSE_LINK, LEVER_LINK, ASHBY_LINK, PERSONIO_LINK, UNKNOWN_LINK].join('\n');
    const call = stubBrowserCall(singleTabHandlers(snapshot));

    const result = await harvestPostings({ boards: [board('Acme Careers', 'https://acme.example/jobs')] }, call);

    expect(result.isError).toBe(false);
    const { results } = JSON.parse(result.content);
    expect(results).toHaveLength(1);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].tier).toBe('harvest');
    expect(results[0].postings).toHaveLength(4);
    expect(results[0].postings.map((p: { ats: string }) => p.ats).sort()).toEqual([
      'ashby',
      'greenhouse',
      'lever',
      'personio',
    ]);
    // The unrecognised URL shape is never extracted.
    expect(results[0].postings.some((p: { url: string }) => p.url.includes('mystery-role'))).toBe(false);
  });

  it('de-duplicates the same posting URL seen twice', async () => {
    const snapshot = [GREENHOUSE_LINK, GREENHOUSE_LINK].join('\n');
    const call = stubBrowserCall(singleTabHandlers(snapshot));

    const result = await harvestPostings({ boards: [board('Acme', 'https://acme.example/jobs')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].postings).toHaveLength(1);
  });

  it('extracts real postings even past an incidental reCAPTCHA footer notice', async () => {
    // The standard Google reCAPTCHA footer, present on many ATS board pages,
    // must never suppress genuinely extractable postings on the same page.
    const snapshot = [
      GREENHOUSE_LINK,
      LEVER_LINK,
      'This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.',
    ].join('\n');
    const call = stubBrowserCall(singleTabHandlers(snapshot));

    const result = await harvestPostings({ boards: [board('Acme', 'https://acme.example/jobs')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].postings).toHaveLength(2);
  });
});

describe('harvestPostings: blocked vs empty, reported distinctly', () => {
  it('reports blocked with blockKind "wall", never empty, when the page shows a CAPTCHA challenge', async () => {
    const call = stubBrowserCall(singleTabHandlers('Please complete the CAPTCHA to continue.'));

    const result = await harvestPostings({ boards: [board('Blocked Board', 'https://board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('wall');
    expect(results[0].tier).toBe('');
    expect(results[0].postings).toEqual([]);
    expect(results[0].rawSnapshot).toBeUndefined();
  });

  it('does not misclassify an incidental reCAPTCHA footer notice as blocked when nothing else was extractable', async () => {
    const call = stubBrowserCall(
      singleTabHandlers('This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.'),
    );

    const result = await harvestPostings({ boards: [board('Odd Board', 'https://board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    // Ambiguous, not blocked or empty: the tier-3 last resort, with the raw snapshot attached.
    expect(results[0].outcome).toBe('needs_review');
    expect(results[0].blockKind).toBeUndefined();
    expect(results[0].rawSnapshot).toContain('reCAPTCHA');
  });

  it('reports blocked with blockKind "unreachable", distinct from a bot wall, when navigation fails with a confirmed DNS error', async () => {
    const call = stubBrowserCall({
      browser_tab_new: { content: '[0]', isError: false },
      browser_tab_list: { content: '[0] about:blank', isError: false },
      browser_tab_select: { content: 'ok', isError: false },
      browser_navigate: { content: 'net::ERR_NAME_NOT_RESOLVED', isError: true },
      browser_tab_close: { content: 'ok', isError: false },
    });

    const result = await harvestPostings({ boards: [board('Down Board', 'https://dead-board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('unreachable');
    expect(results[0].note).toContain('unreachable');
  });

  it('retries once on a timeout, then classifies normally when the retry succeeds', async () => {
    let navigateCalls = 0;
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(
      {
        browser_tab_new: { content: '[0]', isError: false },
        browser_tab_list: { content: '[0] about:blank', isError: false },
        browser_tab_select: { content: 'ok', isError: false },
        browser_navigate: () => {
          navigateCalls += 1;
          return navigateCalls === 1
            ? { content: 'page.goto: Timeout 30000ms exceeded.', isError: true }
            : { content: 'ok', isError: false };
        },
        browser_snapshot: { content: GREENHOUSE_LINK, isError: false },
        browser_tab_close: { content: 'ok', isError: false },
      },
      calls,
    );

    const result = await harvestPostings({ boards: [board('Slow Board', 'https://slow-board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(calls.filter((c) => c.toolName === 'browser_navigate')).toHaveLength(2);
  });

  it('retries once after a short settle wait when navigation is interrupted by a prior SPA navigation', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    let navigateCalls = 0;
    const call = stubBrowserCall(
      {
        browser_tab_new: { content: '[0]', isError: false },
        browser_tab_list: { content: '[0] about:blank', isError: false },
        browser_tab_select: { content: 'ok', isError: false },
        browser_wait_for: { content: 'ok', isError: false },
        browser_navigate: () => {
          navigateCalls += 1;
          return navigateCalls === 1
            ? { content: 'Error: Navigation to "https://spa.example/search" is interrupted by another navigation to "https://spa.example/jobs/1"', isError: true }
            : { content: 'ok', isError: false };
        },
        browser_snapshot: { content: GREENHOUSE_LINK, isError: false },
        browser_tab_close: { content: 'ok', isError: false },
      },
      calls,
    );

    const result = await harvestPostings({ boards: [board('SPA Board', 'https://spa.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(calls.filter((c) => c.toolName === 'browser_navigate')).toHaveLength(2);
    expect(calls.some((c) => c.toolName === 'browser_wait_for')).toBe(true);
  });

  it('reports blocked with blockKind "timeout" when navigation times out twice in a row', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(
      {
        browser_tab_new: { content: '[0]', isError: false },
        browser_tab_list: { content: '[0] about:blank', isError: false },
        browser_tab_select: { content: 'ok', isError: false },
        browser_navigate: { content: 'page.goto: Timeout 30000ms exceeded.', isError: true },
        browser_tab_close: { content: 'ok', isError: false },
      },
      calls,
    );

    const result = await harvestPostings({ boards: [board('Slow Board', 'https://slow-board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('timeout');
    expect(results[0].note).toContain('navigation timed out twice');
    expect(calls.filter((c) => c.toolName === 'browser_navigate')).toHaveLength(2);
  });

  it('reports blockKind "unreachable" (not "timeout") when the retry itself is a confirmed DNS/connection failure', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    let navigateCalls = 0;
    const call = stubBrowserCall(
      {
        browser_tab_new: { content: '[0]', isError: false },
        browser_tab_list: { content: '[0] about:blank', isError: false },
        browser_tab_select: { content: 'ok', isError: false },
        browser_navigate: () => {
          navigateCalls += 1;
          return navigateCalls === 1
            ? { content: 'page.goto: Timeout 30000ms exceeded.', isError: true }
            : { content: 'net::ERR_DNS_TIMED_OUT: page did not load', isError: true };
        },
        browser_tab_close: { content: 'ok', isError: false },
      },
      calls,
    );

    const result = await harvestPostings({ boards: [board('Slow Board', 'https://slow-board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('unreachable');
    expect(calls.filter((c) => c.toolName === 'browser_navigate')).toHaveLength(2);
  });

  it('reports blocked with blockKind "unreachable" and only ONE navigate call for a confirmed DNS failure, never retrying', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(
      {
        browser_tab_new: { content: '[0]', isError: false },
        browser_tab_list: { content: '[0] about:blank', isError: false },
        browser_tab_select: { content: 'ok', isError: false },
        browser_navigate: { content: 'net::ERR_NAME_NOT_RESOLVED', isError: true },
        browser_tab_close: { content: 'ok', isError: false },
      },
      calls,
    );

    const result = await harvestPostings({ boards: [board('Dead Board', 'https://dead-board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('unreachable');
    expect(calls.filter((c) => c.toolName === 'browser_navigate')).toHaveLength(1);
  });

  it('reports empty when the board explicitly states no matches', async () => {
    const call = stubBrowserCall(singleTabHandlers('Sorry, no jobs found for your search.'));

    const result = await harvestPostings({ boards: [board('Quiet Board', 'https://board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('empty');
    expect(results[0].tier).toBe('');
    expect(results[0].rawSnapshot).toBeUndefined();
  });

  it('does not treat "30 results" as an explicit zero-results empty, and still offers the tier-3 fallback', async () => {
    // The exact substring bug: "0 results" used to match inside "30 results",
    // producing a clean `empty` that also suppressed the raw-snapshot fallback
    // for a page that visibly has content whose links are not ATS-shaped.
    const call = stubBrowserCall(singleTabHandlers('Showing 30 results for "engineer".\n' + UNKNOWN_LINK));

    const result = await harvestPostings({ boards: [board('Busy Board', 'https://board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('needs_review');
    expect(results[0].rawSnapshot).toContain('30 results');
  });

  it('reports needs_review with the raw snapshot attached (tier-3 last resort) when content exists but nothing matched', async () => {
    const call = stubBrowserCall(singleTabHandlers('A page full of content but no known ATS links.'));

    const result = await harvestPostings({ boards: [board('Odd Board', 'https://board.example/search')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('needs_review');
    expect(results[0].rawSnapshot).toContain('no known ATS links');
  });
});

describe('harvestPostings: postingUrlPattern', () => {
  it('extracts via the board posting-link pattern when its native links match', async () => {
    const snapshot = [
      '- link "Board Native Posting" [ref=e1]: https://employer.example/job/9001',
      '- link "Unrelated nav link" [ref=e2]: https://employer.example/about',
    ].join('\n');
    const call = stubBrowserCall(singleTabHandlers(snapshot));

    const result = await harvestPostings(
      { boards: [{ board: 'Employer', url: 'https://employer.example/careers', postingUrlPattern: 'https://employer.example/job/*' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].tier).toBe('harvest');
    expect(results[0].postings).toEqual([{ url: 'https://employer.example/job/9001', title: 'Board Native Posting', ats: 'board-pattern' }]);
  });
});

describe('harvestPostings: a consent/bot-check phrase over real content is never data loss', () => {
  it('attaches the raw snapshot and reports needs_review (never blocked) for a consent banner sitting over 20 non-ATS job links', async () => {
    // An employer's own careers site — the common case for a direct board —
    // whose links are never ATS-shaped, with a cookie-consent banner on top.
    // Deliberately NOT job-listing-shaped by the same-site heuristic either
    // (no jobs/careers/... path segment) — this test is specifically about
    // the tier-3 last-resort case where NO tier extracts anything.
    const links = Array.from(
      { length: 20 },
      (_, i) => `- link "Role ${i}" [ref=e${i}]: https://employer.example/updates/role-${i}`,
    ).join('\n');
    const snapshot = `We value your privacy - Accept all cookies\n${links}`;
    const call = stubBrowserCall(singleTabHandlers(snapshot));

    const result = await harvestPostings({ boards: [board('Employer Careers', 'https://employer.example/careers')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('needs_review');
    expect(results[0].blockKind).toBeUndefined();
    expect(results[0].postings).toEqual([]);
    expect(results[0].rawSnapshot).toBeDefined();
    expect(results[0].rawSnapshot).toContain('Role 0');
    expect(results[0].rawSnapshot).toContain('Role 19');
  });
});

describe('harvestPostings: structural wall detection beyond the literal phrase list', () => {
  const cases: { name: string; snapshot: string; blockKind: 'login' | 'wall' }[] = [
    { name: 'a sign-in gate phrased "Sign in to continue to Jobs"', snapshot: 'Sign in to continue to Jobs', blockKind: 'login' },
    { name: 'a sign-in gate phrased "Create an account or log in"', snapshot: 'Create an account or log in', blockKind: 'login' },
    { name: 'a GDPR consent modal with no other content', snapshot: 'We value your privacy - Accept all cookies', blockKind: 'wall' },
    { name: 'a Cloudflare bot-check interstitial', snapshot: 'Please wait while we check your browser before continuing...', blockKind: 'wall' },
  ];

  for (const { name, snapshot, blockKind } of cases) {
    it(`classifies ${name} as blocked (${blockKind}), never empty, with no raw snapshot`, async () => {
      const call = stubBrowserCall(singleTabHandlers(snapshot));

      const result = await harvestPostings({ boards: [board('Walled Board', 'https://board.example/search')] }, call);

      const { results } = JSON.parse(result.content);
      expect(results[0].outcome).toBe('blocked');
      expect(results[0].blockKind).toBe(blockKind);
      expect(results[0].rawSnapshot).toBeUndefined();
    });
  }
});

describe('harvestPostings: never navigates a sign-in/login URL', () => {
  it('refuses a board whose url is itself a sign-in page, without calling browser_navigate', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(singleTabHandlers(GREENHOUSE_LINK), calls);

    const result = await harvestPostings(
      { boards: [board('Login Board', 'https://board.example/users/sign-in?next=/jobs')] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('login');
    expect(results[0].note).toContain('refused');
    expect(calls.some((c) => c.toolName === 'browser_navigate')).toBe(false);
  });

  it('refuses a Rails/Devise-style /users/sign_in (underscore) URL', async () => {
    const call = stubBrowserCall(singleTabHandlers(GREENHOUSE_LINK));

    const result = await harvestPostings({ boards: [board('Rails Board', 'https://board.example/users/sign_in')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('login');
  });

  it('refuses a URL whose query string names a login action (?action=login)', async () => {
    const call = stubBrowserCall(singleTabHandlers(GREENHOUSE_LINK));

    const result = await harvestPostings({ boards: [board('Query Login Board', 'https://board.example/account?action=login')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('login');
  });

  it('still harvests a board whose url merely mentions "login" outside a path segment boundary', async () => {
    // Guards the false-positive side: an ordinary board path must not be
    // refused just because it contains letters resembling a sign-in term.
    const call = stubBrowserCall(singleTabHandlers(GREENHOUSE_LINK));

    const result = await harvestPostings({ boards: [board('Acme', 'https://acme.example/jobs?ref=loginpage-promo')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
  });
});

describe('harvestPostings: search box typing', () => {
  it('types keywords into a detected search box and re-snapshots for postings', async () => {
    const firstSnapshot = '- searchbox "Search jobs" [ref=e5]';
    const secondSnapshot = GREENHOUSE_LINK;
    let snapshotCalls = 0;
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(
      {
        browser_tab_new: { content: '[0]', isError: false },
        browser_tab_list: { content: '[0] https://acme.example/jobs', isError: false },
        browser_tab_select: { content: 'ok', isError: false },
        browser_navigate: { content: 'ok', isError: false },
        browser_snapshot: () => {
          snapshotCalls += 1;
          return { content: snapshotCalls === 1 ? firstSnapshot : secondSnapshot, isError: false };
        },
        browser_type: { content: 'ok', isError: false },
        browser_tab_close: { content: 'ok', isError: false },
      },
      calls,
    );

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'backend engineer' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    const typeCall = calls.find((c) => c.toolName === 'browser_type');
    expect(typeCall?.args).toMatchObject({ ref: 'e5', text: 'backend engineer', submit: true });
  });

  it('falls back to the original snapshot when no search box is found', async () => {
    const call = stubBrowserCall(singleTabHandlers(GREENHOUSE_LINK));

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'backend engineer' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
  });

  it('classifies on the POST-search snapshot when search submit navigates to a different path', async () => {
    const preSearchSnapshot = ['- searchbox "Search jobs" [ref=e5]', UNKNOWN_LINK].join('\n');
    let currentUrl = '';
    const call: BrowserToolCall = async (toolName, args) => {
      if (toolName === 'browser_navigate') {
        currentUrl = String(args.url ?? '');
        return { content: 'ok', isError: false };
      }
      if (toolName === 'browser_type') {
        currentUrl = 'https://careers.acme.com/search?q=backend';
        return { content: 'ok', isError: false };
      }
      if (toolName === 'browser_snapshot') {
        return { content: currentUrl.includes('/search') ? GREENHOUSE_LINK : preSearchSnapshot, isError: false };
      }
      return { content: 'ok', isError: false };
    };

    const result = await harvestPostings(
      { boards: [{ board: 'Acme Careers', url: 'https://careers.acme.com/jobs', keywords: 'backend' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].postings.some((p: { ats: string }) => p.ats === 'greenhouse')).toBe(true);
  });

  it('a submit that never visibly changes the page (even after waiting) classifies needs_review, noting the search was never confirmed submitted', async () => {
    // Every browser_snapshot call returns text identical except for its
    // [ref=...] token — exercising both the "keeps waiting once" behaviour
    // and that a ref-only difference is correctly treated as unchanged.
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    let snapshotCalls = 0;
    const call = stubBrowserCall(
      {
        ...singleTabHandlers(''),
        browser_type: { content: 'ok', isError: false },
        browser_snapshot: () => {
          snapshotCalls += 1;
          return { content: `- searchbox "Search jobs" [ref=e${snapshotCalls}]\n${UNKNOWN_LINK}`, isError: false };
        },
      },
      calls,
    );

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'backend' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('needs_review');
    expect(results[0].note).toContain('search not submitted: submit did not change the page');
    expect(calls.filter((c) => c.toolName === 'browser_wait_for')).toHaveLength(1);
    // navigate snapshot + post-submit snapshot + post-wait snapshot.
    expect(snapshotCalls).toBe(3);
  });

  it('a snapshot differing only by the keywords typed into the search box still counts as not submitted', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    let snapshotCalls = 0;
    const call = stubBrowserCall(
      {
        ...singleTabHandlers(''),
        browser_type: { content: 'ok', isError: false },
        browser_snapshot: () => {
          snapshotCalls += 1;
          const value = snapshotCalls === 1 ? '' : ': backend';
          return { content: `- searchbox "Search jobs" [ref=e${snapshotCalls}]${value}\n${UNKNOWN_LINK}`, isError: false };
        },
      },
      calls,
    );

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'backend' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('needs_review');
    expect(results[0].note).toContain('search not submitted: submit did not change the page');
    expect(calls.filter((c) => c.toolName === 'browser_wait_for')).toHaveLength(1);
  });

  it('a submit that only changes the page after waiting classifies from the settled snapshot, unannotated', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    let waited = false;
    let refCounter = 0;
    const call = stubBrowserCall(
      {
        ...singleTabHandlers(''),
        browser_type: { content: 'ok', isError: false },
        browser_wait_for: () => {
          waited = true;
          return { content: 'ok', isError: false };
        },
        browser_snapshot: () => {
          if (waited) return { content: GREENHOUSE_LINK, isError: false };
          refCounter += 1;
          return { content: `- searchbox "Search jobs" [ref=e${refCounter}]\n${UNKNOWN_LINK}`, isError: false };
        },
      },
      calls,
    );

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'backend' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(waited).toBe(true);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].note ?? '').not.toContain('search not submitted');
    expect(calls.filter((c) => c.toolName === 'browser_wait_for')).toHaveLength(1);
  });

  it('no detected search box classifies needs_review, noting why the search was never submitted', async () => {
    const call = stubBrowserCall(singleTabHandlers(UNKNOWN_LINK));

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'backend' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('needs_review');
    expect(results[0].note).toContain('search not submitted: no keyword search box detected');
  });

  it('a failed keyword browser_type classifies needs_review, noting the failure', async () => {
    const call = stubBrowserCall({
      ...singleTabHandlers(`- searchbox "Search jobs" [ref=e5]\n${UNKNOWN_LINK}`),
      browser_type: { content: 'type failed', isError: true },
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'backend' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('needs_review');
    expect(results[0].note).toContain('search not submitted: keyword browser_type failed');
  });
});

describe('harvestPostings: serial harvesting over the single shared tab', () => {
  it('harvests every board serially in the single shared tab, calling no tab tool, with the same result shape', async () => {
    const boards = ['One', 'Two', 'Three'].map((name, i) => board(name, `https://board${i}.example/jobs`));
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    });
    const call = stubBrowserCall(
      {
        browser_navigate: { content: 'ok', isError: false },
        browser_snapshot: { content: GREENHOUSE_LINK, isError: false },
      },
      calls,
    );

    const result = await harvestPostings({ boards }, call);
    stderrSpy.mockRestore();

    expect(result.isError).toBe(false);
    const { results } = JSON.parse(result.content);
    expect(results).toHaveLength(3);
    expect(results.every((r: { outcome: string; tier: string }) => r.outcome === 'searched' && r.tier === 'harvest')).toBe(
      true,
    );
    // No tab tool is ever called.
    expect(calls.some((c) => c.toolName.startsWith('browser_tab_'))).toBe(false);
    expect(calls.filter((c) => c.toolName === 'browser_navigate')).toHaveLength(3);
    // The mode is logged, without any page content in the line.
    expect(stderrLines.some((line) => line.includes('"mode":"serial"'))).toBe(true);
    expect(stderrLines.every((line) => !line.includes(GREENHOUSE_LINK))).toBe(true);
  });

  it('confines one board\'s thrown transport error to that board, without discarding the others', async () => {
    const boards = ['One', 'Two', 'Three'].map((name, i) => board(name, `https://board${i}.example/jobs`));
    const call: BrowserToolCall = async (toolName, args) => {
      if (toolName === 'browser_navigate' && (args.url as string).includes('board1')) {
        throw new Error('mcp connection lost');
      }
      if (toolName === 'browser_navigate') return { content: 'ok', isError: false };
      return { content: GREENHOUSE_LINK, isError: false };
    };

    const result = await harvestPostings({ boards }, call);

    expect(result.isError).toBe(false);
    const { results } = JSON.parse(result.content);
    expect(results).toHaveLength(3);
    expect(results[0].outcome).toBe('searched');
    expect(results[1].outcome).toBe('blocked');
    expect(results[1].note).toContain('mcp connection lost');
    // A thrown, confined failure carries no blockKind — it is an internal
    // tool failure, not a signal read from the page.
    expect(results[1].blockKind).toBeUndefined();
    expect(results[2].outcome).toBe('searched');
  });
});

describe('harvestPostings: argument validation and error handling', () => {
  it('returns isError when boards is missing or empty', async () => {
    const call = vi.fn();
    const result = await harvestPostings({}, call as unknown as BrowserToolCall);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('boards');
    expect(call).not.toHaveBeenCalled();
  });

  it('drops malformed board entries and keeps valid ones', async () => {
    const call = stubBrowserCall(singleTabHandlers(GREENHOUSE_LINK));

    const result = await harvestPostings({ boards: [{ board: '' }, board('Valid', 'https://valid.example')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results).toHaveLength(1);
    expect(results[0].board).toBe('Valid');
  });

  it('accepts a location argument, harvesting normally when the page has no location field', async () => {
    const call = stubBrowserCall(singleTabHandlers(GREENHOUSE_LINK));

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
  });

  it('never throws when the top-level browser call throws before any board starts, returning isError instead', async () => {
    const call: BrowserToolCall = async () => {
      throw new Error('mcp connection lost');
    };

    const result = await harvestPostings({ boards: [board('Acme', 'https://acme.example')] }, call);

    // The degraded serial path still confines the failure per-board rather
    // than surfacing it as a whole-call isError, since harvestOneBoardSafely
    // catches it — this call is never itself an isError result.
    expect(result.isError).toBe(false);
    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].note).toContain('mcp connection lost');
  });
});

describe('harvestPostings: location field control-search flow', () => {
  /** Field lines: a keyword box and a location box, in the given order —
   * used to test that ordering never matters (case 7). */
  function fieldLines(order: 'kw-first' | 'loc-first' = 'kw-first'): string {
    const kw = '- textbox "Keywords" [ref=kw]';
    const loc = '- textbox "Location" [ref=loc]';
    return `${order === 'kw-first' ? kw : loc}\n${order === 'kw-first' ? loc : kw}\n`;
  }

  /** A stateful fake single-tab browser driving the location-control flow:
   * `resultFor(kw, loc)` decides what each snapshot shows for the CURRENT
   * typed keywords/location, reset to '' on every `browser_navigate`. */
  function makeLocationBrowser(
    resultFor: (kw: string, loc: string) => 'postings' | 'zero' | 'rejected',
    order: 'kw-first' | 'loc-first' = 'kw-first',
  ): { call: BrowserToolCall; calls: { toolName: string; args: Record<string, unknown> }[] } {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    let kw = '';
    let loc = '';
    function snapshotText(): string {
      const outcome = resultFor(kw, loc);
      if (outcome === 'postings') return fieldLines(order) + GREENHOUSE_LINK;
      if (outcome === 'rejected') return fieldLines(order) + 'Invalid location entered.';
      return fieldLines(order) + 'No jobs found.';
    }
    const call = stubBrowserCall(
      {
        browser_navigate: () => {
          kw = '';
          loc = '';
          return { content: 'ok', isError: false };
        },
        browser_snapshot: () => ({ content: snapshotText(), isError: false }),
        browser_type: (args) => {
          const ref = args.ref as string;
          if (ref === 'kw') kw = args.text as string;
          if (ref === 'loc') loc = args.text as string;
          return { content: 'ok', isError: false };
        },
      },
      calls,
    );
    return { call, calls };
  }

  it('(1) types the location on the location ref and keywords on the keyword ref, returning searched', async () => {
    const { call, calls } = makeLocationBrowser((kw, loc) => (kw === 'eng' && loc === 'Berlin' ? 'postings' : 'zero'));

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    const typeCalls = calls.filter((c) => c.toolName === 'browser_type');
    expect(typeCalls).toContainEqual({ toolName: 'browser_type', args: expect.objectContaining({ ref: 'loc', text: 'Berlin', submit: false }) });
    expect(typeCalls).toContainEqual({ toolName: 'browser_type', args: expect.objectContaining({ ref: 'kw', text: 'eng', submit: true }) });
  });

  it('(2) with no location field, zero results classify empty with no control navigate issued', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(
      {
        browser_navigate: { content: 'ok', isError: false },
        browser_snapshot: { content: '- textbox "Keywords" [ref=kw]\nNo jobs found.', isError: false },
        browser_type: { content: 'ok', isError: false },
      },
      calls,
    );

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('empty');
    expect(calls.filter((c) => c.toolName === 'browser_navigate')).toHaveLength(1);
  });

  it('(3) a zero combined search whose control search confirms the location classifies empty, naming it', async () => {
    const { call } = makeLocationBrowser((kw, loc) => (kw === '' && loc === 'Berlin' ? 'postings' : 'zero'));

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('empty');
    expect(results[0].note).toBe('search ran; zero matches; location "Berlin" confirmed recognised by a location-only control search');
  });

  it('(4) retries the German alias when the English control comes back zero, and the alias search finds postings', async () => {
    const { call } = makeLocationBrowser((kw, loc) => (kw === 'eng' && loc === 'Deutschland' ? 'postings' : 'zero'));

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Germany' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
  });

  it('(5) blocks with blockKind location when every candidate is empty/rejected', async () => {
    const { call } = makeLocationBrowser(() => 'zero');

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Germany' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('location');
    expect(results[0].note).toContain('tried Germany, Deutschland');
  });

  it('(6) a rejection phrase short-circuits straight to the next candidate', async () => {
    const { call } = makeLocationBrowser((kw, loc) => {
      if (kw === '' && loc === 'Germany') return 'rejected';
      if (kw === 'eng' && loc === 'Deutschland') return 'postings';
      return 'zero';
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Germany' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
  });

  it('(7) a keyword box listed after the location field is still chosen for the keywords', async () => {
    const { call, calls } = makeLocationBrowser((kw, loc) => (kw === 'eng' && loc === 'Berlin' ? 'postings' : 'zero'), 'loc-first');

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    const typeCalls = calls.filter((c) => c.toolName === 'browser_type');
    expect(typeCalls).toContainEqual({ toolName: 'browser_type', args: expect.objectContaining({ ref: 'kw', text: 'eng' }) });
  });

  it('(8) a rejection phrase on the COMBINED page skips the control entirely and tries the next candidate', async () => {
    const { call, calls } = makeLocationBrowser((kw, loc) => {
      if (kw === 'eng' && loc === 'Germany') return 'rejected';
      if (kw === 'eng' && loc === 'Deutschland') return 'postings';
      return 'zero';
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Germany' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    // Only the initial navigate plus the re-navigate for the Deutschland
    // candidate — no control navigate was ever issued for Germany.
    expect(calls.filter((c) => c.toolName === 'browser_navigate')).toHaveLength(2);
  });

  it('(9) a control page showing a login wall blocks with blockKind login, never confirming the location', async () => {
    let navigateCount = 0;
    const call = stubBrowserCall({
      browser_navigate: () => {
        navigateCount++;
        return { content: 'ok', isError: false };
      },
      browser_type: () => ({ content: 'ok', isError: false }),
      browser_snapshot: () =>
        navigateCount >= 2
          ? { content: fieldLines() + 'Please sign in to continue.', isError: false }
          : { content: fieldLines() + 'No jobs found.', isError: false },
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('login');
  });

  it('(10) a browser_type error during the control search never confirms empty nor reports blockKind location', async () => {
    let locTypeCount = 0;
    const call = stubBrowserCall({
      browser_navigate: () => ({ content: 'ok', isError: false }),
      browser_type: (args) => {
        if (args.ref === 'loc') {
          locTypeCount++;
          if (locTypeCount >= 2) return { content: 'type failed', isError: true };
        }
        return { content: 'ok', isError: false };
      },
      browser_snapshot: () => ({ content: fieldLines() + 'No jobs found.', isError: false }),
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('empty');
    expect(results[0].blockKind).not.toBe('location');
    expect(results[0].note).not.toContain('confirmed recognised');
  });

  it('(11) a navigation error during the control search falls back to the combined snapshot instead of blocking as location', async () => {
    let navigateCount = 0;
    const call = stubBrowserCall({
      browser_navigate: () => {
        navigateCount++;
        if (navigateCount >= 2) return { content: 'nav failed', isError: true };
        return { content: 'ok', isError: false };
      },
      browser_type: () => ({ content: 'ok', isError: false }),
      browser_snapshot: () => ({ content: fieldLines() + 'No jobs found.', isError: false }),
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('empty');
    expect(results[0].blockKind).not.toBe('location');
  });

  it('(12) real ATS posting links alongside a "did you mean" phrase on the combined page still classify searched', async () => {
    const call = stubBrowserCall({
      browser_navigate: () => ({ content: 'ok', isError: false }),
      browser_type: () => ({ content: 'ok', isError: false }),
      browser_snapshot: () => ({ content: `${fieldLines()}${GREENHOUSE_LINK}\nDid you mean Engineer?`, isError: false }),
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'eng', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].postings).toHaveLength(1);
  });
});

describe('harvestPostings: templated searchUrl boards', () => {
  const TEMPLATE = 'https://www.adzuna.de/search?q={keywords}&w={location}';

  it('navigates the built, encoded URL and never calls browser_type', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(
      { browser_navigate: { content: 'ok', isError: false }, browser_snapshot: { content: GREENHOUSE_LINK, isError: false } },
      calls,
    );

    const result = await harvestPostings(
      { boards: [{ board: 'Adzuna', url: 'https://www.adzuna.de/search', searchUrl: TEMPLATE, keywords: 'backend dev', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].url).toBe('https://www.adzuna.de/search?q=backend%20dev&w=Berlin');
    const navigateCall = calls.find((c) => c.toolName === 'browser_navigate');
    expect(navigateCall?.args.url).toBe('https://www.adzuna.de/search?q=backend%20dev&w=Berlin');
    expect(calls.some((c) => c.toolName === 'browser_type')).toBe(false);
  });

  it('refuses a templated board whose BUILT url looks like a sign-in page, before navigating', async () => {
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(singleTabHandlers(GREENHOUSE_LINK), calls);

    const result = await harvestPostings(
      {
        boards: [
          {
            board: 'Sneaky Board',
            url: 'https://board.example/search',
            searchUrl: 'https://board.example/users/sign-in?next={keywords}',
            keywords: 'backend',
          },
        ],
      },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('login');
    expect(calls.some((c) => c.toolName === 'browser_navigate')).toBe(false);
  });

  it('appends a location-not-applied note when the template has no {location} placeholder', async () => {
    const call = stubBrowserCall({
      browser_navigate: { content: 'ok', isError: false },
      browser_snapshot: { content: GREENHOUSE_LINK, isError: false },
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Adzuna', url: 'https://www.adzuna.de/search', searchUrl: 'https://www.adzuna.de/search?q={keywords}', keywords: 'backend', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].note).toContain('location not applied: search URL template has no {location}');
  });

  it('appends the location-not-applied note on an early navigation-failure return too, for a templated board', async () => {
    const call = stubBrowserCall({
      browser_navigate: { content: 'net::ERR_NAME_NOT_RESOLVED', isError: true },
    });

    const result = await harvestPostings(
      { boards: [{ board: 'Adzuna', url: 'https://www.adzuna.de/search', searchUrl: 'https://www.adzuna.de/search?q={keywords}', keywords: 'backend', location: 'Berlin' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].note).toContain('location not applied: search URL template has no {location}');
  });

  it('appends the location-not-applied note on the sign-in-url-refusal early return too, for a templated board', async () => {
    const call = stubBrowserCall({});

    const result = await harvestPostings(
      {
        boards: [
          {
            board: 'Sneaky Board',
            url: 'https://board.example/search',
            searchUrl: 'https://board.example/users/sign-in?next={keywords}',
            keywords: 'backend',
            location: 'Berlin',
          },
        ],
      },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].blockKind).toBe('login');
    expect(results[0].note).toContain('location not applied: search URL template has no {location}');
  });

  it('reports the built templated URL (not the original url) when the browser call throws mid-harvest', async () => {
    // Throw only on the board's own navigation: the tool's pre-harvest probes
    // must succeed so the failure is contained per-board, not tool-wide.
    const call: BrowserToolCall = async (toolName) => {
      if (toolName === 'browser_navigate') throw new Error('MCP transport error');
      return { content: 'ok', isError: false };
    };

    const result = await harvestPostings(
      { boards: [{ board: 'Adzuna', url: 'https://www.adzuna.de/search', searchUrl: 'https://www.adzuna.de/search?q={keywords}', keywords: 'backend' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('blocked');
    expect(results[0].url).toBe('https://www.adzuna.de/search?q=backend');
  });

  it('leaves a board with no searchUrl unchanged (searchAndClassify path, browser_type still used when keywords are given)', async () => {
    const firstSnapshot = '- searchbox "Search jobs" [ref=e5]';
    let snapshotCalls = 0;
    const calls: { toolName: string; args: Record<string, unknown> }[] = [];
    const call = stubBrowserCall(
      {
        browser_navigate: { content: 'ok', isError: false },
        browser_snapshot: () => {
          snapshotCalls += 1;
          return { content: snapshotCalls === 1 ? firstSnapshot : GREENHOUSE_LINK, isError: false };
        },
        browser_type: { content: 'ok', isError: false },
      },
      calls,
    );

    const result = await harvestPostings(
      { boards: [{ board: 'Acme', url: 'https://acme.example/jobs', keywords: 'backend' }] },
      call,
    );

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].url).toBe('https://acme.example/jobs');
    expect(calls.some((c) => c.toolName === 'browser_type')).toBe(true);
  });
});

describe('harvestPostings: same-site tier for dailyremote-shaped job links', () => {
  it('extracts remote-job posting links via the same-site tier, not the known-ATS tier', async () => {
    const snapshot = [
      '- link "AI/ML Engineer" [ref=e20]: https://dailyremote.com/remote-job/ai-ml-engineer-6010617',
      '- link "Backend Developer" [ref=e21]: https://dailyremote.com/remote-job/backend-developer-6010618',
    ].join('\n');
    const call = stubBrowserCall(singleTabHandlers(snapshot));

    const result = await harvestPostings({ boards: [board('DailyRemote', 'https://dailyremote.com/remote-jobs')] }, call);

    const { results } = JSON.parse(result.content);
    expect(results[0].outcome).toBe('searched');
    expect(results[0].tier).toBe('harvest');
    expect(results[0].postings).toEqual([
      { url: 'https://dailyremote.com/remote-job/ai-ml-engineer-6010617', title: 'AI/ML Engineer', ats: 'board-heuristic' },
      { url: 'https://dailyremote.com/remote-job/backend-developer-6010618', title: 'Backend Developer', ats: 'board-heuristic' },
    ]);
  });
});
