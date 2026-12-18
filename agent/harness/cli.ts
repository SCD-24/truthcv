/**
 * Headless CLI entry point for the agent harness.
 *
 * `agent/daily-apply.sh` (a separate, later task) invokes this as
 * `node dist/harness/cli.js`, feeds it a prompt, and reads the child's EXIT
 * CODE to decide what happened. That exit-code contract is the machine
 * interface and is deliberately narrow and stable:
 *
 *   0  success        — the loop ended cleanly (`stopReason === 'end'`) AND
 *                       the agent called `finish_run` before stopping.
 *   2  turn cap       — the hard turn cap stopped the loop (`turnCapReached`).
 *   3  provider error — a non-retryable provider error, a truncated ('length')
 *                       or otherwise non-success loop outcome, or an unexpected
 *                       throw out of the loop.
 *   4  MCP failure    — the MCP layer could not be brought up at all: loading
 *                       the MCP config threw, pool construction threw, the
 *                       constructed pool exposes ZERO tools (every configured
 *                       server was unreachable, so the agent has no tool surface
 *                       to act through), OR the `browser` server does not
 *                       advertise every allowlisted browser tool the RUNBOOK
 *                       depends on (an upstream @playwright/mcp rename silently
 *                       dropped one). Per-server failures that still leave
 *                       SOME tools available are intentionally NOT a 4 — the
 *                       pool isolates them and the run proceeds, matching the
 *                       pool's own isolation design.
 *   5  bad config     — a required input is missing or invalid (prompt, model,
 *                       provider, wire, max-turns, or the auth rule below),
 *                       detected BEFORE any provider adapter or MCP pool is
 *                       constructed.
 *   6  unfinished run — the loop ended cleanly but the agent never called
 *                       `finish_run`, so it abandoned the run without reporting
 *                       an outcome. Screenings and applications are still
 *                       counted from their own records, but postings seen and
 *                       discovery coverage are partial. A clean end is otherwise
 *                       indistinguishable from a run that genuinely had
 *                       nothing to do, and the supervisor would record it as
 *                       "completed".
 *   1  fatal          — reserved for a truly unexpected crash in the runtime
 *                       guard (should not happen; runCli catches its own paths).
 *
 * Auth rule: `ollama` may run with an empty token but MUST have a base URL;
 * every other provider MUST have a non-empty token. `claude` can be either
 * oauth or api_key (the choice is selected by `authType`); `codex` can be
 * either subscription OAuth (over the openai-responses wire) or api_key.
 *
 * Progress is streamed to stdout as JSON Lines (one JSON object per line):
 * a `turnStart` per turn, the harness's own `text`/`toolCall`/`usage`/`error`
 * (and `reasoning`/`loopEvent`) events verbatim, a `toolResult` per executed
 * tool, and a final `done` carrying the outcome and exit code.
 *
 * SECURITY: no configured credential — the main model's token or the
 * screening model's — is ever echoed. Every stdout and stderr write passes
 * through {@link redactAll}, which strips every configured credential from
 * the text as a defense-in-depth guard even if an upstream error message
 * happened to embed one.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createDiagnostics, createDiagnosticsHealth, SAFE_RUN_ID, type DiagnosticsHealth } from './diagnostics.js';

import { createMcpClientPool, type McpClientPool } from './mcp/client.js';
import { loadMcpConfig, type McpServerConfig } from './mcp/config.js';
import { createRefreshingAdapterFactory } from './providers/authRefresh.js';
import {
  type Provider,
  type ProviderAdapterOptions,
  type Wire,
} from './providers/registry.js';
import type { ConversationMessage, HarnessEvent, ProviderAdapter } from './providers/types.js';
import {
  EMPTY_TURN_STOP_DETAIL,
  UNFINISHED_STOP_DETAIL,
  runLoop,
  DEFAULT_TOOL_CONCURRENCY,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_DELAY_MS,
  type LoopEvent,
  type LoopOutcome,
  type LoopResult,
} from './loop.js';
import { checkAdvertisedBrowserTools, sessionDeniedTools } from './tools.js';
import { type CompactionConfig } from './compaction.js';
import { discoverContextWindow, type DiscoveredContextWindow } from './contextWindow.js';
import { parseRoutes, resolveStageRoutes, type ResolvedRoutes, type RoutesDocument, type StageRoute } from './stages.js';

/** The CLI's process exit codes; see the module comment for the full contract. */
export const ExitCode = {
  /** The loop ended cleanly AND the agent called `finish_run` before stopping. */
  Success: 0,
  /** The hard turn cap stopped the loop. */
  TurnCapReached: 2,
  /** A non-retryable provider error or other non-success loop outcome. */
  ProviderError: 3,
  /** The MCP layer could not be brought up at all. */
  McpFailure: 4,
  /** A required input was missing or invalid, detected before startup. */
  BadConfig: 5,
  /** The loop ended cleanly but the agent never called `finish_run`. */
  UnfinishedRun: 6,
} as const;

/** Default hard turn cap when neither flag nor env supplies one. */
const DEFAULT_MAX_TURNS = 40;

/** Default cap on a single MCP tool result's characters when unset. */
const DEFAULT_MAX_TOOL_RESULT_CHARS = 24000;

/**
 * The system prompt sent on every request. The user's prompt is delivered as
 * the initial user message; this CLI adds no separate system prompt of its own
 * (a later task may introduce one).
 */
const SYSTEM_PROMPT = '';

/** Parsed argv split into `--flag value` pairs and bare positional arguments. */
export interface ParsedArgs {
  /** Flag name (without the leading `--`) to its string value ('' if valueless). */
  flags: Record<string, string>;
  /** Positional arguments in order. */
  positional: string[];
}

