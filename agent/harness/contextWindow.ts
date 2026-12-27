/**
 * Discovers a model's input context window directly from its provider,
 * replacing the old operator-stated `AGENT_CONTEXT_WINDOW` env/flag.
 *
 * Every provider path is best-effort: any failure — network error, timeout,
 * non-2xx, missing model, or a reported value that is not a positive integer
 * — resolves to the same conservative fallback rather than throwing, so a
 * flaky or unsupported provider never blocks a run from starting.
 */

import { DEFAULT_FALLBACK_CONTEXT_WINDOW } from './compaction.js';
import { accountIdFromToken } from './providers/openaiResponses.js';
import type { AuthType, Provider, Wire } from './providers/registry.js';

/**
 * Client version sent to the Codex `/models` catalog. The backend may filter
 * which models it lists by client version, so a model missing from the
 * response just falls back — it does not mean discovery is broken.
 */
export const CODEX_MODELS_CLIENT_VERSION = '0.50.0';

/** Time budget for a single discovery call before it is treated as failed. */
export const DISCOVERY_TIMEOUT_MS = 5000;

/** Inputs needed to discover one adapter's context window. */
export interface DiscoverContextWindowOptions {
  /** Logical provider being targeted. */
  provider: Provider;
  /** Wire protocol the provider speaks. */
  wire: Wire;
  /** Model identifier to look up. */
  model: string;
  /** Base URL override; empty to accept the provider default. */
  baseUrl: string;
  /** Credential token; empty when unauthenticated. */
  token: string;
  /** How the token should be presented. */
  authType?: AuthType;
}

/** Result of a discovery attempt. */
export interface DiscoveredContextWindow {
  /** The model's input context window in tokens. */
  window: number;
  /** Where the number came from: a provider name, or `fallback: <reason>`. */
  source: string;
}

/** Signature a fetch replacement must satisfy (matches the global `fetch`). */
type FetchFn = typeof fetch;

/** Build the fallback result, never including the token in `source`. */
function fallback(reason: string): DiscoveredContextWindow {
  return { window: DEFAULT_FALLBACK_CONTEXT_WINDOW, source: `fallback: ${reason}` };
}

/** True when `value` is a usable context-window number. */
function isValidWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** True when `value` is a non-null, non-array plain object (a usable JSON body). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Fetch JSON object with timeout and consistent redacted fallback messages. */
async function fetchJsonObject<T extends Record<string, unknown>>(
  label: string,
  url: string,
  init: RequestInit,
  token: string,
  fetchFn: FetchFn,
): Promise<{ ok: true; body: T } | { ok: false; result: DiscoveredContextWindow }> {
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
  } catch (err) {
    return { ok: false, result: fallback(`${label} request failed (${errorMessage(err, token)})`) };
  }
  if (!response.ok) return { ok: false, result: fallback(`${label} responded with status ${response.status}`) };
  try {
    const parsed: unknown = await response.json();
    if (!isPlainObject(parsed)) return { ok: false, result: fallback('malformed response') };
    return { ok: true, body: parsed as T };
  } catch (err) {
    return { ok: false, result: fallback(`${label} response was not valid JSON (${errorMessage(err, token)})`) };
  }
}

/** Discover the context window for OpenRouter via its `/models` listing. */
async function discoverOpenRouter(
  opts: DiscoverContextWindowOptions,
  fetchFn: FetchFn,
): Promise<DiscoveredContextWindow> {
  const base = opts.baseUrl || 'https://openrouter.ai/api/v1';
  const fetched = await fetchJsonObject<{
    data?: Array<{ id?: string; context_length?: unknown; top_provider?: { context_length?: unknown } }>;
  }>(
    'openrouter',
    `${base}/models`,
    { headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {} },
    opts.token,
    fetchFn,
  );
  if (!fetched.ok) return fetched.result;
  const entry = fetched.body.data?.find((m) => m.id === opts.model);
  if (!entry) return fallback(`model '${opts.model}' not found in openrouter model list`);
  const window = entry.context_length ?? entry.top_provider?.context_length;
  if (!isValidWindow(window)) return fallback(`openrouter reported no usable context_length for '${opts.model}'`);
  return { window, source: 'openrouter' };
}

/** Build the Anthropic Models auth header for the configured authType. */
function anthropicAuthHeaders(opts: DiscoverContextWindowOptions): Record<string, string> {
  if (!opts.token) return {};
  return opts.authType === 'api_key' ? { 'x-api-key': opts.token } : { authorization: `Bearer ${opts.token}` };
}

/** Discover the context window for the Anthropic Messages wire. */
async function discoverAnthropic(
  opts: DiscoverContextWindowOptions,
  fetchFn: FetchFn,
): Promise<DiscoveredContextWindow> {
  const base = (opts.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
  const fetched = await fetchJsonObject<{ max_input_tokens?: unknown }>(
    'anthropic',
    `${base}/v1/models/${encodeURIComponent(opts.model)}`,
    { headers: { ...anthropicAuthHeaders(opts), 'anthropic-version': '2023-06-01' } },
    opts.token,
    fetchFn,
  );
  if (!fetched.ok) return fetched.result;
  if (!isValidWindow(fetched.body.max_input_tokens))
    return fallback(`anthropic reported no usable max_input_tokens for '${opts.model}'`);
  return { window: fetched.body.max_input_tokens, source: 'anthropic' };
}

/** Strip a trailing `/v1` (with or without slash) from a base URL, for Ollama. */
function stripTrailingV1(baseUrl: string): string {
  return baseUrl.replace(/\/v1\/?$/, '');
}

/** First `model_info` value keyed by a name ending in `.context_length`. */
function ollamaContextLength(modelInfo: Record<string, unknown> | undefined): unknown {
  if (!modelInfo) return undefined;
  const key = Object.keys(modelInfo).find((k) => k.endsWith('.context_length'));
  return key ? modelInfo[key] : undefined;
}

/** Discover the context window from a local Ollama server's `/api/show`. */
async function discoverOllama(
  opts: DiscoverContextWindowOptions,
  fetchFn: FetchFn,
): Promise<DiscoveredContextWindow> {
  const base = stripTrailingV1(opts.baseUrl || '');
  if (!base) return fallback('ollama has no baseUrl configured');
  const fetched = await fetchJsonObject<{ model_info?: Record<string, unknown> }>(
    'ollama',
    `${base}/api/show`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: opts.model }),
    },
    opts.token,
    fetchFn,
  );
  if (!fetched.ok) return fetched.result;
  const window = ollamaContextLength(fetched.body.model_info);
  if (!isValidWindow(window)) return fallback(`ollama reported no usable context_length for '${opts.model}'`);
  return { window, source: 'ollama' };
}

