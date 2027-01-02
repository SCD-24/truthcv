import { useEffect, useRef, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import Link from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import Typography from "@mui/material/Typography";
import { AppLink } from "../components/AppLink";
import { ROUTES, assistedApplySessionPath } from "../routes";
import {
  bulkDeleteScreenings,
  bulkSetApproval,
  clearScreeningApplyFailure,
  deleteScreening,
  markScreeningApplied,
  listAppliedScreenings,
  listApprovedApplications,
  listContradictions,
  listPendingApprovals,
  listPromptPresets,
  type PromptPreset,
  setScreeningApproval,
  setScreeningUrl,
} from "../api/client";
import type { CoverLetterDraft, ScreeningRecord } from "../api/types";
import { ChoiceGroup, LENGTHS, StyleSelector, type Length } from "../components/LetterOptions";
import { safeHref } from "../utils/safeUrl";
import { CoverLetterSection } from "./CoverLetterSection";
import { PostingUrl } from "./PostingUrl";
import {
  RejectedPanel,
  RejectedToolbar,
  rejectedTotal,
  useRejectedPage,
} from "./RejectedPanel";

/** Human label for a structured apply blocker badge on Approved rows. */
function applyBlockerLabel(value: "login_required" | "captcha_required" | "needs_input"): string {
  switch (value) {
    case "login_required":
      return "Login required";
    case "captcha_required":
      return "CAPTCHA required";
    case "needs_input":
      return "Needs input";
  }
}

/** Human label for a remote-arrangement value; the union is the source of
 * truth, this just spells it out for the operator. */
function remoteArrangementLabel(value: "remote" | "hybrid" | "on_site" | "unstated"): string {
  switch (value) {
    case "remote":
      return "Remote";
    case "hybrid":
      return "Hybrid";
    case "on_site":
      return "On-site";
    case "unstated":
      return "Unstated";
  }
}

/** Upper-cases the first letter of a stated location, leaving the rest as the
 * posting wrote it. */
function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Which profile a posting was judged against, and the location/remote/language
 * evidence behind the verdict. Omits itself entirely when the record carries
 * none of the four (older records, or nothing to show) rather than
 * rendering empty chips or placeholders. */
function ScreeningEvidenceLine({ record }: { record: ScreeningRecord }) {
  const parts = [
    record.profile && `Profile: ${record.profile}`,
    record.locationStated && `Location: ${capitalise(record.locationStated)}`,
    record.remoteArrangement && `Remote: ${remoteArrangementLabel(record.remoteArrangement)}`,
    record.languageRequirement && `Language required: ${record.languageRequirement}`,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <Typography variant="body2" sx={{ color: "text.secondary" }}>
      {parts.join(" · ")}
    </Typography>
  );
}

/** One posting waiting on the operator: what the agent found, why it stopped,
 * and the two decisions available. */
function PendingCard({
  record,
  checked,
  busy,
  contested,
  onToggle,
  onDecide,
  onSaveUrl,
  onMarkApplied,
  letterStyle,
  draftCache,
  onPostingTextSaved,
}: {
  letterStyle: { length: string; presetId?: string };
  record: ScreeningRecord;
  checked: boolean;
  busy: boolean;
  contested: boolean;
  onToggle: (id: string) => void;
  onDecide: (id: string, approval: "approved" | "rejected") => void;
  onSaveUrl: (id: string, url: string) => void;
  onMarkApplied: (id: string) => void;
  draftCache: Map<string, CoverLetterDraft | null>;
  onPostingTextSaved: (id: string, text: string) => void;
}) {
  
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack direction="row" spacing={2} sx={{ alignItems: "flex-start" }}>
        <Checkbox
          checked={checked}
          onChange={() => onToggle(record.id)}
          slotProps={{ input: { "aria-label": `Select ${record.company}` } }}
        />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="subtitle1">{record.company}</Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {record.role}
          </Typography>
          <ScreeningEvidenceLine record={record} />
          <PostingUrl
            url={record.url}
            busy={busy}
            onSave={(url) => onSaveUrl(record.id, url)}
          />
          <Stack direction="row" spacing={1} sx={{ mt: 1, alignItems: "center" }}>
            {record.failingCriterion ? (
              <Chip size="small" label={record.failingCriterion} />
            ) : null}
            <Typography variant="body2">{record.reason}</Typography>
          </Stack>
          {contested ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              This company has an open research contradiction — the agent will not
              apply until it is resolved.{" "}
              <Link component={AppLink} to={ROUTES.companyResearch}>
                Resolve it on Company Research
              </Link>
              .
            </Alert>
          ) : null}
          <CoverLetterSection
            record={record}
            letterStyle={letterStyle}
            draftCache={draftCache}
            onPostingTextSaved={onPostingTextSaved}
          />
        </Box>
        <Stack spacing={1}>
          <Button
            variant="contained"
            size="small"
            disabled={busy}
            onClick={() => onDecide(record.id, "approved")}
          >
            Approve
          </Button>
          <Button
            variant="outlined"
            size="small"
            disabled={busy}
            onClick={() => onDecide(record.id, "rejected")}
          >
            Reject
          </Button>
          {/* The manual escape hatch: the operator applied themselves, so the
              posting becomes an Applications row without the agent ever
              submitting it. */}
          <Button
            variant="text"
            size="small"
            disabled={busy}
            onClick={() => onMarkApplied(record.id)}
            title="I applied to this myself — track it on the Applications page"
          >
            I applied
          </Button>
        </Stack>
      </Stack>
    </Paper>
  );
}

