import { describe, expect, it } from 'vitest';
import { fetchPosting, linkedInJobReady, linkedInSignedOut, postingBodyText, xingJobReady, xingSignedOut } from '../fetchPosting.js';
import type { BrowserToolCall } from '../../builtins/harvestTypes.js';

type Snap = { content: string; isError: boolean };
const ok = (content: string): Snap => ({ content, isError: false });

/** Navigate + snapshot sequence stub; records tool names. */
function stub(snapshots: Snap[]): { call: BrowserToolCall; names: string[] } {
  const names: string[] = [];
  let i = 0;
  const call: BrowserToolCall = async (name) => {
    names.push(name);
    if (name === 'browser_snapshot') return snapshots[Math.min(i++, snapshots.length - 1)];
    return ok('ok');
  };
  return { call, names };
}

const waits = (names: string[]) => names.filter((n) => n === 'browser_wait_for').length;

const SHELL =
  '### Page\n- Page URL: https://haystack.cv/jobs/3f2b8c1e-9d4a-4e7b-8a61-5c0d2f7e9b13\n' +
  '- Page Title: Haystack – Get hired without the hassle\n- Console: 3 errors, 0 warnings\n' +
  '### Snapshot\n```yaml\n- generic [ref=e2]:\n  - region "Notifications (F8)" [ref=e3]\n```';
const BODY =
  '- heading "Electrical Design Engineer" [ref=e5]\n' +
  '- paragraph [ref=e6]: ' + 'Design power distribution systems for industrial clients. '.repeat(5);

describe('fetchPosting thin-page wait', () => {
  it('shell is longer than the threshold raw', () => {
    expect(SHELL.length).toBeGreaterThan(200);
  });
  it('waits once for a shell that then fills', async () => {
    const { call, names } = stub([ok(SHELL), ok(BODY)]);
    const r = await fetchPosting(call, 'https://haystack.cv/jobs/x');
    expect(r.unreadable).toBeFalsy();
    expect(waits(names)).toBe(1);
  });
  it('gives up after four waits', async () => {
    const { call, names } = stub([ok(SHELL)]);
    const r = await fetchPosting(call, 'https://haystack.cv/jobs/x');
    expect(r).toMatchObject({ unreadable: true, blocker: 'unreadable' });
    expect(waits(names)).toBe(4);
  });
  it('does not wait for a readable page', async () => {
    const { call, names } = stub([ok(BODY)]);
    await fetchPosting(call, 'https://x.test/j');
    expect(waits(names)).toBe(0);
  });
  it('flags login walls without waiting', async () => {
    const { call, names } = stub([ok('Please sign in to view this job')]);
    const r = await fetchPosting(call, 'https://x.test/j');
    expect(r).toMatchObject({ unreadable: true, blocker: 'login_required' });
    expect(waits(names)).toBe(0);
  });
  it('snapshot error during the wait → failed', async () => {
    const { call, names } = stub([ok(SHELL), { content: BODY, isError: true }]);
    const r = await fetchPosting(call, 'https://x.test/j');
    expect(r).toMatchObject({ failed: true });
    expect((r as { reason: string }).reason).toContain(BODY);
    expect(waits(names)).toBe(1);
  });
  it('call throwing during the wait → failed', async () => {
    const call: BrowserToolCall = async (name) => {
      if (name === 'browser_wait_for') throw new Error('transport closed');
      return ok(SHELL);
    };
    expect(await fetchPosting(call, 'https://x.test/j')).toEqual({ failed: true, reason: 'transport closed' });
  });
});

describe('fetchPosting load failures', () => {
  const MCP = "MCP server 'browser' is not connected: MCP error -32001: Request timed out";
  it('navigate isError → failed, not unreadable', async () => {
    const call: BrowserToolCall = async () => ({ content: MCP, isError: true });
    const r = await fetchPosting(call, 'https://x.test/j');
    expect(r).toMatchObject({ failed: true });
    expect((r as { reason: string }).reason).toContain(MCP);
    expect(r.unreadable).toBeFalsy();
  });
  it('navigate throwing → failed', async () => {
    const call: BrowserToolCall = async () => { throw new Error('transport closed'); };
    expect(await fetchPosting(call, 'https://x.test/j')).toEqual({ failed: true, reason: 'transport closed' });
  });
  it('snapshot isError after navigate → failed', async () => {
    const call: BrowserToolCall = async (name) => (name === 'browser_snapshot' ? { content: 'boom', isError: true } : ok('ok'));
    expect(await fetchPosting(call, 'https://x.test/j')).toMatchObject({ failed: true });
  });
  it('thin page is still unreadable', async () => {
    const { call } = stub([ok('- paragraph: hi')]);
    expect(await fetchPosting(call, 'https://x.test/j')).toMatchObject({ unreadable: true, blocker: 'unreadable' });
  });
});