/** The fully-resolved configuration a single run needs. */
export interface CliConfig {
  /** The task prompt delivered as the initial user message. */
  prompt: string;
  /** Model identifier requested from the provider. */
  model: string;
  /** Logical provider being targeted. */
  provider: Provider;
  /** Wire protocol the provider speaks. */
  wire: Wire;
  /** Credential token; may be empty only for `ollama`. */
  token: string;
  /** Base URL; required for `ollama`, optional otherwise. */
  baseUrl: string;
  /**
   * How `token` should be presented on the wire — `'oauth'` (Bearer token),
   * `'api_key'` (vendor api-key header), or `'url'` (no credential, e.g.
   * ollama). Distinct from `provider`: a claude connection can be either
   * oauth or api_key. Undefined defaults to `'api_key'` in the adapter
   * registry, so this MUST be threaded through explicitly for oauth claude
   * connections or their token is sent via the wrong header and rejected.
   */
  authType?: 'oauth' | 'api_key' | 'url';
  /** Path to the MCP config JSON file. */
  mcpConfigPath: string;
  /** Hard cap on completed loop turns. */
  maxTurns: number;
  /**
   * The tool the loop treats as this run's outcome-reporting call — see
   * loop.ts's `LoopConfig.finishToolName`. `'finish_run'` (default) closes a
   * single-session run; `'finish_phase'` closes one channel session of a
   * per-channel-sessions run, sharing a run_id with sibling sessions.
   */
  finishToolName: string;
  /**
   * Maximum characters of a single MCP tool result inserted into the
   * conversation. A larger result is truncated with an explicit marker before
   * the model sees it, so it never receives silently partial data.
   */
  maxToolResultChars: number;
  /**
   * Max non-browser tool calls one turn dispatches concurrently. Browser
   * calls always run one at a time regardless of this value (see loop.ts's
   * `BROWSER_SERVER_NAME`). Defaults to loop.ts's `DEFAULT_TOOL_CONCURRENCY`
   * when unset.
   */
  maxToolConcurrency: number;
  /**
   * Cap on consecutive retryable-error retries within one turn, before the
   * loop gives up. Defaults to loop.ts's `DEFAULT_MAX_RETRIES` when unset.
   */
  maxConsecutiveRetries: number;
  /**
   * Ceiling on a single retry backoff delay, in ms, so a "retry in hours"
   * response fails fast instead of parking an unattended run. Defaults to
   * loop.ts's `DEFAULT_MAX_RETRY_DELAY_MS` when unset.
   */
  maxRetryDelayMs: number;
  /**
   * Whether Anthropic prompt-cache `cache_control` breakpoints are placed on
   * the wire. An escape hatch: false fully disables caching (Anthropic wire
   * only; no effect on the OpenAI-compatible wire).
   */
  promptCache: boolean;
  /** Where to write the final assistant message text; omitted to write nothing. */
  outputFile?: string;
  /** Where to write the failure detail on a non-zero exit; omitted to write nothing. */
  reasonFile?: string;
  /** Dedicated metadata-only run stream, disabled if the safe run ID is absent. */
  diagnosticsFile?: string;
  runId?: string;
  /**
   * Model identifier for the `screen_posting` built-in's own provider adapter
   * (see `agent/harness/builtins/screenPosting.ts`). Defaults to {@link
   * CliConfig.model} — the main model — when unset, so an operator who
   * configures nothing keeps today's behaviour exactly: one model doing both
   * jobs. Set it to a cheaper model to screen postings in isolated,
   * lower-cost subagent calls instead.
   */
  screeningModel: string;
  /** Logical provider for the screening adapter. Defaults to {@link
   * CliConfig.provider} when unset. */
  screeningProvider: Provider;
  /** Wire protocol for the screening adapter. Defaults to {@link
   * CliConfig.wire} when unset. */
  screeningWire: Wire;
  /** Credential token for the screening adapter. Defaults to {@link
   * CliConfig.token} when unset. */
  screeningToken: string;
  /** Base URL for the screening adapter. Defaults to {@link
   * CliConfig.baseUrl} when unset. */
  screeningBaseUrl: string;
  /** Auth routing for the screening adapter. Defaults to {@link
   * CliConfig.authType} when unset. */
  screeningAuthType?: 'oauth' | 'api_key' | 'url';
  /** Every stage's resolved route (apply/screening/extract), see stages.ts. */
  stageRoutes?: ResolvedRoutes;
  /** Static system prompt from `--system-prompt-file`; replaces {@link SYSTEM_PROMPT} when set. */
  systemPrompt?: string;
}

/**
 * Injectable dependencies for {@link runCli}. Every field defaults to the real
 * implementation; tests supply fakes so no network or real MCP server is
 * touched.
 */
export interface CliDeps {
  /** Build the provider adapter. Defaults to a 401-refreshing wrapper around the registry factory. */
  createAdapter?: (opts: ProviderAdapterOptions) => ProviderAdapter;
  /** Build and connect the MCP pool. Defaults to {@link createMcpClientPool}. */
  createPool?: (servers: McpServerConfig[]) => Promise<McpClientPool>;
  /** Load the MCP server list. Defaults to {@link loadMcpConfig}. */
  loadConfig?: (path: string, env: NodeJS.ProcessEnv) => McpServerConfig[];
  /** Write one stdout line. Defaults to `process.stdout`. */
  stdout?: (line: string) => void;
  /** Write one stderr line. Defaults to `process.stderr`. */
  stderr?: (line: string) => void;
  /** Read a UTF-8 text file. Defaults to `node:fs/promises` readFile. */
  readFileText?: (path: string) => Promise<string>;
  /** Read the full prompt from stdin. Defaults to draining `process.stdin`. */
  readStdin?: () => Promise<string>;
  /** Write the final assistant text to a file. Defaults to `writeFile`. */
  writeOutput?: (path: string, text: string) => Promise<void>;
  /** Optional private health transport, independently injectable for CLI tests. */
  healthWriter?: (fd: number) => DiagnosticsHealth;
  /** Discover a model's context window from its provider. Defaults to {@link
   * discoverContextWindow}; tests inject a fake so no network is touched. */
  discoverContextWindow?: (opts: {
    provider: Provider;
    wire: Wire;
    model: string;
    baseUrl: string;
    token: string;
    authType?: CliConfig['authType'];
  }) => Promise<DiscoveredContextWindow>;
}

/** The same dependency set with every field resolved to a concrete function. */
interface ResolvedDeps {
  healthWriter?: (fd: number) => DiagnosticsHealth;
  createAdapter: (opts: ProviderAdapterOptions) => ProviderAdapter;
  createPool: (servers: McpServerConfig[]) => Promise<McpClientPool>;
  loadConfig: (path: string, env: NodeJS.ProcessEnv) => McpServerConfig[];
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  readFileText: (path: string) => Promise<string>;
  readStdin: () => Promise<string>;
  writeOutput: (path: string, text: string) => Promise<void>;
  discoverContextWindow: (opts: {
    provider: Provider;
    wire: Wire;
    model: string;
    baseUrl: string;
    token: string;
    authType?: CliConfig['authType'];
  }) => Promise<DiscoveredContextWindow>;
}

/** The redacting stdout (JSON) and stderr (text) writers for a run. */
interface Emitter {
  /** Serialize an object to a redacted JSON line on stdout. */
  json: (obj: unknown) => void;
  /** Write a redacted text line on stderr. */
  err: (text: string) => void;
}

/**
 * Split argv into `--flag [value]` pairs and positional arguments.
 *
 * A `--flag` consumes the next token as its value unless that token is itself a
 * `--flag` (or absent), in which case the flag is recorded with an empty value.
 *
 * @param argv Arguments after the node binary and script (e.g. `process.argv.slice(2)`).
 * @returns The parsed flags and positionals.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const hasNext = i + 1 < argv.length;
    const next = hasNext ? argv[i + 1] : '';
    const hasValue = hasNext && !next.startsWith('--');
    flags[arg.slice(2)] = hasValue ? next : '';
    if (hasValue) i += 1;
  }
  return { flags, positional };
}

/** Read the prompt from `--prompt-file`, else a positional, else stdin. */
async function resolvePrompt(
  parsed: ParsedArgs,
  io: { readFileText: (p: string) => Promise<string>; readStdin: () => Promise<string> },
): Promise<string> {
  const file = parsed.flags['prompt-file'];
  if (file) return (await io.readFileText(file)).trim();
  if (parsed.positional.length > 0) return parsed.positional[parsed.positional.length - 1];
  return (await io.readStdin()).trim();
}