/** An approved item that has not been applied to yet. Its attempt count and
 * last error are the only signal that a posting is failing every run, which is
 * the manual drain for the retry-forever policy. */
function ApprovedRow({
  record,
  busy,
  onSaveUrl,
  onMoveToFound,
  onRetryApply,
}: {
  record: ScreeningRecord;
  busy: boolean;
  onSaveUrl: (id: string, url: string) => void;
  onMoveToFound: (id: string) => void;
  onRetryApply: (id: string) => void;
}) {
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack direction="row" spacing={2} sx={{ alignItems: "flex-start" }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="subtitle2">
            {record.company} — {record.role}
          </Typography>
          {!record.url ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              No URL — this posting cannot be applied to on the next run.
            </Alert>
          ) : null}
          <PostingUrl
            url={record.url}
            busy={busy}
            onSave={(url) => onSaveUrl(record.id, url)}
          />
          <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", mt: 0.5 }}>
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {record.applyAttempts} attempts
            </Typography>
            {record.applyBlocker ? (
              <Chip
                size="small"
                color="warning"
                variant="outlined"
                label={applyBlockerLabel(record.applyBlocker)}
              />
            ) : null}
          </Stack>
          {record.applyError ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              {record.applyError}
            </Alert>
          ) : null}
        </Box>
        <Stack spacing={1} sx={{ flexShrink: 0 }}>
          {record.url ? (
            <Button
              component={AppLink}
              to={assistedApplySessionPath(record.id)}
              variant="contained"
              size="small"
              disabled={busy}
            >
              Assisted Apply
            </Button>
          ) : null}
          {record.applyBlocker ? (
            <Button
              variant="outlined"
              size="small"
              disabled={busy}
              onClick={() => onRetryApply(record.id)}
            >
              Retry apply
            </Button>
          ) : null}
          <Button
            variant="outlined"
            size="small"
            disabled={busy}
            onClick={() => onMoveToFound(record.id)}
          >
            Move back to Found
          </Button>
        </Stack>
      </Stack>
    </Paper>
  );
}

/** Milliseconds for a stored date string, or null if it is not a real date.
 *
 * `postedDate` is free text: the agent writes whatever the board stated, and
 * the live data already contains "30+ days ago (as stated on posting)". String
 * comparison put that value above every ISO date ("3" > "2"), pinning the
 * stalest posting to the top of a list sorted newest-first — so the value is
 * parsed rather than compared, and anything unparseable is treated as no date
 * at all instead of as an extreme one.
 *
 * The `\d{4}-\d{2}-\d{2}` guard is what makes `Date.parse` safe to use here:
 * it accepts far more than ISO-8601 (including "30" as a year), so an
 * unguarded parse would turn that same value into a date in the year 2030.
 */
