/**
 * The provider-agnostic agent loop.
 *
 * This drives an unattended, overnight job-application agent that acts under a
 * real person's identity. That is precisely why the loop is built around a
 * HARD, caller-supplied turn cap and disciplined failure handling rather than a
 * "run until the model says stop" design: an unbounded loop, or a tool call
 * recovered from a truncated (and therefore possibly nonsensical) model
 * response executed for real, is a genuine operational hazard here, not a
 * theoretical one. Every provider and every MCP dependency is injected, so the
 * whole loop is exercisable with fakes and never has to touch a network.
 */

import type {
  ConversationMessage,
  HarnessEvent,
  ModelRequest,
  ProviderAdapter,
  StopReason,
  ToolCall,
  ToolResult,
} from './providers/types.js';
import { backoffDelay } from './providers/retry.js';
import type { McpClientPool } from './mcp/client.js';
import type { DiagnosticBoundary, DiagnosticPhase } from './diagnostics.js';
import {
  buildToolRegistry,
  executeToolCall,
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  BROWSER_SERVER_NAME,
  HARVEST_POSTINGS_TOOL_NAME,
  PAUSE_FOR_OPERATOR_TOOL_NAME,
  type RegisteredTool,
} from './tools.js';
import {
  compact,
  shouldCompact,
  planCompaction,
  renderDroppedTranscript,
  estimateConversationTokens,
  type CompactionConfig,
  type CompactionRecord,
  type TokenUsage,
} from './compaction.js';

/** An error event narrowed out of the {@link HarnessEvent} union. */
type ErrorEvent = Extract<HarnessEvent, { type: 'error' }>;

/** A terminal `done` event narrowed out of the {@link HarnessEvent} union. */
type DoneEvent = Extract<HarnessEvent, { type: 'done' }>;

/** Default cap on consecutive malformed-tool-call reflection retries. */
const DEFAULT_MAX_REFLECTIONS = 3;

/** Default ceiling on a single retry backoff, so a "retry in hours" fails fast. */
export const DEFAULT_MAX_RETRY_DELAY_MS = 300_000;

/**
 * Default cap on consecutive retryable-error retries within one turn. Capping
 * the DELAY alone is not enough: a provider that keeps returning a retryable
 * error (e.g. a sustained rate limit) would otherwise retry forever without
 * ever advancing a turn or a reflection, defeating the loop's own turn cap.
 */
export const DEFAULT_MAX_RETRIES = 12;

/**
 * Default cap on CONSECUTIVE compactions forced by a provider context-overflow
 * error. Reset by any turn that succeeds, because the thing worth stopping is
 * a conversation that will not shrink — not a long run that legitimately
 * overflows several times, which a 400-turn run on a small window will. Distinct from the retry cap: a retry resends the same request,
 * while this changes it, so the two must not share a budget.
 */
const DEFAULT_MAX_OVERFLOW_COMPACTIONS = 3;

/**
 * Default cap on CONSECUTIVE turns that produced nothing at all — no text and
 * no tool calls. Such a turn is a non-event, not a decision to stop, so the
 * loop nudges the model instead of ending; the cap is what stops a model that
 * answers every nudge with another nothing from spinning. Matches
 * {@link DEFAULT_MAX_REFLECTIONS}: both bound a model that has stopped
 * producing usable output.
 */
const DEFAULT_MAX_EMPTY_TURNS = 3;

/**
 * Default cap on how many non-browser tool calls one turn dispatches at once.
 * Conservative on purpose: the truthcv MCP server and its backing state are
 * shared, so this is concurrency headroom, not a target to max out.
 */
export const DEFAULT_TOOL_CONCURRENCY = 4;

/** Cap on generated tokens for the proactive-compaction summarizer request. */
const SUMMARY_MAX_TOKENS = 500;

/**
 * Ceiling on an accepted model-generated compaction summary, in characters.
 * Generous relative to {@link SUMMARY_MAX_TOKENS} (roughly 4 chars/token, so
 * ~2000 expected) so a normal reply is never rejected on length alone; a
 * reply past this is implausible for a ~500-token request and treated the
 * same as an adapter error — fall back to the mechanical summary.
 */
const MAX_MODEL_SUMMARY_CHARS = 4000;

/**
 * Default number of turns reserved at the end of the budget for the model to
 * wind up in.
 *
 * Without this the loop simply stops mid-action: the run's last observed
 * behaviour was a half-filled application form, abandoned with no account of
 * what was left undone. Two turns is enough to abandon cleanly and make the
 * closing tool calls, and cheap against any realistic cap.
 */
const DEFAULT_WRAP_UP_TURNS = 2;

/**
 * What the model is told when it enters the wrap-up window.
 *
 * Deliberately names no specific tool: this loop is provider- and
 * application-neutral, and the run's own prompt is what tells it which call
 * records a stopped run.
 */
const WRAP_UP_MESSAGE =
  'You are close to this run\'s turn limit and will be stopped shortly. Do NOT begin any new ' +
  'work, and do not start or continue filling in a form you cannot finish in the next turn or ' +
  'two. Abandon anything half-done, then make your closing tool calls now: record where you ' +
  'stopped and what you left unfinished, honestly, so the next run can pick it up.';

/**
 * The stop detail recorded when the empty-turn cap is what ended the run.
 *
 * Exported because cli.ts reports it to the operator: without it, a run killed
 * by a model that went silent and a run whose model merely forgot to call
 * `finish_run` write byte-identical reason files.
 */
export const EMPTY_TURN_STOP_DETAIL = 'model repeatedly returned no content and no tool calls';

/**
 * What the model is told after a turn that returned nothing at all.
 *
 * Written as an instruction rather than an error report: the model that
 * produced it is the one that has to act on it, and the only two acceptable
 * next moves are to close the run properly or to get on with the work. Names
 * `finish_run` because that call is what tells this deployment an outcome was
 * reported at all (see {@link LoopResult.finishRunExecuted}).
 */
function emptyTurnMessage(finishToolName: string): string {
  return (
    'Your last turn returned no content and no tool calls, so nothing happened. That is never a ' +
    `valid way to end. If you are finished, call ${finishToolName} now with an honest stopped_reason ` +
    'describing what you did and what you left undone. Otherwise, carry on: state the next step ' +
    'of your task and make the tool call it needs.'
  );
}

/**
 * Default cap on CONSECUTIVE turns that produced content but still ended the
 * run (`stopReason: 'end'`) without calling `finish_run`, each of which is
 * nudged instead of ended on — matching {@link DEFAULT_MAX_EMPTY_TURNS}'s
 * shape for a model that stops producing usable output. Distinct from that
 * counter because this only fires when there IS a `finish_run` tool the model
 * could have called and did not.
 */
export const DEFAULT_MAX_UNFINISHED_NUDGES = 2;

/** The finish tool the loop nudges/watches for when {@link LoopConfig.finishToolName}
 * is unset — today's single-session `finish_run`. */
export const DEFAULT_FINISH_TOOL_NAME = 'finish_run';

/**
 * The stop detail recorded when the unfinished-turn nudge cap is what ended
 * the run: the model kept ending turns without calling `finish_run` even
 * after being reminded to. Exported so cli.ts can name it as a distinct cause
 * from {@link EMPTY_TURN_STOP_DETAIL}.
 */
