// Fetch one field of the agent config from the app service. The agent image
// has no curl (see daily-apply.sh's note); node is the only HTTP client.
// Usage: node agent-config.js mode|enabled|run_at|run_days|run_timezone|job_config|llm_credentials|llm_routes
// Errors exit 1 — callers fall back to env defaults. The one exception: a
// non-200 response whose JSON body has a string `detail` also writes that
// detail to stderr as a single line (see failWithDetail).
import nodeHttp from "node:http";
import nodeHttps from "node:https";

// Emit text to stdout and exit with the given code, ensuring the write drains
// before exiting (prevents truncation on pipes with buffers <64KB).
function emit(text, code = 0) {
  process.stdout.write(text, () => process.exit(code));
}

// Non-200 path: read the body, write the server's JSON `detail` to stderr as ONE
// line (newlines folded to spaces, capped at 300 chars), then exit 1. `secret`,
// the agent token when the request carried one, is redacted from the detail. A
// body that is not JSON, or has no string detail, writes nothing.
function failWithDetail(res, secret) {
  let body = "";
  res.on("data", (c) => (body += c));
  res.on("end", () => {
    let line = "";
    try {
      const detail = JSON.parse(body).detail;
      if (typeof detail === "string") line = detail;
    } catch { /* not JSON: nothing to report */ }
    line = line.replace(/[\r\n]+/g, " ");
    if (secret) line = line.split(secret).join("[redacted]");
    line = line.slice(0, 300);
    if (line) process.stderr.write(line + "\n", () => process.exit(1));
    else process.exit(1);
  });
}

const field = process.argv[2];
const DAY_NUM = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };

// Stand-in/test hook: FAKE_AGENT_CONFIG, when set, is served as the config
// payload without any HTTP call (used by out-of-container harnesses).
// Set once the fake path has handed its output to emit(): the process is then
// waiting on stdout to drain, and the HTTP path below must not run (a
// top-level `return` is not allowed in an ES module, hence the flag).
let servedByFake = false;
if (process.env.FAKE_AGENT_CONFIG && field !== "llm_credentials" && field !== "llm_routes") {
  const cfg = JSON.parse(process.env.FAKE_AGENT_CONFIG);
  if (field === "job_config") {
    servedByFake = true;
    emit(
      JSON.stringify({
        profiles: cfg.profiles || [],
        locationRules: cfg.locationRules || [],
        acceptedRoleTypes: cfg.acceptedRoleTypes || [],
        rejectedRoleTypes: cfg.rejectedRoleTypes || [],
        targetCompanies: cfg.targetCompanies || [],
        cooldownDays: cfg.cooldownDays,
        cooldownDaysSameRole: cfg.cooldownDaysSameRole,
        cooldownDaysSameCompany: cfg.cooldownDaysSameCompany,
        maxApplicationsPerRun: cfg.maxApplicationsPerRun,
        maxPostingAgeDays: cfg.maxPostingAgeDays,
        dorkRecency: cfg.dorkRecency,
        companyBoards: cfg.companyBoards || [],
        searchQueries: cfg.searchQueries || [],
        feedPostings: cfg.feedPostings || [],
        feedError: cfg.feedError || "",
        // Count of feed postings dropped because already screened in an earlier run.
        feedAlreadyScreened: cfg.feedAlreadyScreened || 0,
        // One entry per direct-mode board, searched on-site rather than via
        // a dork. Defaults to [] so an older fixture/API build omitting the
        // key still produces a valid, empty-but-present payload.
        directBoards: cfg.directBoards || [],
      })
    );
  } else if (field === "mode") {
    if (typeof cfg.mode !== "string") process.exit(1);
    servedByFake = true;
    emit(cfg.mode);
  }
  // Any other field falls through to the HTTP path, as before.
}
if (!servedByFake) {
const base = process.env.TRUTHCV_MCP_URL;
if (!base || !["enabled", "mode", "run_at", "run_days", "run_timezone", "llm_credentials", "llm_routes", "job_config"].includes(field)) process.exit(1);

if (field === "llm_routes") {
  // Token-gated like llm_credentials; prints the JSON body verbatim (it
  // carries credentials, so nothing is logged or echoed elsewhere).
  const token = process.env.AGENT_API_TOKEN;
  if (!token) process.exit(2);
  let ru;
  try { ru = new URL(base.replace(/\/mcp\/?$/, "") + "/api/agent/llm-routes"); }
  catch { process.exit(1); }
  const rhttp = ru.protocol === "https:" ? nodeHttps : nodeHttp;
  const rreq = rhttp.get(ru, { timeout: 5000, headers: { "X-Agent-Token": token } }, (res) => {
    if (res.statusCode !== 200) { failWithDetail(res, token); return; }
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => {
      try { JSON.parse(body); emit(body); } catch { process.exit(1); }
    });
  });
  rreq.on("error", () => process.exit(1));
  rreq.on("timeout", () => { rreq.destroy(); process.exit(1); });
} else

