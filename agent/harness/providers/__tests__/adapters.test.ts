import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAnthropicMessagesAdapter } from '../anthropicMessages.js';
import { createOpenAiChatCompletionsAdapter } from '../openaiChatCompletions.js';
import { createOpenAiResponsesAdapter } from '../openaiResponses.js';
import type { HarnessEvent, ModelRequest, ProviderAdapter } from '../types.js';

/** A minimal request; the canned responses ignore its contents. */
const request: ModelRequest = {
  systemPrompt: 'you are a test',
  messages: [{ role: 'user', content: 'call foo' }],
  tools: [{ name: 'foo', description: 'the foo tool', inputSchema: { type: 'object' } }],
};

/** Build a fetch stub returning one canned JSON response, optionally with
 * response headers. */
function stubFetch(status: number, payload: unknown, headers: Record<string, string> = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    })),
  );
}

/** Build a fetch stub returning a non-2xx with a verbatim body and headers. */
function stubFetchText(status: number, body: string, headers: Record<string, string> = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({}),
      text: async () => body,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    })),
  );
}

/** Build a fetch stub that throws the way a network failure does.
 *
 * undici rejects with `TypeError: fetch failed` for DNS, TCP, TLS and reset
 * failures — the whole class where the request never reached the provider.
 */
function stubFetchThrowing(message = 'fetch failed'): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError(message);
    }),
  );
}

/** Build a fetch stub whose headers arrive and whose body then dies.
 *
 * undici's `terminated` — the socket closing mid-response. The request DID
 * reach the provider, but no answer was read, so it is as retryable as a
 * failed connect and must not escape the adapter either.
 */
function stubFetchBodyDying(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw Object.assign(new TypeError('terminated'), {
          cause: new Error('other side closed'),
        });
      },
      text: async () => '',
    })),
  );
}

/** Build a fetch stub that rejects the way `AbortSignal.timeout` does: a
 * `DOMException` named `TimeoutError`, as if the request never got a response
 * within its deadline. */
function stubFetchTimingOut(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new DOMException('signal timed out', 'TimeoutError');
    }),
  );
}

/** Drive an adapter to completion and collect every yielded event. */
async function collect(adapter: ProviderAdapter): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of adapter.sendMessage(request)) events.push(event);
  return events;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('provider request timeouts', () => {
  it('reports a timed-out Anthropic fetch as a retryable network error', async () => {
    stubFetchTimingOut();
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    expect(events).toContainEqual({
      type: 'error',
      message: expect.stringMatching(/^Anthropic request could not be sent:.*timed out/),
      retryable: true,
    });
  });

  it('reports a timed-out OpenAI Chat Completions fetch as a retryable network error', async () => {
    stubFetchTimingOut();
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }),
    );
    expect(events).toContainEqual({
      type: 'error',
      message: expect.stringMatching(/^OpenAI request could not be sent:.*timed out/),
      retryable: true,
    });
  });

  it('reports a timed-out OpenAI Responses fetch as a retryable network error', async () => {
    stubFetchTimingOut();
    const events = await collect(
      createOpenAiResponsesAdapter({ token: 'header.eyJ9.sig', model: 'gpt-5' }),
    );
    expect(events).toContainEqual({
      type: 'error',
      message: expect.stringMatching(/^OpenAI Responses request could not be sent:.*timed out/),
      retryable: true,
    });
  });
});