/** Render an unknown thrown value (network error, abort) as short text, with any token redacted. */
function errorMessage(err: unknown, token?: string): string {
  const message = err instanceof Error ? (err.name === 'TimeoutError' ? 'timed out' : err.message) : String(err);
  return token ? message.split(token).join('[redacted]') : message;
}

/** True when the Codex base URL targets OpenAI's own API rather than the ChatGPT backend. */
function isOpenAiApiHost(base: string): boolean {
  try {
    return new URL(base).hostname === 'api.openai.com';
  } catch {
    return false;
  }
}

/** Discover the context window from OpenAI's `/v1/models/{model}` (api-key Codex path). */
async function discoverOpenAiModels(
  opts: DiscoverContextWindowOptions,
  base: string,
  fetchFn: FetchFn,
): Promise<DiscoveredContextWindow> {
  const fetched = await fetchJsonObject<{ context_window?: unknown; context_length?: unknown }>(
    'openai',
    `${base}/models/${encodeURIComponent(opts.model)}`,
    { headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {} },
    opts.token,
    fetchFn,
  );
  if (!fetched.ok) return fetched.result;
  const window = fetched.body.context_window ?? fetched.body.context_length;
  if (!isValidWindow(window)) return fallback(`openai models endpoint reports no context window for '${opts.model}'`);
  return { window, source: 'openai' };
}

/** Build auth headers for the Codex `/models` catalog. */
function codexAuthHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, originator: 'truthcv' };
  const accountId = accountIdFromToken(token);
  if (accountId) headers['chatgpt-account-id'] = accountId;
  return headers;
}

/**
 * Picks the Codex discovery route and base URL.
 */
function codexRoute(opts: DiscoverContextWindowOptions): { useChatGpt: boolean; base: string } {
  if (opts.wire === 'openai-responses' && opts.authType !== 'api_key') {
    const base = (opts.baseUrl || 'https://chatgpt.com/backend-api/codex').replace(/\/+$/, '');
    if (!isOpenAiApiHost(base)) return { useChatGpt: true, base };
  }
  return { useChatGpt: false, base: (opts.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '') };
}

/**
 * Discovers Codex's context window.
 */
async function discoverCodex(
  opts: DiscoverContextWindowOptions,
  fetchFn: FetchFn,
): Promise<DiscoveredContextWindow> {
  const { useChatGpt, base } = codexRoute(opts);
  if (!useChatGpt) return discoverOpenAiModels(opts, base, fetchFn);
  const fetched = await fetchJsonObject<{ models?: Array<{ slug?: string; context_window?: unknown }> }>(
    'codex',
    `${base}/models?client_version=${CODEX_MODELS_CLIENT_VERSION}`,
    { headers: codexAuthHeaders(opts.token) },
    opts.token,
    fetchFn,
  );
  if (!fetched.ok) return fetched.result;
  const entry = fetched.body.models?.find((m) => m.slug === opts.model);
  if (!entry) return fallback(`model '${opts.model}' not found in codex model list`);
  if (!isValidWindow(entry.context_window))
    return fallback(`codex reported no usable context_window for '${opts.model}'`);
  return { window: entry.context_window, source: 'codex' };
}

/**
 * Discover a model's input context window from its provider.
 *
 * Never throws: every failure path resolves to `{ window:
 * DEFAULT_FALLBACK_CONTEXT_WINDOW, source: 'fallback: <reason>' }`, and no
 * `source` string ever includes the credential token. Codex is discovered
 * via its models catalog (or OpenAI's `/v1/models` when using an API key);
 * any other unrecognised provider has no discovery endpoint and falls back
 * immediately.
 */
export async function discoverContextWindow(
  opts: DiscoverContextWindowOptions,
  fetchFn: FetchFn = fetch,
): Promise<DiscoveredContextWindow> {
  try {
    if (opts.provider === 'openrouter') return await discoverOpenRouter(opts, fetchFn);
    if (opts.provider === 'claude') return await discoverAnthropic(opts, fetchFn);
    if (opts.provider === 'ollama') return await discoverOllama(opts, fetchFn);
    if (opts.provider === 'codex') return await discoverCodex(opts, fetchFn);
    // Provider first, wire last: an unrecognised provider on the Anthropic
    // wire still speaks the Anthropic Models API.
    if (opts.wire === 'anthropic-messages') return await discoverAnthropic(opts, fetchFn);
    return fallback(`no discovery endpoint for provider '${opts.provider}'`);
  } catch (err) {
    return fallback(`unexpected error (${errorMessage(err, opts.token)})`);
  }
}