export const UNFINISHED_STOP_DETAIL = 'model ended the run without calling finish_run, even after being reminded';

function unfinishedStopDetail(finishToolName: string): string {
  if (finishToolName === DEFAULT_FINISH_TOOL_NAME) return UNFINISHED_STOP_DETAIL;
  return `model ended the run without calling ${finishToolName}, even after being reminded`;
}

/**
 * What the model is told after an "end" turn that left the session's finish
 * tool uncalled, while the run still has that tool available.
 */
function unfinishedTurnMessage(finishToolName: string): string {
  return (
    `Your last turn ended the run without calling ${finishToolName}. If work remains, make the next tool ` +
    `call. If you are finished, or unable to continue, call ${finishToolName} now with an honest ` +
    'stopped_reason describing what you did and what you left undone.'
  );
}

/**
 * Loop tuning. `maxTurns` is REQUIRED and is the hard cap: there is deliberately
 * no unbounded default, because this loop runs unattended overnight and must
 * stop on its own.
 */
export interface LoopConfig {
  /** Hard cap on completed turns. Required; no default — the loop must be bounded. */
  maxTurns: number;
  /** Cap on consecutive malformed-tool-call reflection retries. Defaults to 3. */
  maxConsecutiveReflections?: number;
  /** Ceiling on any single retry backoff delay, in ms. Defaults to {@link DEFAULT_MAX_RETRY_DELAY_MS} (300000). */
  maxRetryDelayMs?: number;
  /** Cap on CONSECUTIVE context-overflow compactions. Defaults to 3. */
  maxOverflowCompactions?: number;
  /** Cap on consecutive retryable-error retries within one turn. Defaults to {@link DEFAULT_MAX_CONSECUTIVE_RETRIES} (12). */
  maxConsecutiveRetries?: number;
  /** Cap on CONSECUTIVE turns that returned no content and no tool calls,
   * each of which is nudged rather than ended on. Defaults to 3. */
  maxConsecutiveEmptyTurns?: number;
  /** Cap on CONSECUTIVE "end" turns that left `finish_run` uncalled while a
   * `finish_run` tool is registered, each of which is nudged rather than
   * ended on. Defaults to {@link DEFAULT_MAX_UNFINISHED_NUDGES}. */
  maxUnfinishedNudges?: number;
  /**
   * Turns reserved at the end of `maxTurns` for the model to wind up in.
   * Defaults to 2. Zero disables the warning entirely — the loop then stops
   * mid-action as it did before.
   */
  wrapUpTurns?: number;
  /**
   * Cap on a single tool result's content, in characters. Defaults to
   * `DEFAULT_MAX_TOOL_RESULT_CHARS` (see tools.ts).
   */
  maxToolResultChars?: number;
  /**
   * Max non-browser tool calls one turn dispatches concurrently. Browser
   * calls always run one at a time regardless of this value — see
   * {@link BROWSER_SERVER_NAME}. Defaults to `DEFAULT_TOOL_CONCURRENCY` (4).
   */
  maxToolConcurrency?: number;
  /**
   * The tool name the loop treats as the run's outcome-reporting call — the
   * one it injects `turns_remaining` into before dispatch, nudges the model
   * to call, and watches for execution/refusal to decide `finishRunExecuted`
   * and the once-per-run refusal grace turn. Matches a bare or namespaced
   * (`*__<name>`) tool call. Defaults to {@link DEFAULT_FINISH_TOOL_NAME}
   * (`finish_run`) — per-channel-session harnesses set this to `finish_phase`
   * for every non-final session.
   */
  finishToolName?: string;
  /** Bare tool names neither advertised nor dispatchable in this session. */
  deniedTools?: readonly string[];
  /** True only in explicit Assisted Apply sessions, exposing `pause_for_operator`. */
  assistedMode?: boolean;
}

/**
 * The classes an {@link ErrorEvent} is bucketed into. The first three are the
 * retryable buckets; the rest are fatal and short-circuit the loop.
 */
export type ErrorClass =
  | 'authentication'
  | 'bad-request'
  | 'context-window-exceeded'
  | 'usage-limit'
  | 'rate-limit'
  | 'timeout'
  | 'service-unavailable'
  | 'unknown';

/**
 * The loop's own outcome. It widens the shared {@link StopReason} with
 * `turnCapReached`, the distinct result meaning the hard turn cap stopped the
 * loop while the model still wanted to keep going.
 */
export type LoopOutcome = StopReason | 'turnCapReached';

/** A loop-level progress event, distinct from a provider {@link HarnessEvent}. */
export interface LoopEvent {
  /** Discriminant marking this as a loop event to an `onEvent` consumer. */
  type: 'loopEvent';
  /** What happened. */
  kind:
    | 'compaction'
    | 'retry'
    | 'reflection'
    | 'emptyTurn'
    | 'unfinishedTurn'
    | 'compactionFloor'
    | 'turnCapReached'
    | 'wrapUp'
    | 'finishRunGrace'
    | 'stop';
  /** The turn number this event relates to, when applicable. */
  turn?: number;
  /** Human-readable detail for a log line. */
  detail?: string;
}

