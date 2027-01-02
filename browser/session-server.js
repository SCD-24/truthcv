#!/usr/bin/env node
// Attended browser session control server.
//
// Owns ONE attended Chromium session on the persistent profile, so the
// operator can sign in to a site by hand at a time of their choosing. Mirrors
// agent/supervisor.js: same token header, same jsonReply idiom, plain node
// http with no framework.
//
// The agent's own browser is driven by @playwright/mcp in this same container
// and launches Chromium lazily per run. Only one process may hold
// /browser-profile at a time, so this server refuses to open a session while a
// run is in progress, and daily-apply.sh evicts an open session before a run
// starts. Both halves are required: either alone leaves a race.
//
// The agent's harvest_postings built-in (agent/harness/builtins/harvestPostings.ts)
// opens SEVERAL browser tabs concurrently during a run, but they are all tabs
// of that ONE @playwright/mcp Chromium process, not additional processes — the
// checks below (supervisorIdle via agent:9099/status, profileInUse via `ps`)
// operate at the PROCESS/run level and already know nothing about how many
// tabs that process has open. So an attended session request is refused (or,
// on the other side, evicted by daily-apply.sh) for the run as a whole,
// exactly as before harvest_postings existed — it reclaims the browser from
// every concurrent harvest tab at once, never from just one, because closing
// the process closes all of them together.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const crypto = require("crypto");

const PORT = parseInt(process.env.SESSION_SERVER_PORT || "8932", 10);
const TOKEN = (process.env.AGENT_API_TOKEN || "").trim();
const PROFILE_DIR = process.env.BROWSER_PROFILE_DIR || "/browser-profile";
const AGENT_CONTROL_PORT = process.env.AGENT_CONTROL_PORT || "9099";
const GRACE_MS = parseInt(process.env.SESSION_GRACE_MS || "180000", 10);
// How long a closed session gets to exit on SIGTERM before SIGKILL. Same
// escalation shape as agent/supervisor.js's cancel-run timer (CANCEL_GRACE_MS).
const CLOSE_GRACE_MS = parseInt(process.env.SESSION_CLOSE_GRACE_MS || "10000", 10);
const TICK_MS = 5000;

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}

// Resolves the Chromium binary Playwright's build ships under this image,
// rather than assuming a `chromium` executable on PATH — there isn't one
// (mcr.microsoft.com/playwright ships its browsers under /ms-playwright, not
// PATH). The directory name carries a build number that moves every time
// @playwright/mcp bumps its bundled playwright-core — see the Dockerfile's
// own comment on that same drift — so this globs for it instead of hard-
// coding a version. `chromium-*` also matches nothing under
// `chromium_headless_shell-*` (underscore, not hyphen), so that build is
// naturally excluded. SESSION_CHROME_BIN remains an override.
function resolveChromeBin() {
  if (process.env.SESSION_CHROME_BIN) return process.env.SESSION_CHROME_BIN;
  const root = "/ms-playwright";
  try {
    const build = fs
      .readdirSync(root)
      .filter((name) => name.startsWith("chromium-"))
      // Numeric, not lexicographic: build numbers grow by roughly ~90/year,
      // so a 5-digit build sharing this directory with a 4-digit one is a
      // when-not-if ("chromium-9999" would sort after "chromium-10001" as
      // strings, picking the OLDER build).
      .sort((a, b) => {
        const na = parseInt(a.slice("chromium-".length), 10);
        const nb = parseInt(b.slice("chromium-".length), 10);
        return na - nb;
      })
      .pop();
    if (build) return path.join(root, build, "chrome-linux64", "chrome");
  } catch (err) {
    log(`could not list ${root}: ${err.message}`);
  }
  log(`WARNING: no chromium build found under ${root} — attended sessions will fail to launch`);
  return "chromium"; // last resort; keeps the old (broken) default as a floor
}

const CHROME_BIN = resolveChromeBin();

// ---------------------------------------------------------------------------
// Auth — identical rule to agent/supervisor.js: no token configured means no
// request is ever accepted.
// ---------------------------------------------------------------------------
function tokenOk(given) {
  if (!TOKEN) return false;
  const a = Buffer.from(given || "", "utf8");
  const b = Buffer.from(TOKEN, "utf8");
  const len = Math.max(a.length, b.length);
  const pa = Buffer.concat([a, Buffer.alloc(Math.max(0, len - a.length))]);
  const pb = Buffer.concat([b, Buffer.alloc(Math.max(0, len - b.length))]);
  return crypto.timingSafeEqual(pa, pb) && a.length === b.length;
}