function dateValue(raw: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

/** The instant a row is ordered by, or null when it has no usable date.
 *
 * `postedDate` is the posting's own publication date and the one that matters
 * for "newest", but many boards publish none — so it falls back to when the
 * agent screened it, then to when the record was written. Each candidate is
 * tried in turn: an unparseable `postedDate` falls through to `screenedDate`
 * rather than poisoning the sort.
 */
export function orderingDate(record: ScreeningRecord): number | null {
  for (const candidate of [record.postedDate, record.screenedDate, record.createdAt]) {
    const value = dateValue(candidate || "");
    if (value !== null) return value;
  }
  return null;
}

/** Newest first, with undateable records last. Does not mutate its argument.
 *
 * A bare date and a timestamp on the same day compare by instant, so a record
 * posted on a day no longer loses to one merely created that day at 00:00:01.
 */
export function byDateDesc(records: ScreeningRecord[]): ScreeningRecord[] {
  return [...records].sort((a, b) => {
    const da = orderingDate(a);
    const db = orderingDate(b);
    if (da === db) return 0;
    if (da === null) return 1;
    if (db === null) return -1;
    return db - da;
  });
}

/** An applied queue item, settled into an application. Read-only here: its
 * record lives on the Applications page, not in this queue. */
function AppliedRow({ record }: { record: ScreeningRecord }) {
  const safeUrl = safeHref(record.url);
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="subtitle2">
        {record.company} — {record.role}
      </Typography>
      {record.url ? (
        safeUrl ? (
          <Link
            href={safeUrl}
            title={record.url}
            target="_blank"
            rel="noreferrer"
            variant="body2"
          >
            link
          </Link>
        ) : (
          <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
            {record.url}
          </Typography>
        )
      ) : null}
      {record.screenedDate ? (
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          Screened {record.screenedDate}
        </Typography>
      ) : null}
    </Paper>
  );
}

/** One tab body. Inactive panels unmount rather than hide, so a hidden tab's
 * PendingCards never mount — otherwise each would fetch a cover-letter draft
 * the operator cannot see. */
function QueuePanel({
  value,
  index,
  children,
}: {
  value: number;
  index: number;
  children: React.ReactNode;
}) {
  if (value !== index) return null;
  return (
    <Box role="tabpanel" sx={{ mt: 2 }}>
      {children}
    </Box>
  );
}

/** The operator's approval queue, as four tabs: what the agent found and
 * deferred (Found), what is approved and waiting to be applied (Queued),
 * what was set aside and why (Rejected), and what has already settled into
 * tracked applications (Applied, read-only). Counts live in the labels so
 * each queue's size is visible without switching to it; decisions move rows
 * between the in-memory lists so the counts stay right without a refetch,
 * except the server-paged Rejected tab, which refetches its page. */
