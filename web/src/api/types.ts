/** Domain types shared across the wizard, matching the API contract. */

/** Where a fact came from — the provenance the whole UI is built around. */
export type TruthSource = "uploaded-cv" | "linkedin-pdf" | "user-confirmed";

/** One achievement line, owned by an experience. */
export interface Bullet {
  id: string;
  value: string;
  source: TruthSource;
}

/** One job: role, company, date range, and its bullets. */
export interface Experience {
  id: string;
  role: string;
  company: string;
  start: string;
  end: string;
  source: TruthSource;
  bullets: Bullet[];
}

/** One qualification: degree, school, date range. */
export interface Education {
  id: string;
  degree: string;
  school: string;
  start: string;
  end: string;
  source: TruthSource;
}

/** A standalone skill — the one flat kind. */
export interface Skill {
  id: string;
  value: string;
  source: TruthSource;
}

/** A standalone hobby/interest; offered to cover letters, never rendered into the CV. */
export interface Hobby {
  id: string;
  value: string;
  source: TruthSource;
}

/** A labelled profile link (e.g. LinkedIn, portfolio). */
export interface ProfileLink {
  label: string;
  url: string;
}

/** The personal header. Identity fields (name, contact, links) are yours to set
 * freely; the summary is a claim checked against your truth at render. */
export interface Profile {
  name: string;
  email: string;
  phone: string;
  location: string;
  links: ProfileLink[];
  summary: string;
}

/** The whole truth record: grouped experiences and education, flat skills and
 * hobbies, and the personal header. */
export interface TruthDoc {
  experiences: Experience[];
  education: Education[];
  skills: Skill[];
  hobbies: Hobby[];
  profile: Profile;
}

/** A claim tailoring wants to add that is not yet in the truth file. */
export interface Inference {
  id: string;
  claim: string;
  rationale: string;
  /** The experience this claim would attach to if confirmed. */
  experienceId: string;
}

/** An approved inference the user is confirming, carrying its (possibly
 * edited) claim text and the experience it should attach to. */
export interface ApprovedInference {
  id: string;
  claim: string;
  experienceId: string;
}

/** Result of tailoring the truth file to a posting. */
export interface TailorResult {
  /** Keywords extracted from the posting, for context in the UI. */
  keywords: string[];
  /** Inferences the user must approve or reject before rendering. */
  inferences: Inference[];
}

/** An ATS linter finding surfaced before download. */
export interface AtsWarning {
  code: string;
  message: string;
}

/** A whole draft bullet/line the guardrail couldn't trace, offered for approve/deny. */
export interface BlockedClaim {
  claimId: string;
  /** The draft block (experience id, or "skills") this claim came from. */
  experienceId: string;
  text: string;
  /** The specific words that couldn't be traced to the truth file. */
  tokens: string[];
}

/** Render-scoped decisions on blocked claims. Never persisted to the truth file. */
export interface RenderApprovals {
  approvedClaimIds: string[];
  deniedClaimIds: string[];
}

/** Result of rendering. If blocked, the guardrail found unverifiable claims. */
export interface RenderResult {
  blocked: boolean;
  /** Facts the guardrail could not trace to the truth file (when blocked). */
  unverifiable: string[];
  /** Whole flagged claims, each approvable/deniable on the download step. */
  blockedClaims: BlockedClaim[];
  atsWarnings: AtsWarning[];
  pdfUrl: string | null;
  docxUrl: string | null;
  /** The rendered CV HTML source, so the download step can offer an editor. */
  html: string | null;
  /** True when attached to an application and the source was saved, but no
   * PDF/DOCX could be produced (render backend unavailable). Not a failure. */
  renderUnavailable?: boolean;
}

/** First-run onboarding progress: provider setup, profile, CV review, tour. */
export interface OnboardingState {
  providerDone: boolean;
  hasProfile: boolean;
  cvReviewedAt: string | null;
  tourSeenAt: string | null;
  complete: boolean;
}

/** Partial PUT /api/onboarding body — only the sent fields are merged. */
export interface OnboardingUpdate {
  cvReviewedAt?: string | null;
  tourSeenAt?: string | null;
}

/** Jev cross-check settings status (the raw key is never sent to the browser).
 * Jev only runs during screening when a key is saved AND useForScreening is on.
 * useForEmailTracking gates Gmail response tracking the same way. */
export interface JevSettings {
  keySet: boolean;
  useForScreening: boolean;
  useForEmailTracking: boolean;
  encryptionAvailable: boolean;
}

/** A Jev settings save payload. Empty apiKey clears the stored key; omitted
 * fields are left unchanged. */
export interface JevSettingsUpdate {
  apiKey?: string;
  useForScreening?: boolean;
  useForEmailTracking?: boolean;
}