/** Parse `--max-turns`/`AGENT_MAX_TURNS`, defaulting when unset; NaN if invalid. */
function resolveMaxTurns(flag: string | undefined, envVal: string | undefined): number {
  const raw = flag || envVal;
  if (!raw) return DEFAULT_MAX_TURNS;
  return Number.parseInt(raw, 10);
}

/**
 * Parse `--max-tool-result-chars`/`AGENT_MAX_TOOL_RESULT_CHARS`, defaulting when
 * unset; NaN if invalid. CLI flag wins over env var wins over the default,
 * matching resolveMaxTurns.
 */
function resolveMaxToolResultChars(flag: string | undefined, envVal: string | undefined): number {
  const raw = (flag || envVal || '').trim();
  if (!raw) return DEFAULT_MAX_TOOL_RESULT_CHARS;
  // Digits only, deliberately. parseInt stops at the first non-digit and
  // keeps what it has, so a stray "24000k" or "0x10" validates as a
  // plausible-looking positive integer instead of the NaN it should be.
  if (!/^\d+$/.test(raw)) return Number.NaN;
  return Number.parseInt(raw, 10);
}

/**
 * Parse `--max-tool-concurrency`/`AGENT_MAX_TOOL_CONCURRENCY`, defaulting to
 * loop.ts's `DEFAULT_TOOL_CONCURRENCY` when unset; NaN if invalid. Same shape
 * as resolveMaxToolResultChars, so an operator-supplied 0 or negative value is
 * caught here by validateConfig rather than reaching runPool, which only
 * clamps a value it receives — it cannot tell a deliberate 0 from a bug.
 */
function resolveMaxToolConcurrency(flag: string | undefined, envVal: string | undefined): number {
  const raw = (flag || envVal || '').trim();
  if (!raw) return DEFAULT_TOOL_CONCURRENCY;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  return Number.parseInt(raw, 10);
}

/**
 * Parse `--max-retries`/`AGENT_MAX_RETRIES`, defaulting to loop.ts's
 * `DEFAULT_MAX_RETRIES` when unset; NaN if invalid. CLI flag wins over env var
 * wins over the default, matching resolveMaxTurns.
 */
function resolveMaxRetries(flag: string | undefined, envVal: string | undefined): number {
  const raw = (flag || envVal || '').trim();
  if (!raw) return DEFAULT_MAX_RETRIES;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  return Number.parseInt(raw, 10);
}

/**
 * Parse `--max-retry-delay-ms`/`AGENT_MAX_RETRY_DELAY_MS`, defaulting to
 * loop.ts's `DEFAULT_MAX_RETRY_DELAY_MS` when unset; NaN if invalid. CLI flag
 * wins over env var wins over the default, matching resolveMaxTurns.
 */
function resolveMaxRetryDelayMs(flag: string | undefined, envVal: string | undefined): number {
  const raw = (flag || envVal || '').trim();
  if (!raw) return DEFAULT_MAX_RETRY_DELAY_MS;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  return Number.parseInt(raw, 10);
}

/**
 * Parse `--prompt-cache`/`AGENT_PROMPT_CACHE` as a default-true escape hatch:
 * any value other than the literal string `'false'` leaves caching on. CLI flag
 * wins over env var wins over the default (on), matching resolveMaxTurns.
 */
function resolvePromptCache(flag: string | undefined, envVal: string | undefined): boolean {
  const raw = flag ?? envVal;
  if (raw === undefined || raw === '') return true;
  return raw !== 'false';
}

const FINISH_TOOL_NAMES = ['finish_run', 'finish_phase', 'finish_application'] as const;

/**
 * Parse `--finish-tool`/`AGENT_FINISH_TOOL`, defaulting to `finish_run` when
 * unset. CLI flag wins over env var wins over the default, matching
 * resolveMaxTurns. An unrecognized value is passed through unvalidated here —
 * validateConfig() rejects it as a config error, consistent with how other
 * flags are validated after parsing rather than during it.
 */
function resolveFinishToolName(flag: string | undefined, envVal: string | undefined): string {
  return flag || envVal || 'finish_run';
}

/**
 * Resolve the screening adapter's fields, defaulting every one to the
 * already-resolved main-model equivalent when unset — the default that keeps
 * an operator who configures nothing on today's exact behaviour.
 *
 * @param f Parsed CLI flags.
 * @param env The environment providing fallbacks.
 * @param main The already-resolved main-model fields to fall back to.
 * @returns The screening-adapter slice of a {@link CliConfig}.
 */
function resolveScreeningConfig(
  f: Record<string, string>,
  env: NodeJS.ProcessEnv,
  main: { model: string; provider: Provider; wire: Wire; token: string; baseUrl: string; authType?: CliConfig['authType'] },
  routes: RoutesDocument = {},
): Pick<
  CliConfig,
  'screeningModel' | 'screeningProvider' | 'screeningWire' | 'screeningToken' | 'screeningBaseUrl' | 'screeningAuthType' | 'stageRoutes'
> {
  // Treat empty strings in screening flags/env as unset so an exported-but-empty
  // shell variable (e.g. AGENT_SCREENING_API_KEY="") never clobbers the routes
  // file or main-model fallback credential.
  const nonEmpty = (v: string | undefined): string | undefined => (v ? v : undefined);
  const stageRoutes = resolveStageRoutes(routes, main as StageRoute, {
    screening: {
      model: nonEmpty(f['screening-model']) ?? nonEmpty(env.AGENT_SCREENING_MODEL),
      provider: (nonEmpty(f['screening-provider']) ?? nonEmpty(env.AGENT_SCREENING_PROVIDER)) as Provider | undefined,
      wire: (nonEmpty(f['screening-wire']) ?? nonEmpty(env.AGENT_SCREENING_WIRE)) as Wire | undefined,
      token: nonEmpty(f['screening-token']) ?? nonEmpty(env.AGENT_SCREENING_API_KEY),
      baseUrl: nonEmpty(f['screening-base-url']) ?? nonEmpty(env.AGENT_SCREENING_BASE_URL),
      authType: (nonEmpty(f['screening-auth-type']) ?? nonEmpty(env.AGENT_SCREENING_AUTH_TYPE)) as CliConfig['authType'],
    },
  });
  const s = stageRoutes.screening;
  return {
    screeningModel: s.model,
    screeningProvider: s.provider,
    screeningWire: s.wire,
    screeningToken: s.token,
    screeningBaseUrl: s.baseUrl,
    screeningAuthType: s.authType,
    stageRoutes,
  };
}

/** Read and parse `--routes-file`/`AGENT_ROUTES_FILE`; unreadable or absent yields no routes. */
async function loadRoutes(
  f: Record<string, string>,
  env: NodeJS.ProcessEnv,
  io: { readFileText: (p: string) => Promise<string> },
): Promise<RoutesDocument> {
  const path = f['routes-file'] || env.AGENT_ROUTES_FILE;
  if (!path) return {};
  try {
    return parseRoutes(await io.readFileText(path));
  } catch {
    return {};
  }
}

