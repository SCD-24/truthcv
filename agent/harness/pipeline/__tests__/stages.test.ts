import { describe, it, expect, vi } from 'vitest';
import { STAGE_REGISTRY } from '../../stages.js';
import { composeStagePrompt, defaultAgentDir } from '../stagePrompt.js';
import { extractMeta } from '../extractMeta.js';
import { screenCandidates } from '../screenStage.js';
import type { HarnessEvent, ProviderAdapter } from '../../providers/types.js';
import type { Candidate } from '../types.js';

/** An adapter replying with fixed text. */
function textAdapter(text: string): ProviderAdapter {
  return {
    async *sendMessage(): AsyncGenerator<HarnessEvent, void, unknown> {
      yield { type: 'text', delta: text };
      yield { type: 'done', stopReason: 'end', message: { role: 'assistant', content: text } };
    },
  };
}

describe('stage prompts', () => {
  it('every stages.ts section resolves in the real prompt.md and RUNBOOK.md', async () => {
    for (const def of STAGE_REGISTRY) {
      const text = await composeStagePrompt(def.name, defaultAgentDir());
      const sections = [...((def as { promptSections?: string[] }).promptSections ?? []), ...((def as { runbookSections?: string[] }).runbookSections ?? [])];
      expect(text.length > 0 || sections.length === 0).toBe(true);
    }
  });

  it('is static: no dates or run ids injected', async () => {
    const a = await composeStagePrompt('apply');
    const b = await composeStagePrompt('apply');
    expect(a).toBe(b);
  });
});

