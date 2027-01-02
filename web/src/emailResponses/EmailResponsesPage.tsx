import { useCallback, useEffect, useRef, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Link from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import {
  acceptGmailSuggestion,
  cleanupGmailSuggestions,
  dismissGmailSuggestions,
  getGmailStatus,
  getJevSettings,
  listGmailSuggestions,
  syncGmailResponses,
} from "../api/client";
import type {
  GmailAcceptStatus,
  GmailCleanupMode,
  GmailSuggestion,
  GmailSuggestionCounts,
  GmailSuggestionView,
} from "../api/types";
import { ButtonSpinner } from "../components/ButtonSpinner";
import { companyOf, EmailResponsesList, PAGE_SIZE } from "./EmailResponsesList";
import "../styles/emailResponses.css";

const SEARCH_DEBOUNCE_MS = 250;

function errText(e: unknown, fallback: string): string {
  return e instanceof Error ? e.message : fallback;
}

function targetPage(page: number, remaining: number): number {
  if (page > 0 && page * PAGE_SIZE >= remaining) {
    return Math.max(0, Math.ceil(remaining / PAGE_SIZE) - 1);
  }
  return page;
}

function formatSyncTime(epochSec: number | null): string {
  if (!epochSec) return "Never synced";
  const d = new Date(epochSec * 1000);
  if (Number.isNaN(d.getTime())) return "Unknown";
  return `Last synced ${new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d)}`;
}

const CLEANUP_LABELS: Record<GmailCleanupMode, { title: string; body: string }> = {
  noise: {
    title: "Clear job-alert noise?",
    body: "Dismisses pending suggestions from job-alert digests and shared job-board domains. They will not be recreated on future syncs.",
  },
  stale: {
    title: "Clear already-handled responses?",
    body: "Dismisses pending suggestions whose matched application is already closed (Rejected, Interviewing, Offer), already at the suggested status, or deleted.",
  },
  other: {
    title: "Clear all unclassified emails?",
    body: "Dismisses every pending email in Other replies (emails with no suggested status change). Actionable status suggestions are not touched.",
  },
};

function TrackingOff({ onOpenSettings }: { onOpenSettings?: () => void }) {
  return (
    <Paper variant="outlined" sx={{ p: 3 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
        Email response tracking is off
      </Typography>
      <Typography color="text.secondary">
        Turn on Gmail response tracking to review replies here.{" "}
        <Link component="button" type="button" onClick={onOpenSettings}>
          Open Settings
        </Link>
      </Typography>
    </Paper>
  );
}

/** Email responses review page: actionable replies, unclassified inbox matches, and applied audit log. */
export function EmailResponsesPage({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const [trackingOn, setTrackingOn] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<GmailSuggestionView>("actionable");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [items, setItems] = useState<GmailSuggestion[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<GmailSuggestionCounts | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [cleanupMode, setCleanupMode] = useState<GmailCleanupMode | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const pageRef = useRef(0);
  const viewRef = useRef<GmailSuggestionView>("actionable");
  const queryRef = useRef("");
  const loadSeq = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const loadPage = useCallback(
    async (p: number, nextView: GmailSuggestionView, q: string) => {
      const seq = ++loadSeq.current;
      try {
        let target = p;
        let res = await listGmailSuggestions(PAGE_SIZE, target * PAGE_SIZE, {
          view: nextView,
          q: q || undefined,
        });
        if (!mounted.current || seq !== loadSeq.current) return;
        // If the filtered view's total shrank past the current page, step back cleanly.
        if (target > 0 && res.items.length === 0 && res.total > 0) {
          target = Math.max(0, Math.ceil(res.total / PAGE_SIZE) - 1);
          res = await listGmailSuggestions(PAGE_SIZE, target * PAGE_SIZE, {
            view: nextView,
            q: q || undefined,
          });
          if (!mounted.current || seq !== loadSeq.current) return;
        }
        setItems(res.items);
        setTotal(res.total);
        if (res.counts) setCounts(res.counts);
        if (res.last_synced_at !== undefined) setLastSyncedAt(res.last_synced_at);
        setPage(target);
        pageRef.current = target;
        viewRef.current = nextView;
        queryRef.current = q;
        setLoaded(true);
      } catch (e) {
        if (!mounted.current || seq !== loadSeq.current) return;
        setError(errText(e, "Couldn't load email responses."));
      }
    },
    [],
  );

  useEffect(() => {
    Promise.all([getJevSettings(), getGmailStatus()])
      .then(([j, g]) => {
        const on = g.connected && j.keySet && j.useForEmailTracking;
        if (!mounted.current) return;
        setTrackingOn(on);
        if (!on) setLoading(false);
      })
      .catch((e: unknown) => {
        if (mounted.current) {
          setError(errText(e, "Couldn't load Gmail settings."));
          setLoading(false);
        }
      });
  }, []);

  // Single loader for initial mount (once trackingOn becomes true), tab switches, and search.
  useEffect(() => {
    if (!trackingOn) return;
    void loadPage(0, view, debouncedQuery).finally(() => {
      if (mounted.current) setLoading(false);
    });
  }, [trackingOn, view, debouncedQuery, loadPage]);

  async function runAction(
    ids: string[],
    act: () => Promise<number>,
    fallback: string,
  ) {
    setPendingIds(ids);
    setError(null);
    try {
      const remaining = await act();
      await loadPage(
        targetPage(pageRef.current, remaining),
        viewRef.current,
        queryRef.current,
      );
    } catch (e) {
      if (mounted.current) setError(errText(e, fallback));
      await loadPage(pageRef.current, viewRef.current, queryRef.current);
    } finally {
      if (mounted.current) setPendingIds([]);
    }
  }

  function handleDismiss(ids: string[]) {
    return runAction(
      ids,
      async () => {
        const res = await dismissGmailSuggestions(ids);
        setAnnouncement(
          `Dismissed ${res.dismissed} email response${res.dismissed === 1 ? "" : "s"}`,
        );
        return res.pending;
      },
      "Couldn't dismiss email responses.",
    );
  }

  function handleAccept(item: GmailSuggestion, statusOverride?: GmailAcceptStatus) {
    const appliedStatus = statusOverride ?? item.suggested_status;
    return runAction(
      [item.id],
      async () => {
        const res = await acceptGmailSuggestion(item.id, statusOverride);
        setAnnouncement(
          `Marked ${companyOf(item.application_label)} as ${appliedStatus}`,
        );
        return res.pending;
      },
      "Couldn't update the application.",
    );
  }

  async function handleSyncNow() {
    setSyncing(true);
    setError(null);
    try {
      const summary = await syncGmailResponses();
      if (!mounted.current) return;
      if (summary.last_synced_at) setLastSyncedAt(summary.last_synced_at);
      setAnnouncement(
        `Synced Gmail: checked ${summary.processed} new message${summary.processed === 1 ? "" : "s"}.`,
      );
      await loadPage(0, viewRef.current, queryRef.current);
    } catch (e) {
      if (mounted.current) setError(errText(e, "Couldn't sync Gmail responses."));
    } finally {
      if (mounted.current) setSyncing(false);
    }
  }

  async function handleConfirmCleanup() {
    if (!cleanupMode) return;
    const mode = cleanupMode;
    setCleanupMode(null);
    setCleanupBusy(true);
    setError(null);
    try {
      const res = await cleanupGmailSuggestions(mode);
      if (!mounted.current) return;
      setCounts(res.counts);
      setAnnouncement(
        `Cleared ${res.dismissed} email response${res.dismissed === 1 ? "" : "s"}.`,
      );
      await loadPage(0, viewRef.current, queryRef.current);
    } catch (e) {
      if (mounted.current) setError(errText(e, "Couldn't clear email responses."));
    } finally {
      if (mounted.current) setCleanupBusy(false);
    }
  }

  const busyAny = pendingIds.length > 0 || syncing || cleanupBusy;
  const actionableCount = counts?.actionable ?? 0;
  const otherCount = counts?.other ?? 0;
  const appliedCount = counts?.applied ?? 0;
  const noiseCount = counts?.noise ?? 0;
  const staleCount = counts?.stale ?? 0;

  return (
    <Box className="email-responses" aria-labelledby="email-responses-title">
      <Stack
        direction={{ xs: "column", sm: "row" }}
        className="email-responses__head"
        sx={{ mb: 3, alignItems: { sm: "flex-end" }, justifyContent: "space-between", gap: 2 }}
      >
        <Box>
          <Typography
            variant="overline"
            className="email-responses__eyebrow"
            sx={{ display: "block" }}
          >
            Inbox ledger
          </Typography>
          <Typography
            id="email-responses-title"
            variant="h4"
            component="h1"
            className="email-responses__title"
          >
            Email responses
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Review status changes Gmail sync could not auto-apply, triage unclassified replies,
            and inspect auto-applied updates.
          </Typography>
        </Box>

        {trackingOn && (
          <Stack spacing={0.5} sx={{ alignItems: { sm: "flex-end" } }}>
            <Button
              variant="outlined"
              size="small"
              disabled={busyAny}
              onClick={() => void handleSyncNow()}
            >
              {syncing && <ButtonSpinner />}
              Sync now
            </Button>
            <span className="email-responses__sync-meta">
              {formatSyncTime(lastSyncedAt)}
            </span>
          </Stack>
        )}
      </Stack>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      {announcement && (
        <Alert
          severity="success"
          onClose={() => setAnnouncement("")}
          sx={{ mb: 2 }}
          role="status"
          aria-live="polite"
        >
          {announcement}
        </Alert>
      )}

      {loading ? (
        <Box role="status" aria-live="polite" sx={{ display: "flex", gap: 2, alignItems: "center", py: 4 }}>
          <CircularProgress size={20} sx={{ color: "var(--attest)" }} />
          <Typography sx={{ color: "text.secondary" }}>Loading email responses...</Typography>
        </Box>
      ) : trackingOn === false ? (
        <TrackingOff onOpenSettings={onOpenSettings} />
      ) : trackingOn && !loaded ? null : trackingOn ? (
        <Stack spacing={2.5}>
          <Stack
            direction={{ xs: "column", md: "row" }}
            sx={{ alignItems: { md: "center" }, justifyContent: "space-between", gap: 2 }}
          >
            <ToggleButtonGroup
              size="small"
              exclusive
              value={view}
              onChange={(_, next: GmailSuggestionView | null) => {
                if (next) setView(next);
              }}
              aria-label="Email responses view"
            >
              <ToggleButton value="actionable">
                Actionable ({actionableCount})
              </ToggleButton>
              <ToggleButton value="other">
                Other replies ({otherCount})
              </ToggleButton>
              <ToggleButton value="applied">
                Auto-applied ({appliedCount})
              </ToggleButton>
            </ToggleButtonGroup>

            <TextField
              size="small"
              type="search"
              label="Search"
              placeholder="Company, sender, subject..."
              slotProps={{ input: { "aria-label": "Search email responses" } }}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </Stack>

          {(noiseCount > 0 || staleCount > 0 || (view === "other" && otherCount > 0)) && (
            <Paper variant="outlined" sx={{ px: 2, py: 1.25 }}>
              <Stack
                direction="row"
                spacing={1}
                sx={{ alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 1 }}
              >
                <Typography variant="body2" color="text.secondary">
                  Quick cleanup
                </Typography>
                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
                  {noiseCount > 0 && (
                    <Button
                      size="small"
                      variant="outlined"
                      color="error"
                      disabled={busyAny}
                      onClick={() => setCleanupMode("noise")}
                    >
                      Clear job-alert noise ({noiseCount})
                    </Button>
                  )}
                  {staleCount > 0 && (
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={busyAny}
                      onClick={() => setCleanupMode("stale")}
                    >
                      Clear already-handled ({staleCount})
                    </Button>
                  )}
                  {view === "other" && otherCount > 0 && (
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={busyAny}
                      onClick={() => setCleanupMode("other")}
                    >
                      Clear all other ({otherCount})
                    </Button>
                  )}
                </Stack>
              </Stack>
            </Paper>
          )}

          {items.length === 0 && total === 0 ? (
            <Paper variant="outlined" sx={{ p: 4, textAlign: "center" }}>
              <Typography color="text.secondary">
                {debouncedQuery
                  ? `No email responses matching "${debouncedQuery}".`
                  : view === "actionable"
                    ? "No email responses to review."
                    : view === "other"
                      ? "No unclassified replies left."
                      : "No applied email updates recorded yet."}
              </Typography>
              {!debouncedQuery && view === "actionable" && otherCount > 0 && (
                <Button
                  size="small"
                  sx={{ mt: 1.5 }}
                  onClick={() => setView("other")}
                >
                  Inspect {otherCount} other repl{otherCount === 1 ? "y" : "ies"}
                </Button>
              )}
            </Paper>
          ) : (
            <EmailResponsesList
              view={view}
              items={items}
              total={total}
              page={page}
              pendingIds={pendingIds}
              bulkBusy={busyAny}
              onPageChange={(p) => void loadPage(p, view, debouncedQuery)}
              onDismiss={(ids) => void handleDismiss(ids)}
              onAccept={(item, override) => void handleAccept(item, override)}
            />
          )}
        </Stack>
      ) : null}

      <Dialog open={cleanupMode !== null} onClose={() => setCleanupMode(null)}>
        <DialogTitle>
          {cleanupMode ? CLEANUP_LABELS[cleanupMode].title : ""}
        </DialogTitle>
        <DialogContent>
          <Typography>
            {cleanupMode ? CLEANUP_LABELS[cleanupMode].body : ""}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setCleanupMode(null)}>Cancel</Button>
          <Button color="error" onClick={() => void handleConfirmCleanup()}>
            Clear
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
