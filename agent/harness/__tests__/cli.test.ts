import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiagnostics } from '../diagnostics.js';

import type { McpClientPool, NamespacedTool } from '../mcp/client.js';
import type { HarnessEvent, ProviderAdapter, ToolCall } from '../providers/types.js';
import { ExitCode, runCli, resolveCompactionConfig, resolveConfig, parseArgs, validateConfig, type CliDeps } from '../cli.js';
import { DEFAULT_FALLBACK_CONTEXT_WINDOW } from '../compaction.js';

/** A tool call referencing the fake pool's one allowed tool. */
const A_TOOL_CALL: ToolCall = { id: 'c1', name: 'truthcv__start_run', arguments: {} };

/**
 * A call to the tool that reports a run's outcome. The CLI treats a clean end
 * with no such call as an abandoned run, so a scenario that is meant to be a
 * genuine success has to make this call.
 */
const FINISH_RUN_CALL: ToolCall = { id: 'c9', name: 'truthcv__finish_run', arguments: {} };

/**
 * A scripted {@link ProviderAdapter}: successive `sendMessage` calls yield
 * successive scripts; the last script repeats forever once they run out.
 */
function scriptedAdapter(scripts: HarnessEvent[][]): ProviderAdapter {
  let call = 0;
  return {
    async *sendMessage(_request) {
      const script = scripts[Math.min(call, scripts.length - 1)];
      call += 1;
      for (const event of script) yield event;
    },
  };
}

/** The 10 browser tools the startup fail-loud check requires to be advertised. */
const BROWSER_TOOL_NAMES = [
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_file_upload',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_wait_for',
  'browser_press_key',
  'browser_select_option',
  'browser_handle_dialog',
];

/** Namespaced browser tools so the CLI's checkAdvertisedBrowserTools check passes. */
const BROWSER_TOOLS: NamespacedTool[] = BROWSER_TOOL_NAMES.map((toolName) => ({
  namespacedName: `browser__${toolName}`,
  serverName: 'browser',
  toolName,
  description: 'd',
  inputSchema: { type: 'object' },
}));

/**
 * A fake MCP pool exposing the allowed truthcv tools plus the full browser
 * allow-list (so the startup fail-loud check passes); no network anywhere.
 */
function fakePool(tools?: NamespacedTool[]): McpClientPool {
  const list: NamespacedTool[] = tools ?? [
    { namespacedName: 'truthcv__start_run', serverName: 'truthcv', toolName: 'start_run', description: 'd', inputSchema: { type: 'object' } },
    { namespacedName: 'truthcv__finish_run', serverName: 'truthcv', toolName: 'finish_run', description: 'd', inputSchema: { type: 'object' } },
    ...BROWSER_TOOLS,
  ];
  return {
    callTool: vi.fn(async () => ({ content: 'ok', isError: false })),
    refreshTools: vi.fn(async () => {}),
    listTools: () => list,
  } as unknown as McpClientPool;
}

/** Capture stdout/stderr lines and supply a fake adapter + pool to the CLI. */
/** Default context window a test's fake `discoverContextWindow` reports, unless overridden. */
const TEST_DISCOVERED_WINDOW = 128000;

function harness(
  adapter: ProviderAdapter,
  pool: McpClientPool,
  overrides: Partial<CliDeps> = {},
): { deps: CliDeps; stdout: string[]; stderr: string[]; createAdapter: ReturnType<typeof vi.fn>; createPool: ReturnType<typeof vi.fn> } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const createAdapter = vi.fn(() => adapter);
  const createPool = vi.fn(async () => pool);
  const deps: CliDeps = {
    createAdapter,
    createPool,
    loadConfig: () => [{ name: 'truthcv', url: 'http://x' }],
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    readStdin: async () => '',
    // Fake by default so no test hits the network; individual tests override
    // to assert discovery wiring or a fallback scenario.
    discoverContextWindow: async () => ({ window: TEST_DISCOVERED_WINDOW, source: 'test' }),
    ...overrides,
  };
  return { deps, stdout, stderr, createAdapter, createPool };
}

/** Base flags for a valid run; individual tests append/override as needed. */
const BASE_ARGS = ['--model', 'm', '--provider', 'claude', '--wire', 'anthropic-messages', '--token', 'tok'];

const doneEnd: HarnessEvent = { type: 'done', stopReason: 'end', message: { role: 'assistant', content: 'all done' } };

/** A turn that produced nothing at all — the shape the loop's empty-turn cap counts. */
const doneEmptyTurn: HarnessEvent = { type: 'done', stopReason: 'end', message: { role: 'assistant', content: '' } };

function doneToolCalls(content: string): HarnessEvent {
  return { type: 'done', stopReason: 'toolCalls', message: { role: 'assistant', content, toolCalls: [A_TOOL_CALL] } };
}

/**
 * The turn a run that means to succeed has to take: call finish_run, so the
 * clean end that follows is a reported outcome rather than an abandoned run.
 */
const finishRunTurn: HarnessEvent[] = [
  { type: 'toolCall', toolCall: FINISH_RUN_CALL },
  { type: 'done', stopReason: 'toolCalls', message: { role: 'assistant', content: '', toolCalls: [FINISH_RUN_CALL] } },
];