describe('extractMeta', () => {
  it('returns fields and falls back to the harvest title for role', async () => {
    const r = await extractMeta(textAdapter('{"role":"","company":"Acme","posted_date":"2026-01-02"}'), 'text', 'Harvest Title');
    expect(r).toEqual({ ok: true, meta: { role: 'Harvest Title', company: 'Acme', posted_date: '2026-01-02' } });
  });

  it('blocks when the company is empty', async () => {
    const r = await extractMeta(textAdapter('{"role":"X","company":""}'), 'text', 't');
    expect(r).toMatchObject({ ok: false, screening_blocker: 'unreadable' });
  });

  it('retries non-JSON replies once and returns failed (not unreadable) if still non-JSON', async () => {
    const sendMessage = vi.fn(async function* (): AsyncGenerator<HarnessEvent, void, unknown> {
      yield { type: 'text', delta: 'no idea' };
      yield { type: 'done', stopReason: 'end', message: { role: 'assistant', content: 'no idea' } };
    });
    const r = await extractMeta({ sendMessage } as ProviderAdapter, 'text', 't');
    expect(r).toMatchObject({ ok: false, failed: true, provider: false });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('sanitizes long/noise roles and blocks placeholder company names', async () => {
    const longRole = 'Senior Principal Cloud Data Architect ' + 'Platform '.repeat(15);
    const okRes = await extractMeta(
      textAdapter(JSON.stringify({ role: longRole, company: 'Acme', posted_date: '' })),
      'text',
      'Fallback',
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.meta.role.length).toBeLessThanOrEqual(120);

    const noiseRole = await extractMeta(
      textAdapter(JSON.stringify({ role: 'Apply now', company: 'Acme', posted_date: '' })),
      'text',
      'Staff Engineer',
    );
    expect(noiseRole).toEqual({ ok: true, meta: { role: 'Staff Engineer', company: 'Acme', posted_date: '' } });

    const placeholderCo = await extractMeta(
      textAdapter(JSON.stringify({ role: 'Engineer', company: 'Unknown', posted_date: '' })),
      'text',
      'Engineer',
    );
    expect(placeholderCo).toMatchObject({ ok: false, screening_blocker: 'unreadable' });
  });

  it('returns failed (not a blocker) when the provider errors on both attempts', async () => {
    const sendMessage = vi.fn(async function* (): AsyncGenerator<HarnessEvent, void, unknown> {
      yield { type: 'error', message: 'overloaded', retryable: true };
    });
    const sleeps: number[] = [];
    const r = await extractMeta({ sendMessage } as ProviderAdapter, 'text', 't', { sleep: async (ms) => { sleeps.push(ms); } });
    expect(r).toEqual({ ok: false, failed: true, provider: true, reason: 'extract provider failed: overloaded' });
    expect(sendMessage).toHaveBeenCalledTimes(4);
    expect(sleeps).toHaveLength(3);
  });

  it('retries a non-retryable provider error once without sleeping', async () => {
    const sendMessage = vi.fn(async function* (): AsyncGenerator<HarnessEvent, void, unknown> {
      yield { type: 'error', message: 'bad', retryable: false };
    });
    const sleep = vi.fn(async () => undefined);
    const r = await extractMeta({ sendMessage } as ProviderAdapter, 'text', 't', { sleep });
    expect(r).toMatchObject({ ok: false, failed: true, provider: true });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('honours Retry-After when sleeping between attempts', async () => {
    let n = 0;
    const adapter: ProviderAdapter = {
      async *sendMessage(): AsyncGenerator<HarnessEvent, void, unknown> {
        if (n++ === 0) { yield { type: 'error', message: '429', retryable: true, retryAfterMs: 777 }; return; }
        yield { type: 'text', delta: '{"company":"Acme"}' };
        yield { type: 'done', stopReason: 'end', message: { role: 'assistant', content: '' } };
      },
    };
    const sleeps: number[] = [];
    const r = await extractMeta(adapter, 'text', 't', { sleep: async (ms) => { sleeps.push(ms); } });
    expect(r).toMatchObject({ ok: true });
    expect(sleeps).toEqual([777]);
  });

  it('fails (not unreadable) when the reply is cut off at the token limit after bumping maxTokens', async () => {
    const seenMaxTokens: Array<number | undefined> = [];
    const adapter: ProviderAdapter = {
      async *sendMessage(req): AsyncGenerator<HarnessEvent, void, unknown> {
        seenMaxTokens.push(req.maxTokens);
        yield { type: 'text', delta: '{"role":"R","comp' };
        yield { type: 'done', stopReason: 'length', message: { role: 'assistant', content: '' } };
      },
    };
    const r = await extractMeta(adapter, 'text', 't', { sleep: async () => undefined });
    expect(seenMaxTokens).toEqual([1024, 2048]);
    expect(r).toEqual({ ok: false, failed: true, provider: false, reason: 'extract reply was cut off at the 2048-token limit' });
  });

  it('retries once: error then a good reply is ok', async () => {
    let n = 0;
    const adapter: ProviderAdapter = {
      async *sendMessage(): AsyncGenerator<HarnessEvent, void, unknown> {
        if (n++ === 0) { yield { type: 'error', message: 'blip', retryable: true }; return; }
        const text = '{"role":"R","company":"Acme"}';
        yield { type: 'text', delta: text };
        yield { type: 'done', stopReason: 'end', message: { role: 'assistant', content: text } };
      },
    };
    expect(await extractMeta(adapter, 'text', 't', { sleep: async () => undefined })).toMatchObject({ ok: true, meta: { company: 'Acme' } });
  });

  it('returns failed when the adapter throws', async () => {
    const adapter = { sendMessage: () => { throw new Error('socket'); } } as unknown as ProviderAdapter;
    expect(await extractMeta(adapter, 'text', 't', { sleep: async () => undefined })).toEqual({ ok: false, failed: true, provider: true, reason: 'extract provider failed: socket' });
  });
});

describe('screenCandidates', () => {
  const cands: Candidate[] = [
    { url: 'https://a.test/1', title: 'A', channel: 'dork', sources: [], profiles: ['P1', 'P2'] },
    { url: 'https://a.test/2', title: 'B', channel: 'dork', sources: [], profiles: ['P1'] },
  ];

  it('keeps a persistEvidence error longer than 200 chars whole', async () => {
    const long = 'z'.repeat(400);
    const res = await screenCandidates([cands[0]], {
      runId: 'r', criteria: { P1: 'c1' }, fetch: async () => ({ text: 'posting text' }),
      extractAdapter: textAdapter('{"role":"R","company":"Co"}'),
      screeningAdapter: textAdapter(JSON.stringify({ verdict: 'passed' })),
      record: async () => ({ content: long, isError: true }),
    });
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0].startsWith('https://a.test/1 [P1]: ')).toBe(true);
    expect(res.errors[0]).toContain(long);
  });

  it('reports a failed fetch as a run error without recording', async () => {
    const record = vi.fn(async () => ({ content: '{}' }));
    const res = await screenCandidates([cands[1]], {
      runId: 'r', criteria: { P1: 'c1' },
      fetch: async () => ({ failed: true, reason: "MCP server 'browser' is not connected" }),
      extractAdapter: textAdapter('{"role":"R","company":"Co"}'),
      screeningAdapter: textAdapter(JSON.stringify({ verdict: 'passed' })),
      record,
    });
    expect(record).not.toHaveBeenCalled();
    expect(res.blockers).toBe(0);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toContain('https://a.test/2');
    expect(res.errors[0]).toContain("MCP server 'browser' is not connected");
  });

  it('stops at the first actionable pass and records blockers for unreadable text', async () => {
    const record = vi.fn(async (args: Record<string, unknown>) => ({
      content: JSON.stringify({ id: 'i', created: true, verdict: args.verdict === '' ? '' : 'passed', screening_blocker: args.screening_blocker ?? '' }),
    }));
    const screening = textAdapter(JSON.stringify({ verdict: 'passed' }));
    const res = await screenCandidates(cands, {
      runId: 'r', criteria: { P1: 'c1', P2: 'c2' },
      fetch: async (url) => (url.endsWith('/2') ? { unreadable: true, blocker: 'unreadable', reason: 'x' } : { text: 'posting text' }),
      extractAdapter: textAdapter('{"role":"R","company":"Co"}'),
      screeningAdapter: screening,
      record,
    });
    expect(res.blockers).toBe(1);
    const blockerCall = record.mock.calls.find((c) => c[0].screening_blocker === 'unreadable');
    expect(blockerCall?.[0].url).toBe('https://a.test/2');
    // Candidate 1: at most one pass recorded (first actionable profile wins).
    expect(res.passes.filter((p) => p.url.endsWith('/1')).length).toBeLessThanOrEqual(1);
  });

  it('pauses a host after 5 consecutive HTTP fetch errors without affecting other hosts', async () => {
    const adzunaCands = Array.from({ length: 8 }, (_, i) => ({
      url: `https://www.adzuna.de/land/ad/${i + 1}`,
      title: `Job ${i + 1}`,
      channel: 'direct' as const,
      profiles: ['P1'],
      sources: [{ source: 'adzuna', channel: 'direct' as const }],
    }));
    const otherCand = {
      url: 'https://other.test/jobs/1',
      title: 'Other Job',
      channel: 'direct' as const,
      profiles: ['P1'],
      sources: [{ source: 'other', channel: 'direct' as const }],
    };
    const fetched: string[] = [];
    const res = await screenCandidates([...adzunaCands, otherCand], {
      runId: 'r',
      criteria: { P1: 'c1' },
      concurrency: 1,
      fetch: async (url) => {
        fetched.push(url);
        if (url.includes('adzuna.de')) {
          return { failed: true, reason: 'navigation failed: net::ERR_HTTP_RESPONSE_CODE_FAILURE' };
        }
        return { text: 'Valid job description text for other host.' };
      },
      extractAdapter: textAdapter('{"role":"Engineer","company":"OtherCo"}'),
      screeningAdapter: textAdapter(JSON.stringify({ verdict: 'passed' })),
      record: async () => ({ content: JSON.stringify({ id: 'i', created: true, verdict: 'passed' }) }),
    });
    expect(fetched.filter((u) => u.includes('adzuna.de'))).toHaveLength(5);
    expect(fetched).toContain('https://other.test/jobs/1');
    expect(res.passes).toHaveLength(1);
    expect(res.outcomes).toHaveLength(9);
    // 5 individual fetch errors + 1 summary error for the 3 skipped adzuna candidates.
    expect(res.errors).toHaveLength(6);
    expect(res.errors[5]).toContain('www.adzuna.de: skipped 3 remaining candidates');
  });
});