const LI_URL = 'https://www.linkedin.com/jobs/view/senior-architect-123';
const liChrome =
  '- Page Title: Architect | LinkedIn\n- banner [ref=e1]:\n' +
  '  - navigation "Primary" [ref=e2]:\n' +
  ['Home', 'My Network', 'Jobs', 'Messaging', 'Notifications'].map((n) => `    - link "${n}" [ref=e3]:\n      - /url: https://www.linkedin.com/${n}`).join('\n') +
  '\n- main [ref=e9]:\n  - region "Primary content" [ref=e10]\n';
const LI_DESC = 'Design enterprise data platforms for large clients. '.repeat(5);
const liFilled =
  liChrome.replace('region "Primary content" [ref=e10]', 'region "Primary content" [ref=e10]:\n    - paragraph [ref=e11]: ' + LI_DESC) +
  '- complementary "Aside" [ref=e12]:\n  - heading "Try Premium" [ref=e13]\n';

describe('fetchPosting LinkedIn readiness', () => {
  it('chrome-only snapshot waits four times and reports the LinkedIn reason', async () => {
    expect(liChrome.length).toBeGreaterThan(200);
    const { call, names } = stub([ok(liChrome)]);
    const r = await fetchPosting(call, LI_URL);
    expect(r).toEqual({ unreadable: true, blocker: 'unreadable', reason: 'LinkedIn job details did not load' });
    expect(waits(names)).toBe(4);
  });
  it('waits through the loading marker then returns pruned text', async () => {
    const loading = liChrome + '  - status "Loading the job description"\n';
    const { call } = stub([ok(loading), ok(liFilled)]);
    const r = await fetchPosting(call, LI_URL);
    expect(r.unreadable).toBeFalsy();
    const text = (r as { text: string }).text;
    expect(text).toContain('Design enterprise data platforms');
    expect(text).not.toContain('Premium');
    expect(text).not.toContain('[ref=');
    expect(text).not.toContain('/url:');
  });
});

describe('fetchPosting LinkedIn signed-out', () => {
  const wallSnap = '- Page URL: https://www.linkedin.com/authwall?trk=x\n' + liChrome;
  it('maps an authwall URL to a sign-in wall without waiting', async () => {
    const { call, names } = stub([ok(wallSnap)]);
    const r = await fetchPosting(call, LI_URL);
    expect(r).toEqual({ unreadable: true, blocker: 'login_required', reason: 'sign-in wall' });
    expect(waits(names)).toBe(0);
  });
  it('keeps the unready reason for a normal job URL', async () => {
    const { call, names } = stub([ok('- Page URL: https://www.linkedin.com/jobs/view/123\n' + liChrome)]);
    const r = await fetchPosting(call, LI_URL);
    expect(r).toMatchObject({ reason: 'LinkedIn job details did not load' });
    expect(waits(names)).toBe(4);
  });
  it('does not map a non-LinkedIn URL', async () => {
    const { call } = stub([ok(wallSnap)]);
    const r = await fetchPosting(call, 'https://x.test/j');
    expect(r).toMatchObject({ unreadable: true, blocker: 'unreadable' });
  });
});

describe('fetchPosting readability measure', () => {
  it('keeps waiting when the sign-in phrase is only in a dropped banner', async () => {
    const banner = '- banner [ref=e1]:\n  - text: Please sign in to view jobs\n- main [ref=e2]:\n  - paragraph [ref=e3]: short';
    const { call, names } = stub([ok(banner), ok(BODY)]);
    const r = await fetchPosting(call, 'https://x.test/j');
    expect(r.unreadable).toBeFalsy();
    expect((r as { text: string }).text).toContain('Electrical Design Engineer');
    expect(waits(names)).toBe(1);
  });
  it('measures length after whitespace collapse', async () => {
    const spaced = '- paragraph: ' + 'ab      '.repeat(30);
    const { call } = stub([ok(spaced)]);
    const r = await fetchPosting(call, 'https://x.test/j');
    expect(r).toMatchObject({ unreadable: true, blocker: 'unreadable' });
  });
});