describe('runCli success path', () => {
  it('streams well-formed JSONL and exits 0 on a clean end', async () => {
    const adapter = scriptedAdapter([
      [{ type: 'text', delta: 'thinking' }, { type: 'toolCall', toolCall: A_TOOL_CALL }, doneToolCalls('thinking')],
      finishRunTurn,
      [{ type: 'text', delta: 'all done' }, doneEnd],
    ]);
    const { deps, stdout } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'apply to jobs'], {}, deps);

    expect(code).toBe(ExitCode.Success);
    const parsed = stdout.map((line) => JSON.parse(line) as { type: string });
    for (const line of stdout) expect(() => JSON.parse(line)).not.toThrow();
    expect(parsed.some((e) => e.type === 'turnStart')).toBe(true);
    expect(parsed.some((e) => e.type === 'toolResult')).toBe(true);
    const last = parsed[parsed.length - 1] as { type: string; exitCode: number };
    expect(last.type).toBe('done');
    expect(last.exitCode).toBe(ExitCode.Success);
  });

  it('writes the final assistant text to --output-file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-test-'));
    const outPath = join(dir, 'final.txt');
    try {
      const adapter = scriptedAdapter([finishRunTurn, [{ type: 'text', delta: 'all done' }, doneEnd]]);
      const { deps } = harness(adapter, fakePool(), { writeOutput: undefined });

      const code = await runCli([...BASE_ARGS, '--output-file', outPath, 'go'], {}, deps);

      expect(code).toBe(ExitCode.Success);
      expect(await readFile(outPath, 'utf8')).toBe('all done');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('runCli exit codes', () => {
  it('exits with the turn-cap code when the loop reports turnCapReached', async () => {
    const adapter = scriptedAdapter([[doneToolCalls('')]]);
    const { deps } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, '--max-turns', '2', 'go'], {}, deps);

    expect(code).toBe(ExitCode.TurnCapReached);
    expect(code).not.toBe(ExitCode.Success);
  });

  it('exits with the provider-error code on a non-retryable error', async () => {
    const adapter = scriptedAdapter([[{ type: 'error', message: 'Bad request: 400 invalid', retryable: false }]]);
    const { deps } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(code).toBe(ExitCode.ProviderError);
  });

  it('exits with the MCP-failure code when no tools are available', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, createAdapter } = harness(adapter, fakePool([]));

    const code = await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(code).toBe(ExitCode.McpFailure);
    expect(createAdapter).not.toHaveBeenCalled();
  });

  it('exits with the MCP-failure code when the browser server drops an allowlisted tool', async () => {
    // A pool with truthcv plus every browser tool EXCEPT browser_snapshot.
    const list: NamespacedTool[] = [
      { namespacedName: 'truthcv__start_run', serverName: 'truthcv', toolName: 'start_run', description: 'd', inputSchema: { type: 'object' } },
      ...BROWSER_TOOLS.filter((t) => t.toolName !== 'browser_snapshot'),
    ];
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, createAdapter, stderr } = harness(adapter, fakePool(list));

    const code = await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(code).toBe(ExitCode.McpFailure);
    expect(createAdapter).not.toHaveBeenCalled();
    expect(stderr.join('\n')).toContain('browser_snapshot');
  });
});

describe('runCli bad configuration', () => {
  it('reports missing model with the bad-config code and builds nothing', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, createAdapter, createPool, stderr } = harness(adapter, fakePool());
    // No --model flag and no AGENT_LLM_MODEL fallback in env.
    const args = ['--provider', 'claude', '--wire', 'anthropic-messages', '--token', 'tok', 'go'];

    const code = await runCli(args, {}, deps);

    expect(code).toBe(ExitCode.BadConfig);
    expect(createAdapter).not.toHaveBeenCalled();
    expect(createPool).not.toHaveBeenCalled();
    expect(stderr.join('\n')).toContain('model is required');
  });
});

/**
 * Drive one tool call whose MCP result is `result` through the CLI and return
 * the single emitted `toolResult` line. The first turn calls the tool, the
 * second ends the run.
 */
async function toolResultLine(result: { content: unknown; isError: boolean }): Promise<Record<string, unknown>> {
  const pool = fakePool();
  (pool.callTool as ReturnType<typeof vi.fn>).mockImplementation(async () => result);
  const adapter = scriptedAdapter([
    [{ type: 'toolCall', toolCall: A_TOOL_CALL }, doneToolCalls('')],
    [doneEnd],
  ]);
  const { deps, stdout } = harness(adapter, pool);

  await runCli([...BASE_ARGS, 'go'], {}, deps);

  const lines = stdout.map((line) => JSON.parse(line) as Record<string, unknown>);
  const results = lines.filter((e) => e.type === 'toolResult');
  expect(results).toHaveLength(1);
  return results[0];
}

describe('runCli tool result logging', () => {
  it('emits the error message, the call id and isError for a failed tool call', async () => {
    const line = await toolResultLine({ content: 'element not found: ref e42', isError: true });

    expect(line.isError).toBe(true);
    expect(line.content).toBe('element not found: ref e42');
    expect(line.toolCallId).toBe(A_TOOL_CALL.id);
    expect(line.namespacedName).toBe(A_TOOL_CALL.name);
  });

  it('emits the call id but NO content for a successful tool call', async () => {
    // A realistic success payload: a snapshot far over the error cap, so a line
    // that carried it (whole, capped, or under any other key) is detectable.
    const snapshot = `page snapshot ${'s'.repeat(9000)}`;
    const line = await toolResultLine({ content: snapshot, isError: false });

    expect(line.isError).toBe(false);
    expect(line.toolCallId).toBe(A_TOOL_CALL.id);
    // Success content is deliberately dropped: snapshots run to tens of kB.
    expect('content' in line).toBe(false);
    expect(Object.keys(line).sort()).toEqual(['isError', 'namespacedName', 'toolCallId', 'type']);
    expect(JSON.stringify(line)).not.toContain('page snapshot');
  });

  it('truncates over-long error content and marks the truncation', async () => {
    const line = await toolResultLine({ content: 'x'.repeat(9000), isError: true });

    const content = line.content as string;
    expect(content.startsWith('x'.repeat(2000))).toBe(true);
    expect(content).toContain('[truncated]');
    expect(content).not.toContain('x'.repeat(2001));
  });

  it('emits a valid line with empty content when the error content is empty', async () => {
    // Reachable: an MCP result whose content array is empty joins to ''.
    const line = await toolResultLine({ content: '', isError: true });

    expect(line.isError).toBe(true);
    expect(line.content).toBe('');
    expect(line.toolCallId).toBe(A_TOOL_CALL.id);
  });

  it('logs a JSON-text error body verbatim, having no sections to strip', async () => {
    // What a "non-string" server payload actually looks like by the time it
    // reaches here: stringifyContent has already serialised it to a string.
    const line = await toolResultLine({ content: '{"a":1}', isError: true });

    expect(line.isError).toBe(true);
    expect(line.content).toBe('{"a":1}');
  });

  it('logs only the error section, never the generated code, for a sectioned failure', async () => {
    const content = [
      '### Error',
      'Error: locator.fill: Timeout 5000ms exceeded.',
      '',
      '### Ran Playwright code',
      '```js',
      "await page.getByRole('textbox', { name: 'Email' }).fill('canary@example.invalid');",
      '```',
      '',
      '### Page',
      '- Page URL: https://example.invalid/apply',
      '',
      '### Snapshot',
      '- textbox "Email": canary@example.invalid',
    ].join('\n');

    const line = await toolResultLine({ content, isError: true });

    expect(line.content).toBe('Error: locator.fill: Timeout 5000ms exceeded.');
    expect(line.content).not.toContain('canary@example.invalid');
    expect(JSON.stringify(line)).not.toContain('canary@example.invalid');
    expect(JSON.stringify(line)).not.toContain('Ran Playwright code');
  });

  it('extracts the error section before truncating, not after', async () => {
    const content = `### Error\nboom\n\n### Ran Playwright code\n${'c'.repeat(9000)}`;

    const line = await toolResultLine({ content, isError: true });

    expect(line.content).toBe('boom');
    expect(line.content).not.toContain('[truncated]');
  });

  it('emits empty content for a sectioned failure with no error section', async () => {
    const content = '### Result\ndone\n\n### Ran Playwright code\nawait page.goto(\'https://x.invalid\');';

    const line = await toolResultLine({ content, isError: true });

    expect(line.isError).toBe(true);
    expect(line.content).toBe('');
  });

  it('does not split a surrogate pair when truncating', async () => {
    const content = `${'a'.repeat(1999)}😀${'b'.repeat(1000)}`;

    const line = await toolResultLine({ content, isError: true });

    const truncated = line.content as string;
    expect(truncated).toContain('[truncated]');
    expect(truncated.startsWith('a'.repeat(1999))).toBe(true);
    // The emoji's high surrogate must not survive on its own.
    expect(truncated).not.toContain('\ud83d');
  });

  it('still resolves namespacedName from the tool-call id', async () => {
    const line = await toolResultLine({ content: 'ok', isError: false });

    expect(line.namespacedName).toBe('truthcv__start_run');
  });
});