/** Result of POST /api/auth/gmail/start: where to send the browser to
 * complete the Gmail OAuth flow. */
export interface GmailStartResult {
  authUrl: string;
}

/** GET /api/gmail/status: never 403s, reports the useForEmailTracking gate's
 * own state (trackingEnabled) so the UI can explain unavailability instead
 * of surfacing a blanket error. */
export interface GmailStatus {
  connected: boolean;
  email: string | null;
  reauthRequired: boolean;
  trackingEnabled: boolean;
  /** Epoch seconds when Google will end the refresh token, or null. */
  refreshExpiresAt: number | null;
}

/** Result of POST /api/gmail/responses/sync: the sync backend's dict is
 * returned unchanged, so keys stay snake_case here. */
export interface GmailSyncSummary {
  skipped: boolean;
  last_synced_at: number | null;
  processed: number;
  suggestions: number;
}

/** Filter view for GET /api/gmail/suggestions. */
export type GmailSuggestionView = "pending" | "actionable" | "other" | "applied";

/** Bulk cleanup mode for POST /api/gmail/suggestions/cleanup. */
export type GmailCleanupMode = "stale" | "noise" | "other";

/** Status values accepted when applying a Gmail suggestion to an application. */
export type GmailAcceptStatus = "Rejected" | "Waiting" | "Interviewing" | "Offer";

/** Tab and hygiene counts returned alongside GET /api/gmail/suggestions. */
export interface GmailSuggestionCounts {
  pending: number;
  actionable: number;
  other: number;
  stale: number;
  noise: number;
  applied: number;
}

/** One Gmail-derived status suggestion (snake_case, as the backend emits). */
export interface GmailSuggestion {
  id: string;
  application_id: string;
  application_label: string;
  sender: string;
  sender_email: string;
  subject: string;
  date: string;
  snippet: string;
  classification: string;
  suggested_status: string;
  match_confidence: string;
  match_evidence: string[];
  state: string;
  decision: string;
  current_status?: string | null;
  is_stale?: boolean;
  is_noise?: boolean;
}

export interface GmailSuggestionPage {
  items: GmailSuggestion[];
  total: number;
  counts?: GmailSuggestionCounts;
  last_synced_at?: number | null;
}

export interface GmailDismissResult {
  dismissed: number;
  pending: number;
}

export interface GmailCleanupResult {
  dismissed: number;
  pending: number;
  counts: GmailSuggestionCounts;
}

/** Result of POST /api/gmail/suggestions/{id}/accept: the now-applied
 * suggestion and how many remain pending. */
export interface GmailAcceptResult {
  suggestion: GmailSuggestion;
  pending: number;
}

/** One selectable model, discovered live from the provider's API/SDK. */
export interface ModelInfo {
  id: string;
  label: string;
  /** Effort levels this model supports (e.g. "low" | "medium" | "high").
   * Empty means the model has no effort concept and no effort select is shown. */
  effortLevels?: string[];
}

/** Response from GET /api/auth/{provider}/models or POST /api/auth/{provider}/key. */
export interface ModelList {
  models: ModelInfo[];
}

/** Result of a test-connection call. */
export interface TestResult {
  ok: boolean;
  detail: string;
}

/** Answers to ATS screening questions, also used as allowed claim sources for the
 * cover-letter writer. Feed the unattended application agent and provide facts
 * the letter may reference without being blocked by the guardrail. */
export interface ProfileAnswers {
  phone: string;
  workAuthorisation: string;
  noticePeriod: string;
  locationPreference: string;
  canonicalCvAssetId: string | null;
  name: string;
  email: string;
  linkedin: string;
  github: string;
  website: string;
  requiresSponsorship: string;
  /** Neutral, country-agnostic work-authorisation note. Supersedes
   * authorizedNonGermanCountry (still accepted for one release). */
  workAuthorisationNote: string;
  /** DEPRECATED legacy key, kept so an un-migrated client still round-trips. */
  authorizedNonGermanCountry: string;
  languages: string;
  highestRelevantDegree: string;
  otherDegree: string;
  csDegree: string;
  gpa: string;
  gender: string;
  yearsOfExperience: string;
  currentRole: string;
  howDidYouHear: string;
}

/** A partial patch of the canonical answers; the PUT route merges only the
 * keys you send. */
export type ProfileAnswersUpdate = Partial<ProfileAnswers>;

/** Generation-scoped decisions on blocked cover-letter claims. Approved claims
 * are allowed for that one generation only; never persisted to the truth file. */
export interface CoverLetterApprovals {
  approvedClaimIds: string[];
  deniedClaimIds: string[];
}

