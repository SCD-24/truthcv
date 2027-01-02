/**
 * Assisted-apply operator handoff built-in (`pause_for_operator`).
 *
 * Only registered when the harness runs in explicit `--assisted-mode`. Pauses
 * the apply session while keeping the live `@playwright/mcp` Chromium window
 * open on Xvfb so the operator can solve a CAPTCHA, sign in, or review/submit
 * via TruthCV's noVNC viewport, then wakes up the agent in the same tab once
 * the operator clicks Continue (or aborts cleanly on Cancel/Close).
 */

import http from 'node:http';
import type { ToolDefinition } from '../providers/types.js';

export const PAUSE_FOR_OPERATOR_TOOL_NAME = 'pause_for_operator';

const VALID_REASONS = ['captcha_required', 'login_required', 'needs_input', 'review_submit'] as const;
const DEFAULT_POLL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 900_000;

export const pauseForOperatorTool: ToolDefinition = {
  name: PAUSE_FOR_OPERATOR_TOOL_NAME,
  description:
    'Pause an Assisted Apply session so the operator can act in the live browser viewport ' +
    '(solve a CAPTCHA, sign in, answer a custom question, or click Submit) without closing ' +
    'the filled form. Blocks until the operator clicks Continue or cancels.',
  inputSchema: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        enum: [...VALID_REASONS],
        description: 'Why operator action is needed.',
      },
      prompt: {
        type: 'string',
        description: 'Short, concrete instruction shown in the operator banner above the browser.',
      },
    },
    required: ['reason', 'prompt'],
    additionalProperties: false,
  },
};

export interface SessionServerRequest {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
}

export interface SessionServerResponse {
  status: number;
  body: Record<string, unknown> | null;
}

export interface PauseForOperatorDeps {
  request?: (req: SessionServerRequest) => Promise<SessionServerResponse>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

function defaultSessionRequest(env: NodeJS.ProcessEnv = process.env): (req: SessionServerRequest) => Promise<SessionServerResponse> {
  const host = env.BROWSER_SESSION_HOST || 'browser';
  const port = parseInt(env.SESSION_SERVER_PORT || '8932', 10);
  const token = (env.AGENT_API_TOKEN || '').trim();

  return ({ method, path, body }) =>
    new Promise((resolve, reject) => {
      const payload = method === 'POST' ? JSON.stringify(body ?? {}) : undefined;
      const headers: Record<string, string | number> = { 'X-Agent-Token': token };
      if (payload !== undefined) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = http.request({ host, port, path, method, timeout: 5000, headers }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let parsed: Record<string, unknown> | null = null;
          try {
            const v = JSON.parse(raw);
            if (v && typeof v === 'object' && !Array.isArray(v)) parsed = v as Record<string, unknown>;
          } catch { /* ignore non-JSON */ }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      });
      req.on('timeout', () => {
        req.destroy(new Error('session server timeout'));
      });
      req.on('error', reject);
      req.end(payload);
    });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateArgs(args: Record<string, unknown>): { reason: string; prompt: string } | { error: string } {
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!(VALID_REASONS as readonly string[]).includes(reason)) {
    return { error: `reason must be one of: ${VALID_REASONS.join(', ')}` };
  }
  if (!prompt) return { error: 'prompt must be a non-empty instruction for the operator' };
  return { reason, prompt };
}

/**
 * Pause the assisted session and poll until the operator resumes, cancels, or times out.
 */
export async function pauseForOperator(
  args: Record<string, unknown>,
  deps: PauseForOperatorDeps = {},
): Promise<{ content: string; isError: boolean }> {
  const validated = validateArgs(args);
  if ('error' in validated) return { content: validated.error, isError: true };

  const request = deps.request ?? defaultSessionRequest();
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_MS;
  const deadline = now() + (deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let paused: SessionServerResponse;
  try {
    paused = await request({ method: 'POST', path: '/session/assisted/pause', body: validated });
  } catch (err) {
    return { content: `Could not reach browser session server to pause: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
  if (paused.status === 409 && paused.body?.reason === 'no_assisted_session') {
    return {
      content: JSON.stringify({
        action: 'cancelled',
        instruction: 'Operator closed or cancelled the assisted session. Stop and call finish_application with outcome "cancelled".',
      }),
      isError: false,
    };
  }
  if (paused.status < 200 || paused.status >= 300) {
    return { content: `Browser session server refused pause (HTTP ${paused.status}): ${JSON.stringify(paused.body)}`, isError: true };
  }

  while (now() < deadline) {
    await sleep(pollMs);
    let state: SessionServerResponse;
    try {
      state = await request({ method: 'GET', path: '/session' });
    } catch {
      continue;
    }
    const body = state.body;
    if (!body || body.open !== true || body.mode !== 'assisted' || body.phase === 'cancelled') {
      return {
        content: JSON.stringify({
          action: 'cancelled',
          instruction: 'Operator closed or cancelled the assisted session. Stop and call finish_application with outcome "cancelled".',
        }),
        isError: false,
      };
    }
    if (body.phase === 'resuming') {
      return {
        content: JSON.stringify({
          action: 'continue',
          instruction:
            'Operator completed the manual step and clicked Continue. Take a browser_snapshot right now: ' +
            'if a submission confirmation is visible, call record_application with the verbatim confirmation text ' +
            'and then finish_application; if more fields remain (e.g. after sign-in), continue filling them.',
        }),
        isError: false,
      };
    }
  }

  return {
    content: JSON.stringify({
      action: 'timeout',
      instruction:
        'Timed out waiting for operator action. Call report_apply_failure with the appropriate blocker and end with finish_application.',
    }),
    isError: false,
  };
}
