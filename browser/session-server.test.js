// Unit tests for the session server's decision logic, with process launching
// and the supervisor probe injected so nothing real is started.
const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const http = require("node:http");

// Must be set before requiring session-server.js: TOKEN is captured once at
// module load from process.env.AGENT_API_TOKEN, for the handler-level test
// below that drives createServer() over a real HTTP request.
process.env.AGENT_API_TOKEN = "test-token-for-handler-tests";

const {
  createSessionManager,
  hasLiveChrome,
  createServer,
  supervisorIdle,
  attachProcessGroupKill,
  createShutdown,
} = require("./session-server.js");

// A launch() double that behaves like a real ChildProcess: an EventEmitter
// with pid/kill/killed, so tests can exercise the 'error'/'exit' handling
// that a plain { pid, kill, killed } stand-in has no surface for.
function fakeProc(pid) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.killed = false;
  proc.kill = function () {
    this.killed = true;
  };
  return proc;
}

function manager(overrides = {}) {
  return createSessionManager({
    supervisorIdle: async () => true,
    profileInUse: async () => false,
    launch: () => ({ pid: 4242, kill() { this.killed = true; }, killed: false }),
    now: () => new Date("2026-08-25T12:00:00.000Z"),
    graceMs: 180000,
    ...overrides,
  });
}

test("a fresh manager reports no session", async () => {
  const m = manager();
  assert.deepStrictEqual(m.state(), {
    open: false, url: null, startedAt: null, evictDeadline: null,
  });
});

test("opening a session records its url", async () => {
  const m = manager();
  const result = await m.open("https://example.com/login");
  assert.strictEqual(result.ok, true);
  assert.strictEqual(m.state().open, true);
  assert.strictEqual(m.state().url, "https://example.com/login");
});

test("a second open is refused and names the session already running", async () => {
  const m = manager();
  await m.open("https://example.com/login");
  const result = await m.open("https://other.com/login");
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "session_open");
  assert.strictEqual(result.url, "https://example.com/login");
});

test("a running agent refuses the session", async () => {
  const m = manager({ supervisorIdle: async () => false });
  const result = await m.open("https://example.com/login");
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "agent_running");
});

test("an unreachable supervisor refuses the session (fails closed)", async () => {
  const m = manager({ supervisorIdle: async () => { throw new Error("ECONNREFUSED"); } });
  const result = await m.open("https://example.com/login");
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "agent_unreachable");
});

test("a profile already held by another chromium refuses the session", async () => {
  const m = manager({ profileInUse: async () => true });
  const result = await m.open("https://example.com/login");
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "profile_busy");
});

test("only http and https urls are accepted", async () => {
  const m = manager();
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "not a url", ""]) {
    const result = await m.open(bad);
    assert.strictEqual(result.ok, false, `expected ${bad} to be refused`);
    assert.strictEqual(result.reason, "bad_url");
  }
});

test("closing kills the browser and clears the session", async () => {
  const proc = { pid: 1, kill() { this.killed = true; }, killed: false };
  const m = manager({ launch: () => proc });
  await m.open("https://example.com/login");
  m.close();
  assert.strictEqual(proc.killed, true);
  assert.strictEqual(m.state().open, false);
});

test("evicting sets a deadline without killing immediately", async () => {
  const m = manager();
  await m.open("https://example.com/login");
  const result = m.evict();
  assert.strictEqual(result.evicting, true);
  assert.strictEqual(m.state().evictDeadline, "2026-08-25T12:03:00.000Z");
  assert.strictEqual(m.state().open, true);
});

test("evicting with no session open is a no-op, not an error", async () => {
  const m = manager();
  const result = m.evict();
  assert.strictEqual(result.evicting, false);
});

test("a second evict does not extend the first deadline", async () => {
  let t = new Date("2026-08-25T12:00:00.000Z");
  const m = manager({ now: () => t });
  await m.open("https://example.com/login");
  m.evict();
  t = new Date("2026-08-25T12:01:00.000Z");
  m.evict();
  assert.strictEqual(m.state().evictDeadline, "2026-08-25T12:03:00.000Z");
});