/**
 * Merge flags, environment and defaults (and read the prompt) into a
 * {@link CliConfig}. Performs no validation and constructs nothing.
 *
 * @param parsed The parsed argv.
 * @param env The environment providing fallbacks.
 * @param io The prompt-source functions (file/stdin), injectable for tests.
 * @returns The resolved, not-yet-validated configuration.
 */
export async function resolveConfig(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  io: { readFileText: (p: string) => Promise<string>; readStdin: () => Promise<string> },
): Promise<CliConfig> {
  const f = parsed.flags;
  const prompt = await resolvePrompt(parsed, io);
  const routes = await loadRoutes(f, env, io);
  // Field by field: an explicit flag/env value overrides only its own field;
  // everything else still comes from the routes file's apply route.
  const applyRoute = routes.apply ?? null;
  const model = f.model ?? env.AGENT_LLM_MODEL ?? applyRoute?.model ?? '';
  const provider = (f.provider ?? env.AGENT_LLM_PROVIDER ?? applyRoute?.provider ?? '') as Provider;
  const wire = (f.wire ?? env.AGENT_LLM_WIRE ?? applyRoute?.wire ?? '') as Wire;
  const token = f.token ?? env.AGENT_LLM_API_KEY ?? applyRoute?.token ?? '';
  const baseUrl = f['base-url'] ?? env.AGENT_LLM_BASE_URL ?? applyRoute?.baseUrl ?? '';
  const authType = (f['auth-type'] ?? env.AGENT_LLM_AUTH_TYPE ?? applyRoute?.authType ?? undefined) as CliConfig['authType'];
  const systemPrompt = f['system-prompt-file'] ? (await io.readFileText(f['system-prompt-file'])).trim() : undefined;
  return {
    prompt,
    model,
    provider,
    wire,
    token,
    baseUrl,
    authType,
    ...resolveScreeningConfig(f, env, { model, provider, wire, token, baseUrl, authType }, { ...routes, apply: null }),
    systemPrompt: systemPrompt || undefined,
    mcpConfigPath: f['mcp-config'] ?? env.MCP_CONFIG_PATH ?? 'mcp.json',
    maxTurns: resolveMaxTurns(f['max-turns'], env.AGENT_MAX_TURNS),
    finishToolName: resolveFinishToolName(f['finish-tool'], env.AGENT_FINISH_TOOL),
    maxToolResultChars: resolveMaxToolResultChars(f['max-tool-result-chars'], env.AGENT_MAX_TOOL_RESULT_CHARS),
    maxToolConcurrency: resolveMaxToolConcurrency(f['max-tool-concurrency'], env.AGENT_MAX_TOOL_CONCURRENCY),
    maxConsecutiveRetries: resolveMaxRetries(f['max-retries'], env.AGENT_MAX_RETRIES),
    maxRetryDelayMs: resolveMaxRetryDelayMs(f['max-retry-delay-ms'], env.AGENT_MAX_RETRY_DELAY_MS),
    promptCache: resolvePromptCache(f['prompt-cache'], env.AGENT_PROMPT_CACHE),
    outputFile: f['output-file'] || undefined,
    reasonFile: f['reason-file'] || undefined,
    diagnosticsFile: f['diagnostics-file'] || undefined,
    runId: f['run-id'] || undefined,
  };
}

/** Known providers, used to validate the resolved provider string. */
const PROVIDERS: readonly Provider[] = ['claude', 'codex', 'openrouter', 'ollama'];
/** Known wire protocols, used to validate the resolved wire string. */
const WIRES: readonly Wire[] = [
  'anthropic-messages',
  'openai-chat-completions',
  'openai-responses',
];

/** Whether the auth rule (token, or base-url for ollama) is satisfied. */
function validateAuth(config: CliConfig): string[] {
  if (config.provider === 'ollama') {
    return config.baseUrl ? [] : ['ollama requires a --base-url (or AGENT_LLM_BASE_URL)'];
  }
  return config.token ? [] : ['a non-empty --token (or AGENT_LLM_API_KEY) is required for this provider'];
}

/** Whether the screening adapter's own auth rule is satisfied, mirroring
 * {@link validateAuth} for the `screen_posting` built-in's provider fields. */
function validateScreeningAuth(config: CliConfig): string[] {
  if (config.screeningProvider === 'ollama') {
    return config.screeningBaseUrl
      ? []
      : ['ollama requires a --screening-base-url (or AGENT_SCREENING_BASE_URL) when the screening provider is ollama'];
  }
  return config.screeningToken
    ? []
    : ['a non-empty --screening-token (or AGENT_SCREENING_API_KEY) is required for this screening provider'];
}

/**
 * Validate a resolved configuration, returning a list of human-readable
 * problems (empty when the config is usable). Messages NEVER include the token
 * value.
 *
 * @param config The resolved configuration.
 * @returns Zero or more error strings; a non-empty result means exit code 5.
 */
export function validateConfig(config: CliConfig): string[] {
  const errors: string[] = [];
  if (!config.prompt) errors.push('a prompt is required (--prompt-file, stdin, or a positional argument)');
  if (!config.model) errors.push('a model is required (--model or AGENT_LLM_MODEL)');
  if (!PROVIDERS.includes(config.provider)) errors.push('a valid --provider (claude|codex|openrouter|ollama) is required');
  if (!WIRES.includes(config.wire)) errors.push('a valid --wire (anthropic-messages|openai-chat-completions|openai-responses) is required');
  if (!Number.isInteger(config.maxTurns) || config.maxTurns <= 0) errors.push('--max-turns must be a positive integer');
  if (!(FINISH_TOOL_NAMES as readonly string[]).includes(config.finishToolName))
    errors.push('--finish-tool must be one of finish_run|finish_phase|finish_application');
  if (!Number.isInteger(config.maxToolResultChars) || config.maxToolResultChars <= 0)
    errors.push('--max-tool-result-chars must be a positive integer');
  if (!Number.isInteger(config.maxToolConcurrency) || config.maxToolConcurrency <= 0)
    errors.push('--max-tool-concurrency must be a positive integer');
  if (!Number.isInteger(config.maxConsecutiveRetries) || config.maxConsecutiveRetries <= 0)
    errors.push('--max-retries must be a positive integer');
  if (!Number.isInteger(config.maxRetryDelayMs) || config.maxRetryDelayMs <= 0)
    errors.push('--max-retry-delay-ms must be a positive integer');
  errors.push(...validateAuth(config));
  if (!PROVIDERS.includes(config.screeningProvider))
    errors.push('a valid --screening-provider (claude|codex|openrouter|ollama) is required');
  if (!WIRES.includes(config.screeningWire))
    errors.push('a valid --screening-wire (anthropic-messages|openai-chat-completions|openai-responses) is required');
  errors.push(...validateScreeningAuth(config));
  return errors;
}

/**
 * Remove every occurrence of the raw token from `text`, replacing it with a
 * placeholder. A no-op when the token is empty (so a valueless ollama token
 * cannot turn into a wildcard replacement).
 *
 * @param text The text about to be written.
 * @param token The credential token to strip.
 * @returns The text with the token redacted.
 */
export function redact(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join('<redacted>');
}