/** Result of generating a cover letter. Blocked when a claim is unverifiable. */
export interface CoverLetterResult {
  blocked: boolean;
  unverifiable: string[];
  /** Whole flagged claims (same shape as RenderResult), each approvable/deniable
   * on the download step instead of a loose token blob. */
  blockedClaims: BlockedClaim[];
  /** Advisory AI-writing-tell warnings; empty when clean or blocked. Optional so
   * older responses still type-check. */
  styleWarnings?: AtsWarning[];
  pdfUrl: string | null;
  docxUrl: string | null;
  /** The generated letter text, so the download step can offer an editor. */
  text: string | null;
  /** True when attached to an application and the source was saved, but no
   * PDF/DOCX could be produced (render backend unavailable). Not a failure. */
  renderUnavailable?: boolean;
}

/** Which of an application's two documents an action targets. */
export type PreviewKind = "cv" | "cover-letter";

/** One document an application owns: its saved editable source and the
 * per-application files it rendered to (download URLs, null if not produced). */
export interface ApplicationDocument {
  source: string;
  pdfUrl: string | null;
  docxUrl: string | null;
  updatedAt: string;
}

/** One form field as the agent actually submitted it, with its provenance. */
export interface FieldSubmitted {
  label: string;
  value: string;
  source: string;
}

/** Evidence that a submission actually went through. */
export interface ApplicationConfirmation {
  text: string;
  confirmedAt: string;
  evidence: string;
}

/** One file the agent actually uploaded with the application. */
export interface ApplicationAttachment {
  kind: string;
  path: string;
}

/** The pre-application filter verdicts recorded on a tracked application.
 * These are facts about a POSTING, not a company — company-level claims
 * (employing entity, employer-review figures) live in CompanyFinding /
 * companyresearch instead, where they carry a source and an as-of date. */
export interface ApplicationScreening {
  remote: string;
  salary: string;
  language: string;
  roleType: string;
}

/** One sourced, dated company research finding. Immutable once written —
 * only `resolution`/`resolvedAt`/`resolutionNote` are ever set afterwards. */
export interface CompanyFinding {
  id: string;
  company: string;
  claim: string;
  value: string;
  sourceUrl: string;
  sourceClass: string;
  /** The date the SOURCE is dated. Empty means unknown — never substitute
   * observedAt or "today" for it. */
  asOf: string;
  observedAt: string;
  recordedBy: string;
  note: string;
  contradicts: string[];
  resolution: string;
  resolvedAt: string;
  resolutionNote: string;
  /** Server company_identity_key(company): spellings of one company share it. */
  companyKey: string;
  /** Free-text row label; only meaningful when claim is 'other'. */
  claimLabel: string;
  /** Id of the finding this one corrects; empty when it corrects none. */
  supersedes: string;
}

/** One company on the Company research page: its findings and whether any
 * of them sit in an open contradiction. */
export interface CompanyGroup {
  /** Server company_identity_key(company): spellings of one company share it. */
  companyKey: string;
  company: string;
  findings: CompanyFinding[];
  needsReview: boolean;
}

/** One page of GET /api/company-findings/companies. `total` counts the
 * companies matching the filters; `companies` names every company, unfiltered. */
export interface CompanyGroupPage {
  items: CompanyGroup[];
  total: number;
  limit: number;
  offset: number;
  companies: string[];
}

export type ClaimType = "employment_entity" | "employer_rating" | "other";

export const CLAIM_TYPES: { value: ClaimType; label: string }[] = [
  { value: "employment_entity", label: "Employing entity" },
  { value: "employer_rating", label: "Employer rating" },
  { value: "other", label: "Other" },
];

/** One claim with two or more disagreeing, cited findings. */
export interface ContradictionGroup {
  claim: string;
  findings: CompanyFinding[];
}

/** A tracked job application. `posting` is empty for General submissions; the
 * document fields are null until a CV/cover letter has been saved for it. */
export interface Application {
  id: string;
  company: string;
  website: string;
  applicationUrl: string;
  submitted: boolean;
  submissionType: string;
  reachedOut: boolean;
  toWho: string;
  responseReceived: boolean;
  method: string;
  posting: string;
  applicationDate: string;
  status: string;
  notes: string;
  cvDocument: ApplicationDocument | null;
  coverLetterDocument: ApplicationDocument | null;
  createdAt: string;
  updatedAt: string;
  role?: string;
  ats?: string;
  captureMethod?: string;
  gapsDisclosed?: string[];
  profile?: string;
  screeningId?: string;
  fieldsSubmitted?: FieldSubmitted[];
  confirmation?: ApplicationConfirmation;
  screening?: ApplicationScreening;
  attachments?: ApplicationAttachment[];
}

/** Application sort key: a column name the server can sort by. */
export type ApplicationSortKey =
  | "company"
  | "date"
  | "website"
  | "url"
  | "submitted"
  | "type"
  | "status"
  | "reachedOut"
  | "toWho"
  | "response"
  | "method"
  | "notes"
  | "posting"
  | "documents"
  | "filledForm";