/** Everything {@link runLoop} needs, all injectable for testing. */
export interface RunLoopOptions {
  /** The provider adapter to call each turn. */
  adapter: ProviderAdapter;
  /** The MCP client pool tool calls dispatch through. */
  pool: McpClientPool;
  /** The system prompt sent on every request. */
  systemPrompt: string;
  /** The starting conversation history. */
  initialMessages: ConversationMessage[];
  /** Loop tuning, including the required hard turn cap. */
  config: LoopConfig;
  /** Optional compaction tuning; compaction runs only with a real contextWindow. */
  compactionConfig?: CompactionConfig;
  /**
   * The `screen_posting` built-in's own provider adapter, threaded explicitly
   * down to {@link executeToolCall}'s screen_posting branch — never read from
   * any module-level state. Undefined means "not configured": screen_posting
   * then returns an isError result rather than throwing.
   */
  screeningAdapter?: ProviderAdapter;
  /** Optional per-event hook so a CLI can stream progress. Never required. */
  onEvent?: (event: HarnessEvent | LoopEvent) => void;
  /** Separate metadata-only execution boundary; failures are ignored. */
  onDiagnostic?: (event: DiagnosticBoundary) => void;
  /** Injectable sleep so tests need not wait on real timers. Defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/** The loop's final result. */
export interface LoopResult {
  /** Why the loop stopped, possibly the loop-specific `turnCapReached`. */
  stopReason: LoopOutcome;
  /** The full conversation history at termination. */
  messages: ConversationMessage[];
  /** How many turns completed. */
  turns: number;
  /**
   * Whether the run EXECUTED `finish_run` successfully at least once.
   *
   * The prompt requires that call before the agent exits, including when it
   * stops early, and nothing else can tell an abandoned run from a finished
   * one: a model that started a run, made two calls and then emitted an empty
   * turn ends the loop with `stopReason === 'end'` exactly as a genuinely idle
   * day does. Such a run was recorded as "completed" with every counter at zero
   * while it had in fact abandoned three approved applications, so the CLI
   * treats a clean end without this flag as a failure.
   *
   * Execution is what counts, not the appearance of a call in the transcript.
   * A call recovered from a truncated (`length`) response is pushed into the
   * history but deliberately never run (see {@link handleLength}), and a call
   * that errored closed nothing either — both leave the run just as abandoned.
   * Latching it here also survives compaction dropping the message that carried
   * the call.
   */
  finishRunExecuted: boolean;
}

/** Mutable state threaded through the loop's helpers. */
interface LoopState {
  messages: ConversationMessage[];
  turns: number;
  reflections: number;
  retries: number;
  /** The provider's own token count for the last request it answered, and how
   * many messages that count covered — so the next check can add an estimate
   * for what has been appended since rather than re-guessing the whole log. */
  usage?: TokenUsage;
  usageCoveredMessages: number;
  /** Consecutive compactions forced by a provider context-overflow error,
   * bounded so a conversation that will not shrink cannot loop forever. Reset
   * by any successful turn. */
  overflowCompactions: number;
  /** CONSECUTIVE turns that produced no content and no tool calls. Counted
   * here rather than reset with `retries`/`reflections` in applyDone(),
   * because every empty turn arrives as its own `done` event — resetting it
   * there would clear the count on the very events it exists to count and put
   * the cap out of reach. */
  emptyTurns: number;
  /** Whether the wrap-up instruction has already been delivered, so entering
   * the window repeatedly cannot append it on every remaining turn. */
  wrapUpSent: boolean;
  /** Whether `finish_run` has been executed successfully at least once — see
   * {@link LoopResult.finishRunExecuted}. Latched at the execution choke point
   * rather than derived from the transcript afterwards. */
  finishRunExecuted: boolean;
  /** CONSECUTIVE "end" turns that left `finish_run` uncalled while a
   * `finish_run` tool is registered. Reset whenever tools actually execute
   * (see {@link continueWithTools}), mirroring `emptyTurns`. */
  unfinishedNudges: number;
  /** The turn number the last PROACTIVE compaction happened on, if any — used
   * to detect back-to-back proactive compactions (see {@link applyCompaction}).
   * Never set by the reactive overflow path in {@link compactAndRetry}. */
  lastProactiveCompactionTurn?: number;
  /** Whether the `compactionFloor` event has already been emitted once this
   * run — a third (or later) back-to-back proactive compaction still falls
   * back to the mechanical summary, but must not report the floor again. */
  compactionFloorReported?: boolean;
  /** Set once a PROACTIVE compaction still leaves the conversation over the
   * trigger (pinned lead + kept tail alone exceed it) — the floor has been
   * reached and further proactive compactions can only re-fire every turn
   * for no gain. {@link maybeCompact} short-circuits while this is set.
   * Never touched by the reactive overflow path in {@link compactAndRetry}. */
  proactiveCompactionSuspended?: boolean;
  /** Whether the one-time grace turn for a refused `finish_run` on the cap
   * turn has already been granted — bounded to once per run so a model that
   * keeps erroring `finish_run` cannot extend the budget indefinitely. */
  finishRunGraceUsed: boolean;
}

/** Per-iteration context handed to the outcome handlers. */
interface LoopContext {
  pool: McpClientPool;
  registry: RegisteredTool[];
  config: LoopConfig;
  /** Present only when the operator stated a context window; the reactive
   * overflow path works without it, since compact() needs no window. */
  compactionConfig?: CompactionConfig;
  /** The `screen_posting` built-in's own provider adapter; see
   * {@link RunLoopOptions.screeningAdapter}. */
  screeningAdapter?: ProviderAdapter;
  onEvent?: (event: HarnessEvent | LoopEvent) => void;
  diagnostic: DiagnosticTimer;
  sleep: (ms: number) => Promise<void>;
}

/** The outcome of consuming one adapter response to its terminal event. */
type TurnOutcome = { kind: 'done'; done: DoneEvent } | { kind: 'error'; error: ErrorEvent };

/**
 * Classify an error event into an {@link ErrorClass}.
 *
 * A retryable event is one of the retryable buckets (defaulting to
 * `service-unavailable`); a non-retryable one is a fatal bucket (defaulting to
 * `bad-request`). The message string only narrows within the retryability the
 * adapter already declared.
 */
export function classifyError(event: ErrorEvent): ErrorClass {
  const msg = event.message.toLowerCase();
  return event.retryable ? classifyRetryable(msg) : classifyFatal(msg);
}

/** Narrow a retryable error message to its bucket. */
function classifyRetryable(msg: string): ErrorClass {
  if (msg.includes('rate limit') || msg.includes('429')) return 'rate-limit';
  if (msg.includes('timeout')) return 'timeout';
  return 'service-unavailable';
}

/**
 * Wordings providers actually use to say the request was too long.
 *
 * Matched on the message because that is all a 400 gives us — the status is
 * shared with every other malformed request. Deliberately broader than the
 * single word "context": Anthropic says "prompt is too long: N tokens > M
 * maximum", which contains neither "context" nor "too many tokens", so the
 * obvious check misses the one provider this deployment uses by default.
 *
 * Every alternative is anchored to a phrase a provider writes about its own
 * limits, never a bare noun. The matched string carries up to 300 characters
 * of the provider's body, and a validation error routinely quotes the request
 * — which for this agent is scraped job-posting text, i.e. arbitrary prose
 * that can contain "context window" by coincidence.
 *
 * The two errors are not symmetric. A miss ends the run on a fatal
 * bad-request. A false positive discards conversation history — irreversibly,
 * up to the consecutive cap — and then ends the run anyway, having told the
 * operator the context was too long when it was not. So the bar for adding an
 * alternative here is a phrase that cannot appear in a posting.
 */
const OVERFLOW_MESSAGE =
  /prompt is too long|maximum context length|context[\s_-]?length exceeded|context_length_exceeded|maximum.{0,20}context window|too many tokens|exceeds the maximum number of tokens|input token count (?:exceeds|too large)/i;

/** Narrow a non-retryable error message to its bucket. */
function classifyFatal(msg: string): ErrorClass {
  if (msg.includes('auth') || msg.includes('401') || msg.includes('403')) return 'authentication';
  if (OVERFLOW_MESSAGE.test(msg)) return 'context-window-exceeded';
  if (msg.includes('usage limit') || msg.includes('quota')) return 'usage-limit';
  return 'bad-request';
}

/** Whether an {@link ErrorClass} is worth retrying with backoff. */
export function isRetryable(cls: ErrorClass): boolean {
  return cls === 'rate-limit' || cls === 'timeout' || cls === 'service-unavailable';
}

export { backoffDelay };

/** Own operation IDs locally; never pass provider strings through telemetry. */
class DiagnosticTimer {
  private nextId = 0;
  constructor(private readonly callback?: (event: DiagnosticBoundary) => void) {}

  private send(event: DiagnosticBoundary): void {
    try { this.callback?.(event); } catch { /* telemetry must not affect the run */ }
  }

