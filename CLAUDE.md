<!-- generated:start file:adapter:claude -->
# Aether Agent Workspace - Agent Entrypoint

Generated thin adapter. Canonical documentation lives in `docs/` - follow the links; never duplicate content here.

- Operating contract: [docs/conventions/agent-operating-contract.md](docs/conventions/agent-operating-contract.md)
- System map: [docs/architecture/system-map.md](docs/architecture/system-map.md)
- Architecture overview: [docs/architecture/overview.md](docs/architecture/overview.md)
- Maturity & capabilities: [docs/system-level.yml](docs/system-level.yml)
<!-- generated:end file:adapter:claude -->

## Repository scope

This is a single repository covering the whole system (document generation,
guardrail, application tracker, browser service, and unattended agent).
Any live path, command, or instruction pointing outside this repo is stale.

Three services start on a bare `docker compose up` — `app`, `browser` and
`agent`; only `ollama` still sits behind a compose profile. They do not share
an image: each builds its own from a different base (root `Dockerfile` →
python:3.12-slim with a node:22.23.4-slim web build stage; `agent/Dockerfile` →
node:22.23.4-bookworm-slim; `browser/Dockerfile` →
mcr.microsoft.com/playwright:v1.66.1-noble). What they share is the compose
build context (`context: .`).

- **`app`** — the wizard, the API, the guardrail, the ledger. Started by
  `docker compose up`.
- **`browser`** — a containerised headful Chromium running under Xvfb and
  served by `@playwright/mcp`, reached by the agent over in-network HTTP MCP,
  with a persistent browser-profile volume; see
  [`browser/README.md`](browser/README.md).
- **`agent`** — the unattended application agent, started along with `app` on
  a bare `docker compose up`. Schedule is configured on the Agents page
  (default 09:00/15:00 weekdays; RUN_AT/RUN_DAYS are fallback only). Drives
  the headful Chromium in the sibling `browser` service over HTTP MCP. There
  is no in-container browser and no headless fallback; see
  [`agent/README.md`](agent/README.md).
