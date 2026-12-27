/**
 * Built-in `harvest_postings` tool: harvests one or more direct-search boards
 * serially through the primary browser MCP connection and extracts posting URLs
 * from the accessibility tree.
 */

import type { ToolDefinition } from '../providers/types.js';
import { errorMessage, harvestSerial } from './harvestBoard.js';
import { fitRawSnapshots } from './harvestExcerpt.js';
import type { BrowserToolCall, HarvestBoardRequest, HarvestBoardResult, HarvestPostingsResult } from './harvestTypes.js';

export type {
  BlockKind,
  BrowserToolCall,
  BrowserToolResult,
  HarvestBoardRequest,
  HarvestBoardResult,
  HarvestedPosting,
  HarvestOutcome,
  HarvestPostingsResult,
} from './harvestTypes.js';

export const harvestPostingsTool: ToolDefinition = {
  name: 'harvest_postings',
  description:
    "Harvest one or more direct-search boards' results serially in one call. " +
    'Extracts posting URLs from the accessibility tree using known ATS URL shapes, ' +
    'optional postingUrlPattern glob, or same-site job-link rules. Returns per-board ' +
    'outcome ("searched", "empty", "needs_review", or "blocked" with optional blockKind). ' +
    'When searchUrl is set, navigates directly to the built template URL without typing.',
  inputSchema: {
    type: 'object',
    properties: {
      boards: {
        type: 'array',
        description: 'One or more boards to harvest in order, serially on the primary browser connection.',
        items: {
          type: 'object',
          properties: {
            board: { type: 'string', description: "The board's name, for reporting." },
            url: { type: 'string', description: "The board's search or listing URL to open." },
            keywords: { type: 'string', description: 'Keywords to type into the detected search box, if any.' },
            location: { type: 'string', description: "Location to type into the board's detected location field, if any." },
            searchUrl: { type: 'string', description: 'Templated search URL with {keywords} (and optional {location}).' },
            postingUrlPattern: { type: 'string', description: "Glob ('*') matching this board's posting-link URL shape." },
          },
          required: ['board', 'url'],
          additionalProperties: false,
        },
      },
    },
    required: ['boards'],
    additionalProperties: false,
  },
};

function logHarvestMode(boardCount: number): void {
  process.stderr.write(`${JSON.stringify({ event: 'harvest_postings.mode', mode: 'serial', boards: boardCount })}\n`);
}

function isBoardLike(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.board === 'string' && v.board.trim() !== '' && typeof v.url === 'string' && v.url.trim() !== '';
}

function coerceBoard(v: Record<string, unknown>): HarvestBoardRequest {
  return {
    board: v.board as string,
    url: v.url as string,
    keywords: typeof v.keywords === 'string' ? v.keywords : undefined,
    location: typeof v.location === 'string' ? v.location : undefined,
    searchUrl: typeof v.searchUrl === 'string' ? v.searchUrl : undefined,
    postingUrlPattern: typeof v.postingUrlPattern === 'string' ? v.postingUrlPattern : undefined,
  };
}

function coerceBoards(raw: unknown): HarvestBoardRequest[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isBoardLike).map(coerceBoard);
}

/** Harvest one or more boards serially on the primary browser connection. Never throws. */
export async function harvestPostings(
  rawArgs: Record<string, unknown>,
  call: BrowserToolCall,
  resultBudgetChars?: number,
): Promise<HarvestPostingsResult> {
  const boards = coerceBoards(rawArgs.boards);
  if (boards.length === 0) {
    return { content: 'harvest_postings requires a non-empty boards array, each with board and url.', isError: true };
  }
  try {
    logHarvestMode(boards.length);
    const raw: HarvestBoardResult[] = await harvestSerial(call, boards);
    const results = resultBudgetChars ? fitRawSnapshots(raw, resultBudgetChars) : raw;
    return { content: JSON.stringify({ results }), isError: false };
  } catch (err) {
    return { content: `harvest_postings failed: ${errorMessage(err)}`, isError: true };
  }
}