/**
 * Redact every credential in `tokens` out of `text`, in order.
 *
 * A run configures more than one credential — the main model's token and,
 * when the `screen_posting` built-in uses a different provider, the
 * screening model's own token (`config.screeningToken`) — and BOTH must be
 * stripped from every line this process writes, not just the one that
 * happens to authenticate the main loop. A screening provider's error body
 * can echo the screening token verbatim (e.g. a 401 response), and that
 * token never otherwise passes through {@link redact} unless it is included
 * here.
 *
 * @param text The text about to be written.
 * @param tokens Every credential to strip; empty entries are no-ops.
 * @returns The text with every credential redacted.
 */
export function redactAll(text: string, tokens: readonly string[]): string {
  // Longest first: a token that contains another must be stripped whole,
  // not left as `<redacted>` plus the longer token's tail.
  const longestFirst = [...tokens].sort((x, y) => y.length - x.length);
  return longestFirst.reduce((acc, token) => redact(acc, token), text);
}

/**
 * Build the redacting stdout (JSON) and stderr (text) writers for a run,
 * stripping every credential in `tokens` from everything written.
 *
 * @param d The resolved dependencies (supplies `stdout`/`stderr`).
 * @param tokens Every credential to redact from this run's output.
 * @returns The redacting {@link Emitter}.
 */
function buildEmitter(d: ResolvedDeps, tokens: readonly string[]): Emitter {
  return {
    json: (obj) => d.stdout(redactAll(JSON.stringify(obj), tokens)),
    err: (text) => d.stderr(redactAll(text, tokens)),
  };
}

/**
 * Maximum characters of failure detail written to a reason file.
 *
 * A run record's stopped-reason is displayed in a UI card, so an unbounded
 * provider body — a 401 that echoes a whole HTML error page, a stack trace —
 * cannot be allowed onto it or it breaks the card's layout and buries the one
 * useful sentence. The bound is on UTF-16 code units (what `String.length`
 * counts), matching {@link MAX_ERROR_CONTENT_CHARS}'s convention.
 */
const MAX_REASON_CHARS = 240;

/**
 * Cap a reason-file line at {@link MAX_REASON_CHARS}, marking that it was cut.
 *
 * When over the bound the text is sliced to 239 code units and a single-char
 * ellipsis is appended, giving a result of exactly {@link MAX_REASON_CHARS}
 * code units — under the "under 240 chars" contract the reason card enforces.
 *
 * @param text The reason text about to be written.
 * @returns The text unchanged, or truncated to {@link MAX_REASON_CHARS} with a trailing ellipsis.
 */
function truncateReason(text: string): string {
  if (text.length <= MAX_REASON_CHARS) return text;
  return `${text.slice(0, MAX_REASON_CHARS - 1)}…`;
}

/**
 * Return the final assistant message's text: the content of the last
 * `assistant`-role message, or '' if there is none.
 *
 * @param messages The conversation history from a {@link LoopResult}.
 * @returns The final assistant text.
 */
export function finalAssistantText(messages: ConversationMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') return messages[i].content;
  }
  return '';
}

/**
 * Run the CLI once and return its exit code (never calls `process.exit`, so it
 * is directly testable). All output goes through the injectable, redacting
 * writers in `deps`.
 *
 * @param argv Arguments after the node binary and script.
 * @param env The environment providing fallbacks.
 * @param deps Injectable dependencies; defaults are the real implementations.
 * @returns The process exit code (see {@link ExitCode}).
 */
export async function runCli(argv: string[], env: NodeJS.ProcessEnv, deps: CliDeps = {}): Promise<number> {
  // Shared with buildEmitter/redactAll: refreshed tokens are pushed in mid-run
  // so they are redacted from all output like the configured ones.
  const tokens: string[] = [];
  const d = withDefaults(deps, env, (fresh) => void tokens.push(fresh));
  const parsed = parseArgs(argv);
  const token = tokenFrom(parsed.flags, env);
  // Only the main token is known this early — config (and its screeningToken)
  // has not resolved yet, and neither can appear in a config-resolution error.
  const earlyEmit = buildEmitter(d, [token]);
  let config: CliConfig;
  try {
    config = await resolveConfig(parsed, env, d);
  } catch (err) {
    earlyEmit.err(`configuration error: ${errorMessage(err)}`);
    return ExitCode.BadConfig;
  }
  const errors = validateConfig(config);
  if (errors.length > 0) {
    earlyEmit.err(`configuration error: ${errors.join('; ')}`);
    return ExitCode.BadConfig;
  }
  // From here on both credentials are known, so every write is redacted
  // against the main AND the screening token — see {@link redactAll}.
  const routeTokens = Object.values(config.stageRoutes ?? {}).map((r) => r.token);
  tokens.push(...[...new Set([token, config.token, config.screeningToken, ...routeTokens])].filter(Boolean));
  return runOnce(config, env, d, buildEmitter(d, tokens), tokens);
}

/**
 * Build pool and adapter, run the loop, and report; returns the exit code.
 *
 * @param config The resolved configuration.
 * @param env The environment providing fallbacks.
 * @param d The resolved dependencies.
 * @param emit The redacting stdout/stderr writers.
 * @param tokens Every configured credential, threaded through for reason-file redaction.
 * @returns The process exit code.
 */
async function runOnce(
  config: CliConfig,
  env: NodeJS.ProcessEnv,
  d: ResolvedDeps,
  emit: Emitter,
  tokens: readonly string[],
): Promise<number> {
  const pool = await tryBuildPool(config, env, d, emit);
  if (typeof pool === 'number') return pool;
  try {
    // Discovered once per adapter, directly from its own provider — the main
    // and screening adapters can target different providers/models, so each
    // gets its own discovery call rather than sharing one figure.
    const mainWindow = await d.discoverContextWindow({
      provider: config.provider,
      wire: config.wire,
      model: config.model,
      baseUrl: config.baseUrl,
      token: config.token,
      authType: config.authType,
    });
    const screeningWindow = await d.discoverContextWindow({
      provider: config.screeningProvider,
      wire: config.screeningWire,
      model: config.screeningModel,
      baseUrl: config.screeningBaseUrl,
      token: config.screeningToken,
      authType: config.screeningAuthType,
    });
    const adapter = d.createAdapter(adapterOptions(config, mainWindow.window));
    // Built via the SAME plain factory as the main adapter, from a separate
    // options object (a separate, cheaper model by default) — createProviderAdapter
    // holds no shared mutable state, so this instance never disturbs the main
    // loop's. Threaded explicitly through runAgent -> runLoop -> executeToolCall's
    // screen_posting branch (never a module-level setter), so which adapter a
    // call dispatches to never depends on load order or leaks into a later run
    // in the same process.
    const screeningAdapter = d.createAdapter(screeningAdapterOptions(config, screeningWindow.window));
    const outcome = await runAgent(adapter, screeningAdapter, pool, config, env, d, emit, tokens, mainWindow);
    if (typeof outcome === 'number') return outcome;
    return report(outcome.result, config, d, emit, tokens, outcome.getFailureDetail);
  } finally {
    await pool.closeAll?.().catch(() => undefined);
  }
}