/** One page of applications from a server-paginated endpoint. */
export interface ApplicationPage {
  applications: Application[];
  total: number;
  limit: number;
  offset: number;
  sort: ApplicationSortKey;
  direction: "asc" | "desc";
}

/** Editable fields the client may set when creating an application. */
export type ApplicationCreate = Partial<
  Pick<
    Application,
    | "company"
    | "website"
    | "applicationUrl"
    | "submitted"
    | "submissionType"
    | "reachedOut"
    | "toWho"
    | "responseReceived"
    | "method"
    | "posting"
    | "applicationDate"
    | "status"
    | "notes"
  >
>;

/** A partial patch of an application's editable fields. */
export type ApplicationUpdate = ApplicationCreate;

/** Result of saving an edited CV/cover letter. When blocked, the guardrail
 * found claims not traceable to the truth file and nothing was rendered. */
export interface SaveDocumentResult {
  blocked: boolean;
  unverifiable: string[];
  blockedClaims: BlockedClaim[];
  application: Application | null;
  /** True when the guardrail passed and the source was saved, but neither a PDF
   * nor a DOCX could be produced (render backend unavailable). Not a failure —
   * the document is attached; only its download links are missing. */
  renderUnavailable?: boolean;
}

/** Whether a company (optionally narrowed by role) is currently in cooldown. */
export interface CooldownStatus {
  inCooldown: boolean;
  expires: string | null;
  blocked: boolean;
  /** Which cooldown window produced the block: "same_role" (same company and
   * substantially the same role) or "same_company" (any role at the company).
   * null when not in cooldown or blocked via the blocklist. */
  window: "same_role" | "same_company" | null;
}

/** A job the unattended application agent screened and rejected (or otherwise
 * decided on), recording why and — for a rejection — how long the company
 * stays in cooldown before the agent will reconsider it. */
export interface ScreeningRecord {
  id: string;
  company: string;
  role: string;
  url: string;
  screenedDate: string;
  verdict: string;
  failingCriterion: string;
  reason: string;
  /** ISO timestamp the cooldown lapses; empty when there is no cooldown. */
  cooldownExpires: string;
  /** Which cooldown window produced this block, when the agent recorded one
   * from check_cooldown's response ("same_role" | "same_company"); null when
   * unknown (older records) or the block came from the blocklist. */
  cooldownWindow?: "same_role" | "same_company" | null;
  source: string;
  /** The posting as the agent read it, captured for drafting the letter later. */
  postingText: string;
  /** The employer's publication date; empty when unknown (many boards omit it). */
  postedDate: string;
  /** "" when this record is not an approval item. */
  approval: "" | "pending" | "approved" | "rejected" | "applied";
  applyAttempts: number;
  applyError: string;
  /** Structured reason an approved apply paused for operator help; "" means none. */
  applyBlocker?: "" | "login_required" | "captcha_required" | "needs_input";
  /** Why the agent could not read the posting at all — distinct from a
   * verdict on its merits. "" means no blocker. A strict union (unlike
   * `verdict` above, which is loose) so a typo is caught at compile time. */
  screeningBlocker: "" | "login_required" | "unreadable" | "not_found" | "expired";
  /** The job profile whose criteria this posting was screened against; ""
   * on records written before enforcement existed. */
  profile: string;
  /** The remote/on-site arrangement the posting stated, as evidence for the
   * verdict. A strict union (like `screeningBlocker` above) so a typo is
   * caught at compile time. "" means unrecorded (older records). */
  remoteArrangement: "" | "remote" | "hybrid" | "on_site" | "unstated";
  /** The location text the posting itself states, verbatim; "" or absent when
   * it states none (or the record predates this evidence being captured). */
  locationStated?: string;
  /** A working language the posting explicitly requires; "" when it states
   * none (or the record predates this evidence being captured). */
  languageRequirement: string;
  /** Lease state granted by the agent's hand-out call, not agent-editable.
   * An empty or past claimExpiresAt means the item is unclaimed. */
  claimedByRun: string;
  claimExpiresAt: string;
  createdAt: string;
  updatedAt: string;
}

/** A rejected screening as the paged Rejected endpoint returns it: who set it
 * aside — the agent's criteria or the operator's own decision. */
export interface RejectedScreening extends ScreeningRecord {
  rejectedBy: "agent" | "operator";
}

/** How many rejected screenings fall in one rejection category. */
export interface RejectionCategoryCount {
  key: string;
  count: number;
}

/** One page of GET /api/screenings/rejected. `total` counts the rows matching
 * the category filter; `categories` counts the whole rejected set (before the
 * filter), only categories present, in canonical order. */
export interface RejectedScreeningPage {
  items: RejectedScreening[];
  total: number;
  limit: number;
  offset: number;
  categories: RejectionCategoryCount[];
}

