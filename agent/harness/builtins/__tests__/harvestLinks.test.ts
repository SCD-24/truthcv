import { describe, expect, it } from 'vitest';
import { classifySnapshot } from '../harvestClassify.js';
import { parseSnapshotLinks } from '../harvestLinks.js';

describe('parseSnapshotLinks nameless links', () => {
  it('(a) titles a nameless link from its child heading', () => {
    const snapshot = [
      '- link [ref=e10] [cursor=pointer]:',
      '  - /url: /jobsuche/jobdetail/10001-1',
      '  - heading "Softwareentwickler (m/w/d)" [level=3] [ref=e11]',
    ].join('\n');
    expect(parseSnapshotLinks(snapshot)).toEqual([
      { title: 'Softwareentwickler (m/w/d)', href: '/jobsuche/jobdetail/10001-1' },
    ]);
  });

  it('(b) extracts arbeitsagentur-shaped postings end to end', () => {
    const url = 'https://www.arbeitsagentur.de/jobsuche/suche?was=entwickler';
    const snapshot = [
      `- Page URL: ${url}`,
      '- list [ref=e20]:',
      '  - listitem [ref=e21]:',
      '    - link [ref=e22] [cursor=pointer]:',
      '      - /url: /jobsuche/jobdetail/10001-1000000001-S',
      '      - generic [ref=e23]:',
      '        - generic [ref=e24]: 1. Ergebnis',
      '        - heading "Softwareentwickler (m/w/d)" [level=3] [ref=e25]',
      '  - listitem [ref=e26]:',
      '    - link [ref=e27] [cursor=pointer]:',
      '      - /url: /jobsuche/jobdetail/10001-1000000002-S',
      '      - generic [ref=e28]:',
      "        - 'heading \"Entwickler: Backend (m/w/d)\" [level=3] [ref=e29]'",
    ].join('\n');
    const board = {
      board: 'Arbeitsagentur',
      url,
      postingUrlPattern: 'https://www.arbeitsagentur.de/jobsuche/jobdetail/*',
    };
    const result = classifySnapshot(board, snapshot);
    expect(result.outcome).toBe('searched');
    expect(result.postings.map((p) => [p.title, p.url])).toEqual([
      ['Softwareentwickler (m/w/d)', 'https://www.arbeitsagentur.de/jobsuche/jobdetail/10001-1000000001-S'],
      ['Entwickler: Backend (m/w/d)', 'https://www.arbeitsagentur.de/jobsuche/jobdetail/10001-1000000002-S'],
    ]);
  });

  it('(c) keeps a named link\'s own title over a named descendant', () => {
    const snapshot = [
      '- link "Own name" [ref=e1] [cursor=pointer]:',
      '  - /url: https://a.example/jobs/1',
      '  - heading "Child name" [level=3] [ref=e2]',
    ].join('\n');
    expect(parseSnapshotLinks(snapshot)).toEqual([{ title: 'Own name', href: 'https://a.example/jobs/1' }]);
  });

  it('(d) drops a nameless link with no named descendant', () => {
    const snapshot = [
      '- link [ref=e1] [cursor=pointer]:',
      '  - /url: https://a.example/jobs/1',
      '  - img [ref=e2]',
      '  - generic [ref=e3]: unnamed text',
    ].join('\n');
    expect(parseSnapshotLinks(snapshot)).toEqual([]);
  });

  it('(e) never takes a title from a sibling or following node', () => {
    const snapshot = [
      '- listitem [ref=e1]:',
      '  - link [ref=e2] [cursor=pointer]:',
      '    - /url: https://a.example/jobs/1',
      '  - heading "Sibling" [level=3] [ref=e3]',
      '- heading "Following" [level=2] [ref=e4]',
    ].join('\n');
    expect(parseSnapshotLinks(snapshot)).toEqual([]);
  });

  it('(f) extracts YAML single-quoted link lines and escaped quotes in titles', () => {
    const snapshot = [
      `- 'link "Senior Engineer: Data Platform" [ref=e10] [cursor=pointer]':`,
      `  - /url: https://boards.greenhouse.io/acme/jobs/1`,
      `- link "Staff \\"AI\\" Architect" [ref=e11]: https://jobs.lever.co/acme/2`,
    ].join('\n');
    expect(parseSnapshotLinks(snapshot)).toEqual([
      { title: 'Senior Engineer: Data Platform', href: 'https://boards.greenhouse.io/acme/jobs/1' },
      { title: 'Staff "AI" Architect', href: 'https://jobs.lever.co/acme/2' },
    ]);
  });
});
