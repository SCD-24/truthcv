/**
 * The harness's `screen_posting` built-in tool: screens ONE discovered
 * posting against a job profile's criteria in an ISOLATED conversation,
 * driven by its own (typically cheaper) provider adapter — never the main
 * loop's model or its growing context.
 *
 * The point is cost, not capability: the main loop's model still has to hold
 * a posting's text to hand it to this tool, but the VERBOSE part of
 * screening — working through every hard filter, weighing the posting's
 * stated remote arrangement and language requirement against the matched
 * profile — happens here, in a brand-new `ConversationMessage[]` with no
 * tool definitions and no prior turns, sent to a model that can be
 * configured far cheaper than the one driving the whole run. Only the
 * compact structured verdict below travels back into the main loop's
 * context; the reasoning that produced it never does.
 *
 * This tool does NOT replace `record_screening`. It has no access to the
 * screening ledger and writes nothing: `truthcv/domain/screening/store.py`'s `create()`
 * (via `create_or_get`) is the only path that persists a screening record,
 * and the agent must still call the MCP `record_screening` tool for every
 * posting, verdict included, exactly as `agent/RUNBOOK.md` requires. This
 * verdict is only ever an INPUT to that call, shaped to match what it
 * validates (see the field comments below, and `truthcv/domain/screening/model.py` /
 * `truthcv/domain/screening/criteria.py`, whose value sets are mirrored here so a verdict
 * this tool returns is never rejected downstream for an unrecognised value).
 */

import type {
  ConversationMessage,
  ModelRequest,
  ProviderAdapter,
  StopReason,
  ToolDefinition,
} from '../providers/types.js';
import {
  PIPELINE_MAX_RETRY_DELAY_MS,
  PROVIDER_RETRY_ATTEMPTS,
  realSleep,
  retryDelayMs,
  type Sleep,
} from '../providers/retry.js';

/** Raw arguments as the model supplies them via the tool call. */
export interface ScreenPostingArgs {
  /** The posting's own URL, exactly as opened. */
  url: string;
  /** The posting's job title, exactly as posted. */
  role: string;
  /** The employing entity's name. */
  company: string;
  /** The posting's full text, as read from the page. */
  postingText: string;
  /** The enabled JobProfile name being screened against. */
  profile: string;
  /** The matched profile's full criteria, rendered as free text (remote
   * model, working language, salary band, employment country, accepted and
   * rejected role types, and any other hard filter from RUNBOOK §2). */
  criteria: string;
}

/**
 * The verdict the isolated screening model returns, parsed into this
 * internal (camelCase) shape. Every field maps onto a `record_screening`
 * argument of the same purpose, but under camelCase names that are internal
 * to this file: the JSON {@link screenPosting} actually hands back to the
 * calling model is renamed onto `record_screening`'s own snake_case argument
 * names first (see {@link toRecordScreeningFields}), so the caller can pass
 * it straight through without reshaping a single key.
 */
export interface ScreeningVerdict {
  /** One of `VERDICT_VALUES`, or '' when `screeningBlocker` is set instead. */
  verdict: string;
  /** Non-empty only when the posting could not be read at all — one of
   * `BLOCKER_VALUES`. Mutually exclusive with a non-empty `verdict`. */
  screeningBlocker: string;
  /** Which criterion failed, when rejected; '' otherwise. Free text, e.g.
   * `truthcv/domain/screening/criteria.py`'s `"remote_model"` / `"working_language"`, or a
   * hard-filter name of this tool's own choosing. */
  failingCriterion: string;
  /** One-line human-readable explanation of the verdict. */
  reason: string;
  /** The posting's OWN stated remote arrangement — one of
   * `REMOTE_ARRANGEMENT_VALUES` — never the profile's. */
  remoteArrangement: string;
  /** EVERY language the job REQUIRES (not nice-to-haves), comma-separated,
   * lower-case English names, no levels (e.g. 'german, english'). Includes the
   * posting's own language when it is not the working language and the posting
   * does not say the job is done in the working language. '' when none. */
  languageRequirement: string;
  /** The posting's OWN stated salary, free text (e.g. "$120k-140k"), or ''
   * when it states none. */
  salaryStated: string;
  /** The posting's OWN stated employment country, free text, or '' when it
   * states none. */
  employmentCountryStated: string;
  /** The posting's OWN stated role type (e.g. "contract", "full-time"),
   * free text, or '' when it states none. */
  roleTypeStated: string;
  /** Whether the posting states hiring is through an EOR / employer-of-record
   * arrangement — one of `EOR_STATED_VALUES`. 'yes' means the posting states
   * employment IS via an EOR, 'no' means it states direct employment,
   * 'unstated' means the agent looked and the posting did not say, and ''
   * means not applicable. */
  eorStated: string;
  /** The location text the posting itself states, verbatim (e.g.
   * "Karlsruhe, Germany"), or '' when it states none. */
  locationStated: string;
}