describe('linkedInSignedOut', () => {
  it.each(['https://www.linkedin.com/authwall?trk=x', 'https://www.linkedin.com/login', 'https://ie.linkedin.com/uas/login?x=1', 'https://www.linkedin.com/checkpoint/lg/login'])('flags %s', (u) => {
    expect(linkedInSignedOut(`- Page URL: ${u}\n- main`)).toBe(true);
  });
  it.each(['https://www.linkedin.com/login-help', 'https://www.linkedin.com/jobs/view/123', 'https://www.linkedin.com/signups-closed'])('does not flag %s', (u) => {
    expect(linkedInSignedOut(`- Page URL: ${u}\n- main`)).toBe(false);
  });
});

describe('postingBodyText', () => {
  it('strips header, fences and ref tokens but keeps headings', () => {
    const out = postingBodyText(SHELL + '\n- heading "Electrical Design Engineer" [ref=e9]');
    expect(out).toBe('- generic : - region "Notifications (F8)" - heading "Electrical Design Engineer"');
    expect(out).not.toContain('ref=');
    expect(out).not.toContain('Page URL');
    expect(out).not.toContain('```');
  });
  it('keeps body lines that only start like a header marker', () => {
    expect(postingBodyText('### Page Designer\n  - text: ### Snapshot tools')).toBe('### Page Designer - text: ### Snapshot tools');
  });
});

const XING_URL = 'https://www.xing.com/jobs/karlsruhe-senior-consultant-data-architecture-159712140';
const xingShell =
  `- Page URL: ${XING_URL}\n` +
  '- Page Title: Senior Consultant Data Architecture (m/w/d) in Karlsruhe | XING Jobs\n' +
  '- main [ref=e1]:\n' +
  '  - heading "Senior Consultant Data Architecture (m/w/d)" [level=1] [ref=e2]\n' +
  '  - text: Disy Informationssysteme GmbH\n' +
  '  - text: Karlsruhe\n' +
  '  - text: Main details for this job:\n' +
  '  - listitem [ref=e3]: Full-time\n' +
  '  - text: Hybrid\n' +
  '  - button "Easy apply" [ref=e4]\n' +
  '  - button "Create search alert" [ref=e5]\n' +
  '  - heading "About the company" [level=2] [ref=e6]\n' +
  '  - text: Disy Informationssysteme GmbH Internet and IT 51-200 employees Karlsruhe, Germany\n' +
  '  - heading "Similar jobs" [level=2] [ref=e7]\n' +
  '  - heading "Principal Consultant (m/w/d) Netzwerkarchitekturen & Strategische Beratung" [level=3] [ref=e8]\n' +
  '  - text: Ratiodata SE €95,000 – €130,000 Posted 4 days ago\n' +
  '  - heading "Senior BI Consultant (m/w/d)" [level=3] [ref=e9]\n' +
  '  - text: Disy Informationssysteme GmbH Karlsruhe €62,000 – €88,000\n';

const XING_DESC_BLOCK =
  '  - heading "About this job" [level=2] [ref=e20]\n' +
  '  - heading "Deine Aufgaben:" [level=2] [ref=e21]\n' +
  '  - listitem [ref=e22]: Beratung und Begleitung unserer Kunden bei modernen Daten- und Analytics-Architekturen.\n' +
  '  - heading "Das bringst du mit:" [level=2] [ref=e23]\n' +
  '  - listitem [ref=e24]: Sehr gute Deutschkenntnisse auf muttersprachlichem Niveau in Wort und Schrift.\n';

const xingFilled = xingShell.replace('  - heading "About the company"', XING_DESC_BLOCK + '  - heading "About the company"');