describe('provider adapters', () => {
  it('sends no lone surrogate when an Anthropic message was cut mid-pair', async () => {
    stubFetch(200, { content: [], stop_reason: 'end_turn' });
    const adapter = createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' });
    const cut: ModelRequest = { ...request, messages: [{ role: 'user', content: 'xxx\ud83d' }] };
    for await (const _event of adapter.sendMessage(cut)) continue;
    const sent = String(vi.mocked(fetch).mock.calls[0]?.[1]?.body);
    expect(sent).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/);
    expect(sent).toContain('xxx\uFFFD');
  });

  it('normalises an Anthropic tool_use block into a toolCall event', async () => {
    stubFetch(200, {
      content: [{ type: 'tool_use', id: 'anthropic-1', name: 'foo', input: { x: 1 } }],
      usage: { input_tokens: 3, output_tokens: 5 },
      stop_reason: 'tool_use',
    });
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    const toolCall = events.find((e) => e.type === 'toolCall');
    expect(toolCall).toEqual({ type: 'toolCall', toolCall: { id: 'anthropic-1', name: 'foo', arguments: { x: 1 } } });
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'toolCalls' });
  });

  it('normalises an OpenAI tool_calls entry into a toolCall event', async () => {
    stubFetch(200, {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [{ id: 'openai-1', function: { name: 'foo', arguments: '{"x":1}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 5 },
    });
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }),
    );
    const toolCall = events.find((e) => e.type === 'toolCall');
    expect(toolCall).toEqual({ type: 'toolCall', toolCall: { id: 'openai-1', name: 'foo', arguments: { x: 1 } } });
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'toolCalls' });
  });

  it('produces the same-shaped toolCall event from both vendor payloads', async () => {
    stubFetch(200, {
      content: [{ type: 'tool_use', id: 'a', name: 'foo', input: { x: 1 } }],
      stop_reason: 'tool_use',
    });
    const anthropic = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    stubFetch(200, {
      choices: [
        { message: { tool_calls: [{ id: 'b', function: { name: 'foo', arguments: '{"x":1}' } }] }, finish_reason: 'tool_calls' },
      ],
    });
    const openai = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }),
    );
    const pick = (events: HarnessEvent[]) => {
      const found = events.find((e) => e.type === 'toolCall');
      return found?.type === 'toolCall' ? { name: found.toolCall.name, arguments: found.toolCall.arguments } : undefined;
    };
    expect(pick(anthropic)).toEqual({ name: 'foo', arguments: { x: 1 } });
    expect(pick(openai)).toEqual(pick(anthropic));
  });

  it('yields an error event on a non-2xx Anthropic response instead of throwing', async () => {
    stubFetch(500, {});
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    expect(events).toContainEqual({ type: 'error', message: expect.any(String), retryable: true });
  });

  it('yields a retryable error event on a 529 Anthropic overloaded response', async () => {
    stubFetch(529, {});
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    expect(events).toContainEqual({ type: 'error', message: expect.any(String), retryable: true });
  });

  it('yields a non-retryable error event on a 400 Anthropic response', async () => {
    stubFetch(400, {});
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    expect(events).toContainEqual({ type: 'error', message: expect.any(String), retryable: false });
  });

  it('yields a non-retryable error event on a 4xx OpenAI response', async () => {
    stubFetch(400, {});
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }),
    );
    expect(events).toContainEqual({ type: 'error', message: expect.any(String), retryable: false });
  });

  it('labels a status error with the configured vendorLabel instead of OpenAI', async () => {
    stubFetch(429, {});
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt', vendorLabel: 'OpenRouter' }),
    );
    expect(events).toContainEqual({
      type: 'error',
      message: expect.stringMatching(/^OpenRouter request failed with status 429/),
      retryable: true,
    });
  });

  it('labels a thrown fetch with the configured vendorLabel instead of OpenAI', async () => {
    stubFetchThrowing();
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt', vendorLabel: 'OpenRouter' }),
    );
    expect(events).toContainEqual({
      type: 'error',
      message: expect.stringMatching(/^OpenRouter request could not be sent/),
      retryable: true,
    });
  });

  it('keeps the OpenAI label when no vendorLabel is supplied', async () => {
    stubFetchThrowing();
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }),
    );
    expect(events).toContainEqual({
      type: 'error',
      message: expect.stringMatching(/^OpenAI request could not be sent/),
      retryable: true,
    });
  });

  it('sends a subscription token with the Claude Code preamble first', async () => {
    // Without this block the Messages API answers 429 rate_limit_error with the
    // message "Error" — indistinguishable from an exhausted quota, and not one.
    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    await collect(createAnthropicMessagesAdapter({ oauthToken: 'tok', model: 'claude' }));
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const init = call[1] as { headers: Record<string, string>; body: string };
    const body = JSON.parse(init.body) as { system: Array<{ type: string; text: string }> };
    expect(body.system[0]).toEqual({
      type: 'text',
      text: "You are Claude Code, Anthropic's official CLI for Claude.",
    });
    expect(body.system[1]).toEqual({ type: 'text', text: 'you are a test', cache_control: { type: 'ephemeral' } });
    expect(init.headers['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(init.headers['authorization']).toBe('Bearer tok');
    expect(init.headers['x-api-key']).toBeUndefined();
  });

  it('caches a non-empty API-key system prompt as a block', async () => {
    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const init = call[1] as { headers: Record<string, string>; body: string };
    expect(JSON.parse(init.body).system).toEqual([
      { type: 'text', text: 'you are a test', cache_control: { type: 'ephemeral' } },
    ]);
    expect(init.headers['anthropic-beta']).toBeUndefined();
    expect(init.headers['x-api-key']).toBe('k');
  });

  it('leaves an API-key request on the plain string system prompt when promptCache is false', async () => {
    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude', promptCache: false }));
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const init = call[1] as { headers: Record<string, string>; body: string };
    expect(JSON.parse(init.body).system).toBe('you are a test');
    expect(init.headers['anthropic-beta']).toBeUndefined();
    expect(init.headers['x-api-key']).toBe('k');
  });

  it('omits an empty system prompt rather than sending an empty text block', async () => {
    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    const adapter = createAnthropicMessagesAdapter({ oauthToken: 'tok', model: 'claude' });
    for await (const _ of adapter.sendMessage({ ...request, systemPrompt: '' })) void _;
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const body = JSON.parse((call[1] as { body: string }).body) as { system: unknown[] };
    expect(body.system).toHaveLength(1);
  });

  it("carries the provider's own error message, not just the status", async () => {
    // Two 429s mean opposite things — wait, or top the account up — and only
    // the body says which. Reporting the status alone made them identical.
    stubFetchText(
      429,
      JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: "This request would exceed your organization rate limit." } }),
    );
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    expect(events).toContainEqual({
      type: 'error',
      message:
        "Anthropic request failed with status 429: This request would exceed your organization rate limit.",
      retryable: true,
    });
  });

  it('falls back to the raw body when the error response is not JSON', async () => {
    stubFetchText(502, '<html>\n  <body>Bad gateway</body>\n</html>');
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }),
    );
    expect(events).toContainEqual({
      type: 'error',
      message: 'OpenAI request failed with status 502: <html> <body>Bad gateway</body> </html>',
      retryable: true,
    });
  });

  it('truncates a long error body rather than flooding the run log', async () => {
    stubFetchText(500, JSON.stringify({ error: { message: 'x'.repeat(1000) } }));
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    const error = events.find((e) => e.type === 'error');
    expect(error?.type === 'error' && error.message.length).toBeLessThan(400);
    expect(error?.type === 'error' && error.message.endsWith('…')).toBe(true);
  });

  it('degrades to the status alone when the body cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 503,
        json: async () => ({}),
        text: async () => {
          throw new Error('connection reset');
        },
      })),
    );
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    expect(events).toContainEqual({
      type: 'error',
      message: 'Anthropic request failed with status 503',
      retryable: true,
    });
  });

  it('carries a delta-seconds Retry-After through to the loop', async () => {
    stubFetchText(429, '{}', { 'retry-after': '42' });
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    const error = events.find((e) => e.type === 'error');
    expect(error?.type === 'error' && error.retryAfterMs).toBe(42_000);
    expect(error?.type === 'error' && error.message).toContain('retry-after 42s');
  });

  it('parses an HTTP-date Retry-After and never yields a negative wait', async () => {
    stubFetchText(503, '{}', { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' });
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }),
    );
    const error = events.find((e) => e.type === 'error');
    expect(error?.type === 'error' && error.retryAfterMs).toBe(0);
  });

  it('omits retryAfterMs when the header is absent or unparseable', async () => {
    stubFetchText(429, '{}');
    let events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    let error = events.find((e) => e.type === 'error');
    expect(error?.type === 'error' && 'retryAfterMs' in error).toBe(false);

    stubFetchText(429, '{}', { 'retry-after': 'soon-ish' });
    events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    error = events.find((e) => e.type === 'error');
    expect(error?.type === 'error' && 'retryAfterMs' in error).toBe(false);
  });
});