/** The result of POST /api/screenings/rejected/clear: how many rejected
 * screenings were cleared. */
export interface ClearRejectedResult {
  cleared: number;
}

/** A screening as the ledger endpoint returns it: every field except the
 * posting text, which the Screenings page never shows. */
export type ScreeningLedgerItem = Omit<ScreeningRecord, "postingText">;

/** One page of GET /api/screenings/ledger, newest first. `total` counts the
 * rows matching the blocked-only filter; `lastActivity` is the newest
 * screened (else created) date across every record, null when there are none. */
export interface ScreeningLedgerPage {
  items: ScreeningLedgerItem[];
  total: number;
  limit: number;
  offset: number;
  lastActivity: string | null;
}

/** One execution of the unattended job-application agent — its identity, how
 * it ended, and an honest summary of how much of the work it covered. */
export interface RunRecord {
  id: string;
  startedAt: string;
  finishedAt: string;
  status: "running" | "completed" | "cancelled" | "failed" | "";
  trigger: string;
  /** The per-run application cap in effect; 0 means uncapped. */
  applyCap: number;
  postingsSeen: number;
  screeningsRecorded: number;
  blockedCount: number;
  applicationsSubmitted: number;
  /** How many of the run's screenings landed in the operator's approval queue
   * — the outcome number for a SEMI-AUTO run, which submits nothing by
   * design and so would otherwise have no number describing what it did. */
  queuedForApproval: number;
  /** Submissions that arrived for an item this run had not claimed — flagged,
   * not refused. */
  overCapWrites: number;
  /** Per-item failures that did not fail the run (a screening save/screen
   * error, an apply session that did not finish). */
  itemsFailed: number;
  /** Full error text per failed item, up to 100 entries. */
  itemErrors: string[];
  /** Where a partial run stopped, in the agent's own words. Empty for a run
   * that completed normally. */
  stoppedReason: string;
  note: string;
  discoveryCoverage: DiscoveryCoverage[];
  boardBreakdown: BoardBreakdown[];
  /** Unique-URL totals across all sources; null for a legacy run. */
  boardBreakdownTotal: BoardBreakdownTotal | null;
  /** Sources (or "totals") whose funnel counts did not add up. */
  funnelMismatches: string[];
  /** True when the run's URL ledger was capped. */
  urlLedgerTruncated: boolean;
}

/** One discovery attempt's outcome on a board/channel, for coverage reporting. */
export interface DiscoveryCoverage {
  channel: "feed" | "direct" | "dork";
  board: string;
  status: "searched" | "empty" | "login_walled" | "skipped" | "deferred" | "blocked" | "extraction_failed";
  postingsFound: number;
  reason: string;
  tier?: string;
}

/** Per-board screening summary for a run. */
export interface BoardBreakdown {
  board: string;
  /** '' for a legacy host row. */
  channel: "feed" | "direct" | "dork" | "";
  /** The first five counts are null for a legacy run (no stored funnel). */
  postingsSeen: number | null;
  previouslyScreened: number | null;
  notAPosting: number | null;
  duplicate: number | null;
  failed: number | null;
  forReview: number;
  rejected: number;
  blocked: number;
}

/** Unique-URL funnel totals across all sources of a run. */
export interface BoardBreakdownTotal {
  postingsSeen: number;
  previouslyScreened: number;
  notAPosting: number;
  duplicate: number;
  failed: number;
  forReview: number;
  rejected: number;
  blocked: number;
}

export type RunUrlOutcome =
  | "previously_screened"
  | "not_a_posting"
  | "duplicate"
  | "failed"
  | "for_review"
  | "rejected"
  | "blocked";

/** One URL from a run's ledger and the outcome it ended in. */
export interface RunUrlEntry {
  url: string;
  outcome: RunUrlOutcome;
  detail: string;
  sources: { source: string; channel: string }[];
}

/** One page of GET /api/runs/:id/urls. */
export interface RunUrlsPage {
  entries: RunUrlEntry[];
  total: number;
}

/** Result of POST /api/runs/:id/stop. "cancelling" means the supervisor was
 * signalled and the run is still winding down; "closed" means the record was
 * orphaned (no live supervisor) and was closed out as failed directly. */
export interface RunStopResult {
  outcome: "cancelling" | "closed";
  run: RunRecord;
}

/** One page of runs from GET /api/runs, newest first. `total` counts every
 * recorded run, not this page — it is what tells the caller how many pages
 * exist, and it cannot be derived from a capped page. */
export interface RunPage {
  runs: RunRecord[];
  total: number;
  limit: number;
  offset: number;
}

/** A screening's current cover letter. `source` says whether the guardrail
 * vouches for the text: "generated" is what the model wrote and the guardrail
 * validated, "operator" is text you wrote, saved verbatim and unvalidated. */