describe('fetchPosting XING readiness', () => {
  it('waits four times for a descriptionless XING shell and reports the XING unready reason', async () => {
    const { call, names } = stub([ok(xingShell)]);
    const r = await fetchPosting(call, XING_URL);
    expect(r).toEqual({ unreadable: true, blocker: 'unreadable', reason: 'XING job details did not load' });
    expect(waits(names)).toBe(4);
  });

  it('waits until About this job hydrates then returns the description text', async () => {
    const { call, names } = stub([ok(xingShell), ok(xingFilled)]);
    const r = await fetchPosting(call, XING_URL);
    expect(r.unreadable).toBeFalsy();
    const text = (r as { text: string }).text;
    expect(text).toContain('About this job');
    expect(text).toContain('Sehr gute Deutschkenntnisse');
    expect(waits(names)).toBe(1);
  });

  it.each(['Stellenbeschreibung', 'Über diesen Job', 'Über diese Stelle', 'Jobbeschreibung'])(
    'waits for German XING description heading %s to hydrate',
    async (heading) => {
      const german = xingFilled.replace('heading "About this job"', `heading "${heading}"`);
      const { call, names } = stub([ok(xingShell), ok(german)]);
      const r = await fetchPosting(call, XING_URL);
      expect(r.unreadable).toBeFalsy();
      expect((r as { text: string }).text).toContain('Sehr gute Deutschkenntnisse');
      expect(waits(names)).toBe(1);
    },
  );

  it('does not bypass XING readiness when a long unhydrated shell contains a login CTA', async () => {
    const padding = '  - text: ' + 'Similar role in Karlsruhe with full-time hybrid schedule. '.repeat(20) + '\n';
    const shellWithLoginCta = xingShell + '  - button "Sign in to apply" [ref=e99]\n' + padding;
    const { call, names } = stub([ok(shellWithLoginCta)]);
    const r = await fetchPosting(call, XING_URL);
    expect(r).toEqual({ unreadable: true, blocker: 'unreadable', reason: 'XING job details did not load' });
    expect(waits(names)).toBe(4);
  });

  it('does not falsely queue login_required on a medium-length unhydrated XING shell with a login CTA', async () => {
    const shellWithLoginCta = xingShell + '  - button "Sign in to apply" [ref=e99]\n';
    const { call, names } = stub([ok(shellWithLoginCta), ok(xingFilled)]);
    const r = await fetchPosting(call, XING_URL);
    expect(r.unreadable).toBeFalsy();
    expect((r as { text: string }).text).toContain('Sehr gute Deutschkenntnisse');
    expect(waits(names)).toBe(1);
  });

  it('maps a XING login redirect to login_required without waiting', async () => {
    const loginSnap = '- Page URL: https://login.xing.com/?signup_channel=jobs\n' + xingShell.split('\n').slice(1).join('\n');
    const { call, names } = stub([ok(loginSnap)]);
    const r = await fetchPosting(call, XING_URL);
    expect(r).toEqual({ unreadable: true, blocker: 'login_required', reason: 'sign-in wall' });
    expect(waits(names)).toBe(0);
  });

  it('stops waiting immediately if a XING shell client-redirects to login during settle', async () => {
    const loginSnap = '- Page URL: https://login.xing.com/?signup_channel=jobs\n' + xingShell.split('\n').slice(1).join('\n');
    const { call, names } = stub([ok(xingShell), ok(loginSnap)]);
    const r = await fetchPosting(call, XING_URL);
    expect(r).toEqual({ unreadable: true, blocker: 'login_required', reason: 'sign-in wall' });
    expect(waits(names)).toBe(1);
  });

  it('applies the XING gate when a non-XING redirector lands on a XING Page URL', async () => {
    const { call, names } = stub([ok(xingShell), ok(xingFilled)]);
    const r = await fetchPosting(call, 'https://www.adzuna.de/land/ad/999');
    expect(r.unreadable).toBeFalsy();
    expect((r as { text: string }).text).toContain('Sehr gute Deutschkenntnisse');
    expect(waits(names)).toBe(1);
  });

  it('does not apply the XING gate when a XING URL redirects to an external employer site', async () => {
    const externalSnap =
      '- Page URL: https://careers.employer.de/jobs/456\n' +
      '- main [ref=e1]:\n' +
      '  - heading "Your Responsibilities" [level=2] [ref=e2]\n' +
      '  - paragraph [ref=e3]: ' + 'Design cloud data platforms and analytics architectures. '.repeat(6);
    const { call, names } = stub([ok(externalSnap)]);
    const r = await fetchPosting(call, XING_URL);
    expect(r.unreadable).toBeFalsy();
    expect((r as { text: string }).text).toContain('Your Responsibilities');
    expect(waits(names)).toBe(0);
  });

  it('applies the XING gate when followOnwardOnce lands on a XING page', async () => {
    const thinAggregator =
      '- Page URL: https://www.adzuna.de/land/ad/1\n' +
      '- link "Weitere Informationen" [ref=e1]:\n  - /url: /details/99\n';
    let navCount = 0;
    let xingSnaps = 0;
    const names: string[] = [];
    const call: BrowserToolCall = async (name) => {
      names.push(name);
      if (name === 'browser_navigate') navCount += 1;
      if (name === 'browser_snapshot') {
        if (navCount === 1) return ok(thinAggregator);
        xingSnaps += 1;
        return ok(xingSnaps === 1 ? xingShell : xingFilled);
      }
      return ok('ok');
    };
    const r = await fetchPosting(call, 'https://www.adzuna.de/land/ad/1');
    expect(r.unreadable).toBeFalsy();
    expect((r as { text: string }).text).toContain('Sehr gute Deutschkenntnisse');
    expect(xingSnaps).toBe(2);
    expect(waits(names)).toBe(5);
  });

  it('does not gate a non-XING URL with a non-XING Page URL on the XING heading', async () => {
    const nonXingSnap = xingShell.replace(XING_URL, 'https://example.com/jobs/159712140');
    const { call, names } = stub([ok(nonXingSnap)]);
    const r = await fetchPosting(call, 'https://example.com/jobs/159712140');
    expect(r.unreadable).toBeFalsy();
    expect(waits(names)).toBe(0);
  });

  it('ignores an About this job heading inside dropped chrome such as complementary', async () => {
    const chromeHeading = xingShell + '- complementary [ref=e50]:\n  - heading "About this job" [level=2] [ref=e51]\n  - text: fake\n';
    const { call, names } = stub([ok(chromeHeading)]);
    const r = await fetchPosting(call, XING_URL);
    expect(r).toEqual({ unreadable: true, blocker: 'unreadable', reason: 'XING job details did not load' });
    expect(waits(names)).toBe(4);
  });
});