describe('a request that never reached the provider', () => {
  // A run died on 2026-08-28 at turn 33 of 400, ~105k tokens in, to a single
  // `fetch failed` — no response received, on a morning when the host's network
  // was demonstrably unstable (an AP roam with a DHCP restart, two resolver
  // degradations). Which packet was lost at that second is not knowable: the
  // cause was discarded before it reached the log, which is half of what this
  // change fixes. Every HTTP *response* the
  // provider sends becomes a retryable error event and is retried up to eight
  // times with backoff; a *thrown* fetch was the one class that escaped the
  // adapter entirely, past every retry, to the harness's outermost catch —
  // ending the run on the first blip. The failure most likely to be transient
  // had the least tolerance for being transient.
  it('reports an Anthropic network failure as a retryable event, not a throw', async () => {
    stubFetchThrowing();
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    const error = events.find((e) => e.type === 'error');
    expect(error).toBeDefined();
    expect(error).toMatchObject({ retryable: true });
    expect((error as { message: string }).message).toContain('fetch failed');
  });

  it('reports an OpenAI network failure as a retryable event, not a throw', async () => {
    stubFetchThrowing();
    const events = await collect(createOpenAiChatCompletionsAdapter({ apiKey: 'k', model: 'gpt', baseUrl: 'https://api.openai.com/v1' }));
    const error = events.find((e) => e.type === 'error');
    expect(error).toBeDefined();
    expect(error).toMatchObject({ retryable: true });
  });

  it('names the vendor and the cause, so the run log says which failed and why', async () => {
    stubFetchThrowing('getaddrinfo EAI_AGAIN api.anthropic.com');
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    const message = (events.find((e) => e.type === 'error') as { message: string }).message;
    expect(message).toContain('Anthropic');
    expect(message).toContain('EAI_AGAIN');
  });
});