// ---------------------------------------------------------------------------
// Session manager — pure decision logic, with every side effect injected so it
// can be tested without launching a browser or reaching the agent.
// ---------------------------------------------------------------------------
function createSessionManager(deps) {
  const { supervisorIdle, profileInUse, launch, now, graceMs, closeGraceMs = CLOSE_GRACE_MS } = deps;
  // session shape: { url, proc, startedAt, evictDeadline, reserved?, closing?, closeDeadline? }
  //
  // `reserved: true` marks the brief window between reserving the slot and
  // the launch being confirmed (see open()) — close()/evict() test this flag
  // explicitly, not `proc`'s truthiness, so a launch that resolves with a
  // falsy `proc` can never be mistaken for "still reserved" (launchAndConfirm
  // refuses that case outright instead). `closing`/`closeDeadline` are set
  // once close() has signalled the browser and is waiting for it to actually
  // exit. state()'s fixed response shape ({open,url,startedAt,evictDeadline})
  // reports BOTH windows as open:true — a reservation and a browser mid-close
  // both still hold (or are about to hold) the profile, so reporting
  // open:false during either window would let a second open, or an eviction,
  // race in against a slot that is not actually free yet.
  let session = null;

  function state() {
    const base = {
      open: session !== null,
      url: session ? session.url : null,
      startedAt: session ? session.startedAt : null,
      evictDeadline: session ? session.evictDeadline : null,
    };
    if (session && session.mode === "assisted") {
      return {
        ...base,
        mode: "assisted",
        screeningId: session.screeningId,
        phase: session.phase,
        reason: session.reason || "",
        prompt: session.prompt || "",
      };
    }
    return base;
  }

  function validUrl(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  }

  // Launches the browser and waits one tick for it to fail to start.
  // spawn() (and any injected `launch`) returns synchronously even when the
  // executable does not exist — the 'error' event (ENOENT, EACCES, ...)
  // arrives asynchronously. Waiting a tick turns a missing binary into a
  // refusal instead of a session that silently never opened (and, absent any
  // listener at all, an unhandled 'error' that would throw and kill the
  // whole server — see attachExitHandler for the listener kept for the rest
  // of the process's life).
  function launchAndConfirm(url) {
    return new Promise((resolve) => {
      let proc;
      try {
        proc = launch(url);
      } catch (err) {
        log(`launch threw: ${err.message}`);
        resolve({ ok: false, reason: "launch_failed" });
        return;
      }
      if (!proc) {
        // A launch that produced no process is a failed launch, not a
        // successful one — resolving ok:true here would hand open() a
        // falsy session.proc, which is indistinguishable from an
        // unpromoted reservation to close()/evict() and would leave the
        // session permanently unclosable.
        log("launch produced no process");
        resolve({ ok: false, reason: "launch_failed" });
        return;
      }
      if (typeof proc.on !== "function") {
        // No event surface to wait on — nothing to confirm.
        resolve({ ok: true, proc });
        return;
      }
      let settled = false;
      proc.once("error", (err) => {
        if (settled) return;
        settled = true;
        log(`launch failed: ${err.message}`);
        resolve({ ok: false, reason: "launch_failed" });
      });
      setImmediate(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: true, proc });
      });
    });
  }

  // Attached once a launch is confirmed. Keeps the session in step with the
  // real process for the rest of its life: a spontaneous crash (exit) clears
  // it, and a later spawn-level error (rare, but possible after a clean
  // start) is logged instead of being left to throw as an unhandled 'error'.
  // Both listeners check identity — `session.proc === proc` — because a
  // process signalled by an earlier close()/eviction can still have this
  // listener attached when its 'exit' arrives after a NEW session has
  // already opened; without the check that stale event would null out the
  // new session (see the "stale exit" test).
  function attachExitHandler(proc) {
    if (!proc || typeof proc.on !== "function") return;
    proc.on("exit", () => {
      if (session && session.proc === proc) onBrowserExit();
    });
    proc.on("error", (err) => {
      log(`browser process error: ${err.message}`);
      if (session && session.proc === proc) onBrowserExit();
    });
  }

  async function open(url) {
    if (!validUrl(url)) return { ok: false, reason: "bad_url" };
    if (session) return { ok: false, reason: "session_open", url: session.url };

    // Reserve the slot synchronously, before the first await. Without this,
    // two POSTs racing on the same tick both see session === null through
    // every check below and both launch a Chromium — the second assignment
    // would overwrite `session`, orphaning the first process: untracked,
    // unkillable by /session/close or /session/evict, holding the profile
    // forever.
    // `reserved: true` is the explicit marker close()/evict() test for —
    // not `!session.proc`. A launch can in principle resolve with a falsy
    // `proc` (guarded against below in launchAndConfirm, which now refuses
    // that as launch_failed), and relying on proc's truthiness to mean
    // "still reserved" would make a future regression there silently
    // reintroduce a permanently unclosable session. `reserved` is deleted
    // the moment the reservation is promoted, below.
    const reservation = { url, proc: null, startedAt: null, evictDeadline: null, reserved: true };
    session = reservation;

    let idle;
    try {
      idle = await supervisorIdle();
    } catch {
      session = null;
      return { ok: false, reason: "agent_unreachable" };
    }
    if (!idle) {
      session = null;
      return { ok: false, reason: "agent_running" };
    }

    let busy;
    try {
      busy = await profileInUse();
    } catch (err) {
      session = null;
      log(`profile probe failed: ${err.message}`);
      return { ok: false, reason: "probe_failed" };
    }
    if (busy) {
      session = null;
      return { ok: false, reason: "profile_busy" };
    }

    const result = await launchAndConfirm(url);
    if (!result.ok) {
      session = null;
      return result;
    }
    session.proc = result.proc;
    session.startedAt = now().toISOString();
    delete session.reserved; // promoted: no longer a reservation
    if (session.pendingEvict) {
      // A run asked for the browser back while this was still a reservation.
      // evict() could not stamp a deadline then (see its comment), so it left
      // this flag instead; apply it the moment the session becomes real.
      // Without this the eviction is simply lost: the run's wait loop polls a
      // session that will never be evicted and aborts the run at
      // SESSION_EVICT_TIMEOUT. Runs win — a dropped eviction is the session
      // winning by accident.
      delete session.pendingEvict;
      session.evictDeadline = new Date(now().getTime() + graceMs).toISOString();
      log(`session eviction (requested during launch) scheduled for ${session.evictDeadline}`);
    }
    attachExitHandler(result.proc);
    log(`session opened at ${url} (pid ${result.proc && result.proc.pid})`);
    return { ok: true };
  }

  async function openAssisted(url, screeningId) {
    if (!validUrl(url)) return { ok: false, reason: "bad_url" };
    if (!screeningId || typeof screeningId !== "string") return { ok: false, reason: "bad_request" };
    if (session) return { ok: false, reason: "session_open", url: session.url };

    const reservation = {
      mode: "assisted",
      url,
      screeningId,
      phase: "filling",
      reason: "",
      prompt: "",
      proc: null,
      startedAt: null,
      evictDeadline: null,
      reserved: true,
    };
    session = reservation;

    let idle;
    try {
      idle = await supervisorIdle();
    } catch {
      session = null;
      return { ok: false, reason: "agent_unreachable" };
    }
    if (!idle) {
      session = null;
      return { ok: false, reason: "agent_running" };
    }

    session.startedAt = now().toISOString();
    delete session.reserved;
    log(`assisted session opened for screening ${screeningId} at ${url}`);
    return { ok: true };
  }

  function pauseAssisted(reason, prompt) {
    if (!session || session.mode !== "assisted" || session.reserved) {
      return { ok: false, reason: "no_assisted_session" };
    }
    session.phase = "waiting_for_operator";
    session.reason = typeof reason === "string" ? reason : "";
    session.prompt = typeof prompt === "string" ? prompt : "";
    log(`assisted session paused (${session.reason || "handoff"}): ${session.prompt}`);
    return { ok: true };
  }

  function resumeAssisted(action = "continue") {
    if (!session || session.mode !== "assisted" || session.reserved) {
      return { ok: false, reason: "no_assisted_session" };
    }
    if (action === "cancel") {
      log(`assisted session cancelled for screening ${session.screeningId}`);
      session = null;
      return { ok: true, action: "cancel", closed: true };
    }
    session.phase = "resuming";
    session.reason = "";
    session.prompt = "";
    log(`assisted session resumed by operator for screening ${session.screeningId}`);
    return { ok: true, action: "continue" };
  }

  function close() {
    if (!session) return { closed: false };
    if (session.reserved) {
      // Still in open()'s reservation window — nothing has launched yet to
      // signal. Clearing `session` here would let open() resume and attach
      // a just-launched Chromium to session === null: untracked, unkillable,
      // and (pre-fix) a TypeError that took the whole server down. Refuse;
      // the caller can close it once the launch actually completes.
      return { closed: false, reserving: true };
    }
    if (session.mode === "assisted") {
      log(`assisted session closed for screening ${session.screeningId}`);
      session = null;
      return { closed: true };
    }
    if (session.closing) {
      // Already signalled and waiting (or escalating) — a repeat close must
      // not fire a second SIGTERM/SIGKILL escalation racing the first.
      return { closed: false, closing: true };
    }

    const proc = session.proc;
    try {
      proc.kill("SIGTERM");
    } catch (err) {
      log(`kill failed: ${err.message}`);
    }

    if (typeof proc.on === "function") {
      // Wait for the 'exit' event (attachExitHandler's listener, attached at
      // launch time, clears the session when it fires) instead of trusting
      // SIGTERM was enough: a hung renderer or a beforeunload dialog can
      // survive it, and state() must not claim the profile is free while a
      // live Chromium still holds it — the agent's eviction path would read
      // {evicting:false} and start a run onto a profile that isn't free.
      session.closing = true;
      session.closeDeadline = new Date(now().getTime() + closeGraceMs).toISOString();
      log(`session close requested (pid ${proc.pid}); waiting for exit`);
      return { closed: false, closing: true };
    }

    log("session closed");
    session = null;
    return { closed: true };
  }

  function evict() {
    if (!session) return { evicting: false };
    if (session.reserved) {
      // Same reservation-window hazard as close(): stamping a deadline here
      // would let tick() call close() against a still-reserving session once
      // the grace period passed, reaching the same orphan by a longer route.
      // So record the request instead — open() applies it on promotion. The
      // deadline is stamped from the promotion, not from here, so the operator
      // still gets the full grace once their browser actually exists; the
      // reservation window is bounded by supervisorIdle()'s 5s timeout plus a
      // probe and a launch, which the run's own wait budget absorbs.
      session.pendingEvict = true;
      return { evicting: false, reserving: true, pending: true };
    }
    // Never extend an existing deadline: a run that asks twice must not push
    // the browser further out of its own reach.
    if (session.evictDeadline) {
      return { evicting: true, deadline: session.evictDeadline };
    }
    session.evictDeadline = new Date(now().getTime() + graceMs).toISOString();
    log(`session eviction scheduled for ${session.evictDeadline}`);
    return { evicting: true, deadline: session.evictDeadline };
  }

  function tick() {
    if (!session) return;
    if (session.closing) {
      if (session.closeDeadline && now().getTime() >= Date.parse(session.closeDeadline)) {
        log(`close escalation: still alive after grace — SIGKILL (pid ${session.proc && session.proc.pid})`);
        try {
          session.proc.kill("SIGKILL");
        } catch (err) {
          log(`SIGKILL failed: ${err.message}`);
        }
        // SIGKILL cannot be caught or blocked, so treat the profile as free
        // from here rather than waiting on an 'exit' event that (unlike a
        // plain SIGTERM) is now all but guaranteed — matching
        // agent/supervisor.js's cancel escalation, which does the same.
        session = null;
      }
      return;
    }
    if (!session.evictDeadline) return;
    if (now().getTime() >= Date.parse(session.evictDeadline)) {
      log("eviction deadline reached");
      close();
    }
  }

  function onBrowserExit() {
    if (!session) return;
    log("browser exited");
    session = null;
  }

  return { state, open, openAssisted, pauseAssisted, resumeAssisted, close, evict, tick, onBrowserExit };
}

