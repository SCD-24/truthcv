import { useEffect, useMemo, useState } from "react";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Paper from "@mui/material/Paper";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import LinearProgress from "@mui/material/LinearProgress";
import CircularProgress from "@mui/material/CircularProgress";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import {
  getPipelineAnalytics,
  listApplications,
  updateApplication,
} from "../api/client";
import type { Application, PipelineAnalytics } from "../api/types";
import {
  computeInsights,
  timeRangeDays,
  type Insights,
  type TimeRange,
} from "./insights";
import { ActivityPanels } from "./ActivityPanels";
import { BreakdownsPanel } from "./BreakdownsPanel";
import { DataHygieneDrawer, FollowUpPanel } from "./FollowUpPanel";
import { PipelinePanel } from "./PipelinePanel";
import { fmtInt, pct } from "./shared";
import "../styles/analytics.css";

/**
 * The analytics view: the outbound application ledger and upstream screening
 * pipeline read back as actionable insight.
 *
 * Uses TruthCV's semantic palette strictly: seal-green (`--attest`) for
 * positive progress and submitted conversions, amber (`--pending`) for open
 * follow-up / ghosted attention states, and oxblood (`--flag`) for rejections
 * and active blockers.
 */
interface LastQuickUpdate {
  appId: string;
  company: string;
  prevStatus: string;
  prevResponseReceived: boolean;
  newStatus: "Waiting" | "Rejected";
}