describe('a response whose body dies mid-read', () => {
  // The other half of the same transient-socket class: headers arrive, the
  // socket closes before the body does. undici throws `terminated` here rather
  // than `fetch failed`, so guarding only the connect leaves this one exactly
  // as fatal as it was — on a long response over a flapping link, which is
  // where 100k-token answers live.
  it('is retryable for Anthropic, not a throw', async () => {
    stubFetchBodyDying();
    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ retryable: true });
    expect((error as { message: string }).message).toContain('terminated');
  });

  it('is retryable for OpenAI, not a throw', async () => {
    stubFetchBodyDying();
    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', model: 'gpt', baseUrl: 'https://api.openai.com/v1' }),
    );
    expect(events.find((e) => e.type === 'error')).toMatchObject({ retryable: true });
  });
});

describe('token usage that a compaction check can trust', () => {
  it('counts the cached prefix as input, not just the uncached remainder', async () => {
    // `input_tokens` excludes anything served from cache. On a long run the
    // cached prefix IS most of the prompt, so reading it alone reports a
    // nearly-full context as a small one.
    stubFetch(200, {
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 1_000,
        cache_read_input_tokens: 90_000,
        cache_creation_input_tokens: 4_000,
        output_tokens: 500,
      },
      stop_reason: 'end_turn',
    });

    const events = await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));

    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      inputTokens: 95_000,
      outputTokens: 500,
    });
  });
});

describe('the model that actually served an OpenAI-wire request', () => {
  // A router such as OpenRouter's `openrouter/free` picks a different backing
  // model per request, so the configured id cannot tell a run log which model
  // produced a bad turn. The response body's `model` can.
  it('carries the resolved model on the usage event when the response names one', async () => {
    stubFetch(200, {
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 5 },
      model: 'deepseek/deepseek-r1:free',
    });

    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'openrouter/free' }),
    );

    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      inputTokens: 3,
      outputTokens: 5,
      model: 'deepseek/deepseek-r1:free',
    });
  });

  it('leaves the model absent when the provider does not report one', async () => {
    stubFetch(200, {
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 5 },
    });

    const events = await collect(
      createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }),
    );

    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toBeDefined();
    expect(usage && 'model' in usage).toBe(false);
  });
});