// ---------------------------------------------------------------------------
// Real side effects
// ---------------------------------------------------------------------------
function supervisorIdle(statusUrl = `http://agent:${AGENT_CONTROL_PORT}/status`) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      statusUrl,
      { timeout: 5000, headers: { "X-Agent-Token": TOKEN } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`supervisor status returned HTTP ${res.statusCode}`));
            return;
          }
          try {
            const parsed = JSON.parse(body);
            if (!parsed || typeof parsed.running !== "boolean") {
              reject(new Error("supervisor status missing boolean 'running' field"));
              return;
            }
            resolve(!parsed.running);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
    req.on("error", reject);
  });
}

// Parses `ps -eo stat=,comm=` output and reports whether any LIVE chromium
// process is present. Zombies must not count: chromium exits when a run ends
// but is never reaped — browser/entrypoint.sh is PID 1 and is a bash script,
// so orphaned children accumulate as defunct entries for the life of the
// container. Counting them (as a plain `pgrep -c chrome` does) would refuse
// every attended session after the first run of the day. Exported so the
// parsing logic is testable without spawning a real `ps`.
function hasLiveChrome(psOutput) {
  return psOutput.split("\n").some((line) => {
    const [stat, comm] = line.trim().split(/\s+/);
    return stat && comm && !stat.startsWith("Z") && comm.includes("chrome");
  });
}