describe('runCli token redaction', () => {
  it('never echoes the raw token even when an error message embeds it', async () => {
    const token = 'SUPERSECRET-TOKEN-123';
    // An upstream error whose message happens to contain the raw token.
    const adapter = scriptedAdapter([[{ type: 'error', message: `auth failed for key ${token}`, retryable: false }]]);
    const { deps, stdout, stderr } = harness(adapter, fakePool());

    const code = await runCli(
      ['--model', 'm', '--provider', 'claude', '--wire', 'anthropic-messages', '--token', token, 'go'],
      {},
      deps,
    );

    expect(code).toBe(ExitCode.ProviderError);
    const all = [...stdout, ...stderr].join('\n');
    expect(all).not.toContain(token);
    expect(all).toContain('<redacted>');
  });

  // A DIFFERENT --screening-token from --token: a screening-provider error
  // body echoing it must be redacted from the screen_posting tool result too,
  // not just from a main-loop provider error (see cli.ts's `redactAll`).
  it('never echoes a screening token that differs from the main token', async () => {
    const screeningToken = 'SCREENING-SECRET-456';
    const screenCall: ToolCall = {
      id: 'sc1',
      name: 'screen_posting',
      arguments: {
        url: 'https://example.com/jobs/1',
        role: 'Engineer',
        company: 'Acme',
        postingText: 'Fully remote.',
        profile: 'Backend',
        criteria: 'remote_model: remote',
      },
    };
    const adapter = scriptedAdapter([
      [
        { type: 'toolCall', toolCall: screenCall },
        { type: 'done', stopReason: 'toolCalls', message: { role: 'assistant', content: '', toolCalls: [screenCall] } },
      ],
      // Two error scripts: runScreening (SCREENING_ATTEMPTS=2) retries once on
      // an error event, so both attempts must fail with the token-bearing
      // message or the retry consumes the finishRunTurn script instead.
      [{ type: 'error', message: `screening provider 401: key=${screeningToken}`, retryable: false }],
      [{ type: 'error', message: `screening provider 401: key=${screeningToken}`, retryable: false }],
      finishRunTurn,
      [doneEnd],
    ]);
    const { deps, stdout, stderr } = harness(adapter, fakePool());

    await runCli([...BASE_ARGS, '--screening-token', screeningToken, 'go'], {}, deps);

    const all = [...stdout, ...stderr].join('\n');
    expect(all).not.toContain(screeningToken);
    expect(all).toContain('<redacted>');
  });
});

describe('the discovered context window reaches the loop and the adapter', () => {
  // The defect this whole change exists to fix was not a broken algorithm: it
  // was a correct one that nothing ever called. These assert the wiring.
  it('passes the discovered window to the adapter, so ollama serves the same one', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, createAdapter } = harness(adapter, fakePool(), {
      discoverContextWindow: async () => ({ window: 200000, source: 'anthropic' }),
    });

    await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(createAdapter.mock.calls[0][0].contextWindow).toBe(200000);
  });

  it('resolveCompactionConfig wraps the discovered number unchanged', () => {
    expect(resolveCompactionConfig(128000).contextWindow).toBe(128000);
    expect(resolveCompactionConfig(DEFAULT_FALLBACK_CONTEXT_WINDOW).contextWindow).toBe(32768);
  });

  it('uses the discovered window for compaction and logs it with its source', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool(), {
      discoverContextWindow: async () => ({ window: 200000, source: 'anthropic' }),
    });

    await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(stderr.join('\n')).toContain('context window 200000 (anthropic)');
  });

  it('falls back to DEFAULT_FALLBACK_CONTEXT_WINDOW and logs the fallback reason when discovery fails', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool(), {
      discoverContextWindow: async () => ({
        window: DEFAULT_FALLBACK_CONTEXT_WINDOW,
        source: 'fallback: provider responded with status 401',
      }),
    });

    await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(stderr.join('\n')).toContain(`context window ${DEFAULT_FALLBACK_CONTEXT_WINDOW}`);
    expect(stderr.join('\n')).toContain('fallback:');
  });

  it('discovers the screening adapter independently of the main adapter', async () => {
    const adapter = scriptedAdapter([finishRunTurn, [doneEnd]]);
    const seen: Array<{ model: string }> = [];
    const { deps, createAdapter } = harness(adapter, fakePool(), {
      discoverContextWindow: async (opts) => {
        seen.push({ model: opts.model });
        return { window: opts.model === 'screen-model' ? 32000 : 200000, source: 'test' };
      },
    });

    await runCli([...BASE_ARGS, '--screening-model', 'screen-model', '--screening-token', 'screen-tok', 'go'], {}, deps);

    expect(seen.map((s) => s.model).sort()).toEqual(['m', 'screen-model']);
    const calls = createAdapter.mock.calls as Array<[{ model: string; contextWindow: number }]>;
    const main = calls.find((c) => c[0].model === 'm')!;
    const screening = calls.find((c) => c[0].model === 'screen-model')!;
    expect(main[0].contextWindow).toBe(200000);
    expect(screening[0].contextWindow).toBe(32000);
  });
});

