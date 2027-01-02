import { useState } from "react";
import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Chip from "@mui/material/Chip";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import type {
  ActivityBucket,
  FunnelStage,
  Insights,
  SeriesGranularity,
} from "./insights";
import { fmtInt, pct, SectionTitle } from "./shared";

/** Outcome funnel + stacked weekly/monthly application activity chart. */
export function ActivityPanels({ insights }: { insights: Insights }) {
  const [granularity, setGranularity] = useState<SeriesGranularity>("week");
  const series =
    granularity === "week" ? insights.weeklySeries : insights.monthlySeries;

  return (
    <Box className="analytics__two-col">
      <OutcomeFunnelPanel
        funnel={insights.funnel}
        rejected={insights.totals.rejected}
        ghosted={insights.totals.ghosted}
        submitted={insights.totals.submitted}
      />
      <ActivityChartPanel
        series={series}
        granularity={granularity}
        onGranularityChange={setGranularity}
      />
    </Box>
  );
}

function OutcomeFunnelPanel({
  funnel,
  rejected,
  ghosted,
  submitted,
}: {
  funnel: FunnelStage[];
  rejected: number;
  ghosted: number;
  submitted: number;
}) {
  const peak = Math.max(submitted, 1);

  return (
    <Paper variant="outlined" sx={{ p: 3 }}>
      <SectionTitle>Outcome funnel</SectionTitle>
      <Stack spacing={1.5} sx={{ mt: 2 }}>
        {funnel.map((stage) => {
          const widthPct = stage.count > 0 ? Math.max((stage.count / peak) * 100, 3) : 0;
          return (
            <Box key={stage.key} className="analytics__funnel-row">
              <Stack
                direction="row"
                sx={{ justifyContent: "space-between", alignItems: "baseline", mb: 0.5 }}
              >
                <Typography variant="body2" sx={{ fontWeight: 500 }}>
                  {stage.label}
                </Typography>
                <span className="analytics__mono-metric">
                  {fmtInt(stage.count)} ({pct(stage.rate)})
                </span>
              </Stack>
              <div className="analytics__hbar-track">
                <div
                  className={`analytics__hbar-fill analytics__hbar-fill--${stage.tone}`}
                  style={{ width: `${widthPct}%` }}
                />
              </div>
            </Box>
          );
        })}
      </Stack>

      <Stack direction="row" spacing={1} sx={{ mt: 2.5, flexWrap: "wrap", gap: 1 }}>
        <Chip
          size="small"
          variant="outlined"
          label={`Rejected: ${fmtInt(rejected)}`}
          sx={{
            color: "var(--flag)",
            borderColor: "var(--flag)",
            fontFamily: "var(--font-mono)",
          }}
        />
        <Chip
          size="small"
          variant="outlined"
          label={`Likely ghosted (30d+): ${fmtInt(ghosted)}`}
          sx={{
            color: "var(--pending)",
            borderColor: "var(--pending)",
            fontFamily: "var(--font-mono)",
          }}
        />
      </Stack>
    </Paper>
  );
}

function ActivityChartPanel({
  series,
  granularity,
  onGranularityChange,
}: {
  series: ActivityBucket[];
  granularity: SeriesGranularity;
  onGranularityChange: (next: SeriesGranularity) => void;
}) {
  const peak = Math.max(...series.map((b) => b.applied), 1);

  return (
    <Paper variant="outlined" sx={{ p: 3 }}>
      <Stack
        direction="row"
        sx={{ alignItems: "center", justifyContent: "space-between", gap: 1, flexWrap: "wrap" }}
      >
        <SectionTitle>
          Applications per {granularity === "week" ? "week" : "month"}
        </SectionTitle>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={granularity}
          onChange={(_, val: SeriesGranularity | null) => {
            if (val) onGranularityChange(val);
          }}
          aria-label="Chart granularity"
        >
          <ToggleButton value="week">Weekly</ToggleButton>
          <ToggleButton value="month">Monthly</ToggleButton>
        </ToggleButtonGroup>
      </Stack>

      {series.length === 0 ? (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 3 }}>
          No dated applications in this time range.
        </Typography>
      ) : (
        <>
          <div className="analytics__chart">
            {series.map((bucket) => (
              <StackedColumn key={bucket.key} bucket={bucket} peak={peak} />
            ))}
          </div>
          <Stack direction="row" spacing={2} sx={{ mt: 2, flexWrap: "wrap" }}>
            <LegendDot label="Positive" className="analytics__dot--positive" />
            <LegendDot label="Open" className="analytics__dot--open" />
            <LegendDot label="Rejected" className="analytics__dot--rejected" />
          </Stack>
        </>
      )}
    </Paper>
  );
}

function StackedColumn({ bucket, peak }: { bucket: ActivityBucket; peak: number }) {
  const totalHeight = bucket.applied > 0 ? Math.max(Math.round((bucket.applied / peak) * 100), 4) : 0;
  const denom = Math.max(bucket.applied, 1);
  const posPct = (bucket.positive / denom) * 100;
  const openPct = (bucket.open / denom) * 100;
  const rejPct = (bucket.rejected / denom) * 100;

  const tooltipText =
    bucket.applied === 0
      ? `${bucket.label}: 0 applications`
      : `${bucket.label}: ${bucket.applied} submitted (${bucket.positive} positive, ${bucket.open} open, ${bucket.rejected} rejected)`;

  return (
    <Tooltip title={tooltipText} arrow placement="top">
      <div className="analytics__bar-col">
        <span className="analytics__bar-count">
          {bucket.applied > 0 ? bucket.applied : ""}
        </span>
        <div className="analytics__bar-stack">
          {bucket.applied > 0 ? (
            <div className="analytics__bar" style={{ height: `${totalHeight}%` }}>
              {bucket.rejected > 0 && (
                <div
                  className="analytics__bar-seg analytics__bar-seg--rejected"
                  style={{ height: `${rejPct}%` }}
                />
              )}
              {bucket.open > 0 && (
                <div
                  className="analytics__bar-seg analytics__bar-seg--open"
                  style={{ height: `${openPct}%` }}
                />
              )}
              {bucket.positive > 0 && (
                <div
                  className="analytics__bar-seg analytics__bar-seg--positive"
                  style={{ height: `${posPct}%` }}
                />
              )}
            </div>
          ) : (
            <div className="analytics__bar-empty" />
          )}
        </div>
        <span className="analytics__bar-label">{bucket.label}</span>
      </div>
    </Tooltip>
  );
}

function LegendDot({ label, className }: { label: string; className: string }) {
  return (
    <span className="analytics__legend-item">
      <span className={`analytics__dot ${className}`} aria-hidden="true" />
      {label}
    </span>
  );
}