describe('anthropic prompt caching', () => {
  /** A request with several tools and two message turns, so the tools array and
   * both the first and last message carry real content blocks to mark. */
  const cachingRequest: ModelRequest = {
    systemPrompt: 'you are a test',
    messages: [
      { role: 'user', content: 'first turn' },
      { role: 'assistant', content: 'second turn' },
    ],
    tools: [
      { name: 'foo', description: 'the foo tool', inputSchema: { type: 'object' } },
      { name: 'bar', description: 'the bar tool', inputSchema: { type: 'object' } },
    ],
  };

  it('sends a byte-identical cached prefix on repeated requests', async () => {
    // Anthropic's server-side cache only hits when the prefix (tools + the
    // opening message) is identical byte-for-byte across requests.
    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    const adapter = createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' });
    for await (const _ of adapter.sendMessage(cachingRequest)) void _;
    for await (const _ of adapter.sendMessage(cachingRequest)) void _;
    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const body1 = JSON.parse((calls[0][1] as { body: string }).body);
    const body2 = JSON.parse((calls[1][1] as { body: string }).body);
    expect(JSON.stringify(body1.tools)).toBe(JSON.stringify(body2.tools));
    expect(JSON.stringify(body1.messages[0])).toBe(JSON.stringify(body2.messages[0]));
  });

  it('marks cache_control breakpoints within the 4-block budget', async () => {
    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    const adapter = createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' });
    for await (const _ of adapter.sendMessage(cachingRequest)) void _;
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const raw = (call[1] as { body: string }).body;
    const body = JSON.parse(raw) as {
      tools: Array<{ cache_control?: unknown }>;
      messages: Array<{ content: Array<{ cache_control?: unknown }> }>;
    };

    const lastTool = body.tools[body.tools.length - 1];
    expect(lastTool.cache_control).toEqual({ type: 'ephemeral' });

    const firstMsg = body.messages[0];
    expect(firstMsg.content[firstMsg.content.length - 1].cache_control).toEqual({ type: 'ephemeral' });

    const lastMsg = body.messages[body.messages.length - 1];
    expect(lastMsg.content[lastMsg.content.length - 1].cache_control).toEqual({ type: 'ephemeral' });

    const count = (raw.match(/cache_control/g) ?? []).length;
    expect(count).toBeLessThanOrEqual(4);
  });

  it('writes zero cache_control blocks when promptCache is false', async () => {
    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    const adapter = createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude', promptCache: false });
    for await (const _ of adapter.sendMessage(cachingRequest)) void _;
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const raw = (call[1] as { body: string }).body;
    expect(raw).not.toContain('cache_control');
    expect((raw.match(/cache_control/g) ?? []).length).toBe(0);
  });
});

describe('an empty tools list is omitted from the wire, not sent as []', () => {
  // OpenRouter/Ollama (behind the OpenAI Chat Completions wire) reject a bare
  // `"tools": []` with HTTP 400 — which would fail EVERY screen_posting call,
  // since its isolated conversation carries no tool definitions at all.
  it('Anthropic: omits `tools` for an empty list, keeps it for a non-empty one', async () => {
    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    const adapter = createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' });
    for await (const _ of adapter.sendMessage({ ...request, tools: [] })) void _;
    const emptyCall = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const emptyBody = JSON.parse((emptyCall[1] as { body: string }).body);
    expect(emptyBody).not.toHaveProperty('tools');

    stubFetch(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    await collect(createAnthropicMessagesAdapter({ apiKey: 'k', model: 'claude' }));
    const fullCall = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const fullBody = JSON.parse((fullCall[1] as { body: string }).body);
    expect(fullBody.tools).toBeDefined();
    expect(fullBody.tools.length).toBeGreaterThan(0);
  });

  it('OpenAI Chat Completions: omits `tools` for an empty list, keeps it for a non-empty one', async () => {
    stubFetch(200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
    const adapter = createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' });
    for await (const _ of adapter.sendMessage({ ...request, tools: [] })) void _;
    const emptyCall = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const emptyBody = JSON.parse((emptyCall[1] as { body: string }).body);
    expect(emptyBody).not.toHaveProperty('tools');

    stubFetch(200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
    await collect(createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }));
    const fullCall = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    const fullBody = JSON.parse((fullCall[1] as { body: string }).body);
    expect(fullBody.tools).toBeDefined();
    expect(fullBody.tools.length).toBeGreaterThan(0);
  });
});

describe('an unrecognised finish_reason', () => {
  /** Drive the OpenAI adapter over one canned 200 body. */
  async function openaiFinishReasonEvents(choice: Record<string, unknown>): Promise<HarnessEvent[]> {
    stubFetch(200, { choices: [choice], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    return collect(createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }));
  }

  it('reports a retryable error naming the reason and the choice-level detail', async () => {
    const events = await openaiFinishReasonEvents({
      message: { content: 'partial' },
      finish_reason: 'error',
      error: { message: 'upstream timed out' },
    });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: true });
    expect(error?.type === 'error' && error.message).toContain('"error"');
    expect(error?.type === 'error' && error.message).toContain('upstream timed out');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('reports a retryable error for a null finish_reason with text but no detail', async () => {
    const events = await openaiFinishReasonEvents({ message: { content: 'hi' }, finish_reason: null });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: true });
    expect(error?.type === 'error' && error.message).toContain('null');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('reports content_filter as non-retryable', async () => {
    const events = await openaiFinishReasonEvents({ message: { content: '' }, finish_reason: 'content_filter' });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: false });
  });

  it('reports content_filter as non-retryable even when tool_calls were parsed', async () => {
    const events = await openaiFinishReasonEvents({
      message: { tool_calls: [{ id: 'a', function: { name: 'foo', arguments: '{}' } }] },
      finish_reason: 'content_filter',
    });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: false });
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('yields done with the parsed tool calls when the reason is unknown but tools were requested', async () => {
    const events = await openaiFinishReasonEvents({
      message: { tool_calls: [{ id: 'a', function: { name: 'foo', arguments: '{}' } }] },
      finish_reason: 'weird_reason',
    });

    expect(events.some((e) => e.type === 'error')).toBe(false);
    const done = events.find((e) => e.type === 'done');
    expect(done).toMatchObject({
      type: 'done',
      stopReason: 'toolCalls',
      message: { toolCalls: [{ id: 'a', name: 'foo', arguments: {} }] },
    });
  });
});