describe('xingJobReady', () => {
  it('ignores non-heading occurrences and empty headings immediately followed by About the company', () => {
    expect(xingJobReady('About this job\nSome text')).toBe(false);
    expect(xingJobReady('## About this job\n## About the company\nDisy GmbH')).toBe(false);
    expect(xingJobReady('## About this job\n')).toBe(false);
  });
  it('matches pruned markdown and single-quoted Playwright heading lines with body content', () => {
    expect(xingJobReady('## About this job\n## Deine Aufgaben:\n- Beratung')).toBe(true);
    expect(xingJobReady("- 'heading \"About this job\" [level=2] [ref=e20]': About this job\n- Beratung")).toBe(true);
  });
});

describe('xingSignedOut', () => {
  it.each([
    'https://login.xing.com/?signup_channel',
    'https://login.xing.com',
    'https://www.xing.com/login',
    'https://www.xing.com/start/signup?next=/jobs/1',
  ])('flags %s', (u) => {
    expect(xingSignedOut(`- Page URL: ${u}\n- main`)).toBe(true);
  });
  it.each([
    'https://www.xing.com/jobs/karlsruhe-login-engineer-123',
    'https://www.xing.com/login-help',
    'https://www.xing.com/jobs/karlsruhe-senior-consultant-data-architecture-159712140',
  ])('does not flag %s', (u) => {
    expect(xingSignedOut(`- Page URL: ${u}\n- main`)).toBe(false);
  });
});

describe('localized LinkedIn and 404/expired detection', () => {
  it.each(['Hauptinhalt', 'Contenu principal', 'Contenido principal', 'Hoofdinhoud', 'Contenuto principale'])(
    'accepts localized LinkedIn region %s',
    (regionName) => {
      const snap = `- Page URL: https://de.linkedin.com/jobs/view/123\n- region "${regionName}" [ref=e1]:\n  - paragraph: ${'Full job details here. '.repeat(15)}`;
      expect(linkedInJobReady(snap)).toBe(true);
    },
  );

  it('classifies compact 404 pages as not_found without waiting', async () => {
    const snap = '- Page URL: https://jobs.lever.co/acme/missing\n- heading "404 Not Found" [level=1]\n- paragraph: The job you are looking for could not be found.';
    const { call, names } = stub([ok(snap)]);
    const r = await fetchPosting(call, 'https://jobs.lever.co/acme/missing');
    expect(r).toEqual({ unreadable: true, blocker: 'not_found', reason: 'posting page not found (404)' });
    expect(waits(names)).toBe(0);
  });

  it('classifies compact closed/expired postings as expired without waiting', async () => {
    const snap = '- Page URL: https://de.linkedin.com/jobs/view/999\n- heading "Staff Engineer" [level=1]\n- paragraph: No longer accepting applications for this role.';
    const { call, names } = stub([ok(snap)]);
    const r = await fetchPosting(call, 'https://de.linkedin.com/jobs/view/999');
    expect(r).toEqual({ unreadable: true, blocker: 'expired', reason: 'posting is closed or expired' });
    expect(waits(names)).toBe(0);
  });
});
