// agent/run-accounting.mjs — retryable app HTTP accounting + active-run
// heartbeat helper for agent/supervisor.js. Pure Node builtins so supervisor.js
// stays zero-dependency and every retry/error/liveness path is unit-testable.

import http from "node:http";
import https from "node:https";

export const DEFAULT_POST_TIMEOUT_MS = 5000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

/** Finish POST retry policy (~30 s window) so a brief app restart never strands a run. */
export const DEFAULT_FINISH_RETRY = Object.freeze({
  maxAttempts: 6,
  baseDelayMs: 1000,
  maxDelayMs: 15_000,
});

/** Start POST retry policy so a brief hiccup at launch still creates the run record. */
export const DEFAULT_START_RETRY = Object.freeze({
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 4000,
});

/** Default timer sleep (kept ref'd so RUN_ONCE never exits mid-retry). */
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Parse a JSON object body safely; non-objects and invalid JSON return null. */
function parseJsonObject(raw) {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * POST JSON `body` to an app accounting route.
 *
 * Returns a structured result `{ ok, status, retryable, body, error }` rather
 * than a bare boolean so callers never retry a permanent 4xx (such as a token
 * mismatch returning 404) or misreport it as "could not reach the app".
 */
export function postToApp(mcpUrl, token, path_, body = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_POST_TIMEOUT_MS;
  const httpMod = opts.httpMod ?? http;
  const httpsMod = opts.httpsMod ?? https;

  return new Promise((resolve) => {
    if (!mcpUrl || !token) {
      return resolve({ ok: false, status: 0, retryable: false, body: null, error: "missing app URL or token" });
    }
    let u;
    try {
      u = new URL(mcpUrl.replace(/\/mcp\/?$/, "") + path_);
    } catch {
      return resolve({ ok: false, status: 0, retryable: false, body: null, error: "invalid app URL" });
    }
    const payload = JSON.stringify(body ?? {});
    const mod = u.protocol === "https:" ? httpsMod : httpMod;
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = mod.request(
      u,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "X-Agent-Token": token,
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (raw.length < 16_384) raw += chunk;
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const parsed = parseJsonObject(raw);
          if (status >= 200 && status < 300) {
            return done({ ok: true, status, retryable: false, body: parsed, error: "" });
          }
          const retryable = status >= 500 || status === 429;
          done({ ok: false, status, retryable, body: parsed, error: `HTTP ${status}` });
        });
      },
    );
    req.on("error", (err) => {
      done({ ok: false, status: 0, retryable: true, body: null, error: err?.code || err?.message || "network error" });
    });
    req.on("timeout", () => {
      req.destroy();
      done({ ok: false, status: 0, retryable: true, body: null, error: "timeout" });
    });
    req.end(payload);
  });
}

/**
 * Retry `sendFn` with exponential backoff on retryable failures only.
 *
 * Permanent failures (HTTP 4xx, missing config) stop immediately without
 * burning attempts. When `deadlineMs` is provided (e.g. during SIGTERM
 * shutdown), sleeps are clamped so the retry loop never overruns the grace cap.
 */
export async function postWithRetry(sendFn, opts = {}) {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 1);
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const maxDelayMs = opts.maxDelayMs ?? 15_000;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const deadlineMs = opts.deadlineMs ?? null;

  let last = { ok: false, status: 0, retryable: false, body: null, error: "no attempt" };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    last = await sendFn(attempt);
    if (last.ok || !last.retryable || attempt === maxAttempts) return last;
    const rawDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    const remaining = deadlineMs === null ? rawDelay : deadlineMs - now();
    if (remaining <= 0) return last;
    const waitMs = Math.min(rawDelay, remaining);
    opts.onRetry?.(attempt, last, waitMs);
    await sleep(waitMs);
  }
  return last;
}

/**
 * Human-readable diagnostic for a failed accounting call so a 404 token
 * mismatch is never logged as "could not reach the app".
 */
export function formatAccountingFailure(result) {
  if (!result) return "unknown error";
  if (result.status === 404) return "HTTP 404 (token mismatch or route unavailable)";
  if (result.status >= 400) return `HTTP ${result.status}`;
  return result.error || "unreachable";
}

/**
 * Periodically invoke `send()` while a run is active, stopping cleanly on `stop()`.
 *
 * Guards against overlapping in-flight heartbeats and uses an unref'd timer so
 * a stray handle can never keep the Node process alive on exit.
 */
export function createHeartbeatLoop({ send, intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS, immediate = true, onFailure } = {}) {
  let stopped = false;
  let inFlight = false;
  let loggedNonRetryable = false;

  async function pulse() {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const res = await send();
      if (!res?.ok && !stopped) {
        if (!res?.retryable && loggedNonRetryable) return;
        if (!res?.retryable) loggedNonRetryable = true;
        onFailure?.(res);
      } else if (res?.ok) {
        loggedNonRetryable = false;
      }
    } catch (err) {
      if (!stopped) onFailure?.({ ok: false, status: 0, retryable: true, error: err?.message || "heartbeat error" });
    } finally {
      inFlight = false;
    }
  }

  const timer = setInterval(pulse, Math.max(10, intervalMs));
  if (typeof timer.unref === "function") timer.unref();
  if (immediate) void pulse();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