  async time<T>(phase: DiagnosticPhase, work: () => Promise<T>, metadata: Partial<DiagnosticBoundary> = {},
    failed: (result: T) => boolean = () => false): Promise<T> {
    const operationId = `op_${++this.nextId}`;
    const base = { operationId, phase, ...metadata };
    this.send({ ...base, status: 'start' });
    let status: 'success' | 'error' = 'error';
    try {
      const result = await work();
      status = failed(result) ? 'error' : 'success';
      return result;
    } finally {
      this.send({ ...base, status });
    }
  }
}

/**
 * Run the agent loop to termination.
 *
 * Each turn re-reads the live MCP tool list (so a reconnected server becomes
 * usable mid-run), optionally compacts, sends one request, and dispatches on
 * the terminal event. Returns the final {@link LoopResult}; never loops without
 * a bound.
 */
export async function runLoop(opts: RunLoopOptions): Promise<LoopResult> {
  const { adapter, pool, systemPrompt, initialMessages, config, compactionConfig, onEvent, screeningAdapter } = opts;
  const sleep = opts.sleep ?? defaultSleep;
  const diagnostic = new DiagnosticTimer(opts.onDiagnostic);
  const state: LoopState = {
    messages: [...initialMessages],
    turns: 0,
    reflections: 0,
    retries: 0,
    usageCoveredMessages: 0,
    overflowCompactions: 0,
    emptyTurns: 0,
    wrapUpSent: false,
    finishRunExecuted: false,
    finishRunGraceUsed: false,
    unfinishedNudges: 0,
  };
  while (true) {
    const registry = await diagnostic.time(
      'registry_refresh',
      () => refreshRegistry(pool, config.deniedTools, config.assistedMode),
      { turn: state.turns },
    );
    state.messages = await maybeCompact(state, compactionConfig, adapter, onEvent, diagnostic);
    const tools = registry.map((r) => r.definition);
    const request: ModelRequest = { systemPrompt, messages: state.messages, tools };
    const sentMessageCount = state.messages.length;
    const { outcome, usage } = await diagnostic.time('model', () => runOneTurn(adapter, request, onEvent),
      { turn: state.turns, retryAttempt: state.retries }, (reply) => reply.outcome.kind === 'error');
    if (usage) {
      // Anchor the next estimate: this count describes exactly the messages
      // that were sent, so only what is appended after it needs estimating.
      state.usage = usage;
      state.usageCoveredMessages = sentMessageCount;
    }
    const result = await applyOutcome(outcome, state, {
      pool,
      registry,
      config,
      compactionConfig,
      screeningAdapter,
      onEvent,
      diagnostic,
      sleep,
    });
    if (result) return result;
  }
}

/** Refresh the live tool list and build a fresh registry for this turn. */
async function refreshRegistry(
  pool: McpClientPool,
  deniedTools?: readonly string[],
  assistedMode: boolean = false,
): Promise<RegisteredTool[]> {
  await pool.refreshTools();
  return buildToolRegistry(pool.listTools(), deniedTools, assistedMode);
}

/**
 * Apply compaction before sending, but only when a real context window is set.
 *
 * The window is the operator's to state, or cli.ts's own conservative
 * fallback when they state none — see `resolveCompactionConfig` there.
 * Compaction always runs against a real number now; the escape hatch that
 * disables it entirely lives one level down, in {@link shouldCompact}'s own
 * falsy-window check, for a caller (e.g. a test) that passes none at all.
 *
 * Only the messages appended since the provider's last count are estimated;
 * the counted prefix uses the provider's own number.
 *
 * Async because compacting here (unlike the reactive path) asks `adapter` for
 * a model-generated summary of what is about to be dropped — see {@link
 * applyCompaction}.
 */
async function maybeCompact(
  state: LoopState,
  config: CompactionConfig | undefined,
  adapter: ProviderAdapter,
  onEvent: ((event: HarnessEvent | LoopEvent) => void) | undefined,
  diagnostic: DiagnosticTimer,
): Promise<ConversationMessage[]> {
  if (!config || !config.contextWindow) return state.messages;
  if (state.proactiveCompactionSuspended) return state.messages;
  const untracked = state.messages.slice(state.usageCoveredMessages);
  if (!shouldCompact(untracked, state.usage, config)) return state.messages;
  return diagnostic.time('compaction', () => applyCompaction(state, config, adapter, onEvent, 'approaching the context window'), { turn: state.turns });
}

/**
 * Ask the model to summarize the turns compaction is about to drop, for a
 * denser synthetic message than {@link compact}'s own mechanical
 * count-and-tool-names text.
 *
 * Deliberately isolated: an isolated, no-tools, bounded-transcript request
 * that can never recurse into compaction and never sees anything beyond the
 * dropped turns themselves — never the live, still-growing conversation that
 * triggered compaction in the first place, which is exactly the thing that
 * could itself overflow. Returns undefined (never throws) on any adapter
 * error, an empty reply, or a reply implausibly long for a summary — the
 * caller falls back to the mechanical summary in every one of those cases, so
 * asking the model can only ever do as well as before, never worse.
 */
async function summarizeDropped(adapter: ProviderAdapter, dropped: ConversationMessage[]): Promise<string | undefined> {
  const transcript = renderDroppedTranscript(dropped);
  const request: ModelRequest = {
    systemPrompt: '',
    messages: [
      {
        role: 'user',
        content: `Summarize these dropped agent turns: key facts, decisions made, URLs/postings handled, and pending state.\n\n${transcript}`,
      },
    ],
    tools: [],
    maxTokens: SUMMARY_MAX_TOKENS,
  };
  let text = '';
  try {
    for await (const event of adapter.sendMessage(request)) {
      if (event.type === 'error') return undefined;
      if (event.type === 'done') {
        text = event.message.content;
        break;
      }
    }
  } catch {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_SUMMARY_CHARS) return undefined;
  return trimmed;
}

/**
 * Suspend proactive compaction (once) and emit 'compactionFloor' (once,
 * guarded by compactionFloorReported) when a compaction has landed at its
 * floor — either by the messages estimate still exceeding the trigger, or
 * by having fired back-to-back with the previous one.
 */
function suspendAtFloor(
  state: LoopState,
  config: CompactionConfig,
  onEvent: ((event: HarnessEvent | LoopEvent) => void) | undefined,
): void {
  state.proactiveCompactionSuspended = true;
  if (state.compactionFloorReported) return;
  onEvent?.(
    loopEvent(
      'compactionFloor',
      state.turns,
      `context window in use: ${config.contextWindow} — proactive compaction suspended`,
    ),
  );
  state.compactionFloorReported = true;
}

/**
 * Compact, reset the usage anchor, and report it. PROACTIVE path only — the
 * reactive path (`compactAndRetry`) compacts mechanically and never reaches
 * here, because it fires exactly when the context has just overflowed, the
 * one moment a model call to describe what is being dropped is itself at
 * greatest risk of overflowing; `compactAndRetry` has no `adapter` reference
 * at all, which makes that structural rather than a flag to remember.
 *
 * The anchor must be dropped here: the provider's last count described a
 * conversation that no longer exists, and carrying it forward would keep
 * re-triggering against a prefix that has been thrown away.
 */
async function applyCompaction(
  state: LoopState,
  config: CompactionConfig,
  adapter: ProviderAdapter,
  onEvent: ((event: HarnessEvent | LoopEvent) => void) | undefined,
  why: string,
): Promise<ConversationMessage[]> {
  // Back-to-back proactive compactions mean the last one did not buy enough
  // headroom to survive a single turn — the conversation is at its floor.
  // Asking the model to summarize again there is wasted work (another request
  // against the same tight budget), so fall back straight to the mechanical
  // summary instead.
  const atFloor = state.lastProactiveCompactionTurn === state.turns - 1;
  const plan = planCompaction(state.messages);
  const summaryText = plan && !atFloor ? await summarizeDropped(adapter, plan.dropped) : undefined;
  const { messages: compacted, record } = compact(state.messages, config, summaryText);
  if (record) {
    state.usage = undefined;
    state.usageCoveredMessages = 0;
    onEvent?.(loopEvent('compaction', state.turns, `${why}: ${record.summary}`));
    // Suspend proactive compaction once it can no longer help, on either of
    // two signals: (1) the pinned lead plus the kept tail alone still exceed
    // the trigger by the messages estimate alone, or (2) this compaction
    // followed immediately on the heels of the previous one (atFloor) —
    // which covers provider-reported usage overhead (system prompt + tool
    // schemas counted in inputTokens but not in the messages estimate) that
    // compaction cannot remove, and which would otherwise keep re-firing
    // every turn without ever showing up in the messages-only check.
    if (shouldCompact(compacted, undefined, config) || atFloor) {
      suspendAtFloor(state, config, onEvent);
    }
    state.lastProactiveCompactionTurn = state.turns;
  }
  return compacted;
}

/** Consume one adapter response, forwarding events, to its terminal event. */
async function runOneTurn(
  adapter: ProviderAdapter,
  request: ModelRequest,
  onEvent?: (event: HarnessEvent | LoopEvent) => void,
): Promise<{ outcome: TurnOutcome; usage?: TokenUsage }> {
  let terminal: TurnOutcome | undefined;
  let usage: TokenUsage | undefined;
  for await (const event of adapter.sendMessage(request)) {
    onEvent?.(event);
    if (event.type === 'done') terminal = { kind: 'done', done: event };
    else if (event.type === 'error') terminal = { kind: 'error', error: event };
    else if (event.type === 'usage') usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
  }
  if (terminal) return { outcome: terminal, usage };
  return {
    outcome: { kind: 'error', error: { type: 'error', message: 'Adapter ended without a terminal event', retryable: false } },
    usage,
  };
}

/** Dispatch a terminal outcome; a returned result ends the loop. */
async function applyOutcome(
  outcome: TurnOutcome,
  state: LoopState,
  ctx: LoopContext,
): Promise<LoopResult | undefined> {
  if (outcome.kind === 'error') return applyError(outcome.error, state, ctx);
  return applyDone(outcome.done, state, ctx);
}

/**
 * Handle an error event: reflect on a malformed tool call, back off and retry a
 * retryable error, or short-circuit a fatal one.
 */
async function applyError(error: ErrorEvent, state: LoopState, ctx: LoopContext): Promise<LoopResult | undefined> {
  if (isMalformedToolCall(error)) return reflect(error, state, ctx);
  const cls = classifyError(error);
  if (cls === 'context-window-exceeded') return compactAndRetry(state, ctx);
  if (!isRetryable(cls)) return finish('error', state, ctx, `non-retryable error: ${cls}`);
  const maxRetries = ctx.config.maxConsecutiveRetries ?? DEFAULT_MAX_RETRIES;
  if (state.retries >= maxRetries) return finish('error', state, ctx, 'retry limit exceeded');
  await backoff(state, ctx, error);
  return undefined;
}

/**
 * Whether a reactive compaction actually made the next request smaller.
 *
 * Fewer messages or a new elision is progress. So is a same-count compaction
 * that shrank the estimated size — one long message folded into a short
 * summary — UNLESS everything it dropped was an earlier `[compaction]`
 * summary: re-summarising a summary cannot free meaningful room, and
 * resending that would spin until the overflow budget ran out.
 */
function compactionShrank(
  before: ConversationMessage[],
  after: ConversationMessage[],
  record: CompactionRecord,
): boolean {
  if (after.length < before.length || (record.elidedToolResultCount ?? 0) > 0) return true;
  const dropped = planCompaction(before)?.dropped ?? [];
  const onlySummaries = dropped.every((m) => m.role === 'system' && m.content.startsWith('[compaction]'));
  return !onlySummaries && estimateConversationTokens(after) < estimateConversationTokens(before);
}

/**
 * Compact in response to the provider saying the context is too long, and let
 * the loop resend the same turn.
 *
 * This is the path that works on every provider without any configuration:
 * the verdict comes from the provider, so no context-window number is needed
 * and no estimate can be wrong. It is also the only cover for a run whose
 * window the operator did not state, and the backstop for one whose estimate
 * ran under — which it will, because the estimate is roughly four characters
 * per token and this agent's history is dense JSON tool results and page
 * snapshots, where that under-reports.
 *
 * Two bounds, because a conversation that cannot shrink must not spin: a cap
 * on how many times one run may do this, and a check that the compaction
 * actually removed something. Without the second, a history already at its
 * floor — the pinned instructions plus the recent turns — would resend a
 * byte-identical oversized request forever.
 */
async function compactAndRetry(state: LoopState, ctx: LoopContext): Promise<LoopResult | undefined> {
  const max = ctx.config.maxOverflowCompactions ?? DEFAULT_MAX_OVERFLOW_COMPACTIONS;
  if (state.overflowCompactions >= max) {
    return finish('error', state, ctx, 'context overflow persisted after compaction');
  }
  const { messages: compacted, record } = await ctx.diagnostic.time('compaction',
    async () => compact(state.messages, ctx.compactionConfig ?? { contextWindow: 0 }), { turn: state.turns });
  // Checked before anything is reported or reset: a compaction that removed
  // nothing must not appear in the run log, and must not clear the usage
  // anchor on its way out. A null record means nothing was left to compact
  // at all. But a non-null record is not automatically progress either: a
  // second pass over already-elided content, or a pass at the compaction
  // floor that finds nothing new to drop or elide, can still return a record
  // whose message count and content are byte-identical to what was just
  // sent — resending that would spin forever. See compactionShrank for what
  // counts as progress.
  if (!record || !compactionShrank(state.messages, compacted, record)) {
    return finish('error', state, ctx, 'context overflow with nothing left to compact');
  }
  state.messages = compacted;
  state.usage = undefined;
  state.usageCoveredMessages = 0;
  state.overflowCompactions += 1;
  ctx.onEvent?.(
    loopEvent('compaction', state.turns, `provider reported the context was too long: ${record.summary}`),
  );
  return undefined;
}

/**
 * Feed a malformed-tool-call error back as a user turn and retry, bounded by
 * `maxConsecutiveReflections` so the loop cannot spin forever on a confused
 * model.
 */
function reflect(error: ErrorEvent, state: LoopState, ctx: LoopContext): LoopResult | undefined {
  state.reflections += 1;
  const max = ctx.config.maxConsecutiveReflections ?? DEFAULT_MAX_REFLECTIONS;
  if (state.reflections > max) return finish('error', state, ctx, 'reflection limit exceeded');
  state.messages.push({ role: 'user', content: reflectionMessage(error) });
  ctx.onEvent?.(loopEvent('reflection', state.turns, error.message));
  return undefined;
}

/**
 * Wait out a capped backoff for a retryable error; the turn is not advanced.
 *
 * A provider that sent `Retry-After` knows when its own limit resets and we do
 * not, so its number wins over the computed curve — still clamped by
 * `maxRetryDelayMs`, because a header asking for four hours must not park an
 * unattended run for four hours.
 */
async function backoff(state: LoopState, ctx: LoopContext, error: ErrorEvent): Promise<void> {
  const cap = ctx.config.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const asked = error.retryAfterMs;
  const delay = asked === undefined ? backoffDelay(state.retries, cap) : Math.min(asked, cap);
  const source = asked === undefined ? '' : ' (provider Retry-After)';
  state.retries += 1;
  ctx.onEvent?.(loopEvent('retry', state.turns, `retrying after ${Math.round(delay)}ms${source}`));
  await ctx.diagnostic.time('backoff', () => ctx.sleep(delay),
    { turn: state.turns, retryAttempt: state.retries, delayMs: Math.round(delay) });
}

/** Handle a `done` event by advancing the turn and dispatching its stop reason. */
async function applyDone(done: DoneEvent, state: LoopState, ctx: LoopContext): Promise<LoopResult | undefined> {
  state.retries = 0;
  state.reflections = 0;
  // A turn the provider accepted proves the conversation fits, so the overflow
  // budget starts again. Left as a lifetime count it would kill a long run
  // that legitimately overflows every N turns on a small window — which is the
  // shape of a 400-turn run, not a fault.
  state.overflowCompactions = 0;
  // Unlike the resets above, the empty-turn count is conditional: it counts
  // CONSECUTIVE empty turns, and every one of those is itself a `done` event.
  // Only a turn that actually produced something breaks the run.
  if (!isEmptyTurn(done.message)) state.emptyTurns = 0;
  state.turns += 1;
  state.messages.push(done.message);
  return dispatchStopReason(done, state, ctx);
}

/** Route a `done` event to the handler for its stop reason. */
async function dispatchStopReason(done: DoneEvent, state: LoopState, ctx: LoopContext): Promise<LoopResult | undefined> {
  switch (done.stopReason) {
    case 'end':
      return handleEnd(done, state, ctx);
    case 'toolCalls':
      return continueWithTools(done, state, ctx);
    case 'length':
      return handleLength(done, state, ctx);
    default:
      return finish(done.stopReason, state, ctx, `stop reason: ${done.stopReason}`);
  }
}

/**
 * Handle a turn the model ended.
 *
 * A turn carrying neither text nor tool calls did not decide anything: it is a
 * non-event, and treating it as a deliberate finish is what abandoned a run
 * after six turns with three approved applications untouched. So the model is
 * told what happened and the loop continues, bounded by
 * `maxConsecutiveEmptyTurns`.
 *
 * The nudge is withheld once `finish_run` has executed, and that condition is
 * load-bearing: the run has already reported its outcome, so an empty turn
 * there means the model simply had nothing left to say. Prompting it onward
 * could restart work that is finished and submit duplicate job applications
 * under a real person's name.
 */
/** True when `registry` carries a `finish_run` tool the model could call —
 * the built-in's own or an MCP server's namespaced one. */
function hasFinishRunTool(registry: RegisteredTool[], finishToolName: string): boolean {
  return registry.some((tool) => tool.toolName === finishToolName || tool.namespacedName.endsWith(`__${finishToolName}`));
}

/** Whether `call.name` is the configured finish tool, bare or namespaced
 * (`*__<name>`). Shared by injection, execution-latching and refusal checks
 * so all three agree on what "the finish tool" means for this run. */
function isFinishToolCall(name: string, finishToolName: string): boolean {
  return name === finishToolName || name.endsWith(`__${finishToolName}`);
}

function handleEnd(done: DoneEvent, state: LoopState, ctx: LoopContext): LoopResult | undefined {
  // Once finish_run has executed successfully, any further "end" turn —
  // empty or not — is a genuine stop: nudging the model to call it again
  // would be pointless and risks a duplicate action under a real identity.
  if (state.finishRunExecuted) {
    return finish('end', state, ctx, 'model ended the turn');
  }
  const finishToolName = ctx.config.finishToolName ?? DEFAULT_FINISH_TOOL_NAME;
  if (!isEmptyTurn(done.message)) {
    // A run with no finish_run tool registered at all has nothing to nudge
    // it towards.
    if (!hasFinishRunTool(ctx.registry, finishToolName)) {
      return finish('end', state, ctx, 'model ended the turn');
    }
    state.unfinishedNudges += 1;
    const maxUnfinished = ctx.config.maxUnfinishedNudges ?? DEFAULT_MAX_UNFINISHED_NUDGES;
    if (state.unfinishedNudges > maxUnfinished) {
      return finish('end', state, ctx, unfinishedStopDetail(finishToolName));
    }
    state.messages.push({ role: 'user', content: unfinishedTurnMessage(finishToolName) });
    ctx.onEvent?.(
      loopEvent('unfinishedTurn', state.turns, `unfinished turn ${state.unfinishedNudges} of ${maxUnfinished} — nudged the model`),
    );
    return capOrContinue(state, ctx);
  }
  state.emptyTurns += 1;
  const max = ctx.config.maxConsecutiveEmptyTurns ?? DEFAULT_MAX_EMPTY_TURNS;
  // 'end', not 'error': nothing failed at the provider, the model just stopped
  // producing. cli.ts's report() maps a clean 'end' with finishRunExecuted
  // false to the non-zero "unfinished run" exit code, which is exactly what
  // this is; calling it an error would misreport it as a provider failure.
  if (state.emptyTurns > max) {
    return finish('end', state, ctx, EMPTY_TURN_STOP_DETAIL);
  }
  state.messages.push({ role: 'user', content: emptyTurnMessage(finishToolName) });
  ctx.onEvent?.(loopEvent('emptyTurn', state.turns, `empty turn ${state.emptyTurns} of ${max} — nudged the model`));
  // Through capOrContinue like every other continuation: a nudged turn still
  // costs a provider request, so it must be held to `maxTurns` and must report
  // `turnCapReached` when it is the turn that meets the cap.
  return capOrContinue(state, ctx);
}

/** Whether a turn produced nothing usable at all: no text, no tool calls. */
function isEmptyTurn(message: ConversationMessage): boolean {
  return message.content.trim() === '' && (message.toolCalls?.length ?? 0) === 0;
}

/** Execute every tool call this turn requested, then continue or hit the cap. */
async function continueWithTools(done: DoneEvent, state: LoopState, ctx: LoopContext): Promise<LoopResult | undefined> {
  const calls = done.message.toolCalls ?? [];
  injectTurnsRemaining(calls, state, ctx);
  const results = await executeTurnToolCalls(
    ctx.pool,
    calls,
    ctx.registry,
    ctx.config.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS,
    ctx.config.maxToolConcurrency ?? DEFAULT_TOOL_CONCURRENCY,
    ctx.screeningAdapter,
    ctx.diagnostic,
    state.turns,
    ctx.config.deniedTools,
    ctx.config.assistedMode,
  );
  state.messages.push(toolResultsMessage(results));
  // Latch the run's outcome-reporting call here, at the only place a tool is
  // actually run: an emitted call proves nothing, since a call recovered from a
  // truncated response is pushed into the history and then failed unexecuted by
  // handleLength(), and an errored call closed no run either.
  if (!state.finishRunExecuted) state.finishRunExecuted = executedFinishRun(calls, results, ctx.config.finishToolName ?? DEFAULT_FINISH_TOOL_NAME);
  maybeGrantFinishRunGrace(calls, results, state, ctx);
  // Tools actually ran this turn, so any prior unfinished-turn nudges are
  // moot — the model is doing work again, not repeatedly ending with nothing
  // done. Mirrors emptyTurns resetting on the first non-empty turn.
  state.unfinishedNudges = 0;
  return capOrContinue(state, ctx);
}

/**
 * Harness-owned: before dispatch, stamp every call to `finish_run` or
 * `finish_phase` (bare or namespaced `*__<name>`) with how many turns
 * remain, so the server's coverage guard knows whether it may still hold the
 * run open. Both are stamped regardless of which one is this session's
 * *configured* finish tool: a per-channel session's model may legitimately
 * call the other (e.g. a `finish_phase` session's model calling `finish_run`
 * because it believes the run is over), and that call still needs an honest
 * turns_remaining for the guard to reason about. This OVERWRITES any
 * `turns_remaining` value the model supplied — the model has no reliable way
 * to know the harness's own turn budget, and a stale or fabricated value
 * would defeat the guard.
 */
function injectTurnsRemaining(calls: ToolCall[], state: LoopState, ctx: LoopContext): void {
  const turnsRemaining = ctx.config.maxTurns - state.turns;
  for (const call of calls) {
    if (isFinishToolCall(call.name, 'finish_run') || isFinishToolCall(call.name, 'finish_phase')) {
      call.arguments = { ...call.arguments, turns_remaining: turnsRemaining };
    }
  }
}

/**
 * Grant a single extra turn when `finish_run` was refused on the very turn
 * that reached the hard cap — the server's discovery-coverage guard rejects a
 * first `finish_run` call but always accepts the retry, so without this a run
 * caught on the cap turn could never close itself. Bounded to once per run by
 * {@link LoopState.finishRunGraceUsed}.
 */
function maybeGrantFinishRunGrace(calls: ToolCall[], results: ToolResult[], state: LoopState, ctx: LoopContext): void {
  if (state.finishRunExecuted || state.finishRunGraceUsed) return;
  if (state.turns < ctx.config.maxTurns) return;
  if (!refusedFinishRun(calls, results, ctx.config.finishToolName ?? DEFAULT_FINISH_TOOL_NAME)) return;
  state.finishRunGraceUsed = true;
  ctx.onEvent?.(loopEvent('finishRunGrace', state.turns, 'finish_run was refused on the last turn — granted one extra turn'));
}

/**
 * Handle a TRUNCATED response. Tool calls recovered from a `length` stop are
 * never executed — their arguments may be incomplete and unsafe — so each is
 * failed with an error result and fed back. With no tool calls this is just a
 * truncated answer and the loop stops.
 */
async function handleLength(done: DoneEvent, state: LoopState, ctx: LoopContext): Promise<LoopResult | undefined> {
  const calls = done.message.toolCalls ?? [];
  if (calls.length === 0) return finish('length', state, ctx, 'truncated response, no tool calls');
  const results = calls.map(failTruncated);
  state.messages.push(toolResultsMessage(results));
  ctx.onEvent?.(loopEvent('stop', state.turns, 'truncated tool calls failed without execution'));
  return capOrContinue(state, ctx);
}

/** Stop with `turnCapReached` if the hard cap is now met, else continue —
 * warning the model once when it enters the wrap-up window. */
function capOrContinue(state: LoopState, ctx: LoopContext): LoopResult | undefined {
  const effectiveMaxTurns = ctx.config.maxTurns + (state.finishRunGraceUsed ? 1 : 0);
  if (state.turns >= effectiveMaxTurns) {
    ctx.onEvent?.(loopEvent('turnCapReached', state.turns, `hard turn cap of ${effectiveMaxTurns} reached`));
    return {
      stopReason: 'turnCapReached',
      messages: state.messages,
      turns: state.turns,
      finishRunExecuted: state.finishRunExecuted,
    };
  }
  maybeWarnWrapUp(state, ctx);
  return undefined;
}

/**
 * Tell the model once that it is nearly out of turns.
 *
 * Delivered as its own user message rather than as text on the tool-results
 * message: the Anthropic Messages API requires a `tool_use` to be answered by
 * `tool_result` blocks immediately after, so text sharing that message ahead of
 * them is a 400. A separate following message is accepted.
 *
 * The warning does not extend the budget — `maxTurns` still stops the loop. It
 * only buys the model notice, so its last turns are a deliberate wind-down
 * instead of an arbitrary cut. The one exception is the single finish_run
 * grace turn granted in {@link continueWithTools} when `finish_run` is
 * refused on the cap turn itself.
 */
function maybeWarnWrapUp(state: LoopState, ctx: LoopContext): void {
  const reserved = ctx.config.wrapUpTurns ?? DEFAULT_WRAP_UP_TURNS;
  // A reserve at or beyond the whole budget would fire on turn one and make
  // every run a wind-down; a zero reserve disables the warning by request.
  if (reserved <= 0 || reserved >= ctx.config.maxTurns) return;
  if (state.wrapUpSent) return;
  if (state.turns < ctx.config.maxTurns - reserved) return;
  state.wrapUpSent = true;
  state.messages.push({ role: 'user', content: WRAP_UP_MESSAGE });
  ctx.onEvent?.(
    loopEvent('wrapUp', state.turns, `${ctx.config.maxTurns - state.turns} turn(s) left — told the model to wind up`),
  );
}

/**
 * Execute this turn's tool calls with bounded concurrency, every one through
 * the single choke point {@link executeToolCall}. Calls are partitioned by
 * server: browser-owned calls (and `harvest_postings`, which drives the
 * browser internally — see {@link partitionByServer}) still run strictly one
 * at a time AT THIS TURN LEVEL, while every other call may overlap up to
 * `concurrency` at once. Compound screening/recording calls finish first,
 * before any browser work in the same turn begins. Each `harvest_postings`
 * call also works its boards serially on the same primary browser connection, so neither its boards nor
 * separate browser-driving tool calls in the turn can interleave. Results
 * land at each call's original index, so
 * the returned array matches REQUEST order regardless of completion order —
 * that is what keeps {@link executedFinishRun} and the tool-results message
 * sent back to the provider correct even when calls finish out of order.
 */
async function executeTurnToolCalls(
  pool: McpClientPool,
  calls: ToolCall[],
  registry: RegisteredTool[],
  maxContentChars: number,
  concurrency: number = DEFAULT_TOOL_CONCURRENCY,
  screeningAdapter?: ProviderAdapter,
  diagnostic?: DiagnosticTimer,
  turn?: number,
  deniedTools?: readonly string[],
  assistedMode: boolean = false,
): Promise<ToolResult[]> {
  const results: ToolResult[] = new Array(calls.length);
  const { browser, other } = partitionByServer(calls, registry);
  const compound = other.filter((i) => calls[i].name === 'screen_and_record_posting');
  const remaining = other.filter((i) => calls[i].name !== 'screen_and_record_posting');
  const runOne = (i: number): Promise<void> =>
    runToolCall(
      pool, calls, registry, maxContentChars, results, i,
      screeningAdapter, diagnostic, turn, deniedTools, assistedMode,
    );
  // A saved feed screening must not wait behind a later browser harvest in the
  // same model turn. Errors remain per-call results; they cannot erase saves.
  await runPool(compound, concurrency, runOne);
  await Promise.all([runPool(browser, 1, runOne), runPool(remaining, concurrency, runOne)]);
  return results;
}

/**
 * Execute one call by index into `results`. executeToolCall should never
 * reject (every failure path it has returns an `isError` ToolResult), but this
 * defensive catch stops an unexpected throw from taking the whole turn's
 * Promise.all — and every other call's result — down with it.
 */
async function runToolCall(
  pool: McpClientPool,
  calls: ToolCall[],
  registry: RegisteredTool[],
  maxContentChars: number,
  results: ToolResult[],
  i: number,
  screeningAdapter?: ProviderAdapter,
  diagnostic?: DiagnosticTimer,
  turn?: number,
  deniedTools?: readonly string[],
  assistedMode: boolean = false,
): Promise<void> {
  const registered = registry.find((tool) => tool.namespacedName === calls[i].name);
  const toolName = registered?.namespacedName ?? 'unknown';
  await diagnostic!.time('tool', async () => {
    try {
      results[i] = await executeToolCall(
        pool, calls[i], registry, maxContentChars, undefined, screeningAdapter, deniedTools, assistedMode,
      );
    } catch (err) {
      results[i] = { toolCallId: calls[i].id, content: err instanceof Error ? err.message : String(err), isError: true };
    }
    return results[i];
  }, { toolName, turn }, (result) => Boolean(result.isError));
}

/** Split call indices into the browser-server group (must stay serial) and
 * every other group (may overlap). An unregistered call's name resolves to no
 * server and falls into the concurrent group — executeToolCall reports
 * "unknown tool" for it regardless of grouping. `harvest_postings` is routed
 * into the SAME serial group as `browser__*` calls even though it is a
 * `builtin`-server tool: its execution drives the browser internally over
 * the same primary MCP connection used by model-issued `browser__*` calls,
 * so it must never overlap a model-issued browser call or another harvest call
 * in the same turn — see tools.ts's `HARVEST_POSTINGS_TOOL_NAME` doc. */
function partitionByServer(calls: ToolCall[], registry: RegisteredTool[]): { browser: number[]; other: number[] } {
  const browser: number[] = [];
  const other: number[] = [];
  calls.forEach((call, i) => {
    const tool = registry.find((t) => t.namespacedName === call.name);
    const sharesBrowserSerialisation =
      tool?.serverName === BROWSER_SERVER_NAME ||
      tool?.toolName === HARVEST_POSTINGS_TOOL_NAME ||
      tool?.toolName === PAUSE_FOR_OPERATOR_TOOL_NAME;
    (sharesBrowserSerialisation ? browser : other).push(i);
  });
  return { browser, other };
}

/**
 * Run `task` over `indices` with at most `limit` concurrently in flight.
 * Indices are pulled from a shared cursor, so one worker's task failing only
 * drops that worker — the remaining indices are still picked up by the others.
 */
async function runPool(indices: number[], limit: number, task: (i: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < indices.length) {
      const i = indices[cursor++];
      await task(i);
    }
  };
  // Clamp to at least 1: a non-positive `limit` (an operator-supplied 0, or a
  // stray negative) must never starve the pool down to zero workers, which
  // would resolve immediately while leaving every index in `indices`
  // untouched — the caller's `results` array keeps holes that later blow up
  // as a TypeError on the wire (see providers/anthropicMessages.ts).
  const effectiveLimit = Math.max(1, limit);
  const workerCount = Math.min(effectiveLimit, indices.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
}

/**
 * Did this turn successfully execute `finish_run`?
 *
 * A call counts only when its own result came back without `isError`: a bad run
 * id, or an erroring MCP server, leaves the run unclosed however confidently
 * the model called the tool. Results are matched to calls by id rather than by
 * position, so the answer does not depend on execution order.
 *
 * The name is matched both bare and namespaced: MCP tools reach the model as
 * `truthcv__finish_run` (namespaceTool() in mcp/nameTransform.ts), while the
 * bare `finish_run` is what tools.ts's allow-list names.
 *
 * @param calls The tool calls this turn requested.
 * @param results Their results, in any order.
 * @returns True if a `finish_run` call returned a non-error result.
 */
function executedFinishRun(calls: ToolCall[], results: ToolResult[], finishToolName: string): boolean {
  return calls.some(
    (call) =>
      isFinishToolCall(call.name, finishToolName) &&
      results.some((result) => result.toolCallId === call.id && !result.isError),
  );
}

/**
 * Did this turn call `finish_run` and have it refused (returned `isError`)?
 * Mirrors {@link executedFinishRun}'s name-matching and by-id result lookup,
 * but for the opposite outcome — used to grant the one-time grace turn.
 *
 * @param calls The tool calls this turn requested.
 * @param results Their results, in any order.
 * @returns True if a `finish_run` call returned an error result.
 */
function refusedFinishRun(calls: ToolCall[], results: ToolResult[], finishToolName: string): boolean {
  return calls.some(
    (call) =>
      isFinishToolCall(call.name, finishToolName) &&
      results.some((result) => result.toolCallId === call.id && result.isError),
  );
}

/** An error result for a tool call recovered from a truncated response. */
function failTruncated(call: ToolCall): ToolResult {
  return {
    toolCallId: call.id,
    isError: true,
    content: `Tool call '${call.name}' was NOT executed: the model response was truncated (stop reason 'length'), so its arguments may be incomplete and unsafe to run. Re-issue the call in a complete response.`,
  };
}

/** Wrap tool results in a `tool`-role conversation message. */
function toolResultsMessage(results: ToolResult[]): ConversationMessage {
  return { role: 'tool', content: '', toolResults: results };
}

/** The user-facing correction fed back on a malformed tool call. */
function reflectionMessage(error: ErrorEvent): string {
  return `Your previous tool call could not be used: ${error.message}. Please reissue it with valid, well-formed arguments.`;
}

/** Emit a stop event and return the loop's final result. */
function finish(stopReason: LoopOutcome, state: LoopState, ctx: LoopContext, detail: string): LoopResult {
  ctx.onEvent?.(loopEvent('stop', state.turns, detail));
  return { stopReason, messages: state.messages, turns: state.turns, finishRunExecuted: state.finishRunExecuted };
}

/** Whether an error event signals a malformed tool call (a reflection case). */
function isMalformedToolCall(event: ErrorEvent): boolean {
  return event.message.toLowerCase().includes('malformed');
}

/** Build a {@link LoopEvent}. */
function loopEvent(kind: LoopEvent['kind'], turn?: number, detail?: string): LoopEvent {
  return { type: 'loopEvent', kind, turn, detail };
}

/** Default real-timer sleep. */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
