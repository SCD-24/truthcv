import { describe, expect, it } from 'vitest';
import { extractDorkPostings, parseDorkTarget, unwrapGoogleRedirect } from '../harvestDork.js';
import type { ResolvedLink } from '../harvestLinks.js';

const link = (title: string, url: string): ResolvedLink => ({ title, url: new URL(url) });

describe('parseDorkTarget', () => {
  it('parses site:jobs.lever.co', () => {
    expect(parseDorkTarget('https://www.google.com/search?q=site%3Ajobs.lever.co+engineer')).toEqual({ host: 'jobs.lever.co', pathPrefix: '' });
  });
  it('parses a path prefix', () => {
    expect(parseDorkTarget('https://www.google.de/search?q=site:LinkedIn.com/jobs+x')).toEqual({ host: 'linkedin.com', pathPrefix: '/jobs' });
  });
  it('parses site:linkedin.com with an inurl qualifier as host only', () => {
    expect(parseDorkTarget('https://www.google.com/search?q=site%3Alinkedin.com+inurl%3Ajobs%2Fview+engineer')).toEqual({ host: 'linkedin.com', pathPrefix: '' });
  });
  it('returns null for non-Google pages', () => {
    expect(parseDorkTarget('https://example.com/search?q=site:jobs.lever.co')).toBeNull();
  });
});

describe('extractDorkPostings', () => {
  it('enforces path prefix', () => {
    const target = { host: 'linkedin.com', pathPrefix: '/jobs' };
    const out = extractDorkPostings([link('A job', 'https://linkedin.com/jobs/view/1'), link('Other', 'https://linkedin.com/in/bob')], target);
    expect(out.map((p) => p.url)).toEqual(['https://linkedin.com/jobs/view/1']);
    expect(out[0].ats).toBe('dork-site');
  });
  it('requires a path segment boundary', () => {
    const target = { host: 'linkedin.com', pathPrefix: '/jobs' };
    const out = extractDorkPostings([link('Arch', 'https://linkedin.com/jobs-archive/345'), link('Job', 'https://linkedin.com/jobs/view/123')], target);
    expect(out.map((p) => p.url)).toEqual(['https://linkedin.com/jobs/view/123']);
  });
  it('accepts LinkedIn slugged job URLs and rejects non-job paths', () => {
    const target = { host: 'linkedin.com', pathPrefix: '/jobs' };
    const good = 'https://ie.linkedin.com/jobs/view/senior-data-architect-at-archer-4473914860';
    const bad = ['https://ie.linkedin.com/jobs/%E7%B3%96%E6%9E%9C-jobs', 'https://www.linkedin.com/jobs/search?keywords=x', 'https://linkedin.com/jobs/view/abc'];
    const out = extractDorkPostings([good, ...bad].map((u) => link('t', u)), target);
    expect(out.map((p) => p.url)).toEqual([good]);
  });
  it('keeps only jobs/view links for a host-only linkedin target', () => {
    const target = { host: 'linkedin.com', pathPrefix: '' };
    const view = 'https://www.linkedin.com/jobs/view/123';
    const others = ['https://www.linkedin.com/in/bob', 'https://www.linkedin.com/jobs/search?keywords=x', 'https://www.linkedin.com/company/acme'];
    const out = extractDorkPostings([view, ...others].map((u) => link('t', u)), target);
    expect(out.map((p) => p.url)).toEqual([view]);
  });
  it('matches subdomains', () => {
    const out = extractDorkPostings([link('Role', 'https://acme.wd3.myworkdayjobs.com/en/job/1')], { host: 'myworkdayjobs.com', pathPrefix: '' });
    expect(out).toHaveLength(1);
  });
  it('drops Workday refreshFacet filter URLs and keeps real Workday postings', () => {
    const target = { host: 'myworkdayjobs.com', pathPrefix: '' };
    const facet = 'https://acme.wd3.myworkdayjobs.com/en-US/External/refreshFacet/3eb8c1f0a2b44d5e9c7a1f2e3d4c5b6a';
    const posting = 'https://acme.wd3.myworkdayjobs.com/en-US/External/job/London/Data-Engineer_R-12345';
    const out = extractDorkPostings([link('Filter', facet), link('Data Engineer', posting)], target);
    expect(out.map((p) => p.url)).toEqual([posting]);
  });
  it('unwraps /url?q= redirects', () => {
    const wrapped = new URL('https://www.google.com/url?q=https://jobs.lever.co/acme/123&sa=U');
    expect(unwrapGoogleRedirect(wrapped).href).toBe('https://jobs.lever.co/acme/123');
    const out = extractDorkPostings([link('Role', wrapped.href)], { host: 'jobs.lever.co', pathPrefix: '' });
    expect(out[0].url).toBe('https://jobs.lever.co/acme/123');
  });
  it('ignores Google-internal links and bare root', () => {
    const out = extractDorkPostings([link('Images', 'https://www.google.com/imghp'), link('Home', 'https://jobs.lever.co/')], { host: 'jobs.lever.co', pathPrefix: '' });
    expect(out).toEqual([]);
  });
  it('normalizes trailing /apply and /application segments and deduplicates against the canonical URL', () => {
    const out = extractDorkPostings(
      [
        link('Role', 'https://jobs.lever.co/acme/123/apply'),
        link('Role again', 'https://jobs.lever.co/acme/123'),
        link('Ashby Role', 'https://jobs.ashbyhq.com/acme/456/application/'),
      ],
      { host: 'jobs.lever.co', pathPrefix: '' },
    );
    expect(out.map((p) => p.url)).toEqual(['https://jobs.lever.co/acme/123']);

    const ashby = extractDorkPostings(
      [link('Ashby Role', 'https://jobs.ashbyhq.com/acme/456/application/')],
      { host: 'jobs.ashbyhq.com', pathPrefix: '' },
    );
    expect(ashby.map((p) => p.url)).toEqual(['https://jobs.ashbyhq.com/acme/456']);
  });
});
