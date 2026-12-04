/**
 * Adapter translating the normalised harness types to and from the
 * OpenAI Chat Completions API (also used by OpenRouter, Codex and Ollama).
 */

import type {
  ConversationMessage,
  HarnessEvent,
  ModelRequest,
  ProviderAdapter,
  StopReason,
  ToolCall,
  ToolDefinition,
} from './types.js';

import { networkErrorEvent, providerErrorEvent, readBody, retryAfterMsFrom } from './errors.js';
import { describeTimeout, PROVIDER_REQUEST_TIMEOUT_MS } from './timeout.js';
import { toWellFormedJson } from './wellFormed.js';

/** Options for constructing an OpenAI Chat Completions adapter. */
export interface OpenAiChatCompletionsOptions {
  /** API key sent as a Bearer `authorization` header; omitted when empty. */
  apiKey?: string;
  /** Base URL of the Chat Completions endpoint (no trailing slash). */
  baseUrl: string;
  /** Model identifier to request. */
  model: string;
  /** Optional context window, forwarded as Ollama's `options.num_ctx`. */
  contextWindow?: number;
  /** Display name used in error events (e.g. "OpenAI request failed with
   * status ..."); defaults to 'OpenAI'. */
  vendorLabel?: string;
  /** Override for {@link PROVIDER_REQUEST_TIMEOUT_MS}, in milliseconds. */
  requestTimeoutMs?: number;
}

/** HTTP statuses worth retrying. */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/** Build request headers, omitting auth when no api key is supplied. */
function buildHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers['authorization'] = `Bearer ${apiKey}`;
  return headers;
}

/** Map one tool call to the OpenAI function-calling shape. */
function toOpenAiToolCall(call: ToolCall): unknown {
  return {
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  };
}

/** Expand one normalised message into one or more OpenAI messages. */
function toOpenAiMessages(message: ConversationMessage): unknown[] {
  if (message.toolResults && message.toolResults.length > 0)
    return message.toolResults.map((result) => ({
      role: 'tool',
      tool_call_id: result.toolCallId,
      content: result.content,
    }));
  const mapped: Record<string, unknown> = { role: message.role, content: message.content };
  if (message.toolCalls && message.toolCalls.length > 0)
    mapped['tool_calls'] = message.toolCalls.map(toOpenAiToolCall);
  return [mapped];
}

/** Map normalised tool definitions to OpenAI's function-tool shape. */
function toOpenAiTools(tools: ToolDefinition[]): unknown[] {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
}

/** Assemble the full Chat Completions request body from a ModelRequest. */
function buildBody(request: ModelRequest, opts: OpenAiChatCompletionsOptions): unknown {
  const messages = [
    { role: 'system', content: request.systemPrompt },
    ...request.messages.flatMap(toOpenAiMessages),
  ];
  const body: Record<string, unknown> = { model: opts.model, messages };
  // Omitted entirely when there are no tools, rather than sent as `[]`: the
  // OpenRouter/Ollama backends behind this wire reject an empty `tools` array
  // with HTTP 400, which would fail EVERY screen_posting call (its isolated
  // conversation carries no tool definitions at all).
  if (request.tools.length > 0) body['tools'] = toOpenAiTools(request.tools);
  if (request.maxTokens !== undefined) body['max_tokens'] = request.maxTokens;
  if (opts.contextWindow !== undefined) body['options'] = { num_ctx: opts.contextWindow };
  return body;
}

/** Translate an OpenAI finish_reason to a normalised StopReason. */
function mapFinishReason(reason: unknown): StopReason {
  if (reason === 'stop') return 'end';
  if (reason === 'tool_calls') return 'toolCalls';
  if (reason === 'length') return 'length';
  return 'error';
}

/** Parse a tool call's JSON-string arguments, flagging malformed input. */
function parseArguments(raw: unknown): { value?: Record<string, unknown>; error?: true } {
  try {
    return { value: JSON.parse((raw as string) ?? '{}') as Record<string, unknown> };
  } catch {
    return { error: true };
  }
}

/** Shape of the fields we read from an OpenAI tool_calls entry. */
interface OpenAiToolCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
}

/** Shape of the fields we read from an OpenAI Chat Completions response. */
interface OpenAiResponse {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: OpenAiToolCall[] };
    finish_reason?: unknown;
    /** OpenRouter-style per-choice error, seen alongside an unrecognised
     * finish_reason rather than a top-level failure. */
    error?: { message?: unknown };
    /** OpenRouter's own name for the reason, when it differs from the
     * normalised `finish_reason` it also sends. */
    native_finish_reason?: unknown;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  /** The model that actually answered. A router returns the backing model it
   * chose here, which need not be the id that was requested. */
  model?: string;
}

