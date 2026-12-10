<!-- generated:start cap:api-intro -->
# API Reference

Endpoints **declared on the architecture canvas** (`endpoints` widgets) - not extracted from source. Reconciliation against live routes is tooling-owned and will operate inside these same generated blocks.
<!-- generated:end cap:api-intro -->

<!-- generated:start comp:api -->
## API (`api`)

| Method | Path | Description |
|---|---|---|
| **GET** | `/api/jobs` | List every known background job with its current status |
| **GET** | `/api/jobs/{job_id}` | Fetch one job's status/result by id (404 for unknown id) |
| **POST** | `/api/jobs/{kind}` | Start a background job (202 Accepted); kinds: gmail-sync (guarded by Gmail tracking gate), feed-refresh |
| **GET** | `/api/jobs` | List all known background jobs |
| **GET** | `/api/jobs/{job_id}` | Poll one job's status/result |
| **POST** | `/api/jobs/{kind}` | Submit a background job of the given kind (202 Accepted) |
| **GET** | `/api/applications` | List all tracked job applications. |
| **POST** | `/api/applications` | Create a new application record. |
| **PUT** | `/api/applications/{id}` | Update an application record (fields and status flags). |
| **DELETE** | `/api/applications/{id}` | Delete an application and its owned document files. |
| **PUT** | `/api/applications/{id}/cv` | Save edited CV content for an application and re-render its pdf/docx (guardrail-checked). |
| **PUT** | `/api/applications/{id}/cover-letter` | Save edited cover-letter content for an application and re-render its pdf/docx. |
| **GET** | `/api/applications/page` | One page of applications, server-sorted and paginated. Query: limit (25), offset (0, negative clamped to 0), sort (date), direction (desc). Returns {applications, total, limit, offset, sort, direction}; 400 on an invalid sort/direction. |
| **GET** | `/api/runs` | One page of agent runs, newest first. `limit` (default 50; 0 or negative means no limit) and `offset` (default 0, clamped at 0, applied before the limit). Returns {runs, total, limit, offset}; `total` counts every run currently retained, which a capped page cannot report. An offset past the end is an empty page, not an error. Only the 200 most recent runs are retained (truthcv.domain.runs.store trims on write), so `total` is a count of what is kept, not of every run ever. Read in-process from truthcv.domain.runs.store on the data volume, not proxied to the supervisor. |
| **GET** | `/api/runs/{run_id}` | One agent run record by id, read in-process from truthcv.domain.runs.store.get; 404 when unknown. |
| **POST** | `/api/runs/{run_id}/stop` | Stop a running run: cancels via the agent supervisor if it owns the run (outcome "cancelling"), otherwise closes the orphaned record as failed/orphaned. Returns RunStopResult {outcome, run}; 404 if unknown, 409 if not running. |
| **POST** | `/api/extract` | LLM extracts structured truth.yaml from the uploaded PDF text. |
| **GET** | `/api/truth` | Return the current truth.yaml for the Review step. |
| **PUT** | `/api/truth` | Save user corrections to truth.yaml (Review step); after this it is trusted. |
| **POST** | `/api/tailor` | Extract posting keywords and produce an id-referenced tailored draft; returns any inferences needing confirmation. |
| **POST** | `/api/confirm-inferences` | Approve/reject inferred claims; approved ones are written back into truth.yaml as source:user-confirmed. |
| **POST** | `/api/render` | Guardrail-check the draft then render PDF/DOCX. On block, returns blockedClaims:[{claimId,experienceId,text,tokens[]}] (whole flagged bullets, not loose tokens; keeps unverifiable[] for back-compat). Accepts optional approvals:{approvedClaimIds[],deniedClaimIds[]} — approved claims count as allowed for THIS render only (no truth.yaml write), denied claims are dropped from the draft. |
| **POST** | `/api/cover-letter` | Generate a guardrail-truthful cover letter (tone, length). Returns {blocked, unverifiable, pdfUrl, docxUrl}; blocked if any factual claim fails truth validation. |
| **GET** | `/api/profile` | Saved-profile status ({hasProfile}) so the wizard can offer "use saved profile" and skip re-upload. |
| **GET** | `/api/download/{name}` | Download a rendered artifact (CV/cover-letter PDF or DOCX) by filename. |
| **GET** | `/api/profile/answers` | Return the canonical ATS screening answers stored in truthcv.domain.truth.answers. |
| **PUT** | `/api/profile/answers` | Partially update the canonical ATS screening answers in truthcv.domain.truth.answers; returns the merged answers. |
| **POST** | `/api/screenings/deletions` | Delete many screenings in one call; reports per-id outcomes. Operator-only — not an agent route and not an MCP tool. |
| **POST** | `/api/upload` | Upload a CV as PDF, DOCX, TXT or Markdown (multipart); backend extracts text per format and stores the file under its own extension. |
| **GET** | `/api/agent/llm-credentials` | Agent-token-authenticated credential handoff for the unattended agent. Returns provider, wire format, auth type, token, model and base URL for the configured agent route; serves all four connection cards. |
| **PATCH** | `/api/screenings/{screening_id}` | Set one screening's approval decision and/or posting URL. A cover letter is optional — approval no longer requires a drafted letter. |
| **POST** | `/api/auth/{provider}/start` | Begin subscription sign-in for a connection card; returns a paste-code or device-code flow descriptor. |
| **POST** | `/api/auth/{provider}/complete` | Card-generic completion of a paste-code subscription sign-in (supersedes /api/auth/claude/complete, kept as an alias). |
| **POST** | `/api/auth/{provider}/poll` | Perform one non-blocking poll of an in-progress device-code sign-in; returns pending or complete. |
| **GET** | `/api/applications?q=` | Optional q: case-insensitive substring filter over company, website, application URL, notes, posting, role; empty returns all. |
| **GET** | `/api/applications/page` | One page of applications (limit default 25, offset, sort key, direction) with total; sorted server-side. |
| **DELETE** | `/api/browser/session` | Closes the attended sign-in session; when a session existed and the close was accepted, clears the login_required apply-blocker on every pending/approved screening queued for that host so the next run retries them |
| **POST** | `/api/runs/{run_id}/stop` | Stop a run: forwards cancel to the supervisor when it owns the run, otherwise closes the record as failed/orphaned. 404 unknown run, 409 already finished. |
| **POST** | `/api/gmail/responses/sync` | Manually trigger a Gmail response sync (wired to the Web UI's Sync-now button); delegates to Gmail Response Sync |
| **MCP** | `finish_phase` | Non-terminal end of one per-channel agent session (feed\|direct\|dork). Refuses while that channel's coverage is short and the harness reports turns remaining (max 3 refusals). Appends the note to the run and never closes it. |
| **MCP** | `finish_run (turns_remaining)` | Optional turns_remaining argument supplied by the harness. While turns remain, a short or skipped coverage is refused repeatedly (max 3) instead of only once. |
| **GET** | `/api/agent/llm-routes` | Per-stage (apply/screening/extract) LLM credentials for the Application Agent; requires the X-Agent-Token header. |
| **GET** | `/api/gmail/suggestions` | Paginated pending Gmail response suggestions (limit default 20, max 100; offset) with total, newest first; gated like the sync route |
| **POST** | `/api/gmail/suggestions/dismiss` | Dismiss pending Gmail suggestions by id (1–200 ids); returns dismissed count and remaining pending total; gated like the sync route |
| **POST** | `/api/gmail/suggestions/{id}/accept` | Accept a pending Gmail suggestion: apply its suggested status to the matched application (404 unknown, 409 not pending or no suggested status) |
| **GET** | `/api/screenings/rejected` | One page of rejected screenings (agent- or operator-rejected, each with rejectedBy), newest first; limit (default 50, clamped 1..200), offset, category (default all); returns {items, total, limit, offset, categories}. |
| **POST** | `/api/screenings/rejected/clear` | Hide rejected screenings from the Rejected list (operator-only; no MCP tool). Body `{category?}` (default all; an unknown category clears nothing); returns `{cleared}`. Records are kept, so postings stay blocked and still appear in `GET /api/screenings`. |
| **GET** | `/api/gmail/status` | Gmail connection status; never 403s. Returns connected, email, reauthRequired, trackingEnabled and refreshExpiresAt (epoch seconds when the stored refresh token expires; null when unknown or Gmail is not connected). |
| **GET** | `/api/screenings/ledger` |  |
| **GET** | `/api/company-findings/companies` |  |
| **GET** | `/api/prompt-fragments` | List all prompt fragments (seeded + operator-defined) |
| **POST** | `/api/prompt-fragments` | Create a prompt fragment; id derived from title if omitted (403 when clashing with a seeded fragment) |
| **PUT** | `/api/prompt-fragments/{id}` | Update a prompt fragment by id (403 for seeded fragments) |
| **DELETE** | `/api/prompt-fragments/{id}` | Delete a prompt fragment (204; 403 seeded, 404 unknown) |
| **GET** | `/api/prompt-presets` | List prompt presets |
| **POST** | `/api/prompt-presets` | Create a prompt preset (422 with conflicts on incompatible fragments) |
| **PUT** | `/api/prompt-presets/{id}` | Update a prompt preset by id |
| **DELETE** | `/api/prompt-presets/{id}` | Delete a prompt preset (204; 403 default/seeded, 404 unknown) |
| **POST** | `/api/prompt-presets/validate` | Validate a fragment_ids selection; returns conflicts |
| **PUT** | `/api/prompt-presets/{id}/default` | Mark a preset as the default |
| **GET** | `/api/prompt-presets` | List operator-editable writing-style presets |
| **POST** | `/api/prompt-presets` | Create a preset (id, name, fragment_ids, is_default); 422 on fragment conflicts, 403 if seeded |
| **PUT** | `/api/prompt-presets/{id}` | Update a preset in place; 422 on fragment conflicts, 403 if seeded |
| **DELETE** | `/api/prompt-presets/{id}` | Delete a preset (204); 404 if unknown, seeded presets refused |
| **POST** | `/api/prompt-presets/validate` | Validate a fragment_ids set, returning conflicts without saving |
| **PUT** | `/api/prompt-presets/{id}/default` | Mark a preset as the default; 404 if unknown |
| **POST** | `/api/prompt-presets` | Create a new prompt preset (truthcv/adapters/http/prompt_routes.py) |
| **PUT** | `/api/prompt-presets/{id}` | Update an existing prompt preset (body: PromptPresetIn; id taken from the path); returns PromptPresetOut |
| **DELETE** | `/api/prompt-presets/{id}` | Delete a user prompt preset (204); seeded presets rejected with 400, unknown id 404 |
| **PUT** | `/api/prompt-presets/{id}/default` | Mark the given prompt preset as the default; returns the updated preset |
| **POST** | `/api/prompt-fragments` | Create an operator-authored prompt fragment (id derived from title via slugify when omitted); returns the saved PromptFragmentOut |
| **PUT** | `/api/prompt-fragments/{id}` | Update an existing prompt fragment (PromptFragmentIn body; returns PromptFragmentOut) |
| **GET** | `/api/settings` | Provider settings status (encryptionAvailable, activeProvider, model, *KeySet booleans, ollamaHost). Never returns raw secrets. |
| **POST** | `/api/settings` | Save provider selection + API key/model/host; encrypts to ./data/secrets.enc via ENCRYPTION_KEY. Empty apiKey leaves the stored key unchanged. |
| **POST** | `/api/settings/test` | Test connection: a tiny live provider call with saved/submitted credentials. Returns {ok, detail}. |
| **POST** | `/api/models` | List available models for a provider (live model-list lookup). |
| **GET** | `/api/settings/jev` | Read the Jev key status and screening toggle |
| **PUT** | `/api/settings/jev` | Update the Jev key and screening toggle |
| **POST** | `/api/settings/jev/test` | Test the configured Jev key |
| **POST** | `/mcp` | Streamable-HTTP JSON-RPC MCP tool surface (truthcv/adapters/mcp/mcp_app.py) used by the Application Agent container; in-network only. |
| **DELETE** | `/api/prompt-fragments/{id}` | Delete a user prompt fragment by id; 204 on success, 404 if unknown, 400 if seeded/undeletable |
| **GET** | `/api/screenings` | Every screening record, most recent first; optional ?approval= narrows to the queue. |
| **POST** | `/api/screenings` | Create a screening record from client-supplied fields. |
| **PATCH** | `/api/screenings/approvals` | Apply one approval decision to many screenings; reports per-id outcomes. |
| **PATCH** | `/api/screenings/{screening_id}` | Set one screening's approval decision and/or posting URL (approval requires a drafted letter). |
| **DELETE** | `/api/screenings/{screening_id}` | Delete a screening record. |
| **GET** | `/api/screenings/{screening_id}/letter` | The screening's current cover-letter draft. |
| **POST** | `/api/screenings/{screening_id}/letter` | Draft the letter for one screening, guardrailed; 422 when blocked. |
| **PUT** | `/api/screenings/{screening_id}/letter` | Save the operator's own letter text verbatim and unvalidated (source=operator). |
| **GET** | `/api/cooldown` | Whether a company (optionally narrowed by role) is currently in cooldown. |
<!-- generated:end comp:api -->

## Advisory style warnings (`atsWarnings`)

`POST /api/render` returns `atsWarnings` as `{code, message}` items. The `style-*` codes below flag AI-sounding prose in the CV text. They are advisory: they warn and never block a render.

`POST /api/cover-letter` returns the same `{code, message}` items as `styleWarnings`, checked against the letter text. A blocked response returns `styleWarnings: []`.

| Code | Meaning |
|---|---|
| `style-dash` | An em dash, en dash or ` -- ` appears in the text. En dashes inside date ranges are exempt. |
| `style-curly-quote` | A curly quote appears in the text. |
| `style-tell-word` | A word from the AI-writing tell list appears in the text. |
| `style-chatbot-residue` | Chatbot residue such as "let me know if" appears in the text. |
| `style-weak-tells` | Two or more filler phrasings, such as "pivotal role", appear in the text. |

## Provider connections API

| Method | Path | Description |
|---|---|---|
| **GET** | `/api/auth/status` | Status of every catalog connection card. Returns `{encryptionAvailable, connections:[{provider,label,modes,subscriptionConnected,reauthRequired,apiKeyConnected,authMode,expiresAt,connectedAt}]}`. `reauthRequired` is true when the subscription's refresh was refused with OAuth `invalid_grant`; while it is true, `subscriptionConnected` is false. Agent calls then fall back to the stored apiKey when one exists, and otherwise the agent endpoints return 503 until the subscription is reconnected. No token material is returned. |
| **POST** | `/api/auth/{provider}/start` | Start the paste-code OAuth flow for a provider — Stage 1 supports this for `claude` only (400 for any other provider). Returns `{flow:"paste-code", authUrl}`. |
| **POST** | `/api/auth/claude/complete` | Complete the Claude paste-code OAuth flow (authorization code → token); stores encrypted via ENCRYPTION_KEY. |
| **POST** | `/api/auth/{provider}/key` | Save an API key (or, for `ollama`, a base URL/bearer token) for a provider connection — probes it live before persisting. Distinct from the paste-code OAuth flow above: this is key/URL storage, not subscription sign-in. An empty body re-validates the currently stored credential without changing it. |
| **GET** | `/api/auth/{provider}/models` | List available models for an authenticated provider connection (live model-list lookup). |
| **POST** | `/api/auth/{provider}/test` | Test connection to an authenticated provider (small live call). Returns {ok, detail}. |
| **POST** | `/api/auth/{provider}/logout` | Revoke provider connection (`mode=subscription` clears OAuth; default `mode=apikey` clears key material). |
| **POST** | `/api/agent/llm-token/refresh` | Force-refresh a subscription token the agent saw rejected. **Internal, X-Agent-Token guarded.** Body `{provider: "claude"\|"codex", rejectedTokenSha256}` (64 hex chars); returns `{token}`. 404 on bad token, apikey mode or no oauth; 503 if reconnecting is needed. |
| **GET** | `/api/agent/llm-credentials` | Fetch LLM credentials and model for the unattended agent. **Internal, X-Agent-Token guarded.** Returns `{authType, token, model}` or 404 if token is absent or invalid. |

## Model routing API

| Method | Path | Description |
|---|---|---|
| **GET** | `/api/routing` | Get current model routing (tasks, agent, default); each has {connection, model}. |
| **PUT** | `/api/routing` | Update routing (merge only sent fields onto stored state); all connections must exist. A field explicitly sent as `null` clears it — `default`/`agent` sent as null removes that route, and a `tasks` entry sent as null removes that task's route. An absent field is left untouched. |

<!-- generated:start comp:application-agent -->
## Application Agent (`application-agent`)

| Method | Path | Description |
|---|---|---|
| **POST** | `/run` | Trigger a run immediately, fire-and-forget. Requires X-Agent-Token matching AGENT_API_TOKEN. |
| **GET** | `/status` | {running, lastStartedAt, lastFinishedAt, lastExitCode}. Requires X-Agent-Token. |
| **POST** | `/cancel` | Stop the run in progress (fire-and-forget); called by API on run stop and orphan reconciliation |
<!-- generated:end comp:application-agent -->