describe('the tool-result cap reaches the loop config', () => {
  it('accepts a valid --max-tool-result-chars value', async () => {
    const adapter = scriptedAdapter([finishRunTurn, [doneEnd]]);
    const { deps } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, '--max-tool-result-chars', '8000', 'go'], {}, deps);

    expect(code).toBe(ExitCode.Success);
  });

  it('accepts AGENT_MAX_TOOL_RESULT_CHARS from the environment', async () => {
    const adapter = scriptedAdapter([finishRunTurn, [doneEnd]]);
    const { deps } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], { AGENT_MAX_TOOL_RESULT_CHARS: '8000' }, deps);

    expect(code).toBe(ExitCode.Success);
  });

  it.each(['0', '-1', 'abc', '1.5'])(
    'refuses %s as a tool-result cap with a BadConfig exit',
    async (raw) => {
      const adapter = scriptedAdapter([[doneEnd]]);
      const { deps, stderr } = harness(adapter, fakePool());

      const code = await runCli([...BASE_ARGS, '--max-tool-result-chars', raw, 'go'], {}, deps);

      expect(code).toBe(ExitCode.BadConfig);
      expect(stderr.join('\n')).toContain('--max-tool-result-chars');
    },
  );

  it('refuses a bad AGENT_MAX_TOOL_RESULT_CHARS with a BadConfig exit', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], { AGENT_MAX_TOOL_RESULT_CHARS: '0' }, deps);

    expect(code).toBe(ExitCode.BadConfig);
    expect(stderr.join('\n')).toContain('--max-tool-result-chars');
  });
});

describe('the tool-concurrency cap reaches the loop config', () => {
  it('accepts a valid --max-tool-concurrency value', async () => {
    const adapter = scriptedAdapter([finishRunTurn, [doneEnd]]);
    const { deps } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, '--max-tool-concurrency', '2', 'go'], {}, deps);

    expect(code).toBe(ExitCode.Success);
  });

  it('accepts AGENT_MAX_TOOL_CONCURRENCY from the environment', async () => {
    const adapter = scriptedAdapter([finishRunTurn, [doneEnd]]);
    const { deps } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], { AGENT_MAX_TOOL_CONCURRENCY: '2' }, deps);

    expect(code).toBe(ExitCode.Success);
  });

  it.each(['0', '-1', 'abc', '1.5'])(
    'refuses %s as a tool-concurrency cap with a BadConfig exit',
    async (raw) => {
      const adapter = scriptedAdapter([[doneEnd]]);
      const { deps, stderr } = harness(adapter, fakePool());

      const code = await runCli([...BASE_ARGS, '--max-tool-concurrency', raw, 'go'], {}, deps);

      expect(code).toBe(ExitCode.BadConfig);
      expect(stderr.join('\n')).toContain('--max-tool-concurrency');
    },
  );

  it('refuses a bad AGENT_MAX_TOOL_CONCURRENCY with a BadConfig exit', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], { AGENT_MAX_TOOL_CONCURRENCY: '0' }, deps);

    expect(code).toBe(ExitCode.BadConfig);
    expect(stderr.join('\n')).toContain('--max-tool-concurrency');
  });
});

describe('the retry-patience caps reach the resolved config', () => {
  const noopIo = { readFileText: async () => '', readStdin: async () => '' };

  it('defaults maxConsecutiveRetries and maxRetryDelayMs when neither flag nor env is set', async () => {
    const config = await resolveConfig(parseArgs([...BASE_ARGS, 'go']), {}, noopIo);

    expect(config.maxConsecutiveRetries).toBe(12);
    expect(config.maxRetryDelayMs).toBe(300_000);
  });

  it('accepts AGENT_MAX_RETRIES and AGENT_MAX_RETRY_DELAY_MS from the environment', async () => {
    const config = await resolveConfig(
      parseArgs([...BASE_ARGS, 'go']),
      { AGENT_MAX_RETRIES: '5', AGENT_MAX_RETRY_DELAY_MS: '10000' },
      noopIo,
    );

    expect(config.maxConsecutiveRetries).toBe(5);
    expect(config.maxRetryDelayMs).toBe(10000);
  });

  it('lets --max-retries and --max-retry-delay-ms override the environment', async () => {
    const config = await resolveConfig(
      parseArgs([...BASE_ARGS, '--max-retries', '3', '--max-retry-delay-ms', '2000', 'go']),
      { AGENT_MAX_RETRIES: '5', AGENT_MAX_RETRY_DELAY_MS: '10000' },
      noopIo,
    );

    expect(config.maxConsecutiveRetries).toBe(3);
    expect(config.maxRetryDelayMs).toBe(2000);
  });

  it.each(['0', '-1', 'abc', '1.5'])('refuses %s as --max-retries with a BadConfig exit', async (raw) => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, '--max-retries', raw, 'go'], {}, deps);

    expect(code).toBe(ExitCode.BadConfig);
    expect(stderr.join('\n')).toContain('--max-retries');
  });

  it('refuses a bad AGENT_MAX_RETRIES with a BadConfig exit', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], { AGENT_MAX_RETRIES: '0' }, deps);

    expect(code).toBe(ExitCode.BadConfig);
    expect(stderr.join('\n')).toContain('--max-retries');
  });

  it.each(['0', '-1', 'abc', '1.5'])('refuses %s as --max-retry-delay-ms with a BadConfig exit', async (raw) => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, '--max-retry-delay-ms', raw, 'go'], {}, deps);

    expect(code).toBe(ExitCode.BadConfig);
    expect(stderr.join('\n')).toContain('--max-retry-delay-ms');
  });

  it('refuses a bad AGENT_MAX_RETRY_DELAY_MS with a BadConfig exit', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], { AGENT_MAX_RETRY_DELAY_MS: '0' }, deps);

    expect(code).toBe(ExitCode.BadConfig);
    expect(stderr.join('\n')).toContain('--max-retry-delay-ms');
  });
});