/** One entry of {@link OpenAiResponse.choices}. */
type OpenAiChoice = NonNullable<OpenAiResponse['choices']>[number];

/** finish_reason values {@link mapFinishReason} knows how to translate. */
const KNOWN_FINISH_REASONS = new Set(['stop', 'tool_calls', 'length']);

/** True when `reason` is one {@link mapFinishReason} recognises. */
function isKnownFinishReason(reason: unknown): boolean {
  return typeof reason === 'string' && KNOWN_FINISH_REASONS.has(reason);
}

/** Extra detail to append to an unknown-finish_reason error message, when the
 * provider supplied one via a per-choice `error` or `native_finish_reason`. */
function finishReasonDetail(choice: OpenAiChoice | undefined): string {
  const message = choice?.error?.message;
  if (typeof message === 'string' && message) return ` (${message})`;
  const native = choice?.native_finish_reason;
  if (typeof native === 'string' && native) return ` (native_finish_reason: ${native})`;
  return '';
}

/**
 * Build the error HarnessEvent for a finish_reason {@link mapFinishReason}
 * does not recognise and that carried no tool calls.
 *
 * `content_filter` is the one such reason known to be a deliberate,
 * non-transient refusal, so it alone is reported non-retryable; every other
 * unrecognised reason defaults to retryable, the same asymmetric call
 * `completionErrorRetryable` makes for an unclassified 2xx-with-no-completion
 * body — a whole overnight run stopped by one misclassified blip costs far
 * more than a bounded handful of extra retries.
 */
function unknownFinishReasonEvent(reason: unknown, choice: OpenAiChoice | undefined): HarnessEvent {
  return {
    type: 'error',
    message: `provider ended the response with finish_reason ${JSON.stringify(reason)}${finishReasonDetail(choice)}`,
    retryable: reason !== 'content_filter',
  };
}

/** Adapter for the OpenAI Chat Completions API. */
export class OpenAiChatCompletionsAdapter implements ProviderAdapter {
  /** Display name used in error events; defaults to 'OpenAI'. */
  private readonly vendorLabel: string;

  /** Construct with resolved auth, base URL and model options. */
  constructor(private readonly opts: OpenAiChatCompletionsOptions) {
    this.vendorLabel = opts.vendorLabel ?? 'OpenAI';
  }