async function profileInUse() {
  // Any LIVE chromium process in this container means the profile may be
  // held. Cheaper and safer than interpreting SingletonLock a second time —
  // browser/entrypoint.sh already adjudicates that on startup.
  //
  // Errors here are NOT read as "no chromium found": unlike the old pgrep
  // probe, `ps -eo` exits 0 whether or not anything matches, so a failure
  // means the probe itself is broken (procps missing from a rebuilt image,
  // exec failure, /proc not mounted) — not that the profile is free.
  // Propagate it so open() fails closed, the same direction as an
  // unreachable supervisor two checks earlier.
  const out = execFileSync("ps", ["-eo", "stat=,comm="], { encoding: "utf8" });
  return hasLiveChrome(out);
}

// Forwards a spawned Chromium's stdout/stderr line-by-line through log() with
// a `chrome: ` prefix, plus its exit and spawn-error events — today these are
// the only signal an operator has that a stalled attended sign-in is really a
// dead renderer (see launchBrowser's --disable-dev-shm-usage comment) rather
// than a page waiting on input. Kept separate from launchBrowser to stay
// under the repo's 25-line function limit.
function pipeChromeLogs(proc) {
  const forward = (stream) => {
    let buf = "";
    stream.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) if (line) log(`chrome: ${line}`);
    });
  };
  forward(proc.stdout);
  forward(proc.stderr);
  proc.on("exit", (code, signal) => log(`chrome exited: code=${code} signal=${signal}`));
  proc.on("error", (err) => log(`chrome failed to spawn: ${err.message}`));
}

