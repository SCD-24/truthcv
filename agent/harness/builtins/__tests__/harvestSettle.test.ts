import { describe, expect, it } from 'vitest';
import { settleIfLoading } from '../harvestNavigate.js';
import type { BrowserToolCall } from '../harvestTypes.js';

function stub(snapshots: Array<{ content: string; isError: boolean }>): { call: BrowserToolCall; names: string[] } {
  const names: string[] = [];
  let i = 0;
  const call: BrowserToolCall = async (name) => {
    names.push(name);
    if (name === 'browser_snapshot') return snapshots[Math.min(i++, snapshots.length - 1)];
    return { content: 'ok', isError: false };
  };
  return { call, names };
}

const ok = (content: string) => ({ content, isError: false });

describe('settleIfLoading', () => {
  it('makes no calls when not loading', async () => {
    const { call, names } = stub([]);
    expect(await settleIfLoading(call, 'all done')).toBe('all done');
    expect(names).toEqual([]);
  });
  it('ignores posting titles containing Loading', async () => {
    const { call, names } = stub([]);
    await settleIfLoading(call, '- link "Loading Dock Manager" [ref=e1]:\n  - /url: https://a.example/1');
    expect(names).toEqual([]);
  });
  it('does not trigger on Job Details Analyst', async () => {
    const { call, names } = stub([]);
    await settleIfLoading(call, '- link "Job Details Analyst" [ref=e1]');
    expect(names).toEqual([]);
  });
  it.each(['- status "Loading the job description"', '- alert [ref=e1]: Loading job details'])('waits while %s', async (marker) => {
    const { call, names } = stub([ok(marker), ok('ready')]);
    expect(await settleIfLoading(call, marker)).toBe('ready');
    expect(names.filter((n) => n === 'browser_wait_for')).toHaveLength(2);
  });
  it('resolves on first retry', async () => {
    const { call, names } = stub([ok('results ready')]);
    expect(await settleIfLoading(call, 'Finding jobs...')).toBe('results ready');
    expect(names.filter((n) => n === 'browser_wait_for')).toHaveLength(1);
  });
  it('waits at most five times when still loading', async () => {
    const { call, names } = stub([ok('Loading...')]);
    await settleIfLoading(call, 'Loading...');
    expect(names.filter((n) => n === 'browser_wait_for')).toHaveLength(5);
  });
  it('exits early once the page clears', async () => {
    const { call, names } = stub([ok('Loading...'), ok('Loading...'), ok('results ready')]);
    expect(await settleIfLoading(call, 'Loading...')).toBe('results ready');
    expect(names.filter((n) => n === 'browser_wait_for')).toHaveLength(3);
  });
  it('returns previous snapshot on snapshot error', async () => {
    const { call } = stub([{ content: 'boom', isError: true }]);
    expect(await settleIfLoading(call, 'Loading...')).toBe('Loading...');
  });
  it('does not stall on static progressbar elements', async () => {
    const { call, names } = stub([]);
    const snap = '- progressbar "Profile completeness" [ref=e1]\n- link "Staff Engineer" [ref=e2]';
    expect(await settleIfLoading(call, snap)).toBe(snap);
    expect(names).toEqual([]);
  });
});