export interface CoverLetterDraft {
  text: string;
  paragraphs: Record<string, unknown>[];
  source: "generated" | "operator";
  updatedAt: string;
  styleWarnings?: AtsWarning[];
}

export type WorkMode = "remote" | "hybrid" | "on_site";

/** In these areas (empty = anywhere) these work modes are allowed. */
export interface LocationRule {
  areas: string[];
  workModes: WorkMode[];
}

/** Job search profile with search criteria and requirements. */
export interface JobProfile {
  name: string;
  enabled: boolean;
  keywords: string[];
  titleKeywords: string[];
  employmentCountry: string | null;
  eorAllowed: boolean | null;
  requireEntityVerification: boolean;
  salaryFloor: number | null;
  salaryAskMin: number | null;
  salaryAskMax: number | null;
  /** Currency the salary band is expressed in. Not editable in the UI yet, but
   * round-tripped through save so a hand-set value is never silently reset. */
  /** User-chosen currency code; null means not configured — no regional
   * default exists, and display renders "not configured" instead. */
  currency: string | null;
  workingLanguage: string | null;
  glassdoorMin: number | null;
  glassdoorMinReviews: number | null;
}

/** Pagination config for a custom board declarative API spec. */
export interface BoardApiPagination {
  type: "none" | "page" | "offset" | "cursor" | string;
  param: string;
  start: number;
  step: number;
  maxPages: number;
}

/** Field mapping for a custom board declarative JSON API spec. */
export interface BoardApiFields {
  title: string;
  url: string;
  urlTemplate: string;
  company: string;
  location: string;
  postedAt: string;
  salary: string;
  language: string;
  description: string;
}

/** Declarative JSON or RSS/Atom feed recipe for a custom job board. */
export interface BoardApiSpec {
  format: "json" | "rss" | string;
  method: "GET" | "POST" | string;
  url: string;
  queryParams: Record<string, string>;
  bodyTemplate: Record<string, unknown> | null;
  headers: Record<string, string>;
  itemsPath: string;
  pagination: BoardApiPagination;
  fields: BoardApiFields;
  fallbackToDirect: boolean;
  verifiedAt: string;
}

/** One live sample posting extracted while discovering or testing a custom board API. */
export interface BoardApiSamplePosting {
  title: string;
  company: string;
  url: string;
  location: string;
  postedAt: string;
  hasDescription: boolean;
}

/** POST /api/job-boards/discover-api body. */
export interface BoardApiDiscoverRequest {
  url: string;
  searchUrl?: string;
  sampleKeywords?: string;
  sampleLocation?: string;
  allowBrowserProbe?: boolean;
}

/** POST /api/job-boards/discover-api response. */
export interface BoardApiDiscoverResult {
  status: "discovered" | "cloudflare_blocked" | "browser_busy" | "not_found" | string;
  recommendedMode: "api" | "direct" | string;
  spec: BoardApiSpec | null;
  samplePostings: BoardApiSamplePosting[];
  totalFound: number;
  note: string;
  discoveryTier: string;
}

/** POST /api/job-boards/test-api body. */
export interface BoardApiTestRequest {
  spec: BoardApiSpec;
  sampleKeywords?: string;
  sampleLocation?: string;
}

/** POST /api/job-boards/test-api response. */
export interface BoardApiTestResult {
  ok: boolean;
  statusCode: number | null;
  wafDetected: string | null;
  totalFound: number;
  samplePostings: BoardApiSamplePosting[];
  error: string;
}

/** One job board the agent searches AND a site you sign in to.
 *
 * `source`/`signinUrl` are the operator's stored input (an override, if
 * set). `domain`, `effectiveSigninUrl` and `isDefault` are resolved
 * server-side (like `companyBoards` on `AgentConfig`, readonly): `isDefault`
 * means the board is built-in and cannot be removed — it can still be
 * switched off via `enabled`. `isApi` means the board is pulled from over
 * its HTTP API instead of being signed in to in a browser —
 * `effectiveSigninUrl` is always "" for those. Not every API board needs a
 * saved key: `keyRequired` says whether it does. */