export function AnalyticsPage() {
  const [apps, setApps] = useState<Application[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastUpdate, setLastUpdate] = useState<LastQuickUpdate | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [range, setRange] = useState<TimeRange>("all");
  const [pipeline, setPipeline] = useState<PipelineAnalytics | null>(null);
  const [pipelineLoading, setPipelineLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    listApplications()
      .then((rows) => {
        if (alive) setApps(rows);
      })
      .catch((e) => {
        if (alive) {
          setError(e instanceof Error ? e.message : "Couldn't load applications.");
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setPipelineLoading(true);
    getPipelineAnalytics(timeRangeDays(range), controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setPipeline(data);
      })
      .catch(() => {
        // Degrade quietly: application analytics stay usable if pipeline summary is unavailable.
      })
      .finally(() => {
        if (!controller.signal.aborted) setPipelineLoading(false);
      });
    return () => controller.abort();
  }, [range]);

  const insights = useMemo(
    () =>
      computeInsights(apps, {
        range,
        screeningProfiles: pipeline?.screeningProfiles,
      }),
    [apps, range, pipeline],
  );

  async function handleQuickStatus(appId: string, status: "Waiting" | "Rejected") {
    const prev = apps.find((a) => a.id === appId);
    setUpdatingId(appId);
    setActionError(null);
    try {
      const updated = await updateApplication(appId, {
        status,
        responseReceived: true,
      });
      setApps((rows) => rows.map((a) => (a.id === updated.id ? updated : a)));
      if (prev) {
        setLastUpdate({
          appId,
          company: prev.company || "application",
          prevStatus: prev.status,
          prevResponseReceived: prev.responseReceived,
          newStatus: status,
        });
      }
    } catch (e) {
      setActionError(
        e instanceof Error ? e.message : "Couldn't update application status.",
      );
    } finally {
      setUpdatingId(null);
    }
  }

  async function handleUndoQuickStatus() {
    if (!lastUpdate) return;
    const undo = lastUpdate;
    setUpdatingId(undo.appId);
    setActionError(null);
    try {
      const restored = await updateApplication(undo.appId, {
        status: undo.prevStatus,
        responseReceived: undo.prevResponseReceived,
      });
      setApps((rows) => rows.map((a) => (a.id === restored.id ? restored : a)));
      setLastUpdate(null);
    } catch (e) {
      setActionError(
        e instanceof Error ? e.message : "Couldn't undo status change.",
      );
    } finally {
      setUpdatingId(null);
    }
  }

  return (
    <Box className="analytics-page" aria-labelledby="analytics-title">
      <Stack
        direction={{ xs: "column", sm: "row" }}
        className="analytics-page__head"
        sx={{ mb: 3, alignItems: { sm: "flex-end" }, justifyContent: "space-between", gap: 2 }}
      >
        <Box>
          <Typography
            variant="overline"
            className="analytics__eyebrow"
            sx={{ display: "block" }}
          >
            Ledger insight
          </Typography>
          <Typography
            id="analytics-title"
            variant="h4"
            component="h1"
            className="analytics-page__title"
          >
            Analytics
          </Typography>
        </Box>

        <ToggleButtonGroup
          size="small"
          exclusive
          value={range}
          onChange={(_, next: TimeRange | null) => {
            if (next) setRange(next);
          }}
          aria-label="Time range"
        >
          <ToggleButton value="30d">Last 30d</ToggleButton>
          <ToggleButton value="90d">Last 90d</ToggleButton>
          <ToggleButton value="all">All time</ToggleButton>
        </ToggleButtonGroup>
      </Stack>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      {actionError && (
        <Alert
          severity="error"
          onClose={() => setActionError(null)}
          sx={{ mb: 2 }}
        >
          {actionError}
        </Alert>
      )}

      {lastUpdate && (
        <Paper
          variant="outlined"
          sx={{
            mb: 2,
            px: 2,
            py: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 2,
            borderColor: "var(--attest)",
          }}
        >
          <Typography variant="body2">
            Marked <strong>{lastUpdate.company}</strong> as {lastUpdate.newStatus}.
          </Typography>
          <Stack direction="row" spacing={1}>
            <Button
              size="small"
              variant="outlined"
              disabled={updatingId === lastUpdate.appId}
              onClick={() => void handleUndoQuickStatus()}
            >
              Undo
            </Button>
            <Button size="small" onClick={() => setLastUpdate(null)}>
              Dismiss
            </Button>
          </Stack>
        </Paper>
      )}

      {loading ? (
        <Stack direction="row" spacing={2} sx={{ py: 6, justifyContent: "center" }}>
          <CircularProgress size={20} sx={{ color: "var(--attest)" }} />
          <Typography color="text.secondary">Reading the ledger...</Typography>
        </Stack>
      ) : apps.length === 0 ? (
        <Stack spacing={3}>
          <Typography color="text.secondary" sx={{ py: 4, textAlign: "center" }}>
            No applications yet. Track a few in the Applications ledger and the
            numbers will show up here.
          </Typography>
          <PipelinePanel pipeline={pipeline} loading={pipelineLoading} />
        </Stack>
      ) : (
        <InsightsView
          insights={insights}
          pipeline={pipeline}
          pipelineLoading={pipelineLoading}
          updatingId={updatingId}
          onQuickStatus={handleQuickStatus}
        />
      )}
    </Box>
  );
}

function InsightsView({
  insights,
  pipeline,
  pipelineLoading,
  updatingId,
  onQuickStatus,
}: {
  insights: Insights;
  pipeline: PipelineAnalytics | null;
  pipelineLoading: boolean;
  updatingId: string | null;
  onQuickStatus: (appId: string, status: "Waiting" | "Rejected") => Promise<void>;
}) {
  const { totals, rates, pace, followUp } = insights;

  return (
    <Stack spacing={3.5}>
      <Box className="analytics__cards">
        <StatCard
          label="Submitted"
          value={fmtInt(totals.submitted)}
          sub={
            totals.drafts > 0
              ? `${fmtInt(totals.drafts)} drafts · ${pct(rates.docAttachRate)} with doc`
              : `${pct(rates.docAttachRate)} with attached doc`
          }
        />
        <StatCard
          label="Active pipeline"
          value={fmtInt(totals.activeOpen)}
          sub={`${fmtInt(followUp.actionable.length)} ready for follow-up`}
        />
        <RateCard
          label="Positive progress"
          rate={rates.positiveRate}
          tone="positive"
          sub={`${fmtInt(totals.positive)} of ${fmtInt(totals.submitted)} (waiting / interview / offer)`}
        />
        <RateCard
          label="Rejected"
          rate={rates.rejectionRate}
          tone="flag"
          sub={`${fmtInt(totals.rejected)} rejected · ${pct(rates.anyReplyRate)} any reply`}
        />
        <StatCard
          label="Weekly pace"
          value={`${pace.perWeek30d}/wk`}
          sub={`${fmtInt(pace.last7d)} last 7d · ${fmtInt(pace.last30d)} last 30d`}
        />
      </Box>

      <ActivityPanels insights={insights} />
      <FollowUpPanel
        followUp={followUp}
        updatingId={updatingId}
        onQuickStatus={onQuickStatus}
      />
      <BreakdownsPanel insights={insights} />
      <PipelinePanel pipeline={pipeline} loading={pipelineLoading} />
      <DataHygieneDrawer hygiene={insights.hygiene} />
    </Stack>
  );
}

function StatCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <Paper variant="outlined" sx={{ p: 2.5 }}>
      <div className="analytics__stat-label">{label}</div>
      <div className="analytics__stat-value">{value}</div>
      {sub && <div className="analytics__stat-sub">{sub}</div>}
    </Paper>
  );
}

function RateCard({
  label,
  rate,
  tone,
  sub,
}: {
  label: string;
  rate: number;
  tone: "positive" | "flag";
  sub: string;
}) {
  const barColor = tone === "positive" ? "var(--attest)" : "var(--flag)";
  return (
    <Paper variant="outlined" sx={{ p: 2.5 }}>
      <div className="analytics__stat-label">{label}</div>
      <div className="analytics__stat-value" style={{ color: barColor }}>
        {pct(rate)}
      </div>
      <LinearProgress
        variant="determinate"
        value={Math.round(rate * 100)}
        sx={{
          my: 1,
          height: 6,
          borderRadius: 3,
          bgcolor: "var(--line)",
          "& .MuiLinearProgress-bar": { bgcolor: barColor },
        }}
      />
      <div className="analytics__stat-sub">{sub}</div>
    </Paper>
  );
}