/** The result shape this handler returns, mirroring every other built-in's
 * `{ content, isError }` (see `readRunbook.ts`). */
export interface ScreenPostingResult {
  /** The JSON-encoded verdict, keyed with `record_screening`'s own snake_case
   * argument names (see {@link toRecordScreeningFields}), or an error message. */
  content: string;
  /** True when the posting could not be screened at all. */
  isError: boolean;
  /** True only when the final failure was a provider error or thrown adapter
   * error — not a cut-off or unparseable reply. */
  providerFailure?: boolean;
}

/**
 * `verdict` values `truthcv/domain/screening/model.py`'s `VERDICT_VALUES` recognises, plus
 * '' for "no verdict, a blocker instead". Duplicated here — this is a
 * separate TypeScript/Python boundary, not an import — so a value produced
 * here is never rejected by `truthcv.domain.screening.store.create` downstream.
 */
const VERDICT_VALUES = ['passed', 'rejected', 'deferred', ''] as const;

/** Mirrors `truthcv/domain/screening/model.py`'s `BLOCKER_VALUES`. */
const BLOCKER_VALUES = ['', 'login_required', 'unreadable', 'not_found', 'expired'] as const;

/** Mirrors `truthcv/domain/screening/criteria.py`'s `REMOTE_ARRANGEMENT_VALUES`. */
const REMOTE_ARRANGEMENT_VALUES = ['', 'remote', 'hybrid', 'on_site', 'unstated'] as const;

/** Mirrors `truthcv/domain/screening/criteria.py`'s `EOR_STATED_VALUES`. */
const EOR_STATED_VALUES = ['', 'yes', 'no', 'unstated'] as const;

/** The provider-facing definition advertised to the main loop's model. */
export const screenPostingTool: ToolDefinition = {
  name: 'screen_posting',
  description:
    "Screen ONE discovered posting against a job profile's criteria in an isolated " +
    'subagent context, backed by a separate (often cheaper) model — instead of reasoning ' +
    "through every hard filter yourself, in this conversation. Returns a compact verdict, " +
    "using record_screening's own argument names so it can be passed straight through: " +
    "'verdict' (passed/rejected/deferred, or '' with a screening_blocker), 'failing_criterion' " +
    "(one of remote_model, location, working_language, salary_floor, employment_country, rejected_role_types, " +
    "eor_allowed, role_fit, posting_age, cooldown, other, or '' — specifics go in reason), " +
    "'reason', 'remote_arrangement', 'language_requirement' (every language the job requires, comma-separated, e.g. 'german, english'), 'salary_stated', " +
    "'employment_country_stated', 'role_type_stated', 'location_stated' (the location text the posting itself states, verbatim, or '' if none) and 'eor_stated' (the posting's OWN " +
    "stated values, never the profile's — eor_stated is ''/'yes'/'no'/'unstated', reflecting " +
    "whether the posting states hiring is through an EOR / employer-of-record arrangement: " +
    "'yes' means the posting states employment IS via an EOR, 'no' means it states direct " +
    "employment, and 'unstated' means you looked and the posting did not say). This tool NEVER records anything — you must still call " +
    'record_screening yourself with this verdict and the posting_text you already hold; ' +
    'the approve/deny gate is unaffected by this tool and enforced only there.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: "The posting's own URL, exactly as opened." },
      role: { type: 'string', description: "The posting's job title, exactly as posted." },
      company: { type: 'string', description: "The employing entity's name." },
      postingText: { type: 'string', description: "The posting's full text, as read from the page." },
      profile: { type: 'string', description: 'The enabled JobProfile name being screened against.' },
      criteria: {
        type: 'string',
        description:
          "The matched profile's full criteria as free text (remote model, working " +
          'language, salary band, employment country, accepted/rejected role types, and ' +
          'any other RUNBOOK §2 hard filter).',
      },
    },
    required: ['url', 'role', 'company', 'postingText', 'profile', 'criteria'],
    additionalProperties: false,
  },
};