describe('the prompt-cache switch reaches the adapter', () => {
  it('leaves prompt caching on by default', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, createAdapter } = harness(adapter, fakePool());

    await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(createAdapter.mock.calls[0][0].promptCache).toBe(true);
  });

  it('disables prompt caching when --prompt-cache false is passed', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, createAdapter } = harness(adapter, fakePool());

    await runCli([...BASE_ARGS, '--prompt-cache', 'false', 'go'], {}, deps);

    expect(createAdapter.mock.calls[0][0].promptCache).toBe(false);
  });

  it('disables prompt caching when AGENT_PROMPT_CACHE=false', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, createAdapter } = harness(adapter, fakePool());

    await runCli([...BASE_ARGS, 'go'], { AGENT_PROMPT_CACHE: 'false' }, deps);

    expect(createAdapter.mock.calls[0][0].promptCache).toBe(false);
  });

  it('lets the CLI flag override AGENT_PROMPT_CACHE=false', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, createAdapter } = harness(adapter, fakePool());

    await runCli([...BASE_ARGS, '--prompt-cache', 'true', 'go'], { AGENT_PROMPT_CACHE: 'false' }, deps);

    expect(createAdapter.mock.calls[0][0].promptCache).toBe(true);
  });
});

/** Path handed to `--reason-file`; a bare label since writeOutput is faked. */
const REASON_PATH = '/run/reason.txt';

/** The text written to {@link REASON_PATH}, or undefined if never written there. */
function reasonText(writeOutput: ReturnType<typeof vi.fn>, path = REASON_PATH): string | undefined {
  const call = writeOutput.mock.calls.find((c) => c[0] === path);
  return call?.[1] as string | undefined;
}

describe('runCli reason file', () => {
  // The reason file is the daily-apply script's only human-readable window into
  // WHY a run failed; a non-zero exit must leave the captured detail behind.
  it('writes the captured failure detail on a non-zero exit', async () => {
    const writeOutput = vi.fn(async () => {});
    const adapter = scriptedAdapter([[{ type: 'error', message: 'Bad request: 400 invalid', retryable: false }]]);
    const { deps } = harness(adapter, fakePool(), { writeOutput });

    const code = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, deps);

    expect(code).toBe(ExitCode.ProviderError);
    expect(reasonText(writeOutput)).toBe('Bad request: 400 invalid');
  });

  // A 401 body routinely echoes the submitted key; the reason file is written to
  // disk, so the raw token must be redacted out of it, not just off stdout/err.
  it('never writes the raw token to the reason file even when the detail embeds it', async () => {
    const token = 'SUPERSECRET-TOKEN-123';
    const writeOutput = vi.fn(async () => {});
    // A simulated 401 body echoing the submitted credential verbatim.
    const adapter = scriptedAdapter([
      [{ type: 'error', message: `401 unauthorized: {"key":"${token}"}`, retryable: false }],
    ]);
    const { deps } = harness(adapter, fakePool(), { writeOutput });

    const code = await runCli(
      ['--model', 'm', '--provider', 'claude', '--wire', 'anthropic-messages', '--token', token, '--reason-file', REASON_PATH, 'go'],
      {},
      deps,
    );

    expect(code).toBe(ExitCode.ProviderError);
    const written = reasonText(writeOutput);
    expect(written).toContain('<redacted>');
    expect(written).not.toContain(token);
  });

  // The reason card enforces an under-240-char contract; an over-long detail is
  // capped to exactly 240 with a trailing ellipsis marking the cut.
  it('truncates an over-long failure detail to 240 chars ending in an ellipsis', async () => {
    const writeOutput = vi.fn(async () => {});
    // 300 chars, none of them the token 'tok', so redaction leaves length untouched.
    const detail = 'x'.repeat(300);
    const adapter = scriptedAdapter([[{ type: 'error', message: detail, retryable: false }]]);
    const { deps } = harness(adapter, fakePool(), { writeOutput });

    const code = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, deps);

    expect(code).toBe(ExitCode.ProviderError);
    const written = reasonText(writeOutput) as string;
    expect(written).toHaveLength(240);
    expect(written.endsWith('…')).toBe(true);
  });

  // A clean run has no failure to record; writing a reason file on success would
  // leave a stale "why did it fail" note behind a run that did not fail.
  it('writes NO reason file on a successful (exit 0) run', async () => {
    const writeOutput = vi.fn(async (_path: string, _text: string) => {});
    const adapter = scriptedAdapter([finishRunTurn, [{ type: 'text', delta: 'all done' }, doneEnd]]);
    const { deps } = harness(adapter, fakePool(), { writeOutput });

    const code = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, deps);

    expect(code).toBe(ExitCode.Success);
    expect(reasonText(writeOutput)).toBeUndefined();
    expect(writeOutput.mock.calls.some((c) => c[0] === REASON_PATH)).toBe(false);
  });

  // Recording the reason is best-effort: a failed write of the diagnostic must
  // never change the exit code the run actually earned, nor throw out of runCli.
  it('swallows a reason-file write failure, preserving the exit code', async () => {
    const writeOutput = vi.fn(async (path: string) => {
      if (path === REASON_PATH) throw new Error('disk full');
    });
    const adapter = scriptedAdapter([[{ type: 'error', message: 'Bad request: 400 invalid', retryable: false }]]);
    const { deps } = harness(adapter, fakePool(), { writeOutput });

    const code = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, deps);

    expect(code).toBe(ExitCode.ProviderError);
    expect(writeOutput.mock.calls.some((c) => c[0] === REASON_PATH)).toBe(true);
  });

  // The runAgent catch path: when the loop itself throws, the reason file still
  // gets a detail, prefixed to mark it as a provider/transport failure.
  it('records a provider-error detail when the loop throws', async () => {
    const writeOutput = vi.fn(async () => {});
    const throwingAdapter: ProviderAdapter = {
      // eslint-disable-next-line require-yield
      async *sendMessage() {
        throw new Error('connection reset by peer');
      },
    };
    const { deps } = harness(throwingAdapter, fakePool(), { writeOutput });

    const code = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, deps);

    expect(code).toBe(ExitCode.ProviderError);
    expect(reasonText(writeOutput)?.startsWith('provider error: ')).toBe(true);
  });
});