export function ApprovalsPage() {
  const [pending, setPending] = useState<ScreeningRecord[]>([]);
  const [approved, setApproved] = useState<ScreeningRecord[]>([]);
  const [applied, setApplied] = useState<ScreeningRecord[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  // Separate selection for the Rejected tab: it must never share state with
  // `selected`, which drives the Found tab's approve/reject bar.
  const [selectedRejected, setSelectedRejected] = useState<string[]>([]);
  const [appliedNotice, setAppliedNotice] = useState("");
  // The ids pending confirmation in the delete dialog; null when it's closed.
  const [deleteTarget, setDeleteTarget] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tab, setTab] = useState(0);
  const rejected = useRejectedPage();
  const [presets, setPresets] = useState<PromptPreset[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [length, setLength] = useState<Length>("Standard");
  const letterStyle = { length: length.toLowerCase(), presetId: selectedPresetId ?? undefined };

  useEffect(() => {
    let cancelled = false;
    listPromptPresets()
      .then((ps) => {
        if (cancelled) return;
        setPresets(ps);
        const def = ps.find((p) => p.isDefault) ?? ps[0] ?? null;
        setSelectedPresetId(def ? def.id : null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  // Companies with at least one open research contradiction: the agent will
  // not apply to these until it is resolved, so each affected card says so.
  const [contestedCompanies, setContestedCompanies] = useState<Set<string>>(new Set());
  const draftCacheRef = useRef<Map<string, CoverLetterDraft | null>>(new Map());
  const updatePostingText = (id: string, text: string) =>
    setPending((rows) => rows.map((r) => (r.id === id ? { ...r, postingText: text } : r)));

  useEffect(() => {
    let live = true;
    Promise.all([
      listPendingApprovals(),
      listApprovedApplications(),
      listAppliedScreenings(),
      listContradictions(),
    ])
      .then(([p, a, ap, contradictions]) => {
        if (!live) return;
        setPending(p);
        setApproved(a);
        setApplied(ap);
        setContestedCompanies(
          new Set(contradictions.flatMap((g) => g.findings.map((f) => f.company))),
        );
      })
      .catch((e) => live && setError(String(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, []);

  // Selection restricted to rows on the current Rejected page.
  const rejectedItems = rejected.data?.items ?? [];
  const selectedVisibleRejected = selectedRejected.filter((id) =>
    rejectedItems.some((r) => r.id === id),
  );
  const allVisibleRejectedSelected =
    rejectedItems.length > 0 && selectedVisibleRejected.length === rejectedItems.length;

  const toggle = (id: string) =>
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  const toggleAll = () =>
    setSelected((s) => (s.length === pending.length ? [] : pending.map((r) => r.id)));

  const toggleRejected = (id: string) =>
    setSelectedRejected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  const toggleAllRejected = () =>
    setSelectedRejected(allVisibleRejectedSelected ? [] : rejectedItems.map((r) => r.id));

  const changeRejectedCategory = (key: string) => {
    rejected.setCategory(key);
    setSelectedRejected([]);
  };

  const changeRejectedPage = (page: number) => {
    rejected.setPage(page);
    setSelectedRejected([]);
  };

  async function decide(id: string, approval: "approved" | "rejected") {
    setBusy(true);
    setError("");
    try {
      const updated = await setScreeningApproval(id, approval);
      setPending((rows) => rows.filter((r) => r.id !== id));
      setSelected((s) => s.filter((x) => x !== id));
      // Move the row to the queue it just joined so the tab counts stay
      // correct; the Rejected tab is server-paged, so it refetches instead.
      if (approval === "approved") setApproved((rows) => [updated, ...rows]);
      else rejected.refetch();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function decideSelected(approval: "approved" | "rejected") {
    setBusy(true);
    setError("");
    try {
      const { results } = await bulkSetApproval(selected, approval);
      const failed = new Set(results.filter((r) => !r.ok).map((r) => r.id));
      // Only clear the rows that actually changed: a partial failure must stay
      // visible rather than disappearing as if it had been decided. The rest
      // move to the queue they joined so counts stay right without a refetch.
      const moved = pending
        .filter((r) => selected.includes(r.id) && !failed.has(r.id))
        .map((r) => ({ ...r, approval }));
      setPending((rows) =>
        rows.filter((r) => !selected.includes(r.id) || failed.has(r.id)),
      );
      if (approval === "approved") setApproved((rows) => [...moved, ...rows]);
      else rejected.refetch();
      setSelected([]);
      if (failed.size) setError(`${failed.size} could not be updated.`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  function requestDeleteSingle(id: string) {
    setDeleteTarget([id]);
  }

  function requestDeleteSelected() {
    setDeleteTarget(selectedVisibleRejected);
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    const ids = deleteTarget;
    setBusy(true);
    setError("");
    try {
      let succeeded: Set<string>;
      if (ids.length === 1) {
        try {
          await deleteScreening(ids[0]);
          succeeded = new Set(ids);
        } catch {
          succeeded = new Set();
        }
      } else {
        const { results } = await bulkDeleteScreenings(ids);
        succeeded = new Set(results.filter((r) => r.ok).map((r) => r.id));
      }
      const failed = ids.filter((id) => !succeeded.has(id));
      rejected.refetch();
      setSelectedRejected([]);
      if (failed.length) setError(`${failed.length} could not be deleted.`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setDeleteTarget(null);
    }
  }

  /** The operator applied by hand: create the Applications row, retire the
   * queue item. The row leaves Found because it is no longer a decision the
   * operator owes the agent — it is a tracked application now. */
  async function markApplied(id: string) {
    setBusy(true);
    setError("");
    try {
      await markScreeningApplied(id);
      const moved = pending.find((r) => r.id === id);
      setPending((rows) => rows.filter((r) => r.id !== id));
      setSelected((sel) => sel.filter((x) => x !== id));
      // Move it into `applied` too, or the Applied tab and its count stay
      // stale until a reload while the alert claims it was added.
      if (moved) setApplied((rows) => [{ ...moved, approval: "applied" }, ...rows]);
      setAppliedNotice("Added to the Applications page.");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveUrl(id: string, url: string) {
    setBusy(true);
    setError("");
    try {
      const updated = await setScreeningUrl(id, url);
      setPending((rows) => rows.map((r) => (r.id === id ? updated : r)));
      setApproved((rows) => rows.map((r) => (r.id === id ? updated : r)));
      rejected.patchItem(updated);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function retryApply(id: string) {
    setBusy(true);
    setError("");
    try {
      const updated = await clearScreeningApplyFailure(id);
      setApproved((rows) => rows.map((r) => (r.id === id ? updated : r)));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function moveToFound(id: string) {
    setBusy(true);
    setError("");
    try {
      const updated = await setScreeningApproval(id, "pending");
      setApproved((rows) => rows.filter((r) => r.id !== id));
      setPending((rows) => [updated, ...rows]);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function moveToApprovals(id: string) {
    setBusy(true);
    setError("");
    try {
      const updated = await setScreeningApproval(id, "pending");
      setPending((rows) => [updated, ...rows]);
      rejected.refetch();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Box>
      <Stack direction="row" spacing={1} sx={{ mb: 2, alignItems: "center" }}>
        <Typography variant="h5">Approvals</Typography>
      </Stack>

      <Typography variant="body2" sx={{ color: "text.secondary", mb: 2 }}>
        Postings the agent could not decide alone. Approving one means it applies
        on the next scheduled run; cooldown and cover-letter truthfulness still
        apply.
      </Typography>

      {error ? (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      ) : null}

      {loading ? (
        <CircularProgress />
      ) : (
        <>
          <Tabs
            value={tab}
            onChange={(_, v: number) => setTab(v)}
            aria-label="Approval queues"
          >
            <Tab label={`Found (${pending.length})`} />
            <Tab label={`Queued (${approved.length})`} />
            <Tab label={`Rejected (${rejectedTotal(rejected.data)})`} />
            <Tab label={`Applied (${applied.length})`} />
          </Tabs>

          <QueuePanel value={tab} index={0}>
            {/* Outside the empty-check below: applying the last row empties the
                list, which is exactly when the operator most needs telling
                where it went. */}
            {appliedNotice ? (
              <Alert
                severity="success"
                sx={{ mb: 2 }}
                onClose={() => setAppliedNotice("")}
              >
                {appliedNotice}
              </Alert>
            ) : null}
            {pending.length === 0 ? (
              <Typography variant="body1">Nothing waiting.</Typography>
            ) : (
              <Stack spacing={2}>
                <Box
                  component="section"
                  aria-labelledby="letter-settings-heading"
                  sx={{ pb: 2, borderBottom: 1, borderColor: "divider" }}
                >
                  <Typography id="letter-settings-heading" variant="subtitle2" component="h2">
                    Cover letter settings
                  </Typography>
                  <Typography variant="body2" sx={{ color: "text.secondary", mb: 1 }}>
                    Used for every cover letter you generate on this tab.
                  </Typography>
                  <Stack direction="row" useFlexGap sx={{ flexWrap: "wrap", columnGap: 3 }}>
                    <StyleSelector
                      presets={presets}
                      selectedPresetId={selectedPresetId}
                      onChange={setSelectedPresetId}
                    />
                    <ChoiceGroup label="Length" options={LENGTHS} value={length} onChange={setLength} />
                  </Stack>
                </Box>
                <Stack direction="row" spacing={2} sx={{ alignItems: "center" }}>
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={selected.length === pending.length && pending.length > 0}
                        onChange={toggleAll}
                        slotProps={{ input: { "aria-label": "Select all" } }}
                      />
                    }
                    label="Select all"
                  />
                  <Button
                    variant="contained"
                    size="small"
                    disabled={busy || selected.length === 0}
                    onClick={() => decideSelected("approved")}
                  >
                    Approve selected
                  </Button>
                  <Button
                    variant="outlined"
                    size="small"
                    disabled={busy || selected.length === 0}
                    onClick={() => decideSelected("rejected")}
                  >
                    Reject selected
                  </Button>
                </Stack>
                {byDateDesc(pending).map((r) => (
                  <PendingCard
                    key={r.id}
                    record={r}
                    checked={selected.includes(r.id)}
                    busy={busy}
                    contested={contestedCompanies.has(r.company)}
                    onToggle={toggle}
                    onDecide={decide}
                    onSaveUrl={saveUrl}
                    onMarkApplied={markApplied}
                    letterStyle={letterStyle}
                    draftCache={draftCacheRef.current}
                    onPostingTextSaved={updatePostingText}
                  />
                ))}
              </Stack>
            )}
          </QueuePanel>

          <QueuePanel value={tab} index={1}>
            {approved.length === 0 ? (
              <Typography variant="body1">Nothing queued.</Typography>
            ) : (
              <Stack spacing={2}>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  Approved and waiting for the next scheduled run.
                </Typography>
                {approved.map((r) => (
                  <ApprovedRow
                    key={r.id}
                    record={r}
                    busy={busy}
                    onSaveUrl={saveUrl}
                    onMoveToFound={moveToFound}
                    onRetryApply={retryApply}
                  />
                ))}
              </Stack>
            )}
          </QueuePanel>

          <QueuePanel value={tab} index={2}>
            <RejectedPanel
              view={rejected}
              busy={busy}
              selected={selectedRejected}
              toolbar={
                <RejectedToolbar
                  view={rejected}
                  busy={busy}
                  allSelected={allVisibleRejectedSelected}
                  anySelected={selectedVisibleRejected.length > 0}
                  onToggleAll={toggleAllRejected}
                  onCategoryChange={changeRejectedCategory}
                  onDeleteSelected={requestDeleteSelected}
                />
              }
              onToggle={toggleRejected}
              onPageChange={changeRejectedPage}
              onMoveToApprovals={moveToApprovals}
              onSaveUrl={saveUrl}
              onDelete={requestDeleteSingle}
            />
          </QueuePanel>

          <QueuePanel value={tab} index={3}>
            {applied.length === 0 ? (
              <Typography variant="body1">Nothing applied yet.</Typography>
            ) : (
              <Stack spacing={2}>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  These have been applied to — manage them on the Applications page.
                </Typography>
                {applied.map((r) => (
                  <AppliedRow key={r.id} record={r} />
                ))}
              </Stack>
            )}
          </QueuePanel>
        </>
      )}

      <Dialog open={deleteTarget !== null} onClose={() => !busy && setDeleteTarget(null)}>
        <DialogTitle>
          Delete {deleteTarget && deleteTarget.length > 1 ? "these postings" : "this posting"}?
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            Deleting {deleteTarget && deleteTarget.length > 1 ? "ends each target's" : "ends this target's"}{" "}
            cooldown and un-blocks it for re-screening. This cannot be undone.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleteTarget(null)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={confirmDelete} color="error" disabled={busy}>
            Delete
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