export interface JobBoard {
  source: string;
  signinUrl: string;
  /** Whether this board is searched. Operator-settable for every board,
   * including default ones — a default board can be switched off but not
   * removed. */
  enabled: boolean;
  /** "dork" (Google site: search), "direct" (search the board's own site),
   * "api" (declarative custom JSON/RSS recipe), or "feed" (built-in API).
   * Only meaningful — and only operator-settable — for a custom board;
   * `modeLocked` says whether this board's mode can be changed at all. */
  mode: "dork" | "direct" | "feed" | "api";
  readonly modeLocked: boolean;
  readonly domain: string;
  readonly effectiveSigninUrl: string;
  readonly isDefault: boolean;
  readonly isApi: boolean;
  /** Whether this API-backed board requires a saved key to work — false for
   * a keyless, always-on API board (e.g. arbeitnow). Only meaningful when
   * `isApi` is true; the key routes 404 for a board where this is false. */
  readonly keyRequired: boolean;
  /** Search URL template used in "direct" mode — must contain {keywords},
   * may contain {location}. Only meaningful for custom boards; default
   * catalog boards are dork-only, so this is "" for them. */
  searchUrl: string;
  /** Glob the agent uses to recognise posting links on a "direct" board's
   * own site, e.g. "https://www.example.com/jobs/*". Must start with
   * http:// or https://, is anchored at the start and open at the end, and
   * `*` matches any run of non-whitespace characters. "" means unset. Unlike
   * searchUrl this is editable even for default/catalog boards, since it
   * only affects link recognition, not the search itself. */
  postingUrlPattern: string;
  /** Optional declarative JSON or RSS/Atom feed recipe for custom "api" boards. */
  apiSpec?: BoardApiSpec | null;
}

/** Whether an API-backed board has a key saved. The key is never returned. */
export interface JobBoardKeyStatus {
  source: string;
  keySet: boolean;
  /** False when ENCRYPTION_KEY is unset — the key cannot be saved at all. */
  encryptionAvailable: boolean;
}

/** Resolved company board entry. */
export interface CompanyBoard {
  company: string;
  careersUrl: string;
  ats: string;
  status: string;
  resolvedAt: string;
}

/** Running/idle status returned by the agent supervisor control server. */
export interface AgentStatus {
  running: boolean;
  /** True between a cancel request and the run's exit — the run is stopping,
   * not still working. */
  cancelling: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastExitCode: number | null;
  /** The last run ended because it was cancelled. Its non-zero exit code is
   * expected, so it must not be reported as a failure. */
  lastCancelled: boolean;
}

/** Result of triggering a run via POST /api/agent/run. */
export interface AgentRunResult {
  started: boolean;
  running: boolean;
}

/** Result of stopping a run via POST /api/agent/cancel. `cancelled` is false
 * when there was nothing to cancel or a cancel was already under way. */
export interface AgentCancelResult {
  cancelled: boolean;
  running: boolean;
}

/** Configuration for the unattended job application agent. */
export interface AgentConfig {
  /** Autonomy: "off" runs nothing, "semi" queues what passes for approval,
   * "full" applies on its own. `enabled` is derived from this server-side and
   * is read-only. */
  mode: "off" | "semi" | "full";
  enabled: boolean;
  blockedCompanies: string[];
  runAt: string[];
  runDays: string[];
  /** IANA zone the `runAt` slots are wall-clock times in (default 'UTC'). */
  runTimezone: string;
  profiles: JobProfile[];
  /** Search criteria shared by every profile. */
  locationRules: LocationRule[];
  acceptedRoleTypes: string[];
  rejectedRoleTypes: string[];
  jobBoards: JobBoard[];
  targetCompanies: string[];
  cooldownDays: number | null;
  /** Per-window overrides; null inherits the legacy single cooldownDays. */
  cooldownDaysSameRole: number | null;
  cooldownDaysSameCompany: number | null;
  maxApplicationsPerRun: number | null;
  /** Discovery freshness window in days: only consider postings published
   * within this many days. null leaves it unset (the historical past-week
   * search filter); 0 disables the window entirely. */
  maxPostingAgeDays: number | null;
  /** Google dork search recency (d/w/m/y), applied as an after:<date> operator
   * in the query text; "none" means any time. */
  dorkRecency: DorkRecency;
  readonly companyBoards: CompanyBoard[];
}

export type DorkRecency = "d" | "w" | "m" | "y" | "none";

/** A partial patch of agent configuration; the PUT route merges only the
 * keys you send. Limited to what PUT /api/agent/config actually accepts
 * (truthcv/adapters/http/schemas/ AgentConfigUpdate) — `enabled` is derived server-side and
 * `companyBoards` is resolved server-side, so both 422 if sent. */
export type AgentConfigUpdate = Partial<
  Pick<
    AgentConfig,
    | "mode"
    | "blockedCompanies"
    | "runAt"
    | "runDays"
    | "runTimezone"
    | "profiles"
    | "locationRules"
    | "acceptedRoleTypes"
    | "rejectedRoleTypes"
    | "jobBoards"
    | "targetCompanies"
    | "cooldownDays"
    | "cooldownDaysSameRole"
    | "cooldownDaysSameCompany"
    | "maxApplicationsPerRun"
    | "maxPostingAgeDays"
    | "dorkRecency"
  >
>;

/** Provider identifier for connection status and routing. */
export type CardKey = "claude" | "codex" | "openrouter" | "ollama";