test("the deadline passing closes the session", async () => {
  let t = new Date("2026-08-25T12:00:00.000Z");
  const proc = { pid: 1, kill() { this.killed = true; }, killed: false };
  const m = manager({ now: () => t, launch: () => proc });
  await m.open("https://example.com/login");
  m.evict();
  t = new Date("2026-08-25T12:03:01.000Z");
  m.tick();
  assert.strictEqual(proc.killed, true);
  assert.strictEqual(m.state().open, false);
});

test("a browser that exits on its own clears the session", async () => {
  const m = manager();
  await m.open("https://example.com/login");
  m.onBrowserExit();
  assert.strictEqual(m.state().open, false);
});

// hasLiveChrome parses `ps -eo stat=,comm=` output directly, so these run
// against representative ps output rather than a spawned process.
test("hasLiveChrome ignores zombie-only chromium output", () => {
  const ps = "Z  chrome\nZ  chrome_crashpad\n";
  assert.strictEqual(hasLiveChrome(ps), false);
});

test("hasLiveChrome detects a live chromium", () => {
  const ps = "S  chrome\n";
  assert.strictEqual(hasLiveChrome(ps), true);
});

test("hasLiveChrome detects a live chromium mixed with zombies", () => {
  const ps = "Z  chrome\nS  chrome\nZ  chrome_crashpad\n";
  assert.strictEqual(hasLiveChrome(ps), true);
});

test("hasLiveChrome is false when no chrome process is present", () => {
  const ps = "S  node\nS  Xvfb\n";
  assert.strictEqual(hasLiveChrome(ps), false);
});

// --- Fix round 2: launch failure, concurrent opens, stale exits, probe errors ---

test("a launch that fails to start (missing binary) refuses the session instead of crashing", async () => {
  const m = manager({
    launch: () => {
      const proc = fakeProc(undefined);
      // Real spawn() reports a missing executable asynchronously; emitting on
      // the next tick (after launchAndConfirm has attached its listener)
      // reproduces that instead of a synchronous throw.
      process.nextTick(() => proc.emit("error", new Error("spawn chrome ENOENT")));
      return proc;
    },
  });
  const result = await m.open("https://example.com/login");
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "launch_failed");
  assert.strictEqual(m.state().open, false);
});

test("two concurrent opens do not both launch a browser", async () => {
  let resolveIdle;
  const idlePromise = new Promise((resolve) => {
    resolveIdle = resolve;
  });
  let launchCount = 0;
  const m = manager({
    supervisorIdle: () => idlePromise,
    launch: () => {
      launchCount += 1;
      return { pid: 4242, kill() { this.killed = true; }, killed: false };
    },
  });

  const first = m.open("https://example.com/login");
  const second = m.open("https://other.com/login");
  resolveIdle(true);
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.strictEqual(launchCount, 1);
  const results = [firstResult, secondResult];
  assert.strictEqual(results.filter((r) => r.ok).length, 1);
  const refused = results.find((r) => !r.ok);
  assert.strictEqual(refused.reason, "session_open");
});

test("close waits for the browser to actually exit before reporting the session closed", async () => {
  const proc = fakeProc(99);
  const m = manager({ launch: () => proc });
  await m.open("https://example.com/login");

  const result = m.close();
  assert.strictEqual(result.closed, false);
  assert.strictEqual(result.closing, true);
  assert.strictEqual(proc.killed, true);
  // SIGTERM was sent, but the profile is not free until the browser actually
  // exits — state() must keep reporting the session open until then.
  assert.strictEqual(m.state().open, true);

  proc.emit("exit");
  assert.strictEqual(m.state().open, false);
});

test("close escalates to SIGKILL if the browser does not exit within the grace period", async () => {
  let t = new Date("2026-08-25T12:00:00.000Z");
  const proc = fakeProc(99);
  const signals = [];
  proc.kill = function (signal) {
    signals.push(signal);
    this.killed = true;
  };
  const m = manager({ now: () => t, launch: () => proc, closeGraceMs: 10000 });
  await m.open("https://example.com/login");

  m.close();
  t = new Date(t.getTime() + 10001);
  m.tick();

  assert.deepStrictEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.strictEqual(m.state().open, false);
});