/**
 * A pool like {@link fakePool} whose `finish_run` call comes back as an error,
 * as it would with a bad run id or an erroring MCP server. Every other tool
 * still succeeds.
 */
function poolFailingFinishRun(): McpClientPool {
  const pool = fakePool();
  pool.callTool = vi.fn(async (namespacedName: string) =>
    namespacedName === 'truthcv__finish_run'
      ? { content: 'no such run', isError: true }
      : { content: 'ok', isError: false },
  ) as unknown as McpClientPool['callTool'];
  return pool;
}

describe('runCli unfinished runs', () => {
  // The bug this guards: a model that started a run, made a couple of calls and
  // then emitted an empty turn ended the loop on 'end', exited 0, and the
  // supervisor filed it as "completed" with every counter at zero — while three
  // approved applications had in fact been abandoned. Only the finish_run call
  // distinguishes that from a day with genuinely nothing to do.
  it('exits with the unfinished-run code when a clean end never called finish_run', async () => {
    const writeOutput = vi.fn(async () => {});
    const adapter = scriptedAdapter([
      [{ type: 'toolCall', toolCall: A_TOOL_CALL }, doneToolCalls('')],
      [doneEnd],
    ]);
    const { deps, stdout } = harness(adapter, fakePool(), { writeOutput });

    const code = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, deps);

    expect(code).toBe(ExitCode.UnfinishedRun);
    const lines = stdout.map((line) => JSON.parse(line) as { type: string; exitCode?: number });
    const last = lines[lines.length - 1];
    expect(last.type).toBe('done');
    expect(last.exitCode).toBe(ExitCode.UnfinishedRun);
    expect(reasonText(writeOutput)).toContain('finish_run');
  });

  // Emission is not execution. A tool call recovered from a truncated ('length')
  // response is pushed into the history and then deliberately failed WITHOUT
  // being run, because its arguments may be incomplete — so the run is just as
  // abandoned as one that never called finish_run at all.
  it('exits with the unfinished-run code when the finish_run call was truncated and never executed', async () => {
    const adapter = scriptedAdapter([
      [
        { type: 'toolCall', toolCall: FINISH_RUN_CALL },
        { type: 'done', stopReason: 'length', message: { role: 'assistant', content: '', toolCalls: [FINISH_RUN_CALL] } },
      ],
      [doneEnd],
    ]);
    const { deps } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(code).toBe(ExitCode.UnfinishedRun);
  });

  // A call that came back as an error — a bad run id, or an erroring MCP server
  // — closed no run either, however confidently the model made it.
  it('exits with the unfinished-run code when the finish_run call returned an error', async () => {
    const adapter = scriptedAdapter([finishRunTurn, [doneEnd]]);
    const { deps } = harness(adapter, poolFailingFinishRun());

    const code = await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(code).toBe(ExitCode.UnfinishedRun);
  });

  // Both of these exit the same way for the same reason — no outcome was ever
  // reported — but the operator reading the reason card has to be able to tell
  // a model that went silent from one that simply forgot the closing call,
  // without grepping the JSONL for emptyTurn events.
  it('says so in the reason file when the empty-turn cap is what ended the run', async () => {
    const wentSilent = vi.fn(async () => {});
    const { deps: silentDeps } = harness(scriptedAdapter([[doneEmptyTurn]]), fakePool(), { writeOutput: wentSilent });
    const forgotFinishRun = vi.fn(async () => {});
    const { deps: forgotDeps } = harness(
      scriptedAdapter([[{ type: 'toolCall', toolCall: A_TOOL_CALL }, doneToolCalls('')], [doneEnd]]),
      fakePool(),
      { writeOutput: forgotFinishRun },
    );

    const silentCode = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, silentDeps);
    const forgotCode = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, forgotDeps);

    expect(silentCode).toBe(ExitCode.UnfinishedRun);
    expect(forgotCode).toBe(ExitCode.UnfinishedRun);
    expect(reasonText(wentSilent)).toContain('repeatedly returned no content and no tool calls');
    expect(reasonText(wentSilent)).not.toBe(reasonText(forgotFinishRun));
    // A run that merely forgot the call is now reminded first (the script
    // repeats its last text-only end), so it stops on the nudge cap and says so.
    expect(reasonText(forgotFinishRun)).toBe(
      'the agent stopped without calling finish_run (model ended the run without calling finish_run, even after ' +
        'being reminded); screenings and applications still count from their records, but postings seen and ' +
        'discovery coverage are partial',
    );
  });

  it('keeps the abandoned-run reason under the reason-file cap for every cause', async () => {
    const wentSilent = vi.fn(async () => {});
    const { deps: silentDeps } = harness(scriptedAdapter([[doneEmptyTurn]]), fakePool(), { writeOutput: wentSilent });
    const doneTextOnlyForCap: HarnessEvent = {
      type: 'done',
      stopReason: 'end',
      message: { role: 'assistant', content: 'still going' },
    };
    const textOnly = vi.fn(async () => {});
    const { deps: textOnlyDeps } = harness(
      scriptedAdapter([[doneTextOnlyForCap], [doneTextOnlyForCap], [doneTextOnlyForCap], [doneTextOnlyForCap]]),
      fakePool(),
      { writeOutput: textOnly },
    );

    await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, silentDeps);
    await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, textOnlyDeps);

    for (const spy of [wentSilent, textOnly]) {
      const text = reasonText(spy) ?? '';
      expect(text).not.toBe('');
      expect(text).not.toMatch(/…$/);
      expect(text.length).toBeLessThanOrEqual(240);
      expect(text).toContain('discovery coverage are partial');
    }
  });

  it('names UNFINISHED_STOP_DETAIL as a cause the same way EMPTY_TURN_STOP_DETAIL is', async () => {
    const nudgedThenGaveUp = vi.fn(async () => {});
    const doneTextOnly: HarnessEvent = {
      type: 'done',
      stopReason: 'end',
      message: { role: 'assistant', content: 'still going' },
    };
    const { deps } = harness(scriptedAdapter([[doneTextOnly], [doneTextOnly], [doneTextOnly], [doneTextOnly]]), fakePool(), {
      writeOutput: nudgedThenGaveUp,
    });

    const code = await runCli([...BASE_ARGS, '--reason-file', REASON_PATH, 'go'], {}, deps);

    expect(code).toBe(ExitCode.UnfinishedRun);
    expect(reasonText(nudgedThenGaveUp)).toContain(
      'model ended the run without calling finish_run, even after being reminded',
    );
  });

  // The other direction: the guard must not fail a run that did report its
  // outcome, or every healthy night turns red.
  it('writes separate run-attributed diagnostics without changing stdout or the exit code', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-diagnostics-'));
    try {
      const file = join(dir, 'diagnostics_run1.ndjson');
      const { deps, stdout } = harness(scriptedAdapter([finishRunTurn, [doneEnd]]), fakePool());
      const code = await runCli([...BASE_ARGS, '--run-id', 'run1', '--diagnostics-file', file, 'go'], {}, deps);
      expect(code).toBe(ExitCode.Success);
      const data = await readFile(file, 'utf8');
      expect(data).toContain('"run_id":"run1"');
      expect(data).not.toContain('"content"');
      expect(stdout.some((line) => line.includes('"type":"done"'))).toBe(true);
      expect(createDiagnostics(file, '../bad').available()).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('keeps the optional channel open across a model wait and closes it on exit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-health-'));
    const updates: Array<[string, number]> = [];
    const close = vi.fn();
    let release = () => {};
    const waiting: ProviderAdapter = { async *sendMessage() {
      await new Promise<void>((resolve) => { release = resolve; });
      yield { type: 'error', retryable: false, message: 'provider failure' } as HarnessEvent;
    } };
    try {
      const { deps, stdout } = harness(waiting, fakePool(), {
        healthWriter: () => ({ update: (state, sequence) => { updates.push([state, sequence]); }, close }),
      });
      const file = join(dir, 'diagnostics_run1.ndjson');
      const result = runCli([...BASE_ARGS, '--run-id', 'run1', '--diagnostics-file', file, 'go'],
        { TRUTHCV_DIAGNOSTICS_FD: '3' }, deps);
      // A model start is persisted before the transport's long wait resolves.
      for (let i = 0; i < 100 && updates.length === 0; i++) await new Promise((done) => setTimeout(done, 1));
      expect(updates[0]).toEqual(['healthy', 1]);
      expect(close).not.toHaveBeenCalled();
      release();
      expect(await result).toBe(ExitCode.ProviderError);
      expect(close).toHaveBeenCalledOnce();
      expect(stdout.at(-1)).toContain('"type":"done"');
    } finally { release(); await rm(dir, { recursive: true, force: true }); }
  });

  it('does not create a channel for a standalone CLI invocation', async () => {
    const healthWriter = vi.fn();
    const { deps } = harness(scriptedAdapter([finishRunTurn, [doneEnd]]), fakePool(), { healthWriter });
    expect(await runCli([...BASE_ARGS, 'go'], {}, deps)).toBe(ExitCode.Success);
    expect(healthWriter).not.toHaveBeenCalled();
  });

  it('ignores a diagnostic write failure while preserving reason and stdout', async () => {
    const { deps, stdout } = harness(scriptedAdapter([[{ type: 'error', retryable: false, message: 'bad' }]]), fakePool());
    const code = await runCli([...BASE_ARGS, '--run-id', 'run1',
      '--diagnostics-file', '/nonexistent/diagnostics_run1.ndjson', 'go'], {}, deps);
    expect(code).toBe(ExitCode.ProviderError);
    expect(stdout.some((line) => line.includes('"type":"done"'))).toBe(true);
  });

  it('still exits 0 when the run called finish_run before ending', async () => {
    const adapter = scriptedAdapter([
      [{ type: 'toolCall', toolCall: A_TOOL_CALL }, doneToolCalls('')],
      finishRunTurn,
      [doneEnd],
    ]);
    const { deps } = harness(adapter, fakePool());

    const code = await runCli([...BASE_ARGS, 'go'], {}, deps);

    expect(code).toBe(ExitCode.Success);
  });
});