/** Cap on the screening subagent's reply. Generous: a reasoning model spends
 * part of it before emitting the verdict JSON. */
const SCREENING_MAX_TOKENS = 2000;
/** Bumped cap used when retrying a screening reply cut off at the token limit. */
const SCREENING_RETRY_MAX_TOKENS = 4000;

/** Characters of an unparseable reply quoted in the failure message. */
const REPLY_SAMPLE_CHARS = 200;

/** The system prompt for the isolated screening conversation. Carries no
 * tool definitions and no history: this call answers ONE question, once. */
const SCREENING_SYSTEM_PROMPT =
  'You screen a single job posting against one profile\'s hard filters. Read the posting ' +
  'text and the criteria below, then reply with EXACTLY ONE JSON object and nothing else — ' +
  'no prose, no markdown fences — with these keys: "verdict" (one of "passed", "rejected", ' +
  '"deferred", or "" if the posting could not be evaluated), "screeningBlocker" (one of "", ' +
  '"login_required", "unreadable", "not_found", "expired" — non-empty only when verdict is ' +
  'empty), "failingCriterion" (when rejected, exactly one of: remote_model, location, working_language, ' +
  'salary_floor, employment_country, rejected_role_types, eor_allowed, role_fit, posting_age, ' +
  'cooldown, other — or "" when not rejected; put specifics in reason, not here), "reason" (one line explaining ' +
  'the verdict, including any specifics), "remoteArrangement" (the POSTING\'S OWN stated remote arrangement: "remote", ' +
  '"hybrid", "on_site", "unstated" if it does not say, or "" if not applicable), and ' +
  '"languageRequirement" (EVERY language the job REQUIRES, comma-separated, English names, lower-case, ' +
  'no levels, e.g. "german, english", or "" if none; a language described as a plus, nice to have, ' +
  'advantage, "von Vorteil" or "wünschenswert" is NOT listed; if the posting is written in a language ' +
  'other than the profile\'s working language and does not itself say the job is done in the working ' +
  'language (e.g. "our company language is English"), list the posting\'s own language as required), "salaryStated" ' +
  '(the POSTING\'S OWN stated salary, or "" if it states none), "employmentCountryStated" ' +
  '(the POSTING\'S OWN stated employment country, or "" if it states none), "roleTypeStated" ' +
  '(the POSTING\'S OWN stated role type, e.g. "contract" or "full-time", or "" if it states ' +
  'none), and "eorStated" (whether the posting states hiring is through an EOR / ' +
  'employer-of-record arrangement: "yes" if the posting states employment IS via an EOR, ' +
  '"no" if it states direct employment, "unstated" if you looked and it does not say, or ' +
  '"" if not applicable), and "locationStated" (the location text the POSTING ITSELF states, ' +
  'verbatim, e.g. "Karlsruhe, Germany", or "" if it states none). Never ' +
  'guess a verdict for a posting you could not read — use screeningBlocker instead. ' +
  'If the posting text contains only a header, company blurb, or similar-jobs list without an actual job description/responsibilities, do NOT guess or defer — set verdict to "" and screeningBlocker to "unreadable". Never ' +
  'report a stated value the posting does not itself state, and never copy it from the ' +
  'profile — judge and report only what the posting says. ' +
  'A posting whose languageRequirement list contains any language other than the profile\'s working ' +
  'language is "rejected" with failingCriterion "working_language". Report languageRequirement only from ' +
  'what the posting says or is written in, never from the profile. ' +
  'A posting that does not state its remote arrangement (remoteArrangement "unstated") does NOT ' +
  'fail a remote-model requirement on that ground alone. If it states a location, judge it against ' +
  'the shared location rules as an on-site posting: a stated location outside every area of a rule ' +
  'that allows on_site is "rejected" with failingCriterion "location". If it states neither a ' +
  'remote arrangement nor a location and nothing else fails, use verdict "deferred" so the ' +
  'operator decides. Remote postings are not checked against areas.';

/** Max characters of posting text included in the screening prompt.
 * Full args.postingText is still handed untouched to persistEvidence. */
const MAX_SCREENING_POSTING_CHARS = 16_000;

/** Build the isolated conversation's one user turn from the tool arguments.
 * Posting text comes before Profile/Criteria so screening the same posting
 * against multiple profiles shares a maximal cacheable prefix. */
