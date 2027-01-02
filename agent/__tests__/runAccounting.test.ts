import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { describe, it, expect, afterEach } from 'vitest';
import {
  createHeartbeatLoop,
  formatAccountingFailure,
  postToApp,
  postWithRetry,
} from '../run-accounting.mjs';

const servers: http.Server[] = [];

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<string> {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (body += c));
    req.on('end', () => handler(req, res, body));
  });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe('run-accounting.mjs', () => {
  it('parses valid 2xx objects and guards non-object JSON bodies safely', async () => {
    let step = 0;
    const payloads = ['{"recorded":true}', 'false', '[]', '', 'not-json'];
    const base = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payloads[step++]);
    });

    const first = await postToApp(`${base}/mcp`, 'tok', '/api/agent/runs/r1/start', { trigger: 'manual' });
    expect(first).toEqual({ ok: true, status: 200, retryable: false, body: { recorded: true }, error: '' });

    for (let i = 1; i < payloads.length; i += 1) {
      const res = await postToApp(`${base}/mcp`, 'tok', '/api/agent/runs/r1/heartbeat', {});
      expect(res.ok).toBe(true);
      expect(res.body).toBeNull();
    }
  });

  it('distinguishes permanent 4xx errors from retryable 5xx and network errors', async () => {
    const base = await startServer((req, res) => {
      if (req.url?.includes('404')) {
        res.writeHead(404);
        res.end('{"detail":"Not Found"}');
      } else if (req.url?.includes('422')) {
        res.writeHead(422);
        res.end('{"detail":"Invalid status"}');
      } else {
        res.writeHead(503);
        res.end('{"detail":"restarting"}');
      }
    });

    const r404 = await postToApp(`${base}/mcp`, 'tok', '/api/agent/runs/404/finish', {});
    expect(r404).toMatchObject({ ok: false, status: 404, retryable: false });
    expect(formatAccountingFailure(r404)).toContain('404');

    const r422 = await postToApp(`${base}/mcp`, 'tok', '/api/agent/runs/422/finish', {});
    expect(r422).toMatchObject({ ok: false, status: 422, retryable: false });

    const r503 = await postToApp(`${base}/mcp`, 'tok', '/api/agent/runs/503/finish', {});
    expect(r503).toMatchObject({ ok: false, status: 503, retryable: true });

    const missing = await postToApp('', 'tok', '/api/agent/runs/x/finish', {});
    expect(missing).toMatchObject({ ok: false, retryable: false });
  });

  it('retries transient failures with exponential backoff and stops immediately on 4xx', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const okAfterTwo = await postWithRetry(
      async () => {
        calls += 1;
        if (calls < 3) return { ok: false, status: 503, retryable: true, body: null, error: 'HTTP 503' };
        return { ok: true, status: 200, retryable: false, body: { recorded: true }, error: '' };
      },
      { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1000, sleep: async (ms: number) => void sleeps.push(ms) },
    );
    expect(okAfterTwo.ok).toBe(true);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 200]);

    let permanentCalls = 0;
    const permanent = await postWithRetry(
      async () => {
        permanentCalls += 1;
        return { ok: false, status: 404, retryable: false, body: null, error: 'HTTP 404' };
      },
      { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1000, sleep: async () => undefined },
    );
    expect(permanent.ok).toBe(false);
    expect(permanentCalls).toBe(1);
  });

  it('heartbeats immediately and periodically until stopped', async () => {
    let beats = 0;
    const loop = createHeartbeatLoop({
      send: async () => {
        beats += 1;
        return { ok: true, status: 200, retryable: false, body: { recorded: true }, error: '' };
      },
      intervalMs: 25,
      immediate: true,
    });
    await new Promise((r) => setTimeout(r, 85));
    loop.stop();
    const afterStop = beats;
    expect(afterStop).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 60));
    expect(beats).toBe(afterStop);
  });

  it('supervisor.js heartbeats a RUN_ONCE child and retries finish POST across a simulated app restart', async () => {
    execFileSync(process.execPath, ['--check', 'run-accounting.mjs'], {
      cwd: path.resolve(__dirname, '..'),
    });
    execFileSync(process.execPath, ['--check', 'supervisor.js'], {
      cwd: path.resolve(__dirname, '..'),
    });

    const events: string[] = [];
    let finishAttempts = 0;
    const base = await startServer((req, res, body) => {
      if (req.headers['x-agent-token'] !== 'test-secret') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url?.endsWith('/start')) {
        events.push('start');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ recorded: true }));
        return;
      }
      if (req.url?.endsWith('/heartbeat')) {
        events.push('heartbeat');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ recorded: true }));
        return;
      }
      if (req.url?.endsWith('/finish')) {
        finishAttempts += 1;
        events.push(`finish:${finishAttempts}:${JSON.parse(body).status}`);
        if (finishAttempts < 2) {
          res.writeHead(503);
          res.end('restarting');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ recorded: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tcv-super-hb-'));
    const script = path.join(tmp, 'fake-apply.sh');
    fs.writeFileSync(script, '#!/usr/bin/env bash\nsleep 0.15\nexit 0\n', { mode: 0o755 });

    try {
      const child = spawn(process.execPath, [path.resolve(__dirname, '../supervisor.js')], {
        env: {
          ...process.env,
          RUN_ONCE: '1',
          AGENT_API_TOKEN: 'test-secret',
          TRUTHCV_MCP_URL: `${base}/mcp`,
          DAILY_APPLY: script,
          RUN_LOG_DIR: tmp,
          AGENT_HEARTBEAT_INTERVAL_MS: '40',
        },
        stdio: 'pipe',
      });
      const exitCode = await new Promise<number | null>((resolve) => child.on('close', resolve));
      expect(exitCode).toBe(0);
      expect(events[0]).toBe('start');
      expect(events.filter((e) => e === 'heartbeat').length).toBeGreaterThanOrEqual(2);
      expect(events).toContain('finish:1:completed');
      expect(events).toContain('finish:2:completed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