test("a stale exit event from a killed process does not clear a later session", async () => {
  let t = new Date("2026-08-25T12:00:00.000Z");
  const firstProc = fakeProc(1);
  const secondProc = fakeProc(2);
  const procs = [firstProc, secondProc];
  let launchCount = 0;
  const m = manager({ now: () => t, launch: () => procs[launchCount++], closeGraceMs: 10000 });

  await m.open("https://example.com/login");
  m.close(); // SIGTERM sent; session is "closing", waiting for firstProc to exit.
  t = new Date(t.getTime() + 10001);
  m.tick(); // Grace expires: SIGKILL sent, session stops tracking firstProc.

  await m.open("https://other.com/login"); // A new session opens on secondProc.

  // firstProc's exit finally arrives, late — it must not clear the new session.
  firstProc.emit("exit");

  assert.strictEqual(m.state().open, true);
  assert.strictEqual(m.state().url, "https://other.com/login");
});

test("a broken profile probe refuses the session (fails closed)", async () => {
  const m = manager({
    profileInUse: async () => {
      throw new Error("ps: command not found");
    },
  });
  const result = await m.open("https://example.com/login");
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "probe_failed");
});

// --- Fix round 3: N1 — close()/evict() during open()'s reservation window ---

test("close() during the open() reservation window is refused, not applied", async () => {
  let resolveIdle;
  const idlePromise = new Promise((resolve) => {
    resolveIdle = resolve;
  });
  let launchCount = 0;
  const proc = { pid: 4242, kill() { this.killed = true; }, killed: false };
  const m = manager({
    supervisorIdle: () => idlePromise,
    launch: () => {
      launchCount += 1;
      return proc;
    },
  });

  // open() is now suspended awaiting supervisorIdle, with only a reservation
  // (session.proc === null) in place.
  const openPromise = m.open("https://example.com/login");

  const closeResult = m.close();
  assert.notStrictEqual(closeResult.closed, true);
  assert.strictEqual(closeResult.reserving, true);

  resolveIdle(true);
  const openResult = await openPromise; // must not reject

  assert.strictEqual(openResult.ok, true);
  assert.strictEqual(launchCount, 1);
  assert.strictEqual(m.state().open, true);
  assert.strictEqual(m.state().url, "https://example.com/login");
});

test("an evict during the reservation window is applied once the session is real", async () => {
  // The run's eviction must not be lost just because it arrived while open()
  // was still awaiting its preconditions. Dropping it costs a whole run: the
  // wait loop polls a session that will never be evicted and aborts at
  // SESSION_EVICT_TIMEOUT, which is the session winning over the run.
  let resolveIdle;
  const idlePromise = new Promise((resolve) => {
    resolveIdle = resolve;
  });
  const proc = { pid: 4242, kill() { this.killed = true; }, killed: false };
  const m = manager({
    supervisorIdle: () => idlePromise,
    launch: () => proc,
  });

  const openPromise = m.open("https://example.com/login");

  const evictResult = m.evict();
  assert.strictEqual(evictResult.evicting, false);
  assert.strictEqual(evictResult.reserving, true);
  assert.strictEqual(evictResult.pending, true);
  // Still no deadline while it is only a reservation — tick() must not be
  // able to close() a session whose browser has not launched yet.
  assert.strictEqual(m.state().evictDeadline, null);

  resolveIdle(true);
  const openResult = await openPromise;
  assert.strictEqual(openResult.ok, true);

  // Promoted: the deadline the eviction asked for is now stamped, a full
  // grace period from the moment the session became real.
  assert.strictEqual(m.state().evictDeadline, "2026-08-25T12:03:00.000Z");
});

test("a pending evict fires at its deadline like any other", async () => {
  let resolveIdle;
  const idlePromise = new Promise((resolve) => {
    resolveIdle = resolve;
  });
  let clock = new Date("2026-08-25T12:00:00.000Z");
  const proc = { pid: 4242, kill() { this.killed = true; }, killed: false };
  const m = manager({
    supervisorIdle: () => idlePromise,
    launch: () => proc,
    now: () => clock,
  });

  const openPromise = m.open("https://example.com/login");
  m.evict();
  resolveIdle(true);
  await openPromise;

  clock = new Date("2026-08-25T12:03:01.000Z");
  m.tick();
  assert.strictEqual(proc.killed, true);
});