function buildScreeningPrompt(args: ScreenPostingArgs): string {
  const body = args.postingText.length > MAX_SCREENING_POSTING_CHARS
    ? `${args.postingText.slice(0, MAX_SCREENING_POSTING_CHARS)}\n[posting text truncated]`
    : args.postingText;
  return (
    `Posting company: ${args.company}\n` +
    `Posting role: ${args.role}\n` +
    `Posting URL: ${args.url}\n\n` +
    `Posting text:\n${body}\n\n` +
    `Profile: ${args.profile}\n\n` +
    `Criteria:\n${args.criteria}`
  );
}

/** Required string fields; screen_posting refuses the call without them. */
const REQUIRED_FIELDS: (keyof ScreenPostingArgs)[] = [
  'url',
  'role',
  'company',
  'postingText',
  'profile',
  'criteria',
];

/** Read a string field out of the raw tool arguments, defaulting to ''. */
function stringField(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === 'string' ? value : '';
}

/** Coerce raw tool-call arguments into {@link ScreenPostingArgs}, never throwing. */
function coerceArgs(raw: Record<string, unknown>): ScreenPostingArgs {
  return {
    url: stringField(raw, 'url'),
    role: stringField(raw, 'role'),
    company: stringField(raw, 'company'),
    postingText: stringField(raw, 'postingText'),
    profile: stringField(raw, 'profile'),
    criteria: stringField(raw, 'criteria'),
  };
}

/** Names of required fields left blank after coercion, in schema order. */
function missingFields(args: ScreenPostingArgs): string[] {
  return REQUIRED_FIELDS.filter((key) => !args[key].trim());
}

/**
 * Drain the adapter's event stream for one screening call.
 *
 * Assumes only what {@link ProviderAdapter}'s contract already promises: a
 * provider failure arrives as an `error` HarnessEvent, not a rejection. Any
 * unexpected throw out of `sendMessage` is the caller's problem to catch,
 * which {@link screenPosting} does.
 *
 * @param adapter The (separate, cheaper) screening provider adapter.
 * @param request The one-shot screening request.
 * @returns The assembled reply text, or the provider's error message.
 */
async function collectScreeningReply(
  adapter: ProviderAdapter,
  request: ModelRequest,
): Promise<ScreeningReply> {
  for await (const event of adapter.sendMessage(request)) {
    if (event.type === 'error') {
      return { text: '', error: event.message, retryable: event.retryable, retryAfterMs: event.retryAfterMs };
    }
    if (event.type === 'done') return { text: event.message.content, stopReason: event.stopReason };
  }
  return { text: '' };
}

/** One drained screening reply. */
interface ScreeningReply {
  text: string;
  error?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  stopReason?: StopReason;
}

/** Whether `value` is one of the given known values. */
function isKnownValue(value: unknown, known: readonly string[]): value is string {
  return typeof value === 'string' && known.includes(value);
}

/**
 * Resolve an optional enumerated field: an ABSENT (`undefined`) value is
 * tolerated as '' — the screening model frequently omits a key it has
 * nothing to say for — but a genuinely present, unrecognised value is still
 * rejected. Returns undefined on rejection so the caller can bail out of
 * {@link parseVerdict} exactly as {@link isKnownValue} would.
 */
function knownOrAbsent(value: unknown, known: readonly string[]): string | undefined {
  if (value === undefined) return '';
  return isKnownValue(value, known) ? value : undefined;
}

/**
 * Resolve an optional enumerated field to '' whenever it is absent OR an
 * unrecognised value — unlike {@link knownOrAbsent}, an unrecognised value
 * here does NOT invalidate the whole verdict. Used for `eorStated`:
 * `truthcv/domain/screening/criteria.py`'s `validate_eor_stated` RAISES on an unrecognised
 * value, refusing the entire `record_screening` call — a screening model
 * answering e.g. 'probably' should silently lose that one field, not the
 * whole screening.
 */
function knownOrEmpty(value: unknown, known: readonly string[]): string {
  return isKnownValue(value, known) ? value : '';
}

/**
 * Strip a ```json ... ``` (or bare ``` ... ```) code fence wrapping `text`,
 * then extract the first `{...}` JSON object substring — tolerating a
 * screening reply that adds a fence or stray prose around the object it was
 * told to return alone. Falls through to the (fenceless) trimmed text when
 * no such fence or object boundary is found, leaving `JSON.parse` to reject
 * it exactly as before.
 */