if (field === "llm_credentials") {
  // Distinct exit code (2) when the shared secret itself is missing, so
  // daily-apply.sh can tell "not configured" apart from "fetch failed" if it
  // ever needs to. The token is read from the env and forwarded in a header;
  // it is never written anywhere else (not logged, not echoed).
  const token = process.env.AGENT_API_TOKEN;
  if (!token) process.exit(2);
  let cu;
  try { cu = new URL(base.replace(/\/mcp\/?$/, "") + "/api/agent/llm-credentials"); }
  catch { process.exit(1); }
  const chttp = cu.protocol === "https:" ? nodeHttps : nodeHttp;
  const creq = chttp.get(cu, { timeout: 5000, headers: { "X-Agent-Token": token } }, (res) => {
    if (res.statusCode !== 200) { failWithDetail(res, token); return; }
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => {
      try {
        const creds = JSON.parse(body);
        // Line 4 is the Anthropic-compatible base URL, empty for Anthropic
        // itself. Appended last so an older daily-apply.sh reading only
        // three lines is unaffected. Lines 5 (provider) and 6 (wire) are the
        // newest additions, appended after baseUrl for the same reason: a
        // reader that only wants the earlier lines keeps working, and an
        // older API server that omits provider/wire degrades to empty lines
        // (via `|| ""`) rather than crashing. There is no context-window
        // line: the harness discovers the model's context window itself
        // from the provider at startup, so output stays exactly 6 lines.
        emit(`${creds.authType}\n${creds.token}\n${creds.model || ""}\n${creds.baseUrl || ""}\n${creds.provider || ""}\n${creds.wire || ""}\n`);
      } catch { process.exit(1); }
    });
  });
  creq.on("error", () => process.exit(1));
  creq.on("timeout", () => { creq.destroy(); process.exit(1); });
} else {
let u;
// include_feed is requested ONLY for job_config, the one field that renders
// feed postings. The other fields (mode, enabled, run_at, run_days) are polled
// by the scheduler and must not make the app call a third-party API each time.
const wantsFeed = field === "job_config" ? "?include_feed=true" : "";
try { u = new URL(base.replace(/\/mcp\/?$/, "") + "/api/agent/config" + wantsFeed); } catch { process.exit(1); }
const http = u.protocol === "https:" ? nodeHttps : nodeHttp;
// job_config is the one field the app may spend time on: it pulls postings
// from two API-backed job feeds fanned out under ONE shared wall-clock
// ceiling (truthcv/services/agent_config.py's FEED_FETCH_BUDGET_SECONDS = 25s bounds the PAIR
// combined, not each), leaving only 5s of headroom under this 30s socket
// timeout. 5s here would time out on a slow-but-working feed and the run
// would abort on "config fetch failed" — the exact outcome the feed's own
// never-raise handling exists to prevent. The scheduler's polls keep the
// short timeout; they do no such work.
const timeout = field === "job_config" ? 30000 : 5000;
const req = http.get(u, { timeout }, (res) => {
  if (res.statusCode !== 200) { failWithDetail(res); return; }
  let body = "";
  res.on("data", (c) => (body += c));
  res.on("end", () => {
    try {
      const cfg = JSON.parse(body);
      if (field === "mode") {
        if (typeof cfg.mode !== "string") { process.exit(1); return; }
        emit(cfg.mode);
      }
      else if (field === "enabled") {
        if (typeof cfg.enabled !== "boolean") { process.exit(1); return; }
        emit(String(cfg.enabled));
      }
      else if (field === "run_at") emit(cfg.runAt.join(","));
      else if (field === "run_days") emit(cfg.runDays.map((d) => DAY_NUM[d]).filter(Boolean).join(","));
      // The IANA zone the run_at slots are wall-clock times in. Written empty
      // when an older app service omits the field, so callers fall back to
      // their own default (UTC) rather than scheduling against "undefined".
      else if (field === "run_timezone") emit(typeof cfg.runTimezone === "string" ? cfg.runTimezone : "");
      else if (field === "job_config") {
        const payload = {
          profiles: cfg.profiles || [],
          locationRules: cfg.locationRules || [],
          acceptedRoleTypes: cfg.acceptedRoleTypes || [],
          rejectedRoleTypes: cfg.rejectedRoleTypes || [],
          targetCompanies: cfg.targetCompanies || [],
          cooldownDays: cfg.cooldownDays,
          // Per-window cooldown overrides; undefined stays absent so the
          // shell side's `// "not configured"` fallbacks keep working.
          cooldownDaysSameRole: cfg.cooldownDaysSameRole,
          cooldownDaysSameCompany: cfg.cooldownDaysSameCompany,
          maxApplicationsPerRun: cfg.maxApplicationsPerRun,
          maxPostingAgeDays: cfg.maxPostingAgeDays,
          dorkRecency: cfg.dorkRecency,
          companyBoards: cfg.companyBoards || [],
          searchQueries: cfg.searchQueries || [],
          // Postings pulled from API-backed boards (Remote Rocketship). Only
          // present because job_config asks for them with include_feed — the
          // web UI's own fetches of this endpoint must not trigger an
          // outbound call, so the parameter is opt-in per caller.
          feedPostings: cfg.feedPostings || [],
          feedError: cfg.feedError || "",
          // Count of feed postings the server dropped because they were
          // already screened in an earlier run; 0 from an older API build.
          feedAlreadyScreened: cfg.feedAlreadyScreened || 0,
          // One entry per direct-mode board, searched on-site rather than
          // via a dork. Defaults to [] so an older API build that omits the
          // key still produces a valid, empty-but-present payload.
          directBoards: cfg.directBoards || [],
        };
        emit(JSON.stringify(payload));
      }
    } catch { process.exit(1); }
  });
});
req.on("error", () => process.exit(1));
req.on("timeout", () => { req.destroy(); process.exit(1); });
}
}