test("an unexpected error inside open() produces a 500 instead of crashing the handler", async () => {
  const brokenManager = {
    state: () => ({ open: false, url: null, startedAt: null, evictDeadline: null }),
    open: async () => {
      throw new Error("boom");
    },
    close: () => ({ closed: false }),
    evict: () => ({ evicting: false }),
    tick: () => {},
  };
  const server = createServer(brokenManager);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/session",
          method: "POST",
          headers: {
            "X-Agent-Token": process.env.AGENT_API_TOKEN,
            "Content-Type": "application/json",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify({ url: "https://example.com" }));
    });
    assert.strictEqual(status, 500);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- Fix round 4: a launch producing no process must refuse, not open a permanently-stuck session ---

test("a launch that resolves with no process refuses instead of leaving an unclosable session", async () => {
  const m = manager({ launch: () => null });
  const result = await m.open("https://example.com/login");
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "launch_failed");
  assert.strictEqual(m.state().open, false);

  // Also confirm close()/evict() are not left refusing a phantom reservation.
  assert.deepStrictEqual(m.close(), { closed: false });
  assert.deepStrictEqual(m.evict(), { evicting: false });
});

test("supervisorIdle fails closed on 403/500 JSON responses and malformed payloads", async () => {
  let reply = { status: 403, body: { detail: "Forbidden" } };
  const stub = http.createServer((_req, res) => {
    res.writeHead(reply.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${stub.address().port}/status`;

  try {
    await assert.rejects(() => supervisorIdle(url), /HTTP 403/);
    reply = { status: 500, body: { detail: "error" } };
    await assert.rejects(() => supervisorIdle(url), /HTTP 500/);
    reply = { status: 200, body: { status: "ok" } };
    await assert.rejects(() => supervisorIdle(url), /boolean 'running'/);
    reply = { status: 200, body: { running: true } };
    assert.strictEqual(await supervisorIdle(url), false);
    reply = { status: 200, body: { running: false } };
    assert.strictEqual(await supervisorIdle(url), true);
  } finally {
    await new Promise((resolve) => stub.close(resolve));
  }
});

test("attachProcessGroupKill signals the negative process group id and falls back on non-ESRCH error", () => {
  const calls = [];
  const origCalls = [];
  const proc = {
    pid: 4321,
    kill(sig) {
      origCalls.push(sig);
      return true;
    },
  };
  attachProcessGroupKill(proc, (pid, sig) => {
    calls.push([pid, sig]);
  });

  assert.strictEqual(proc.kill("SIGTERM"), true);
  assert.strictEqual(proc.kill("SIGKILL"), true);
  assert.deepStrictEqual(calls, [
    [-4321, "SIGTERM"],
    [-4321, "SIGKILL"],
  ]);
  assert.deepStrictEqual(origCalls, []);

  // ESRCH means the group already exited — do not fall back to origKill.
  const esrchProc = {
    pid: 5555,
    kill(sig) {
      origCalls.push(sig);
      return true;
    },
  };
  attachProcessGroupKill(esrchProc, () => {
    const err = new Error("no such process");
    err.code = "ESRCH";
    throw err;
  });
  assert.strictEqual(esrchProc.kill("SIGTERM"), false);
  assert.deepStrictEqual(origCalls, []);

  // Other errors (e.g. EPERM) fall back to the leader's own kill().
  const epermProc = {
    pid: 6666,
    kill(sig) {
      origCalls.push(sig);
      return true;
    },
  };
  attachProcessGroupKill(epermProc, () => {
    const err = new Error("operation not permitted");
    err.code = "EPERM";
    throw err;
  });
  assert.strictEqual(epermProc.kill("SIGTERM"), true);
  assert.deepStrictEqual(origCalls, ["SIGTERM"]);
});

test("createShutdown closes active session and server once on SIGTERM", async () => {
  let closeCalls = 0;
  let serverCloseCalls = 0;
  const exitCodes = [];
  const fakeManager = {
    close() {
      closeCalls += 1;
    },
  };
  const fakeServer = {
    close(cb) {
      serverCloseCalls += 1;
      cb();
    },
  };

  const shutdown = createShutdown(fakeServer, fakeManager, {
    exit: (code) => exitCodes.push(code),
    forceExitMs: 1000,
  });
  shutdown("SIGTERM");
  shutdown("SIGTERM"); // idempotent

  assert.strictEqual(closeCalls, 1);
  assert.strictEqual(serverCloseCalls, 1);
  assert.deepStrictEqual(exitCodes, [0]);
});

test("assisted session lifecycle opens without spawning chrome, pauses, resumes, and cancels", async () => {
  let launchCalls = 0;
  const m = manager({
    launch: () => {
      launchCalls += 1;
      return fakeProc(999);
    },
  });

  const opened = await m.openAssisted("https://jobs.lever.co/kpler/1", "scr-1");
  assert.strictEqual(opened.ok, true);
  assert.strictEqual(launchCalls, 0);
  assert.deepStrictEqual(m.state(), {
    open: true,
    url: "https://jobs.lever.co/kpler/1",
    startedAt: "2026-08-25T12:00:00.000Z",
    evictDeadline: null,
    mode: "assisted",
    screeningId: "scr-1",
    phase: "filling",
    reason: "",
    prompt: "",
  });

  const paused = m.pauseAssisted("captcha_required", "Solve hCaptcha and click Submit");
  assert.strictEqual(paused.ok, true);
  assert.strictEqual(m.state().phase, "waiting_for_operator");
  assert.strictEqual(m.state().reason, "captcha_required");
  assert.strictEqual(m.state().prompt, "Solve hCaptcha and click Submit");

  const resumed = m.resumeAssisted("continue");
  assert.strictEqual(resumed.ok, true);
  assert.strictEqual(m.state().phase, "resuming");
  assert.strictEqual(m.state().prompt, "");

  const cancelled = m.resumeAssisted("cancel");
  assert.strictEqual(cancelled.ok, true);
  assert.strictEqual(cancelled.closed, true);
  assert.strictEqual(m.state().open, false);
});

test("assisted session refuses when agent is already running or another session is open", async () => {
  const busy = manager({ supervisorIdle: async () => false });
  assert.deepStrictEqual(await busy.openAssisted("https://jobs.lever.co/kpler/1", "scr-1"), {
    ok: false,
    reason: "agent_running",
  });

  const m = manager();
  await m.open("https://example.com/login");
  assert.deepStrictEqual(await m.openAssisted("https://jobs.lever.co/kpler/1", "scr-1"), {
    ok: false,
    reason: "session_open",
    url: "https://example.com/login",
  });
});

test("assisted HTTP routes enforce auth and drive open/pause/resume", async () => {
  const m = manager();
  const srv = createServer(m);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const req = (method, urlPath, body, token = process.env.AGENT_API_TOKEN) =>
    new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : "";
      const r = http.request(
        {
          host: "127.0.0.1",
          port,
          path: urlPath,
          method,
          headers: { "X-Agent-Token": token, "Content-Type": "application/json" },
        },
        (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
        },
      );
      r.on("error", reject);
      if (data) r.write(data);
      r.end();
    });

  try {
    const denied = await req("POST", "/session/assisted", { url: "https://a.test", screeningId: "s1" }, "wrong");
    assert.strictEqual(denied.status, 403);

    const openRes = await req("POST", "/session/assisted", { url: "https://a.test/apply", screeningId: "s1" });
    assert.strictEqual(openRes.status, 200);
    assert.strictEqual(openRes.body.mode, "assisted");

    const pauseRes = await req("POST", "/session/assisted/pause", { reason: "captcha_required", prompt: "Click hCaptcha" });
    assert.strictEqual(pauseRes.status, 200);
    assert.strictEqual(pauseRes.body.phase, "waiting_for_operator");

    const resumeRes = await req("POST", "/session/assisted/resume", { action: "continue" });
    assert.strictEqual(resumeRes.status, 200);
    assert.strictEqual(resumeRes.body.phase, "resuming");

    const closeRes = await req("POST", "/session/close");
    assert.strictEqual(closeRes.status, 200);
    assert.strictEqual(closeRes.body.closed, true);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