// Wraps a detached ChildProcess's kill() so signals reach the entire Chromium
// process group (-pid), preventing orphaned renderer/GPU helpers from holding
// /browser-profile after SIGTERM/SIGKILL. Falls back to the leader alone on
// non-ESRCH errors (e.g. missing pid or EPERM).
function attachProcessGroupKill(proc, killFn = process.kill) {
  const origKill = proc.kill.bind(proc);
  proc.kill = (signal = "SIGTERM") => {
    if (proc.pid && proc.pid > 0) {
      try {
        killFn(-proc.pid, signal);
        return true;
      } catch (err) {
        if (err && err.code === "ESRCH") return false;
      }
    }
    return origKill(signal);
  };
  return proc;
}

function launchBrowser(url) {
  const proc = spawn(
    CHROME_BIN,
    [
      `--user-data-dir=${PROFILE_DIR}`,
      "--no-first-run",
      "--no-default-browser-check",
      // The container runs as root (no `user:` in compose) and Chrome
      // refuses to start as root without this — @playwright/mcp's own
      // launches in this same image already carry the equivalent flag.
      "--no-sandbox",
      "--start-maximized",
      // Docker's 64MB default /dev/shm is exhausted by Chromium's renderer
      // on a heavy sign-in page; the renderer then dies leaving the last
      // painted frame on screen, so clicks appear to do nothing.
      // @playwright/mcp's own launches in this same image escape this only
      // because Playwright injects this switch itself — the attended path
      // must do so explicitly. Paired with `shm_size: "2gb"` on the
      // `browser` service in docker-compose.yml.
      "--disable-dev-shm-usage",
      // No gnome-keyring/kwallet exists in this image, and probing for one
      // can stall the step right after a credential submit.
      "--password-store=basic",
      // Matches XVFB_SIZE in browser/entrypoint.sh — --start-maximized alone
      // depends on openbox winning the race.
      "--window-size=1920,1080",
      url,
    ],
    {
      env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" },
      stdio: ["ignore", "pipe", "pipe"],
      // Place Chromium in its own process group so attachProcessGroupKill can
      // signal the browser and all of its helper children together.
      detached: true,
    }
  );
  attachProcessGroupKill(proc);
  pipeChromeLogs(proc);
  return proc;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
function jsonReply(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

const REFUSAL_STATUS = {
  bad_url: 400,
  bad_request: 400,
  no_assisted_session: 409,
  session_open: 409,
  agent_running: 409,
  agent_unreachable: 503,
  profile_busy: 409,
  probe_failed: 503,
  launch_failed: 500,
};

function createServer(manager) {
  return http.createServer(async (req, res) => {
    // Every route below runs inside this try: an async listener with no
    // catch is a single bug away from an unhandled rejection killing the
    // whole process (see the task-4 review's N1 finding — a rejection from
    // manager.open() once did exactly that), and nothing about the routes
    // added later is guaranteed to stay exception-free either.
    try {
      if (!tokenOk(req.headers["x-agent-token"] || "")) {
        return jsonReply(res, 403, { detail: "Forbidden" });
      }
      if (req.method === "GET" && req.url === "/session") {
        return jsonReply(res, 200, manager.state());
      }
      if (req.method === "POST" && req.url === "/session") {
        const body = await readJson(req);
        const result = await manager.open(body.url);
        if (!result.ok) {
          return jsonReply(res, REFUSAL_STATUS[result.reason] || 409, result);
        }
        return jsonReply(res, 200, { ...result, ...manager.state() });
      }
      if (req.method === "POST" && req.url === "/session/assisted") {
        const body = await readJson(req);
        const result = await manager.openAssisted(body.url, body.screeningId);
        if (!result.ok) {
          return jsonReply(res, REFUSAL_STATUS[result.reason] || 409, result);
        }
        return jsonReply(res, 200, { ...result, ...manager.state() });
      }
      if (req.method === "POST" && req.url === "/session/assisted/pause") {
        const body = await readJson(req);
        const result = manager.pauseAssisted(body.reason, body.prompt);
        if (!result.ok) {
          return jsonReply(res, REFUSAL_STATUS[result.reason] || 409, result);
        }
        return jsonReply(res, 200, { ...result, ...manager.state() });
      }
      if (req.method === "POST" && req.url === "/session/assisted/resume") {
        const body = await readJson(req);
        const result = manager.resumeAssisted(body.action);
        if (!result.ok) {
          return jsonReply(res, REFUSAL_STATUS[result.reason] || 409, result);
        }
        return jsonReply(res, 200, { ...result, ...manager.state() });
      }
      if (req.method === "POST" && req.url === "/session/close") {
        return jsonReply(res, 200, manager.close());
      }
      if (req.method === "POST" && req.url === "/session/evict") {
        return jsonReply(res, 200, manager.evict());
      }
      jsonReply(res, 404, { detail: "Not found" });
    } catch (err) {
      log(`unhandled error in request handler: ${err.message}`);
      try {
        jsonReply(res, 500, { detail: "Internal error" });
      } catch {
        // Response may already be partially sent; nothing more to do.
      }
    }
  });
}

function createShutdown(server, manager, { exit = process.exit, forceExitMs = 5000 } = {}) {
  let shuttingDown = false;
  return function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}; shutting down session server`);
    try {
      manager.close();
    } catch (err) {
      log(`shutdown close failed: ${err.message}`);
    }
    const timer = setTimeout(() => exit(0), forceExitMs);
    if (typeof timer.unref === "function") timer.unref();
    server.close(() => {
      clearTimeout(timer);
      exit(0);
    });
  };
}

module.exports = {
  createSessionManager,
  createServer,
  tokenOk,
  hasLiveChrome,
  supervisorIdle,
  attachProcessGroupKill,
  createShutdown,
};

if (require.main === module) {
  const manager = createSessionManager({
    supervisorIdle,
    profileInUse,
    launch: launchBrowser,
    now: () => new Date(),
    graceMs: GRACE_MS,
    closeGraceMs: CLOSE_GRACE_MS,
  });
  const tickTimer = setInterval(() => manager.tick(), TICK_MS);
  tickTimer.unref();
  const server = createServer(manager);
  const shutdown = createShutdown(server, manager);
  process.on("SIGTERM", () => {
    clearInterval(tickTimer);
    shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    clearInterval(tickTimer);
    shutdown("SIGINT");
  });
  server.listen(PORT, "0.0.0.0", () => log(`session server listening on port ${PORT}`));
  server.on("error", (err) => {
    log(`server error: ${err.message}`);
    process.exit(1);
  });
}