/** Build and connect the MCP pool, or return an exit code on total failure. */
async function tryBuildPool(
  config: CliConfig,
  env: NodeJS.ProcessEnv,
  d: ResolvedDeps,
  emit: Emitter,
): Promise<McpClientPool | number> {
  try {
    const servers = d.loadConfig(config.mcpConfigPath, env);
    const pool = await d.createPool(servers);
    if (pool.listTools().length === 0) {
      await pool.closeAll?.().catch(() => undefined);
      emit.err('mcp connection failure: no tools available from any configured MCP server');
      return ExitCode.McpFailure;
    }
    const missingBrowserTools = checkAdvertisedBrowserTools(pool.listTools());
    if (missingBrowserTools.length > 0) {
      await pool.closeAll?.().catch(() => undefined);
      emit.err(`mcp connection failure: browser server is missing allowlisted tool(s): ${missingBrowserTools.join(', ')}`);
      return ExitCode.McpFailure;
    }
    return pool;
  } catch (err) {
    emit.err(`mcp connection failure: ${errorMessage(err)}`);
    return ExitCode.McpFailure;
  }
}

/**
 * Build the `compactionConfig` handed to {@link runLoop} from the window
 * discovered for the main adapter.
 *
 * The discovered figure is always a real, positive number — {@link
 * discoverContextWindow} itself resolves any failure to
 * `DEFAULT_FALLBACK_CONTEXT_WINDOW` — so proactive compaction always runs.
 *
 * @param window The context window discovered for the main adapter.
 * @returns The compaction config to pass to the loop.
 */
export function resolveCompactionConfig(window: number): CompactionConfig {
  return { contextWindow: window };
}

/**
 * Run the loop, streaming events; returns the result plus a failure-detail
 * getter on success, or an error exit code.
 *
 * @param adapter The provider adapter.
 * @param screeningAdapter The `screen_posting` built-in's own provider
 *   adapter, threaded through to `runLoop` and on into `executeToolCall`'s
 *   screen_posting branch — never a module-level setter (see `runOnce`'s own
 *   comment).
 * @param pool The connected MCP pool.
 * @param config The resolved configuration.
 * @param d The resolved dependencies (supplies `writeOutput` for the reason file).
 * @param emit The redacting stdout/stderr writers.
 * @param tokens Every configured credential, threaded through for reason-file redaction.
 * @returns The loop result and its failure-detail getter, or an error exit code.
 */
async function runAgent(
  adapter: ProviderAdapter,
  screeningAdapter: ProviderAdapter,
  pool: McpClientPool,
  config: CliConfig,
  env: NodeJS.ProcessEnv,
  d: ResolvedDeps,
  emit: Emitter,
  tokens: readonly string[],
  mainWindow: DiscoveredContextWindow,
): Promise<{ result: LoopResult; getFailureDetail: () => string | undefined } | number> {
  const stream = createEventStream(emit.json);
  let health: DiagnosticsHealth | undefined;
  const diagnosticsEnabled = config.runId && SAFE_RUN_ID.test(config.runId) && config.diagnosticsFile &&
    basename(config.diagnosticsFile) === `diagnostics_${config.runId}.ndjson`;
  if (diagnosticsEnabled && env.TRUTHCV_DIAGNOSTICS_FD === '3') {
    try { health = (d.healthWriter ?? createDiagnosticsHealth)(3); } catch { /* optional channel */ }
  }
  const diagnostics = diagnosticsEnabled
    ? createDiagnostics(config.diagnosticsFile!, config.runId!, { health }) : undefined;
  const compactionConfig = resolveCompactionConfig(mainWindow.window);
  emit.err(`context window ${mainWindow.window} (${mainWindow.source})`);
  try {
    const result = await runLoop({
      adapter,
      pool,
      systemPrompt: config.systemPrompt ?? SYSTEM_PROMPT,
      initialMessages: [{ role: 'user', content: config.prompt }],
      config: {
        maxTurns: config.maxTurns,
        maxToolResultChars: config.maxToolResultChars,
        maxToolConcurrency: config.maxToolConcurrency,
        maxConsecutiveRetries: config.maxConsecutiveRetries,
        maxRetryDelayMs: config.maxRetryDelayMs,
        finishToolName: config.finishToolName,
        deniedTools: sessionDeniedTools(config.finishToolName),
      },
      compactionConfig,
      screeningAdapter,
      onEvent: stream.onEvent,
      onDiagnostic: diagnostics?.onDiagnostic,
    });
    return { result, getFailureDetail: stream.getFailureDetail };
  } catch (err) {
    emit.err(`provider error: ${errorMessage(err)}`);
    await writeReason(config, d, tokens, `provider error: ${errorMessage(err)}`);
    return ExitCode.ProviderError;
  } finally {
    try { health?.close(); } catch { /* diagnostics never change the exit code */ }
  }
}

/**
 * Emit derived tool results and the final `done`, write output, return the code.
 *
 * @param result The finished loop result.
 * @param config The resolved configuration.
 * @param d The resolved dependencies (supplies `writeOutput`).
 * @param emit The redacting stdout/stderr writers.
 * @param tokens Every configured credential, used to redact the reason-file write.
 * @param getFailureDetail Returns the run's captured failure detail, if any.
 * @returns The process exit code.
 */
async function report(
  result: LoopResult,
  config: CliConfig,
  d: ResolvedDeps,
  emit: Emitter,
  tokens: readonly string[],
  getFailureDetail: () => string | undefined,
): Promise<number> {
  // A clean end is only a success if the agent actually reported an outcome:
  // see {@link LoopResult.finishRunExecuted}, which the loop latches when the
  // call is EXECUTED rather than merely emitted. The detail is spelled out by
  // abandonedReason() rather than left to the `stopped: ${stopReason}` fallback
  // below, which on this path would write the useless "stopped: end".
  const abandoned = result.stopReason === 'end' && !result.finishRunExecuted;
  const exitCode = abandoned ? ExitCode.UnfinishedRun : exitCodeFor(result.stopReason);
  emitToolResults(emit.json, result.messages);
  emit.json({ type: 'done', stopReason: result.stopReason, turns: result.turns, exitCode });
  if (config.outputFile) await d.writeOutput(config.outputFile, finalAssistantText(result.messages));
  if (abandoned) {
    await writeReason(config, d, tokens, abandonedReason(getFailureDetail(), config.finishToolName));
  } else if (exitCode !== ExitCode.Success) {
    await writeReason(config, d, tokens, getFailureDetail() ?? `stopped: ${result.stopReason}`);
  }
  return exitCode;
}

/**
 * The reason text for a run that ended without reporting an outcome, naming the
 * cause when the loop identified one.
 *
 * Only the empty-turn cap is named, and only by exact match: every other detail
 * reaching this path is either a mid-run incident the loop recovered from or
 * the bare "model ended the turn", none of which is why the run was abandoned,
 * and presenting one as the cause would mislead the operator reading the card.
 *
 * @param detail The run's captured failure detail, if any.
 * @returns One operator-readable sentence, well under the reason-file bound.
 */
