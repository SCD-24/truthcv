/**
 * Turns discovery batches into screening work: dedupes postings across all
 * batches by posting key (tracking which profiles each was queued for), asks
 * the server which are unscreened (fail-open), queues those, and keeps the
 * dropped URLs (with sources) for the funnel.
 */
import type { CandidateQueue } from './candidateQueue.js';
import { postingKey } from './postingKey.js';
import type { Candidate, DroppedUrl, McpCall } from './types.js';

/** Intake handle. */
export interface CandidateIntake {
  /** Accept one discovery batch. */
  push: (batch: Candidate[]) => Promise<void>;
  /** URLs the server dropped before screening (plus cross-batch duplicates). */
  dropped: DroppedUrl[];
  /** Every first-seen candidate the intake accepted, profiles/sources merged. */
  accepted: Candidate[];
}

interface DroppedRow { url?: unknown; reason?: unknown; duplicate_of?: unknown }

/** Map server dropped rows to DroppedUrl (unknown URLs are skipped). */
function droppedFrom(rows: unknown, byUrl: Map<string, Candidate>): DroppedUrl[] {
  const out: DroppedUrl[] = [];
  for (const r of Array.isArray(rows) ? (rows as DroppedRow[]) : []) {
    const c = r && byUrl.get(String(r.url));
    if (!c) continue;
    const row: DroppedUrl = { url: c.url, reason: r.reason as DroppedUrl['reason'], sources: c.sources };
    if (typeof r.duplicate_of === 'string') row.duplicate_of = r.duplicate_of;
    out.push(row);
  }
  return out;
}

/** Shared non-empty profile list when every candidate in `fresh` targets the same profiles, else undefined. */
function sharedProfiles(fresh: Candidate[]): string[] | undefined {
  if (fresh.length === 0) return undefined;
  const first = [...new Set(fresh[0].profiles.map((p) => p.trim()).filter(Boolean))].sort();
  if (first.length === 0) return undefined;
  const sig = first.join('\0');
  for (let i = 1; i < fresh.length; i++) {
    const next = [...new Set(fresh[i].profiles.map((p) => p.trim()).filter(Boolean))].sort();
    if (next.join('\0') !== sig) return undefined;
  }
  return first;
}

/** Ask the server which of `fresh` are unscreened; on any failure keep all. */
async function filterBatch(mcp: McpCall, fresh: Candidate[], dropped: DroppedUrl[]): Promise<Candidate[]> {
  try {
    const args: Record<string, unknown> = { urls: fresh.map((c) => c.url) };
    const profiles = sharedProfiles(fresh);
    if (profiles) args.profiles = profiles;
    const res = await mcp('filter_unscreened_urls', args);
    if (res.isError) return fresh;
    const parsed = JSON.parse(res.content) as { unscreened?: string[]; dropped?: unknown };
    const keep = new Set(parsed.unscreened ?? fresh.map((c) => c.url));
    dropped.push(...droppedFrom(parsed.dropped, new Map(fresh.map((c) => [c.url, c]))));
    return fresh.filter((c) => keep.has(c.url));
  } catch {
    return fresh;
  }
}

/** Merge a repeat sighting's profiles and sources into the intake's own record. */
function merge(prev: Candidate, c: Candidate): void {
  for (const p of c.profiles) if (!prev.profiles.includes(p)) prev.profiles.push(p);
  for (const s of c.sources) {
    if (!prev.sources.some((x) => x.source === s.source && x.channel === s.channel)) prev.sources.push(s);
  }
}

/**
 * Create the intake feeding `queue`.
 *
 * @param mcp MCP tool caller (filter_unscreened_urls).
 * @param queue Queue the unscreened candidates are pushed to.
 */
export function createIntake(mcp: McpCall, queue: CandidateQueue): CandidateIntake {
  const seen = new Map<string, Candidate>();
  const queuedKeys = new Set<string>();
  const checkedProfiles = new Map<string, Set<string>>();
  const dropped: DroppedUrl[] = [];
  const push = async (batch: Candidate[]): Promise<void> => {
    const fresh: Candidate[] = [];
    const freshByKey = new Map<string, Candidate>();
    for (const c of batch) {
      const key = postingKey(c.url) || c.url;
      const inBatch = freshByKey.get(key);
      if (inBatch) {
        merge(inBatch, c);
        const prev = seen.get(key);
        if (prev) merge(prev, c);
        const checked = checkedProfiles.get(key);
        if (checked) for (const p of c.profiles) checked.add(p);
        if (c.url !== inBatch.url) {
          dropped.push({ url: c.url, reason: 'duplicate', duplicate_of: inBatch.url, sources: c.sources });
        }
        continue;
      }
      const prev = seen.get(key);
      if (!prev) {
        seen.set(key, { ...c, profiles: [...c.profiles], sources: [...c.sources] });
        checkedProfiles.set(key, new Set(c.profiles));
        const item: Candidate = { ...c, profiles: [...c.profiles], sources: [...c.sources] };
        fresh.push(item);
        freshByKey.set(key, item);
        continue;
      }
      merge(prev, c);
      if (queuedKeys.has(key)) {
        if (c.url !== prev.url) {
          dropped.push({ url: c.url, reason: 'duplicate', duplicate_of: prev.url, sources: c.sources });
        }
        continue;
      }
      const checked = checkedProfiles.get(key) ?? new Set<string>();
      const newProfiles = c.profiles.filter((p) => !checked.has(p));
      if (newProfiles.length === 0) {
        if (c.url !== prev.url) {
          dropped.push({ url: c.url, reason: 'duplicate', duplicate_of: prev.url, sources: c.sources });
        }
        continue;
      }
      for (const p of newProfiles) checked.add(p);
      checkedProfiles.set(key, checked);
      const item: Candidate = { ...c, profiles: newProfiles, sources: [...c.sources] };
      fresh.push(item);
      freshByKey.set(key, item);
    }
    if (fresh.length === 0) return;
    const kept = await filterBatch(mcp, fresh, dropped);
    for (const c of kept) queuedKeys.add(postingKey(c.url) || c.url);
    queue.push(kept);
  };
  return { push, dropped, get accepted() { return [...seen.values()]; } };
}
