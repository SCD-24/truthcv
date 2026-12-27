// Fetch one field of the agent config from the app service.
// Usage: node agent-config.js mode|enabled|run_at|run_days|run_timezone|job_config|llm_credentials|llm_routes
import nodeHttp from "node:http";
import nodeHttps from "node:https";

function emit(text, code = 0) {
  process.stdout.write(text, () => process.exit(code));
}

function failWithDetail(res, secret) {
  let body = "";
  res.on("data", (c) => (body += c));
  res.on("end", () => {
    let line = "";
    try {
      const detail = JSON.parse(body).detail;
      if (typeof detail === "string") line = detail;
    } catch { /* not JSON */ }
    line = line.replace(/[\r\n]+/g, " ");
    if (secret) line = line.split(secret).join("[redacted]");
    line = line.slice(0, 300);
    if (line) process.stderr.write(line + "\n", () => process.exit(1));
    else process.exit(1);
  });
}

function buildJobConfig(cfg) {
  return {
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
    feedAlreadyScreened: cfg.feedAlreadyScreened || 0,
    directBoards: cfg.directBoards || [],
  };
}

function fetchJson(base, pathSuffix, { timeout = 5000, token } = {}, onData) {
  let url;
  try { url = new URL(base.replace(/\/mcp\/?$/, "") + pathSuffix); }
  catch { process.exit(1); }
  const mod = url.protocol === "https:" ? nodeHttps : nodeHttp;
  const opts = token ? { timeout, headers: { "X-Agent-Token": token } } : { timeout };
  const req = mod.get(url, opts, (res) => {
    if (res.statusCode !== 200) { failWithDetail(res, token); return; }
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => {
      try { onData(JSON.parse(body), body); } catch { process.exit(1); }
    });
  });
  req.on("error", () => process.exit(1));
  req.on("timeout", () => { req.destroy(); process.exit(1); });
}

const field = process.argv[2];
const DAY_NUM = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };
const VALID_FIELDS = [
  "enabled", "mode", "run_at", "run_days", "run_timezone",
  "llm_credentials", "llm_routes", "job_config",
];

let servedByFake = false;
if (process.env.FAKE_AGENT_CONFIG && field !== "llm_credentials" && field !== "llm_routes") {
  const cfg = JSON.parse(process.env.FAKE_AGENT_CONFIG);
  if (field === "job_config") {
    servedByFake = true;
    emit(JSON.stringify(buildJobConfig(cfg)));
  } else if (field === "mode") {
    if (typeof cfg.mode !== "string") process.exit(1);
    servedByFake = true;
    emit(cfg.mode);
  }
}

if (!servedByFake) {
  const base = process.env.TRUTHCV_MCP_URL;
  if (!base || !VALID_FIELDS.includes(field)) process.exit(1);

  if (field === "llm_routes" || field === "llm_credentials") {
    const token = process.env.AGENT_API_TOKEN;
    if (!token) process.exit(2);
    const path = field === "llm_routes" ? "/api/agent/llm-routes" : "/api/agent/llm-credentials";
    fetchJson(base, path, { timeout: 5000, token }, (parsed, raw) => {
      if (field === "llm_routes") emit(raw);
      else emit(`${parsed.authType}\n${parsed.token}\n${parsed.model || ""}\n${parsed.baseUrl || ""}\n${parsed.provider || ""}\n${parsed.wire || ""}\n`);
    });
  } else {
    const wantsFeed = field === "job_config" ? "?include_feed=true" : "";
    const timeout = field === "job_config" ? 30000 : 5000;
    fetchJson(base, "/api/agent/config" + wantsFeed, { timeout }, (cfg) => {
      if (field === "mode") {
        if (typeof cfg.mode !== "string") { process.exit(1); return; }
        emit(cfg.mode);
      } else if (field === "enabled") {
        if (typeof cfg.enabled !== "boolean") { process.exit(1); return; }
        emit(String(cfg.enabled));
      } else if (field === "run_at") {
        emit(cfg.runAt.join(","));
      } else if (field === "run_days") {
        emit(cfg.runDays.map((d) => DAY_NUM[d]).filter(Boolean).join(","));
      } else if (field === "run_timezone") {
        emit(typeof cfg.runTimezone === "string" ? cfg.runTimezone : "");
      } else if (field === "job_config") {
        emit(JSON.stringify(buildJobConfig(cfg)));
      }
    });
  }
}