function abandonedReason(detail: string | undefined, finishToolName: string): string {
  const cause =
    detail === EMPTY_TURN_STOP_DETAIL || detail === UNFINISHED_STOP_DETAIL ? ` (${detail})` : '';
  // With the longest cause this is ~234 chars; it must fit within MAX_REASON_CHARS (240)
  // so truncateReason never has to cut it and append an ellipsis.
  return (
    `the agent stopped without calling ${finishToolName}${cause}; screenings and applications ` +
    'still count from their records, but postings seen and discovery coverage are partial'
  );
}

/**
 * Write a failure detail to the configured reason file, redacted and bounded.
 * Best-effort by design: a write failure must never change a run's exit code,
 * so every error out of the write is swallowed.
 *
 * @param config The resolved configuration (supplies `reasonFile`).
 * @param d The resolved dependencies (supplies `writeOutput`).
 * @param tokens Every configured credential, redacted out of the detail before writing.
 * @param detail The human-readable failure detail to record.
 */
async function writeReason(config: CliConfig, d: ResolvedDeps, tokens: readonly string[], detail: string): Promise<void> {
  if (!config.reasonFile) return;
  try {
    // Redact BEFORE truncating: a 401 body can echo the submitted key, and
    // truncating first could leave a partial key that redaction no longer matches.
    await d.writeOutput(config.reasonFile, truncateReason(redactAll(detail, tokens)));
  } catch {
    // best-effort
  }
}

/**
 * Build the loop `onEvent` handler that streams JSON-line events, plus a getter
 * for the run's most recent human-readable failure detail.
 *
 * The handler synthesises a `turnStart` at the start of each turn (loop.ts emits
 * no such event, so it is derived here from the event stream), passes the
 * harness's own events through verbatim, and SUPPRESSES the per-turn `done`
 * events — a single final `done` carrying the outcome is emitted by
 * {@link report} instead.
 *
 * Alongside streaming, it captures failure detail the {@link LoopResult} does
 * not carry: the last provider `error` message, and the last detail from a
 * TERMINAL loop event (`stop` / `turnCapReached`). Details from `retry`,
 * `compaction` and `reflection` are deliberately ignored — those describe
 * recovered-from incidents mid-run, not why the run ended, and the last one
 * seen would otherwise masquerade as the failure.
 *
 * `getFailureDetail` prefers the provider `error` message, because that is the
 * provider's real text (an HTTP body, a quota message) and is what the run
 * record exists to surface; the terminal loop detail is a categorisation of the
 * stop ("non-retryable error: bad-request") that `stopReason` already conveys,
 * so it serves as the fallback.
 *
 * @param write The redacting JSON-line writer for stdout.
 * @returns The loop `onEvent` handler and the failure-detail getter.
 */
function createEventStream(write: (obj: unknown) => void): {
  onEvent: (event: HarnessEvent | LoopEvent) => void;
  getFailureDetail: () => string | undefined;
} {
  let turn = 0;
  let open = false;
  let lastErrorMessage: string | undefined;
  let lastStopDetail: string | undefined;
  const ensureTurn = (): void => {
    if (open) return;
    turn += 1;
    open = true;
    write({ type: 'turnStart', turn });
  };
  const onEvent = (event: HarnessEvent | LoopEvent): void => {
    if (event.type === 'error') lastErrorMessage = event.message;
    if (
      event.type === 'loopEvent' &&
      (event.kind === 'stop' || event.kind === 'turnCapReached') &&
      typeof event.detail === 'string' &&
      event.detail.length > 0
    ) {
      lastStopDetail = event.detail;
    }
    if (event.type === 'done') {
      ensureTurn();
      open = false;
      return;
    }
    if (event.type === 'loopEvent') {
      write(event);
      return;
    }
    ensureTurn();
    write(event);
  };
  return {
    onEvent,
    getFailureDetail: () => lastErrorMessage ?? lastStopDetail ?? undefined,
  };
}

/**
 * Maximum characters of failed-tool `content` copied onto a `toolResult` line.
 *
 * A real error message from an MCP server is a sentence or a short stack, far
 * inside this bound; it exists only so a pathological one — a server echoing a
 * whole page back as its message — cannot turn a single failed call into a
 * megabyte of run log. 2000 characters is generous enough that no realistic
 * message is ever cut, and small enough that even a run failing every turn
 * stays a readable file.
 *
 * The bound is on UTF-16 code units — what `String.length` counts — and not on
 * bytes, which is what a log file is actually made of. The two differ by up to
 * a factor of three once the text is not Latin: 2000 CJK characters are 2000
 * code units but 6028 bytes of UTF-8. A capped line is therefore a few
 * kilobytes at worst, still small, and the cap is stated in the unit the code
 * can enforce rather than in one it cannot.
 */
const MAX_ERROR_CONTENT_CHARS = 2000;

/** Appended in place of the characters {@link errorContent} dropped. */
const TRUNCATION_MARKER = '…[truncated]';

/**
 * Emit one `toolResult` line per executed tool call.
 *
 * loop.ts exposes no per-tool-result callback, so these are DERIVED after the
 * run from `LoopResult.messages`: tool-call ids are correlated back to their
 * namespaced names to report which tool produced each result.
 *
 * Each line carries `toolCallId` because that correlation is otherwise lost to
 * a reader of the log: the whole batch is emitted AFTER the loop finishes, so
 * results do not sit next to the `toolCall` lines they answer, and a run that
 * calls the same tool ten times produces ten indistinguishable result lines.
 *
 * `content` is emitted ONLY when `isError` — deliberately, not by omission. A
 * successful browser tool result is a full page snapshot running to tens of
 * kilobytes, and logging those would bloat the log for no diagnostic gain: on
 * success the interesting fact is simply that the call succeeded.
 *
 * On failure what is logged is the ERROR TEXT ALONE, not the raw content: the
 * browser server attaches the generated Playwright source, the page metadata
 * and the accessibility snapshot to a failure as well as to a success, and
 * {@link errorSection} strips those because they carry the operator's personal
 * data and dwarf the message. The error text that remains is the ONE thing a
 * post-mortem needs, and its absence has already cost one investigation that
 * could not say why a run died.
 */
function emitToolResults(write: (obj: unknown) => void, messages: ConversationMessage[]): void {
  const names = toolCallNames(messages);
  for (const message of messages) {
    for (const result of message.toolResults ?? []) {
      const isError = Boolean(result.isError);
      const line = {
        type: 'toolResult',
        toolCallId: result.toolCallId,
        namespacedName: names.get(result.toolCallId) ?? 'unknown',
        isError,
      };
      write(isError ? { ...line, content: errorContent(result.content) } : line);
    }
  }
}

/**
 * Coerce a failed result's content into a bounded log string.
 *
 * This is a logging path that must never be able to fail a run, so anything
 * that is not a non-empty string — absent, empty, or a non-string a server
 * returned in spite of the declared type — becomes '' rather than throwing or
 * serialising to something a reader cannot parse.
 *
 * @param content The result content as received, of unknown runtime type.
 * @returns The message, truncated with {@link TRUNCATION_MARKER} if over the bound.
 */
