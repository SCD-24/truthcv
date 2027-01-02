import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Chip from "@mui/material/Chip";
import Link from "@mui/material/Link";
import Typography from "@mui/material/Typography";
import Table from "@mui/material/Table";
import TableHead from "@mui/material/TableHead";
import TableBody from "@mui/material/TableBody";
import TableRow from "@mui/material/TableRow";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import type { PipelineAnalytics } from "../api/types";
import { AppLink } from "../components/AppLink";
import { ROUTES } from "../routes";
import { fmtInt, humanizeKey, pct, SectionTitle } from "./shared";

/** Server-aggregated Discovery -> Screening -> Approval -> Applied pipeline. */
export function PipelinePanel({
  pipeline,
  loading,
}: {
  pipeline: PipelineAnalytics | null;
  loading: boolean;
}) {
  if (loading && !pipeline) {
    return (
      <Paper variant="outlined" sx={{ p: 3 }}>
        <SectionTitle>Screening &amp; discovery pipeline</SectionTitle>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
          Loading pipeline metrics...
        </Typography>
      </Paper>
    );
  }

  if (!pipeline || pipeline.funnel.total === 0) return null;

  const { funnel, rejectionReasons, sources, screeningBlockers, activeApplyBlockers } = pipeline;
  const surfaced = funnel.passed + funnel.deferred;
  const evalRate = funnel.total > 0 ? funnel.evaluated / funnel.total : 0;
  const surfaceRate = funnel.evaluated > 0 ? surfaced / funnel.evaluated : 0;
  const applyConv = surfaced > 0 ? funnel.applied / surfaced : 0;
  const topReasons = rejectionReasons.slice(0, 7);
  const maxReason = Math.max(...topReasons.map((r) => r.count), 1);

  return (
    <Paper variant="outlined" sx={{ p: 3 }}>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        sx={{ alignItems: { sm: "center" }, justifyContent: "space-between", gap: 1 }}
      >
        <Box>
          <SectionTitle>Screening &amp; discovery pipeline</SectionTitle>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Upstream automation funnel across discovered job postings.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
          {funnel.pendingApproval > 0 && (
            <Chip
              size="small"
              variant="outlined"
              component={AppLink}
              to={ROUTES.approvals}
              clickable
              label={`${fmtInt(funnel.pendingApproval)} pending approval`}
              sx={{
                color: "var(--pending)",
                borderColor: "var(--pending)",
                fontFamily: "var(--font-mono)",
              }}
            />
          )}
          {funnel.approvedQueued > 0 && (
            <Chip
              size="small"
              variant="outlined"
              component={AppLink}
              to={ROUTES.approvals}
              clickable
              label={`${fmtInt(funnel.approvedQueued)} queued to apply`}
              sx={{
                color: "var(--attest)",
                borderColor: "var(--attest)",
                fontFamily: "var(--font-mono)",
              }}
            />
          )}
        </Stack>
      </Stack>

      <Box className="analytics__pipeline-strip" sx={{ mt: 2 }}>
        <PipelineStage
          label="Discovered"
          value={fmtInt(funnel.total)}
          sub={`${fmtInt(funnel.unreadable)} unreadable`}
        />
        <PipelineStage
          label="Evaluated"
          value={fmtInt(funnel.evaluated)}
          sub={`${pct(evalRate)} of discovered`}
        />
        <PipelineStage
          label="Surfaced"
          value={fmtInt(surfaced)}
          sub={`${fmtInt(funnel.passed)} passed · ${fmtInt(funnel.deferred)} deferred (${pct(surfaceRate)})`}
        />
        <PipelineStage
          label="Applied"
          value={fmtInt(funnel.applied)}
          sub={`${pct(applyConv)} of surfaced`}
          accent="positive"
        />
      </Box>

      <Box className="analytics__two-col" sx={{ mt: 3 }}>
        <Box>
          <SectionTitle>Top screening rejection reasons</SectionTitle>
          {topReasons.length === 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
              No rejected screenings in this range.
            </Typography>
          ) : (
            <Stack spacing={1.25} sx={{ mt: 1.5 }}>
              {topReasons.map((item) => {
                const share = funnel.rejected > 0 ? item.count / funnel.rejected : 0;
                const widthPct = Math.max((item.count / maxReason) * 100, 3);
                return (
                  <Box key={item.key}>
                    <Stack
                      direction="row"
                      sx={{ justifyContent: "space-between", alignItems: "baseline", mb: 0.25 }}
                    >
                      <Typography variant="body2">{humanizeKey(item.key)}</Typography>
                      <span className="analytics__mono-metric">
                        {fmtInt(item.count)} ({pct(share)})
                      </span>
                    </Stack>
                    <div className="analytics__hbar-track">
                      <div
                        className="analytics__hbar-fill analytics__hbar-fill--flag"
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </Box>
                );
              })}
            </Stack>
          )}
        </Box>

        <Box>
          <SectionTitle>Source conversion</SectionTitle>
          <TableContainer sx={{ mt: 1 }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Source</TableCell>
                  <TableCell align="right">Seen</TableCell>
                  <TableCell align="right">Surfaced</TableCell>
                  <TableCell align="right">Applied</TableCell>
                  <TableCell align="right">Unreadable</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {sources.map((row) => (
                  <TableRow key={row.source} hover>
                    <TableCell sx={{ fontFamily: "var(--font-mono)", fontSize: "0.78rem" }}>
                      {row.source}
                    </TableCell>
                    <TableCell align="right" sx={{ fontFamily: "var(--font-mono)" }}>
                      {fmtInt(row.total)}
                    </TableCell>
                    <TableCell align="right" sx={{ fontFamily: "var(--font-mono)" }}>
                      {fmtInt(row.surfaced)}
                    </TableCell>
                    <TableCell
                      align="right"
                      sx={{
                        fontFamily: "var(--font-mono)",
                        color: row.applied > 0 ? "var(--attest)" : "inherit",
                        fontWeight: row.applied > 0 ? 600 : 400,
                      }}
                    >
                      {fmtInt(row.applied)}
                    </TableCell>
                    <TableCell
                      align="right"
                      sx={{
                        fontFamily: "var(--font-mono)",
                        color: row.unreadable > 0 ? "var(--ink-soft)" : "inherit",
                      }}
                    >
                      {fmtInt(row.unreadable)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </Box>
      </Box>

      {(activeApplyBlockers.length > 0 || screeningBlockers.length > 0) && (
        <Stack
          direction={{ xs: "column", sm: "row" }}
          spacing={2}
          sx={{ mt: 2.5, pt: 2, borderTop: "1px solid var(--line)", flexWrap: "wrap" }}
        >
          {activeApplyBlockers.length > 0 && (
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", gap: 0.75 }}>
              <Typography
                variant="caption"
                sx={{ fontFamily: "var(--font-mono)", textTransform: "uppercase", color: "var(--flag)" }}
              >
                Active apply blockers:
              </Typography>
              {activeApplyBlockers.map((b) => (
                <Chip
                  key={b.key}
                  size="small"
                  variant="outlined"
                  label={`${humanizeKey(b.key)}: ${fmtInt(b.count)}`}
                  sx={{
                    color: "var(--flag)",
                    borderColor: "var(--flag)",
                    fontFamily: "var(--font-mono)",
                  }}
                />
              ))}
              <Link component={AppLink} to={ROUTES.approvals} variant="caption" underline="hover">
                Open Approvals
              </Link>
            </Stack>
          )}

          {screeningBlockers.length > 0 && (
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", gap: 0.75 }}>
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ fontFamily: "var(--font-mono)", textTransform: "uppercase" }}
              >
                Screening load blockers:
              </Typography>
              {screeningBlockers.map((b) => (
                <Chip
                  key={b.key}
                  size="small"
                  variant="outlined"
                  label={`${humanizeKey(b.key)}: ${fmtInt(b.count)}`}
                  sx={{ fontFamily: "var(--font-mono)" }}
                />
              ))}
            </Stack>
          )}
        </Stack>
      )}
    </Paper>
  );
}

function PipelineStage({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub: string;
  accent?: "positive";
}) {
  return (
    <Box className="analytics__pipeline-card">
      <div className="analytics__stat-label">{label}</div>
      <div
        className="analytics__stat-value"
        style={accent === "positive" ? { color: "var(--attest)" } : undefined}
      >
        {value}
      </div>
      <div className="analytics__stat-sub">{sub}</div>
    </Box>
  );
}