  /** Send a request and yield normalised events to completion. */
  async *sendMessage(request: ModelRequest): AsyncGenerator<HarnessEvent, void, unknown> {
    const signal = AbortSignal.timeout(this.opts.requestTimeoutMs ?? PROVIDER_REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(`${this.opts.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: buildHeaders(this.opts.apiKey),
        body: toWellFormedJson(buildBody(request, this.opts)),
        signal,
      });
    } catch (err) {
      // See the Anthropic adapter: a thrown fetch escapes the retry loop, so
      // the one failure class most likely to be transient is reported as a
      // retryable event instead. A timed-out signal lands here too, reported
      // as a plain timeout rather than the DOMException's generic wording.
      yield networkErrorEvent(this.vendorLabel, describeTimeout(err, signal));
      return;
    }
    if (!response.ok) {
      yield errorEvent(this.vendorLabel, response.status, await readBody(response), retryAfterMsFrom(response.headers));
      return;
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (err) {
      // The headers arrived and the body did not. undici reports this as
      // `terminated` rather than `fetch failed`, and it is the same transient
      // socket death as a failed connect — a long response over a flapping
      // link is exactly where it happens. Retryable for the same reason: a
      // body we never read cannot have been acted on. A signal abort past the
      // deadline lands here too, since this whole request runs under one
      // timeout — reported as a plain timeout rather than the raw abort error.
      yield networkErrorEvent(this.vendorLabel, describeTimeout(err, signal));
      return;
    }
    const parsed = payload as OpenAiErrorBody;
    if (lacksCompletion(parsed)) {
      // The status stays as it arrived — saying "failed with status 200" is
      // the point, since the 200 is what hid the failure. The body is already
      // parsed, so it is re-serialised to feed `detailFromBody`, which takes
      // response text and knows where both vendors nest `error.message`.
      yield providerErrorEvent(
        this.vendorLabel,
        response.status,
        JSON.stringify(payload) ?? '',
        completionErrorRetryable(parsed?.error?.code),
        retryAfterMsFrom(response.headers),
      );
      return;
    }
    yield* emitOpenAiEvents(payload);
  }
}

/** Build an error HarnessEvent for a non-2xx status, carrying the provider's
 * own explanation when it sent one. */
function errorEvent(vendorLabel: string, status: number, body: string, retryAfterMs?: number): HarnessEvent {
  return providerErrorEvent(vendorLabel, status, body, RETRYABLE_STATUS.has(status), retryAfterMs);
}

/** Shape of the fields we read from a 2xx body that carries no completion. */
interface OpenAiErrorBody {
  error?: { message?: unknown; code?: unknown };
  choices?: unknown;
}

/**
 * True when a 2xx body carries nothing that can be emitted as a completion.
 *
 * OpenRouter answers an upstream provider failure with HTTP 200 and an
 * `{"error": {"message": ..., "code": ...}}` body, so `response.ok` guards
 * nothing. Left to fall through, the absent choice makes every downstream read
 * empty and `mapFinishReason(undefined)` reports a bare `stopReason: 'error'`
 * — which is what a production run died of at turn 5, with the provider's
 * explanation sitting unread in the body it was handed.
 *
 * The test is the completion itself, never the presence of an `error` key: a
 * body carries a completion iff `choices` is a non-empty array. That covers
 * the OpenRouter shape (which sends no `choices` at all) and a bare
 * `{"error": "..."}` string body alike, and it cannot discard a real answer
 * that happens to arrive alongside an empty or null `error` field.
 */
function lacksCompletion(body: OpenAiErrorBody): boolean {
  return !Array.isArray(body?.choices) || body.choices.length === 0;
}

/**
 * Whether to retry a 2xx response that carried no completion.
 *
 * When the body's error names a numeric HTTP-like code — an integer in the
 * status range; anything else is not a status and so decides nothing — the
 * provider has said which class of failure it was and the same
 * RETRYABLE_STATUS judgement as a real non-2xx applies. With no such code
 * there is nothing to go on, and the two mistakes are not symmetric: calling a
 * transient upstream hiccup fatal ends a whole unattended overnight run on one
 * blip, while calling a permanent condition transient costs a bounded handful
 * of attempts
 * (`maxConsecutiveRetries`, 12) before the run ends anyway. So the default is
 * to retry.
 */
function completionErrorRetryable(code: unknown): boolean {
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code < 600)
    return RETRYABLE_STATUS.has(code);
  return true;
}

/** Yield text, tool-call, usage and done events from a parsed response. */
function* emitOpenAiEvents(payload: unknown): Generator<HarnessEvent, void, unknown> {
  const body = payload as OpenAiResponse;
  const choice = body.choices?.[0];
  const text = choice?.message?.content ?? '';
  if (text) yield { type: 'text', delta: text };
  const toolCalls: ToolCall[] = [];
  for (const raw of choice?.message?.tool_calls ?? []) {
    const parsed = parseArguments(raw.function?.arguments);
    if (parsed.error) {
      yield { type: 'error', message: 'Malformed tool call arguments', retryable: false };
      return;
    }
    const toolCall: ToolCall = { id: raw.id ?? '', name: raw.function?.name ?? '', arguments: parsed.value ?? {} };
    toolCalls.push(toolCall);
    yield { type: 'toolCall', toolCall };
  }
  yield usageEvent(body.usage, body.model);
  const reason = choice?.finish_reason;
  if (!isKnownFinishReason(reason)) {
    // An unrecognised finish_reason with parsed tool calls is still an
    // actionable turn — the model asked for tools, and discarding that as an
    // error would strand a run that could otherwise continue. A filtered
    // response is the exception: the provider refused to complete the turn,
    // so its tool calls must never execute.
    if (toolCalls.length > 0 && reason !== 'content_filter') {
      yield doneEvent('toolCalls', text, toolCalls);
      return;
    }
    yield unknownFinishReasonEvent(reason, choice);
    return;
  }
  yield doneEvent(mapFinishReason(reason), text, toolCalls);
}

/** Build a usage HarnessEvent from OpenAI token counts, naming the model that
 * served the request when the provider reported one. */
function usageEvent(usage: OpenAiResponse['usage'], model?: string): HarnessEvent {
  return {
    type: 'usage',
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    ...(model === undefined ? {} : { model }),
  };
}

/** Build the terminal done HarnessEvent with the assembled message. */
function doneEvent(stopReason: StopReason, text: string, toolCalls: ToolCall[]): HarnessEvent {
  const message: ConversationMessage = {
    role: 'assistant',
    content: text,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
  return { type: 'done', stopReason, message };
}

/** Factory constructing an OpenAI Chat Completions adapter. */
export function createOpenAiChatCompletionsAdapter(
  opts: OpenAiChatCompletionsOptions,
): ProviderAdapter {
  return new OpenAiChatCompletionsAdapter(opts);
}
