import { useState } from "react";
import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Chip from "@mui/material/Chip";
import Typography from "@mui/material/Typography";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Table from "@mui/material/Table";
import TableHead from "@mui/material/TableHead";
import TableBody from "@mui/material/TableBody";
import TableRow from "@mui/material/TableRow";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import type { Insights, SegmentOutcome } from "./insights";
import { fmtInt, pct, SectionTitle } from "./shared";

type LeftTab = "channel" | "status";

/** High-signal outcome breakdowns by channel/ATS, status, profile, and approach. */
export function BreakdownsPanel({ insights }: { insights: Insights }) {
  const [leftTab, setLeftTab] = useState<LeftTab>("channel");

  return (
    <Box className="analytics__two-col">
      <Paper variant="outlined" sx={{ p: 3 }}>
        <Stack
          direction="row"
          sx={{ alignItems: "center", justifyContent: "space-between", gap: 1, flexWrap: "wrap" }}
        >
          <SectionTitle>
            {leftTab === "channel" ? "By channel / ATS" : "By status"}
          </SectionTitle>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={leftTab}
            onChange={(_, val: LeftTab | null) => {
              if (val) setLeftTab(val);
            }}
            aria-label="Breakdown dimension"
          >
            <ToggleButton value="channel">Channel / ATS</ToggleButton>
            <ToggleButton value="status">Status</ToggleButton>
          </ToggleButtonGroup>
        </Stack>

        <SegmentTable
          rows={leftTab === "channel" ? insights.byChannel : insights.byStatus}
          showTotalCount={leftTab === "status"}
        />
      </Paper>

      <Stack spacing={3}>
        <Paper variant="outlined" sx={{ p: 3 }}>
          <SectionTitle>By target profile</SectionTitle>
          <SegmentTable rows={insights.byProfile} />
        </Paper>

        <Paper variant="outlined" sx={{ p: 3 }}>
          <SectionTitle>By application approach</SectionTitle>
          <SegmentTable rows={insights.byApproach} />

          <Box sx={{ mt: 2, pt: 1.5, borderTop: "1px solid var(--line)" }}>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: "block", mb: 1, fontFamily: "var(--font-mono)", textTransform: "uppercase" }}
            >
              Outreach comparison
            </Typography>
            <Stack direction="row" spacing={3} sx={{ flexWrap: "wrap" }}>
              <OutreachSummary
                label="With outreach"
                seg={insights.outreach.withOutreach}
              />
              <OutreachSummary
                label="Without outreach"
                seg={insights.outreach.withoutOutreach}
              />
            </Stack>
          </Box>
        </Paper>
      </Stack>
    </Box>
  );
}

function SegmentTable({
  rows,
  showTotalCount = false,
}: {
  rows: SegmentOutcome[];
  showTotalCount?: boolean;
}) {
  if (rows.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
        No applications in this time range.
      </Typography>
    );
  }

  return (
    <TableContainer sx={{ mt: 1.5 }}>
      <Table size="small">
        <TableHead>
          <TableRow>
            <TableCell>Segment</TableCell>
            <TableCell align="right">{showTotalCount ? "Total" : "Sent"}</TableCell>
            <TableCell align="right">Positive</TableCell>
            <TableCell align="right">Open</TableCell>
            <TableCell align="right">Rejected</TableCell>
            <TableCell align="right">Pos %</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.label} hover>
              <TableCell>{row.label}</TableCell>
              <TableCell align="right" sx={{ fontFamily: "var(--font-mono)" }}>
                {fmtInt(showTotalCount ? row.count : row.submitted)}
              </TableCell>
              <TableCell
                align="right"
                sx={{
                  fontFamily: "var(--font-mono)",
                  color: row.positive > 0 ? "var(--attest)" : "inherit",
                  fontWeight: row.positive > 0 ? 600 : 400,
                }}
              >
                {fmtInt(row.positive)}
              </TableCell>
              <TableCell align="right" sx={{ fontFamily: "var(--font-mono)" }}>
                {fmtInt(row.open)}
              </TableCell>
              <TableCell
                align="right"
                sx={{
                  fontFamily: "var(--font-mono)",
                  color: row.rejected > 0 ? "var(--flag)" : "inherit",
                }}
              >
                {fmtInt(row.rejected)}
              </TableCell>
              <TableCell align="right">
                <Chip
                  size="small"
                  variant="outlined"
                  label={pct(row.positiveRate)}
                  color={row.positive > 0 ? "success" : "default"}
                  sx={{ fontFamily: "var(--font-mono)" }}
                />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

function OutreachSummary({ label, seg }: { label: string; seg: SegmentOutcome }) {
  return (
    <Box>
      <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
        {label} ({fmtInt(seg.submitted)} sent)
      </Typography>
      <Typography variant="body2" sx={{ fontFamily: "var(--font-mono)" }}>
        <span style={{ color: "var(--attest)", fontWeight: 600 }}>
          {pct(seg.positiveRate)} positive
        </span>{" "}
        · {fmtInt(seg.positive)} pos / {fmtInt(seg.rejected)} rej
      </Typography>
    </Box>
  );
}