/** The mode literals the backend catalog emits (truthcv/integrations/connections/catalog.py CARDS).
 * The single source of truth for what a mode string can be — fixtures and
 * checks derive from this rather than hand-typing "apikey"/"url" elsewhere. */
export const CONNECTION_MODES = ["subscription", "apikey", "url"] as const;
export type ConnectionMode = (typeof CONNECTION_MODES)[number];

/** Status of a single provider connection. */
export interface ConnectionStatus {
  provider: CardKey | string;
  label: string;
  modes: ConnectionMode[];
  subscriptionConnected: boolean;
  apiKeyConnected: boolean;
  /** Stored subscription login was rejected and must be redone. While set,
   * `subscriptionConnected` is false. */
  reauthRequired?: boolean;
  authMode: string;
  expiresAt: number | null;
  connectedAt: number | null;
}

/** Response from GET /api/auth/status. */
export interface ConnectionList {
  encryptionAvailable: boolean;
  connections: ConnectionStatus[];
}

/** Result of starting a login flow for a provider. */
export interface StartLoginResult {
  flow: "paste-code" | "browser" | "device-code" | string;
  authUrl?: string | null;
  userCode?: string | null;
  verificationUri?: string | null;
  /** Poll cadence / lifetime for the device-code flow. */
  intervalSeconds?: number | null;
  expiresInSeconds?: number | null;
}

/** Response from POST /api/auth/{provider}/poll. */
export interface PollLoginResult {
  status: "pending" | "complete";
  /** Server-suggested updated interval after a `slow_down`. */
  intervalSeconds?: number | null;
  /** On complete: connection status fields. */
  connectedAt?: number | null;
  expiresAt?: number | null;
  scope?: string | null;
}

/** A routing choice for a task or agent — which model via which provider. */
export interface RouteChoice {
  connection: string;
  model: string;
  /** Chosen effort level for models that support it; omit or "" for provider default. */
  effort?: string;
}

/** Routing configuration for tasks and defaults. */
export interface Routing {
  tasks: Record<string, RouteChoice>;
  agent: RouteChoice | null;
  default: RouteChoice | null;
  /** Per-stage overrides (screening, extract); unset falls back to the agent model. */
  agentStages?: Record<string, RouteChoice | null>;
}

/** Partial PUT /api/routing body. A task entry (or `agent`/`default`) sent
 * explicitly as `null` clears that route rather than leaving it unchanged —
 * mirrors RoutingUpdate in truthcv/adapters/http/schemas/, which is why this isn't just
 * `Partial<Routing>`: `Routing.tasks` values are never null. */
export interface RoutingUpdate {
  tasks?: Record<string, RouteChoice | null>;
  agent?: RouteChoice | null;
  default?: RouteChoice | null;
  agentStages?: Record<string, RouteChoice | null>;
}

/** One host the agent could not get past a sign-in wall on. */
export type SigninQueueSite = {
  host: string;
  signinUrl: string;
  waiting: number;
  lastBlockedAt: string;
  companies: string[];
};

export type SigninQueue = { sites: SigninQueueSite[] };

/** State of the attended sign-in or assisted-apply session, if one is open. */
export type BrowserSession = {
  open: boolean;
  url: string | null;
  startedAt: string | null;
  evictDeadline: string | null;
  mode?: "signin" | "assisted" | null;
  screeningId?: string | null;
  phase?: "filling" | "waiting_for_operator" | "resuming" | "cancelled" | null;
  reason?: string | null;
  prompt?: string | null;
};

/** Response from POST /api/screenings/{id}/assisted-apply. */
export type AssistedApplyStartResult = {
  started: boolean;
  screeningId: string;
  url: string;
  session: BrowserSession;
};

/** Funnel counts over the screening store returned by GET /api/analytics/pipeline. */
export interface PipelineFunnel {
  total: number;
  evaluated: number;
  unreadable: number;
  passed: number;
  deferred: number;
  rejected: number;
  pendingApproval: number;
  approvedQueued: number;
  applied: number;
  operatorRejected: number;
}

/** One category/blocker count in the pipeline analytics payload. */
export interface AnalyticsCategoryCount {
  key: string;
  count: number;
}

/** Per-source screening-to-application conversion row. */
export interface SourceConversion {
  source: string;
  total: number;
  evaluated: number;
  surfaced: number;
  applied: number;
  unreadable: number;
}

/** Server-aggregated screening/discovery analytics from GET /api/analytics/pipeline. */
export interface PipelineAnalytics {
  days: number | null;
  funnel: PipelineFunnel;
  rejectionReasons: AnalyticsCategoryCount[];
  sources: SourceConversion[];
  screeningBlockers: AnalyticsCategoryCount[];
  activeApplyBlockers: AnalyticsCategoryCount[];
  screeningProfiles: Record<string, string>;
}
