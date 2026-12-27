/** Per-board serial harvesting for `harvest_postings`. */

import { blockedResult, classifySnapshot } from './harvestClassify.js';
import { buildSearchUrl, navigateAndSnapshot, refuseSignInUrl, settleIfLoading } from './harvestNavigate.js';
import { searchAndClassify } from './harvestSearch.js';
import type { BrowserToolCall, HarvestBoardRequest, HarvestBoardResult } from './harvestTypes.js';

function resolveTemplatedBoard(board: HarvestBoardRequest): { board: HarvestBoardRequest; locationNote?: string } {
  if (!board.searchUrl) return { board };
  const url = buildSearchUrl(board.searchUrl, board.keywords, board.location);
  const locationNote =
    board.location && !board.searchUrl.includes('{location}')
      ? 'location not applied: search URL template has no {location}'
      : undefined;
  return { board: { ...board, url }, locationNote };
}

function withLocationTemplateNote(result: HarvestBoardResult, locationNote: string | undefined): HarvestBoardResult {
  if (!locationNote) return result;
  return { ...result, note: result.note ? `${result.note}; ${locationNote}` : locationNote };
}

/** Coerce an unknown thrown value into a message string. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function harvestOneBoard(call: BrowserToolCall, board: HarvestBoardRequest): Promise<HarvestBoardResult> {
  const { board: resolved, locationNote } = resolveTemplatedBoard(board);
  const refused = refuseSignInUrl(resolved);
  if (refused) return withLocationTemplateNote(refused, locationNote);
  const navigated = await navigateAndSnapshot(call, resolved.url);
  if ('error' in navigated) return withLocationTemplateNote(blockedResult(resolved, navigated.error, navigated.blockKind), locationNote);
  if (resolved.searchUrl) {
    const settled = await settleIfLoading(call, navigated.snapshot);
    return withLocationTemplateNote(classifySnapshot(resolved, settled), locationNote);
  }
  return searchAndClassify(call, resolved, navigated.snapshot);
}

export async function harvestOneBoardSafely(call: BrowserToolCall, board: HarvestBoardRequest): Promise<HarvestBoardResult> {
  const { board: resolved } = resolveTemplatedBoard(board);
  try {
    return await harvestOneBoard(call, board);
  } catch (err) {
    return blockedResult(resolved, `harvest failed: ${errorMessage(err)}`);
  }
}

/** Harvest every board serially on the primary browser connection. */
export async function harvestSerial(call: BrowserToolCall, boards: HarvestBoardRequest[]): Promise<HarvestBoardResult[]> {
  const results: HarvestBoardResult[] = [];
  for (const board of boards) {
    results.push(await harvestOneBoardSafely(call, board));
  }
  return results;
}