describe('--finish-tool', () => {
  /** A pool advertising `finish_phase` alongside the usual allowed tools. */
  function poolWithFinishPhase(): McpClientPool {
    return fakePool([
      { namespacedName: 'truthcv__start_run', serverName: 'truthcv', toolName: 'start_run', description: 'd', inputSchema: { type: 'object' } },
      { namespacedName: 'truthcv__finish_phase', serverName: 'truthcv', toolName: 'finish_phase', description: 'd', inputSchema: { type: 'object' } },
      ...BROWSER_TOOLS,
    ]);
  }

  const FINISH_PHASE_CALL: ToolCall = { id: 'p1', name: 'truthcv__finish_phase', arguments: {} };
  const finishPhaseTurn: HarnessEvent[] = [
    { type: 'toolCall', toolCall: FINISH_PHASE_CALL },
    { type: 'done', stopReason: 'toolCalls', message: { role: 'assistant', content: '', toolCalls: [FINISH_PHASE_CALL] } },
  ];

  it('defaults finishToolName to finish_run', async () => {
    const config = await resolveConfig(parseArgs([...BASE_ARGS, 'go']), {}, { readFileText: async () => '', readStdin: async () => '' });
    expect(config.finishToolName).toBe('finish_run');
  });

  it('accepts AGENT_FINISH_TOOL from the environment, overridden by --finish-tool', async () => {
    const noopIo = { readFileText: async () => '', readStdin: async () => '' };
    const fromEnv = await resolveConfig(parseArgs([...BASE_ARGS, 'go']), { AGENT_FINISH_TOOL: 'finish_phase' }, noopIo);
    expect(fromEnv.finishToolName).toBe('finish_phase');
    const fromFlag = await resolveConfig(
      parseArgs([...BASE_ARGS, '--finish-tool', 'finish_phase', 'go']),
      { AGENT_FINISH_TOOL: 'finish_run' },
      noopIo,
    );
    expect(fromFlag.finishToolName).toBe('finish_phase');
  });

  it('rejects an unrecognized --finish-tool value as a config error', async () => {
    const adapter = scriptedAdapter([[doneEnd]]);
    const { deps, stderr } = harness(adapter, fakePool());
    const code = await runCli([...BASE_ARGS, '--finish-tool', 'bogus', 'go'], {}, deps);
    expect(code).toBe(ExitCode.BadConfig);
    expect(stderr.join('\n')).toContain('--finish-tool');
  });

  it('exits 0 when --finish-tool finish_phase is executed before a clean end', async () => {
    const adapter = scriptedAdapter([finishPhaseTurn, [doneEnd]]);
    const { deps } = harness(adapter, poolWithFinishPhase());

    const code = await runCli([...BASE_ARGS, '--finish-tool', 'finish_phase', 'go'], {}, deps);

    expect(code).toBe(ExitCode.Success);
  });

  it('exits 6 when --finish-tool finish_phase is never called before a clean end', async () => {
    const adapter = scriptedAdapter([
      [{ type: 'toolCall', toolCall: A_TOOL_CALL }, doneToolCalls('')],
      [doneEnd],
    ]);
    const { deps } = harness(adapter, poolWithFinishPhase());

    const code = await runCli([...BASE_ARGS, '--finish-tool', 'finish_phase', 'go'], {}, deps);

    expect(code).toBe(ExitCode.UnfinishedRun);
  });
});

