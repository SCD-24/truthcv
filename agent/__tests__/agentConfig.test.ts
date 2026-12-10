import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../agent-config.js');
const MAX_BUFFER = 16 * 1024 * 1024;

/** Location rules and role types are shared by all profiles: top-level on the config. */
const SHARED = {
  locationRules: [{ areas: ['Germany'], workModes: ['remote'] }],
  acceptedRoleTypes: ['engineer'],
  rejectedRoleTypes: ['intern'],
};

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run agent-config.js for one field, capturing stdout and stderr through pipes
 * exactly as daily-apply.sh and supervisor.js do. `fake` sets FAKE_AGENT_CONFIG,
 * `mcpUrl` sets TRUTHCV_MCP_URL, `token` sets AGENT_API_TOKEN; each is unset
 * when omitted so the test never inherits a real one from the environment.
 * Async (not spawnSync) so an in-test HTTP server on the same event loop can
 * answer the child.
 */
function runConfig(field: string, opts: { fake?: string; mcpUrl?: string; token?: string } = {}): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TRUTHCV_MCP_URL;
  delete env.FAKE_AGENT_CONFIG;
  delete env.AGENT_API_TOKEN;
  if (opts.fake !== undefined) env.FAKE_AGENT_CONFIG = opts.fake;
  if (opts.mcpUrl !== undefined) env.TRUTHCV_MCP_URL = opts.mcpUrl;
  if (opts.token !== undefined) env.AGENT_API_TOKEN = opts.token;
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [SCRIPT, field],
      { encoding: 'utf8', maxBuffer: MAX_BUFFER, env },
      (_err, stdout, stderr) => resolve({ status: child.exitCode, stdout, stderr }),
    );
  });
}

/** Serve `body` as JSON with `status` (default 200) on a loopback port; resolves to the base URL. */
function serveJson(body: string, status = 200): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}/mcp`, close: () => server.close() });
    });
  });
}

describe('agent-config.js — stdout is drained before exit', () => {
  // The payload is served over HTTP rather than via FAKE_AGENT_CONFIG: a
  // single environment variable of this size exceeds Linux's per-argument
  // limit (128 KB) and spawn fails with E2BIG before the script even runs.
  it('emits a >256 KB job_config payload without truncation', async () => {
    const PROFILE_COUNT = 300;
    const profiles = Array.from({ length: PROFILE_COUNT }, (_, i) => ({
      id: `profile-${i}`,
      enabled: true,
      description: 'x'.repeat(1024),
    }));
    // Mirrors the keys the job_config branch emits, in order.
    const expectedPayload = {
      profiles,
      locationRules: SHARED.locationRules,
      acceptedRoleTypes: SHARED.acceptedRoleTypes,
      rejectedRoleTypes: SHARED.rejectedRoleTypes,
      targetCompanies: [],
      cooldownDays: 30,
      cooldownDaysSameRole: undefined,
      cooldownDaysSameCompany: undefined,
      maxApplicationsPerRun: undefined,
      maxPostingAgeDays: undefined,
      dorkRecency: undefined,
      companyBoards: [],
      searchQueries: [],
      feedPostings: [],
      feedError: '',
      feedAlreadyScreened: 0,
      directBoards: [],
    };
    const expected = JSON.stringify(expectedPayload);
    expect(expected.length).toBeGreaterThan(256 * 1024);

    const server = await serveJson(JSON.stringify({ profiles, cooldownDays: 30, ...SHARED }));
    try {
      const res = await runConfig('job_config', { mcpUrl: server.url });
      expect(res.status).toBe(0);
      expect(res.stdout.length).toBe(expected.length);
      expect(res.stdout).toBe(expected);
      expect(JSON.parse(res.stdout).profiles.length).toBe(PROFILE_COUNT);
    } finally {
      server.close();
    }
  });

  it('forwards the shared location rules and role types on the fake job_config path', async () => {
    const res = await runConfig('job_config', { fake: JSON.stringify({ profiles: [{ name: 'P', enabled: true }], ...SHARED }) });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.locationRules).toEqual(SHARED.locationRules);
    expect(out.acceptedRoleTypes).toEqual(SHARED.acceptedRoleTypes);
    expect(out.rejectedRoleTypes).toEqual(SHARED.rejectedRoleTypes);
    expect(out.profiles[0]).not.toHaveProperty('locationRules');
  });

  it('prints the fake mode and exits 0', async () => {
    const res = await runConfig('mode', { fake: JSON.stringify({ mode: 'shadow' }) });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('shadow');
  });

  it('llm_routes prints the JSON body when the token is set, exits 2 without it, 1 on failure', async () => {
    const body = JSON.stringify({ stages: { apply: null, screening: null, extract: null } });
    let seen = '';
    const server = http.createServer((req, res) => {
      seen = String(req.headers['x-agent-token'] || '') + ' ' + req.url;
      if (req.headers['x-agent-token'] !== 'tok') { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    const run = (token?: string) =>
      new Promise<RunResult>((resolve) => {
        const env: NodeJS.ProcessEnv = { ...process.env, TRUTHCV_MCP_URL: url };
        delete env.FAKE_AGENT_CONFIG;
        delete env.AGENT_API_TOKEN;
        if (token !== undefined) env.AGENT_API_TOKEN = token;
        const child = execFile(process.execPath, [SCRIPT, 'llm_routes'], { encoding: 'utf8', env },
          (_e, stdout) => resolve({ status: child.exitCode, stdout }));
      });
    try {
      const ok = await run('tok');
      expect(ok.status).toBe(0);
      expect(ok.stdout).toBe(body);
      expect(seen).toBe('tok /api/agent/llm-routes');
      expect((await run()).status).toBe(2);
      expect((await run('wrong')).status).toBe(1);
    } finally {
      server.close();
    }
  });

  it('writes the server detail to stderr as one capped line on a non-200 and exits 1', async () => {
    const detail = 'Subscription needs reconnecting.\nOpen Settings > LLM. ' + 'x'.repeat(400);
    const server = await serveJson(JSON.stringify({ detail }), 503);
    try {
      const res = await runConfig('mode', { mcpUrl: server.url });
      expect(res.status).toBe(1);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe(detail.replace(/\n/g, ' ').slice(0, 300) + '\n');
      expect(res.stderr.length).toBe(301);
    } finally {
      server.close();
    }
  });

  it('redacts the agent token from a non-200 detail', async () => {
    const token = 'secret-token-123';
    const server = await serveJson(JSON.stringify({ detail: `bad token ${token}` }), 401);
    try {
      const res = await runConfig('llm_credentials', { mcpUrl: server.url, token });
      expect(res.status).toBe(1);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('bad token [redacted]\n');
    } finally {
      server.close();
    }
  });

  it('exits 1 with empty stderr for a non-200 without a JSON detail', async () => {
    const server = await serveJson('upstream exploded', 500);
    try {
      const res = await runConfig('mode', { mcpUrl: server.url });
      expect(res.status).toBe(1);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
    } finally {
      server.close();
    }
  });

  it('exits 1 with empty stdout for an unknown field and no TRUTHCV_MCP_URL', async () => {
    const res = await runConfig('bogus');
    expect(res.status).toBe(1);
    expect(res.stdout).toBe('');
  });
});