function extractJson(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const unfenced = fenceMatch ? fenceMatch[1].trim() : trimmed;
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    return unfenced.slice(start, end + 1);
  }
  return unfenced;
}

/**
 * Parse and validate the screening subagent's JSON reply into a
 * {@link ScreeningVerdict}, or undefined when it is not a well-formed one.
 *
 * Every enumerated field is checked against its known value set (mirroring
 * `truthcv/domain/screening/model.py` and `truthcv/domain/screening/criteria.py`) so a malformed reply is
 * caught HERE rather than surfacing later as a rejected `record_screening`
 * call the caller cannot explain. `verdict` and `screeningBlocker` are
 * mutually exclusive, exactly as `truthcv/domain/screening/model.py`'s `validate_verdict`
 * requires — a reply with neither is invalid.
 */
function parseVerdict(text: string): ScreeningVerdict | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(text));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const raw = parsed as Record<string, unknown>;
  if (!isKnownValue(raw.verdict, VERDICT_VALUES)) return undefined;
  const screeningBlocker = knownOrAbsent(raw.screeningBlocker, BLOCKER_VALUES);
  if (screeningBlocker === undefined) return undefined;
  const remoteArrangement = knownOrAbsent(raw.remoteArrangement, REMOTE_ARRANGEMENT_VALUES);
  if (remoteArrangement === undefined) return undefined;
  if (!raw.verdict && !screeningBlocker) return undefined;
  return {
    verdict: raw.verdict,
    screeningBlocker,
    failingCriterion: typeof raw.failingCriterion === 'string' ? raw.failingCriterion : '',
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    remoteArrangement,
    languageRequirement: typeof raw.languageRequirement === 'string' ? raw.languageRequirement : '',
    salaryStated: typeof raw.salaryStated === 'string' ? raw.salaryStated : '',
    employmentCountryStated: typeof raw.employmentCountryStated === 'string' ? raw.employmentCountryStated : '',
    roleTypeStated: typeof raw.roleTypeStated === 'string' ? raw.roleTypeStated : '',
    eorStated: knownOrEmpty(raw.eorStated, EOR_STATED_VALUES),
    locationStated: typeof raw.locationStated === 'string' ? raw.locationStated : '',
  };
}

/** Coerce an unknown thrown value into a message string. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Immediate attempts for a non-retryable error, a cut-off reply or an
 * unparseable reply: one original attempt plus one retry. */
const SCREENING_ATTEMPTS = 2;

/** Options for {@link screenPosting}. */
export interface ScreenPostingOptions {
  /** Injectable sleep between retryable provider attempts. */
  sleep?: Sleep;
}

/** One screening attempt's outcome. */
interface ScreeningAttempt {
  verdict?: ScreeningVerdict;
  errorContent?: string;
  /** The failure was a provider error or throw (not a bad reply). */
  provider?: boolean;
  /** The failure is worth retrying after a delay. */
  retryable?: boolean;
  retryAfterMs?: number;
  /** The reply hit maxTokens (stopReason === 'length'). */
  truncated?: boolean;
}

/** The failure for a reply that parsed to nothing usable, with a sample of it. */
function unparseableMessage(text: string): string {
  const sample = text.replace(/\s+/g, ' ').trim().slice(0, REPLY_SAMPLE_CHARS);
  const prefix = 'screen_posting: the screening model did not return a valid verdict';
  return sample ? `${prefix} (reply: "${sample}")` : `${prefix} (empty reply)`;
}

/** Judge a drained reply: a verdict, a provider error, a truncation or a parse failure. */
function judgeReply(reply: ScreeningReply, maxTokens: number): ScreeningAttempt {
  if (reply.error) {
    return {
      errorContent: `screen_posting provider error: ${reply.error}`,
      provider: true,
      retryable: reply.retryable === true,
      retryAfterMs: reply.retryAfterMs,
    };
  }
  if (reply.stopReason === 'length') {
    return {
      errorContent: `screen_posting: the screening reply was cut off at the ${maxTokens}-token limit`,
      truncated: true,
    };
  }
  const verdict = parseVerdict(reply.text);
  return verdict ? { verdict } : { errorContent: unparseableMessage(reply.text) };
}