describe('per-stage routes file', () => {
  const route = (model: string, token: string) => ({
    authType: 'api_key', token, model, baseUrl: '', provider: 'claude', wire: 'anthropic-messages',
  });
  const io = (doc: unknown) => ({
    readFileText: async (p: string) => (p === 'routes.json' ? JSON.stringify(doc) : ''),
    readStdin: async () => '',
  });
  const RF = ['--routes-file', 'routes.json'];

  it('uses the routes file apply route when no main flags are given', async () => {
    const c = await resolveConfig(parseArgs([...RF, 'go']), {}, io({ stages: { apply: route('ap', 'A'), screening: null, extract: null } }));
    expect([c.model, c.token]).toEqual(['ap', 'A']);
    expect(c.screeningModel).toBe('ap');
    expect(c.stageRoutes?.extract.model).toBe('ap');
  });

  it('an explicit model overrides only the model; other apply-route fields stay', async () => {
    const doc = { stages: { apply: route('ap', 'A'), screening: null, extract: null } };
    const env = await resolveConfig(parseArgs([...RF, 'go']), { AGENT_LLM_MODEL: 'env-m' }, io(doc));
    expect([env.model, env.token, env.provider, env.wire]).toEqual(['env-m', 'A', 'claude', 'anthropic-messages']);
    const flag = await resolveConfig(parseArgs([...RF, '--model', 'flag-m', 'go']), {}, io(doc));
    expect([flag.model, flag.token]).toEqual(['flag-m', 'A']);
    const scr = await resolveConfig(parseArgs([...RF, '--screening-model', 'sm', 'go']), {}, io({ stages: { apply: route('ap', 'A'), screening: route('sc', 'S'), extract: null } }));
    expect([scr.screeningModel, scr.screeningToken]).toEqual(['sm', 'S']);
  });

  it('falls back extract -> screening -> apply', async () => {
    const c = await resolveConfig(parseArgs([...RF, 'go']), {}, io({ stages: { apply: route('ap', 'A'), screening: route('sc', 'S'), extract: null } }));
    expect(c.stageRoutes?.extract.model).toBe('sc');
    expect(c.screeningToken).toBe('S');
  });

  it('explicit main flags beat the apply route; screening flags beat the screening route', async () => {
    const doc = { stages: { apply: route('ap', 'A'), screening: route('sc', 'S'), extract: null } };
    const c = await resolveConfig(
      parseArgs([...BASE_ARGS, ...RF, '--screening-model', 'flag-sc', 'go']), { AGENT_SCREENING_MODEL: 'env-sc' }, io(doc));
    expect(c.model).toBe('m');
    expect(c.screeningModel).toBe('flag-sc');
    expect(c.screeningToken).toBe('S');
    const e = await resolveConfig(parseArgs([...BASE_ARGS, ...RF, 'go']), { AGENT_SCREENING_MODEL: 'env-sc' }, io(doc));
    expect(e.screeningModel).toBe('env-sc');
  });

  it('ignores empty AGENT_SCREENING_* env vars instead of clobbering main or route credentials', async () => {
    const doc = { stages: { apply: route('ap', 'A'), screening: route('sc', 'S'), extract: null } };
    const fromRoute = await resolveConfig(
      parseArgs([...BASE_ARGS, ...RF, 'go']),
      { AGENT_SCREENING_API_KEY: '', AGENT_SCREENING_MODEL: '' },
      io(doc),
    );
    expect(fromRoute.screeningToken).toBe('S');
    expect(fromRoute.screeningModel).toBe('sc');

    const fromMain = await resolveConfig(
      parseArgs([...BASE_ARGS, 'go']),
      { AGENT_SCREENING_API_KEY: '', AGENT_SCREENING_MODEL: '' },
      io({}),
    );
    expect(fromMain.screeningToken).toBe('tok');
    expect(fromMain.screeningModel).toBe('m');
    expect(validateConfig(fromMain)).toEqual([]);
  });

  it('redacts every resolved stage token', async () => {
    const screenCall: ToolCall = {
      id: 'sc1', name: 'screen_posting',
      arguments: { url: 'https://example.com/jobs/1', role: 'E', company: 'A', postingText: 'x', profile: 'B', criteria: 'c' },
    };
    const leak = [{ type: 'error', message: 'boom key=ROUTE-SCREEN-TOK', retryable: false } as HarnessEvent];
    const adapter = scriptedAdapter([
      [{ type: 'toolCall', toolCall: screenCall }, { type: 'done', stopReason: 'toolCalls', message: { role: 'assistant', content: '', toolCalls: [screenCall] } }],
      leak, leak, finishRunTurn, [doneEnd],
    ]);
    const doc = { stages: { apply: null, screening: route('sc', 'ROUTE-SCREEN-TOK'), extract: route('ex', 'ROUTE-EXTRACT-TOK') } };
    const { deps, stdout, stderr } = harness(adapter, fakePool(), { readFileText: io(doc).readFileText });
    await runCli([...BASE_ARGS, ...RF, 'go'], {}, deps);
    const all = [...stdout, ...stderr].join('\n');
    expect(all).not.toContain('ROUTE-SCREEN-TOK');
    expect(all).not.toContain('ROUTE-EXTRACT-TOK');
  });
});
