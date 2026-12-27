/**
 * Compose a stage's static system prompt from prompt.md and RUNBOOK.md sections
 * named in stages.ts (byte-identical across runs for prompt caching).
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractSectionFromMarkdown } from '../builtins/readRunbook.js';
import { STAGES, type StageName } from '../stages.js';

const SECTION_SEPARATOR = '\n\n';

/** Locate the agent directory (the one holding RUNBOOK.md), from src or dist. */
export function defaultAgentDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../..', '../../..']) {
    const dir = resolve(here, rel);
    if (existsSync(join(dir, 'RUNBOOK.md'))) return dir;
  }
  return resolve(here, '../..');
}

/** Read one markdown file once and extract its requested sections. */
async function sectionsFrom(path: string, names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const raw = await readFile(path, 'utf8');
  return names.map((section) => {
    const res = extractSectionFromMarkdown(raw, section);
    if (res.isError) throw new Error(`stage prompt section '${section}' not found in ${path}`);
    return res.content;
  });
}

export async function composeStagePrompt(stage: StageName, agentDir: string = defaultAgentDir()): Promise<string> {
  const def = STAGES[stage];
  const [prompt, runbook] = await Promise.all([
    sectionsFrom(join(agentDir, 'prompt.md'), def.promptSections ?? []),
    sectionsFrom(join(agentDir, 'RUNBOOK.md'), def.runbookSections ?? []),
  ]);
  return [...prompt, ...runbook].join(SECTION_SEPARATOR);
}