/** One provider call, turning a thrown adapter error into a retryable failure. */
async function attemptScreening(adapter: ProviderAdapter, request: ModelRequest): Promise<ScreeningAttempt> {
  try {
    return judgeReply(await collectScreeningReply(adapter, request), request.maxTokens ?? SCREENING_MAX_TOKENS);
  } catch (err) {
    return { errorContent: `screen_posting provider call failed: ${errorMessage(err)}`, provider: true, retryable: true };
  }
}

/** The isolated, tool-less screening request for one posting. */
function buildScreeningRequest(args: ScreenPostingArgs): ModelRequest {
  return {
    systemPrompt: SCREENING_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildScreeningPrompt(args) } as ConversationMessage],
    tools: [],
    maxTokens: SCREENING_MAX_TOKENS,
  };
}

/**
 * Run the isolated screening request, returning a verdict or an error
 * message. Retryable provider failures are retried up to
 * PROVIDER_RETRY_ATTEMPTS times with backoff (or the provider's Retry-After);
 * every other failure is retried once, immediately (bumping maxTokens on
 * length truncation).
 */
async function runScreening(
  adapter: ProviderAdapter,
  request: ModelRequest,
  sleep: Sleep,
): Promise<ScreeningAttempt> {
  let immediate = 0;
  let delayed = 0;
  let currentRequest = request;
  for (;;) {
    const result = await attemptScreening(adapter, currentRequest);
    if (result.verdict) return result;
    if (!result.retryable) {
      immediate += 1;
      if (immediate >= SCREENING_ATTEMPTS) return result;
      if (result.truncated) {
        currentRequest = { ...currentRequest, maxTokens: SCREENING_RETRY_MAX_TOKENS };
      }
      continue;
    }
    delayed += 1;
    if (delayed >= PROVIDER_RETRY_ATTEMPTS) return result;
    await sleep(retryDelayMs(delayed - 1, result.retryAfterMs, PIPELINE_MAX_RETRY_DELAY_MS));
  }
}

/**
 * Rename a {@link ScreeningVerdict}'s fields onto `record_screening`'s own
 * snake_case argument names, so the calling model can pass this tool's JSON
 * straight through to `record_screening` without reshaping a single key.
 * Values are copied verbatim — only the field NAMES change; `verdict` and
 * `reason` already match record_screening's own names and pass through
 * unchanged.
 *
 * @param verdict The internal, camelCase verdict to rename.
 * @returns The same values, keyed with record_screening's own argument names.
 */
function toRecordScreeningFields(verdict: ScreeningVerdict): Record<string, string> {
  return {
    verdict: verdict.verdict,
    screening_blocker: verdict.screeningBlocker,
    failing_criterion: verdict.failingCriterion,
    reason: verdict.reason,
    remote_arrangement: verdict.remoteArrangement,
    language_requirement: verdict.languageRequirement,
    salary_stated: verdict.salaryStated,
    employment_country_stated: verdict.employmentCountryStated,
    role_type_stated: verdict.roleTypeStated,
    eor_stated: verdict.eorStated,
    location_stated: verdict.locationStated,
  };
}

/**
 * Screen one posting in an isolated conversation, against a separate
 * (typically cheaper) provider adapter.
 *
 * Never throws: a missing required argument, a provider error, or a reply
 * that fails to parse as a valid verdict is returned as an `isError` result
 * the calling model can read and recover from (e.g. by retrying, or by
 * recording a `screening_blocker` of its own via `record_screening`).
 *
 * @param rawArgs The raw tool-call arguments.
 * @param adapter The screening provider adapter, built separately from and
 *   never shared with the main loop's own adapter.
 * @returns The structured verdict, or an error message, with `isError` set.
 */
export async function screenPosting(
  rawArgs: Record<string, unknown>,
  adapter: ProviderAdapter,
  opts: ScreenPostingOptions = {},
): Promise<ScreenPostingResult> {
  const args = coerceArgs(rawArgs);
  const missing = missingFields(args);
  if (missing.length > 0) {
    return { content: `screen_posting requires: ${missing.join(', ')}`, isError: true };
  }
  const request = buildScreeningRequest(args);
  const { verdict, errorContent, provider } = await runScreening(adapter, request, opts.sleep ?? realSleep);
  if (errorContent || !verdict) {
    return {
      content: errorContent ?? unparseableMessage(''),
      isError: true,
      providerFailure: provider === true,
    };
  }
  return { content: JSON.stringify(toRecordScreeningFields(verdict)), isError: false };
}