describe('a 200 response that carries no completion', () => {
  // A run died on turn 5 with `stop reason: error` and nothing else in the log.
  // OpenRouter had answered HTTP 200 with an `{"error": ...}` body, so the
  // `!response.ok` branch never fired, the missing choice made every read
  // empty, and `mapFinishReason(undefined)` laundered the provider's
  // explanation into a bare terminal error. These cover the shapes that reach
  // that path.
  /** Drive the OpenAI adapter over one canned 200 body and its headers. */
  async function openaiEvents(payload: unknown, headers: Record<string, string> = {}): Promise<HarnessEvent[]> {
    stubFetch(200, payload, headers);
    return collect(createOpenAiChatCompletionsAdapter({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt' }));
  }

  it("reports OpenRouter's upstream failure with its own message instead of a bare error", async () => {
    const events = await openaiEvents({ error: { message: 'Provider returned error', code: 502 } });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: true });
    expect(error?.type === 'error' && error.message).toContain('Provider returned error');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('reports an empty choices array as a retryable error rather than a completion', async () => {
    const events = await openaiEvents({ choices: [] });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: true });
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('respects a non-retryable status carried as the error code', async () => {
    const events = await openaiEvents({ error: { message: 'Invalid model', code: 400 } });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: false });
    expect(error?.type === 'error' && error.message).toContain('Invalid model');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('leaves a genuine completion untouched', async () => {
    const events = await openaiEvents({
      choices: [
        {
          message: {
            content: 'hello',
            tool_calls: [{ id: 'openai-1', function: { name: 'foo', arguments: '{"x":1}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 5 },
    });

    expect(events).toEqual([
      { type: 'text', delta: 'hello' },
      { type: 'toolCall', toolCall: { id: 'openai-1', name: 'foo', arguments: { x: 1 } } },
      { type: 'usage', inputTokens: 3, outputTokens: 5 },
      {
        type: 'done',
        stopReason: 'toolCalls',
        message: {
          role: 'assistant',
          content: 'hello',
          toolCalls: [{ id: 'openai-1', name: 'foo', arguments: { x: 1 } }],
        },
      },
    ]);
  });

  it('emits the completion when a null error field arrives alongside real choices', async () => {
    const events = await openaiEvents({
      error: null,
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
    });

    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events).toEqual([
      { type: 'text', delta: 'hi' },
      { type: 'usage', inputTokens: 0, outputTokens: 0 },
      { type: 'done', stopReason: 'end', message: { role: 'assistant', content: 'hi' } },
    ]);
  });

  it('emits the completion when an empty error object arrives alongside real choices', async () => {
    const events = await openaiEvents({
      error: {},
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
    });

    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events).toEqual([
      { type: 'text', delta: 'hi' },
      { type: 'usage', inputTokens: 0, outputTokens: 0 },
      { type: 'done', stopReason: 'end', message: { role: 'assistant', content: 'hi' } },
    ]);
  });

  it("honours the response's Retry-After header rather than falling back to the loop's backoff", async () => {
    const events = await openaiEvents({ error: { message: 'slow', code: 429 } }, { 'retry-after': '30' });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: true, retryAfterMs: 30_000 });
  });

  it('retries by default when the error code is numeric but not an HTTP status', async () => {
    const events = await openaiEvents({ error: { message: 'up', code: 502.5 } });

    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', retryable: true });
  });
});
