import { describe, it, expect } from 'vitest';
import { pauseForOperator, type SessionServerRequest, type SessionServerResponse } from '../pauseForOperator.js';

describe('pauseForOperator built-in', () => {
  it('validates reason and prompt before calling the session server', async () => {
    let called = false;
    const req = async () => {
      called = true;
      return { status: 200, body: {} };
    };
    const badReason = await pauseForOperator({ reason: 'invalid', prompt: 'hi' }, { request: req });
    expect(badReason.isError).toBe(true);
    expect(called).toBe(false);

    const badPrompt = await pauseForOperator({ reason: 'captcha_required', prompt: '   ' }, { request: req });
    expect(badPrompt.isError).toBe(true);
    expect(called).toBe(false);
  });

  it('pauses and polls until operator clicks Continue', async () => {
    const requests: SessionServerRequest[] = [];
    let polls = 0;
    const request = async (req: SessionServerRequest): Promise<SessionServerResponse> => {
      requests.push(req);
      if (req.path === '/session/assisted/pause') return { status: 200, body: { ok: true, phase: 'waiting_for_operator' } };
      polls += 1;
      if (polls < 3) return { status: 200, body: { open: true, mode: 'assisted', phase: 'waiting_for_operator' } };
      return { status: 200, body: { open: true, mode: 'assisted', phase: 'resuming' } };
    };

    const result = await pauseForOperator(
      { reason: 'captcha_required', prompt: 'Complete hCaptcha and click Submit' },
      { request, sleep: async () => undefined, pollIntervalMs: 10 },
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.action).toBe('continue');
    expect(requests[0]).toEqual({
      method: 'POST',
      path: '/session/assisted/pause',
      body: { reason: 'captcha_required', prompt: 'Complete hCaptcha and click Submit' },
    });
    expect(polls).toBe(3);
  });

  it('returns cancelled immediately when the operator closes the session', async () => {
    const request = async (req: SessionServerRequest): Promise<SessionServerResponse> => {
      if (req.path === '/session/assisted/pause') return { status: 200, body: { ok: true } };
      return { status: 200, body: { open: false, url: null } };
    };

    const result = await pauseForOperator(
      { reason: 'login_required', prompt: 'Sign in to JOIN' },
      { request, sleep: async () => undefined },
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content).action).toBe('cancelled');
  });

  it('returns cancelled immediately when pause gets 409 no_assisted_session', async () => {
    const request = async (): Promise<SessionServerResponse> => ({
      status: 409,
      body: { ok: false, reason: 'no_assisted_session' },
    });

    const result = await pauseForOperator(
      { reason: 'captcha_required', prompt: 'Solve CAPTCHA' },
      { request, sleep: async () => undefined },
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content).action).toBe('cancelled');
  });

  it('returns timeout when deadline expires while still waiting', async () => {
    let clock = 1000;
    const request = async (req: SessionServerRequest): Promise<SessionServerResponse> => {
      if (req.path === '/session/assisted/pause') return { status: 200, body: { ok: true } };
      return { status: 200, body: { open: true, mode: 'assisted', phase: 'waiting_for_operator' } };
    };

    const result = await pauseForOperator(
      { reason: 'needs_input', prompt: 'Answer custom question' },
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        pollIntervalMs: 500,
        timeoutMs: 1000,
      },
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content).action).toBe('timeout');
  });
});
