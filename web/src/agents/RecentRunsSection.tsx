import { useCallback, useEffect, useRef, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { listRuns } from "../api/client";
import type { RunPage, RunRecord, RunStopResult } from "../api/types";
import { RunCounters } from "./RunCounters";
import { RunCoverage } from "./RunCoverage";
import { RunDetailModal } from "./RunDetailModal";
import { RunItemErrors } from "./RunItemErrors";
import { STATUS_POLL_IDLE_MS } from "./RunNowSection";
import { DEFAULT_TIMEZONE, formatInZone } from "./schedule";
import { Section } from "./SectionCard";

const RUNS_PAGE_SIZE = 5;
const RUNS_MAX_PAGES = 10;

/** Recent-run history, paged 5 at a time (up to the 50 newest runs). */
export function RecentRunsSection({ timeZone }: { timeZone?: string } = {}) {
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<RunPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedRun, setSelectedRun] = useState<RunRecord | null>(null);

  const latestRef = useRef(0);
  const aliveRef = useRef(true);
  const inFlightRef = useRef(false);

  const refresh = useCallback(
    (skipIfInFlight = false) => {
      if (skipIfInFlight && inFlightRef.current) return;
      const seq = ++latestRef.current;
      inFlightRef.current = true;
      listRuns(RUNS_PAGE_SIZE, page * RUNS_PAGE_SIZE)
        .then((r) => {
          if (!aliveRef.current || seq !== latestRef.current) return;
          setResult(r);
          setError(null);
        })
        .catch((e: unknown) => {
          if (!aliveRef.current || seq !== latestRef.current) return;
          setError(e instanceof Error ? e.message : "Could not load recent runs");
        })
        .finally(() => {
          if (seq === latestRef.current) inFlightRef.current = false;
        });
    },
    [page],
  );

  useEffect(() => {
    aliveRef.current = true;
    refresh();
    const id = setInterval(() => {
      if (!document.hidden) refresh(true);
    }, STATUS_POLL_IDLE_MS);
    const onVisibilityChange = () => {
      if (!document.hidden) refresh(true);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      aliveRef.current = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [refresh]);

  const handleRunStopped = useCallback(
    (stopped: RunStopResult) => {
      if (stopped.outcome === "closed") setSelectedRun(stopped.run);
      refresh();
    },
    [refresh],
  );

  const windowed = Math.min(result?.total ?? 0, RUNS_PAGE_SIZE * RUNS_MAX_PAGES);
  const pageCount = Math.max(1, Math.ceil(windowed / RUNS_PAGE_SIZE));
  const hidden = Math.max(0, (result?.total ?? 0) - windowed);
  const runs = result?.runs ?? null;
  const shownPage = Math.floor((result?.offset ?? 0) / RUNS_PAGE_SIZE);
  const emptyLabel = (result?.total ?? 0) > 0 ? "No runs on this page." : "No runs recorded yet.";

  useEffect(() => {
    if (page > 0 && page > pageCount - 1) setPage(pageCount - 1);
  }, [page, pageCount]);

  return (
    <Section title="Recent runs" description="What each run covered, and where a partial run stopped.">
      {error && <Alert severity="warning">{error}</Alert>}
      {runs === null && !error && (
        <Typography variant="body2" color="text.secondary">
          Loading…
        </Typography>
      )}
      {runs !== null && runs.length === 0 && (
        <Typography variant="body2" color="text.secondary">
          {emptyLabel}
        </Typography>
      )}
      {runs !== null && runs.length > 0 && (
        <Stack spacing={1}>
          {runs.map((run) => (
            <RunSummaryRow
              key={run.id}
              run={run}
              timeZone={timeZone || DEFAULT_TIMEZONE}
              onSelect={() => setSelectedRun(run)}
            />
          ))}
        </Stack>
      )}
      {runs !== null && (runs.length > 0 || pageCount > 1) && (
        <Stack
          direction="row"
          spacing={2}
          sx={{ alignItems: "center", justifyContent: "flex-end", mt: 1, flexWrap: "wrap" }}
        >
          {hidden > 0 && (
            <Typography variant="caption" color="text.secondary" sx={{ mr: "auto" }}>
              Showing the {windowed} most recent runs; {hidden} older{" "}
              {hidden === 1 ? "run is" : "runs are"} not reachable from here.
            </Typography>
          )}
          <Typography variant="caption" color="text.secondary">
            Page {shownPage + 1} of {pageCount}
          </Typography>
          <Button size="small" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
            Previous
          </Button>
          <Button
            size="small"
            disabled={page >= pageCount - 1}
            onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
          >
            Next
          </Button>
        </Stack>
      )}
      {selectedRun && (
        <RunDetailModal
          run={selectedRun}
          timeZone={timeZone || DEFAULT_TIMEZONE}
          onClose={() => setSelectedRun(null)}
          onStopped={handleRunStopped}
        />
      )}
    </Section>
  );
}

function RunSummaryRow({
  run,
  timeZone,
  onSelect,
}: {
  run: RunRecord;
  timeZone?: string;
  onSelect?: () => void;
}) {
  const isRunning = run.status === "running";
  const capLabel = run.applyCap > 0 ? `${run.applicationsSubmitted}/${run.applyCap}` : `${run.applicationsSubmitted}`;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    if ((e.key === "Enter" || e.key === " ") && onSelect) {
      e.preventDefault();
      onSelect();
    }
  };

  return (
    <Paper
      variant="outlined"
      sx={{
        borderColor: isRunning ? "info.main" : undefined,
        transition: "all 0.2s ease-in-out",
        "&:hover": { backgroundColor: "rgba(0, 0, 0, 0.02)" },
      }}
    >
      <Box
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={handleKeyDown}
        sx={{
          p: 1.5,
          cursor: "pointer",
          "&:focus-visible": {
            outline: "2px solid",
            outlineColor: "primary.main",
            outlineOffset: "-2px",
          },
        }}
        aria-label={`Run ${run.id}`}
      >
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
          <Chip
            size="small"
            label={isRunning ? "Running" : run.status || "unknown"}
            color={isRunning ? "info" : run.status === "failed" ? "error" : "default"}
            variant={isRunning ? "filled" : "outlined"}
          />
          <Typography variant="body2" sx={{ fontFamily: "monospace" }}>
            {run.id}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {run.startedAt ? formatInZone(run.startedAt, timeZone) : ""}
            {run.finishedAt ? ` – ${formatInZone(run.finishedAt, timeZone)}` : ""}
          </Typography>
          {run.trigger && (
            <Chip size="small" variant="outlined" label={run.trigger === "manual" ? "manual" : "scheduled"} />
          )}
        </Stack>
        <RunCounters run={run} capLabel={capLabel} isRunning={isRunning} />
        <RunCoverage coverage={run.discoveryCoverage} status={run.status} />
        {run.stoppedReason && (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: "block", mt: 0.5, overflowWrap: "anywhere" }}
          >
            Stopped: {run.stoppedReason}
          </Typography>
        )}
      </Box>
      <RunItemErrors errors={run.itemErrors ?? []} />
    </Paper>
  );
}