function errorContent(content: unknown): string {
  if (typeof content !== 'string' || content.length === 0) return '';
  // Extract THEN truncate, never the reverse: the cap measures the text that is
  // actually logged. Truncating first would spend the whole budget on sections
  // about to be discarded — a long `Ran Playwright code` block sits between the
  // error and the end of the body, so a 2000-character prefix of the raw
  // content can be all personal data and no error message.
  return truncate(errorSection(content));
}

/**
 * Reduce a sectioned MCP response body to just its `### Error` section.
 *
 * The browser MCP server (`@playwright/mcp`) answers with a sequence of
 * `### <Name>` sections — `Error`, `Result`, `Ran Playwright code`, `Page`,
 * `Snapshot` — and attaches them to FAILED calls exactly as it does to
 * successful ones. `Ran Playwright code` is the generated source for the step
 * that was attempted, so a failed `browser_type` carries the literal value it
 * was typing: the operator's email, phone number, full name or salary, and a
 * failed `browser_navigate` carries any token in the URL's query string. The
 * server is started without `--secrets`, so its own masking has no keys and
 * masks nothing. Run logs sit on a persistent volume indefinitely, so the
 * error text is the only section that may be written to one.
 *
 * Content with NO `### ` header is returned UNCHANGED: errors from the app's
 * own MCP tools and from the harness's tool gate are plain sentences, and they
 * are the reason this content is logged at all.
 *
 * Sectioned content with no `Error` section yields '' — every other section is
 * one of the excluded ones, and the line still carries `isError`, the tool name
 * and the call id, which is what an unsectioned failure with an empty message
 * already logs.
 *
 * @param content The raw content string of a failed tool result.
 * @returns The error section's body, or the whole input when it has no sections.
 */
function errorSection(content: string): string {
  const sections = content.split(/^### /m);
  if (sections.length === 1) return content;
  for (const section of sections) {
    const newline = section.indexOf('\n');
    const name = newline === -1 ? section : section.slice(0, newline);
    if (name.trim() !== 'Error') continue;
    // Sections are blank-line separated upstream, so the body would otherwise
    // end in the separator that precedes the next header.
    return newline === -1 ? '' : section.slice(newline + 1).trimEnd();
  }
  return '';
}

/**
 * Cap `text` at {@link MAX_ERROR_CONTENT_CHARS}, marking that it was cut.
 *
 * Slicing at a fixed offset can land between the two halves of a surrogate
 * pair, leaving a lone high surrogate at the end. The line stays valid JSON —
 * `JSON.stringify` escapes it — but a consumer that parses it back gets an
 * ill-formed string ending in mojibake, so a trailing unpaired high surrogate
 * is dropped. `String.prototype.toWellFormed` would do this, but it is an
 * ES2024 library declaration and this package compiles against the ES2022 lib
 * (`agent/tsconfig.json`), so the check is written out instead.
 *
 * @param text The already-extracted error text.
 * @returns `text`, or a well-formed prefix of it plus {@link TRUNCATION_MARKER}.
 */
function truncate(text: string): string {
  if (text.length <= MAX_ERROR_CONTENT_CHARS) return text;
  const cut = text.slice(0, MAX_ERROR_CONTENT_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  const splitPair = last >= 0xd800 && last <= 0xdbff;
  return `${splitPair ? cut.slice(0, -1) : cut}${TRUNCATION_MARKER}`;
}

/** Map every tool-call id in the conversation to its namespaced tool name. */
function toolCallNames(messages: ConversationMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) map.set(call.id, call.name);
  }
  return map;
}

/** Map a loop outcome to its process exit code. */
function exitCodeFor(stopReason: LoopOutcome): number {
  if (stopReason === 'end') return ExitCode.Success;
  if (stopReason === 'turnCapReached') return ExitCode.TurnCapReached;
  return ExitCode.ProviderError;
}

/** Project a {@link CliConfig} onto the provider adapter's option shape,
 * carrying the window discovered for this adapter. */
function adapterOptions(config: CliConfig, contextWindow: number): ProviderAdapterOptions {
  return {
    provider: config.provider,
    wire: config.wire,
    model: config.model,
    token: config.token,
    baseUrl: config.baseUrl,
    authType: config.authType,
    // The same number the compaction trigger uses. The registry forwards this
    // as `options.num_ctx` for ollama only, so it never reaches OpenRouter or
    // Codex as a stray option field.
    contextWindow,
    // Anthropic-only escape hatch; the registry ignores it on the OpenAI wire.
    promptCache: config.promptCache,
  };
}

/**
 * Project a {@link CliConfig} onto the SCREENING adapter's option shape — the
 * same projection as {@link adapterOptions}, but reading the `screening*`
 * fields instead. Built via the same {@link createProviderAdapter} plain
 * factory, so this never disturbs the main adapter built alongside it.
 */
function screeningAdapterOptions(config: CliConfig, contextWindow: number): ProviderAdapterOptions {
  return {
    provider: config.screeningProvider,
    wire: config.screeningWire,
    model: config.screeningModel,
    token: config.screeningToken,
    baseUrl: config.screeningBaseUrl,
    authType: config.screeningAuthType,
    contextWindow,
    promptCache: config.promptCache,
  };
}

/** Resolve the token from `--token`/`AGENT_LLM_API_KEY` (used for redaction too). */
function tokenFrom(flags: Record<string, string>, env: NodeJS.ProcessEnv): string {
  return flags.token ?? env.AGENT_LLM_API_KEY ?? '';
}

/** Fill in every unset dependency with its real default implementation. */
function withDefaults(
  deps: CliDeps,
  env: NodeJS.ProcessEnv = process.env,
  onNewToken?: (token: string) => void,
): ResolvedDeps {
  return {
    healthWriter: deps.healthWriter,
    createAdapter: deps.createAdapter ?? createRefreshingAdapterFactory(env, onNewToken),
    createPool: deps.createPool ?? ((servers) => createMcpClientPool(servers)),
    loadConfig: deps.loadConfig ?? loadMcpConfig,
    stdout: deps.stdout ?? ((line) => void process.stdout.write(`${line}\n`)),
    stderr: deps.stderr ?? ((line) => void process.stderr.write(`${line}\n`)),
    readFileText: deps.readFileText ?? ((path) => readFile(path, 'utf8')),
    readStdin: deps.readStdin ?? defaultReadStdin,
    writeOutput: deps.writeOutput ?? ((path, text) => writeFile(path, text, 'utf8')),
    discoverContextWindow: deps.discoverContextWindow ?? discoverContextWindow,
  };
}

/** Drain stdin to a single UTF-8 string. */
async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Coerce an unknown thrown value into a message string. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolve argv/env and run the CLI once, returning the exit code. Kept separate
 * from the runtime guard so tests can import and drive it directly.
 *
 * @param argv Arguments after the node binary and script.
 * @param env The environment providing fallbacks.
 * @returns The process exit code.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  return runCli(argv, env);
}

// Runtime guard: run as a script (`node dist/harness/cli.js`) but stay importable.
if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      const raw = err instanceof Error ? err.message : String(err);
      const secrets = [process.env.AGENT_LLM_API_KEY ?? '', process.env.AGENT_SCREENING_API_KEY ?? ''];
      process.stderr.write(`fatal: ${redactAll(raw, secrets)}\n`);
      process.exit(1);
    });
}
