import { useState } from "react";
import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Chip from "@mui/material/Chip";
import Button from "@mui/material/Button";
import Collapse from "@mui/material/Collapse";
import Typography from "@mui/material/Typography";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Table from "@mui/material/Table";
import TableHead from "@mui/material/TableHead";
import TableBody from "@mui/material/TableBody";
import TableRow from "@mui/material/TableRow";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import Link from "@mui/material/Link";
import { AppLink } from "../components/AppLink";
import { applicationsSearchPath } from "../routes";
import type { FollowUpItem, FollowUpQueues, HygieneSummary } from "./insights";
import { fmtInt, SectionTitle } from "./shared";

type QueueTab = "actionable" | "ghosted";
const INITIAL_VISIBLE = 10;

/** Actionable follow-up queue (14-29d) + likely ghosted triage (30d+). */
export function FollowUpPanel({
  followUp,
  updatingId,
  onQuickStatus,
}: {
  followUp: FollowUpQueues;
  updatingId: string | null;
  onQuickStatus: (appId: string, status: "Waiting" | "Rejected") => Promise<void>;
}) {
  const [tab, setTab] = useState<QueueTab>("actionable");
  const [showAll, setShowAll] = useState(false);

  const items: FollowUpItem[] =
    tab === "actionable"
      ? followUp.actionable
      : [...followUp.ghostedRecent, ...followUp.ghostedOlder];

  const visible = showAll ? items : items.slice(0, INITIAL_VISIBLE);
  const hiddenCount = Math.max(0, items.length - visible.length);

  return (
    <Paper variant="outlined" sx={{ p: 3 }}>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        sx={{ alignItems: { sm: "center" }, justifyContent: "space-between", gap: 1.5 }}
      >
        <Box>
          <SectionTitle>Follow-up queue</SectionTitle>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Open silent applications only (rejected, offers, and drafts excluded).
          </Typography>
        </Box>

        <ToggleButtonGroup
          size="small"
          exclusive
          value={tab}
          onChange={(_, next: QueueTab | null) => {
            if (next) {
              setTab(next);
              setShowAll(false);
            }
          }}
          aria-label="Follow-up queue filter"
        >
          <ToggleButton value="actionable">
            Follow up 14-29d ({fmtInt(followUp.actionable.length)})
          </ToggleButton>
          <ToggleButton value="ghosted">
            Ghosted 30d+ ({fmtInt(followUp.ghostedTotal)})
          </ToggleButton>
        </ToggleButtonGroup>
      </Stack>

      <Stack direction="row" spacing={1} sx={{ mt: 1.5, mb: 2, flexWrap: "wrap", gap: 1 }}>
        <Chip
          size="small"
          variant="outlined"
          label={`Fresh <14d: ${fmtInt(followUp.freshCount)}`}
          sx={{ fontFamily: "var(--font-mono)" }}
        />
        <Chip
          size="small"
          variant="outlined"
          label={`30-59d silent: ${fmtInt(followUp.ghostedRecent.length)}`}
          sx={{ fontFamily: "var(--font-mono)" }}
        />
        <Chip
          size="small"
          variant="outlined"
          label={`60d+ silent: ${fmtInt(followUp.ghostedOlder.length)}`}
          sx={{ fontFamily: "var(--font-mono)" }}
        />
      </Stack>

      {items.length === 0 ? (
        <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
          {tab === "actionable"
            ? "No open applications in the 14-29 day follow-up window."
            : "No silent applications past 30 days."}
        </Typography>
      ) : (
        <>
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Company</TableCell>
                  <TableCell>Role</TableCell>
                  <TableCell>Applied</TableCell>
                  <TableCell align="right">Silent</TableCell>
                  <TableCell align="right">Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {visible.map(({ app, daysSilent }) => {
                  const busy = updatingId === app.id;
                  return (
                    <TableRow key={app.id} hover>
                      <TableCell sx={{ fontWeight: 500 }}>
                        <Link
                          component={AppLink}
                          to={applicationsSearchPath(app.company)}
                          underline="hover"
                          color="inherit"
                        >
                          {app.company || "Unnamed"}
                        </Link>
                      </TableCell>
                      <TableCell>{app.role || "Unset"}</TableCell>
                      <TableCell sx={{ fontFamily: "var(--font-mono)", fontSize: "0.78rem" }}>
                        {app.applicationDate || "Unknown"}
                      </TableCell>
                      <TableCell align="right">
                        <Chip
                          size="small"
                          variant="outlined"
                          label={`${daysSilent}d`}
                          sx={{
                            fontFamily: "var(--font-mono)",
                            color: daysSilent >= 30 ? "var(--flag)" : "var(--pending)",
                            borderColor: daysSilent >= 30 ? "var(--flag)" : "var(--pending)",
                          }}
                        />
                      </TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                          <Button
                            size="small"
                            variant="outlined"
                            disabled={busy}
                            onClick={() => void onQuickStatus(app.id, "Waiting")}
                          >
                            Mark waiting
                          </Button>
                          <Button
                            size="small"
                            variant="outlined"
                            color="error"
                            disabled={busy}
                            onClick={() => void onQuickStatus(app.id, "Rejected")}
                          >
                            Mark rejected
                          </Button>
                        </Stack>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>

          {hiddenCount > 0 && (
            <Box sx={{ mt: 1.5, textAlign: "center" }}>
              <Button size="small" onClick={() => setShowAll(true)}>
                Show remaining {fmtInt(hiddenCount)}
              </Button>
            </Box>
          )}
          {showAll && items.length > INITIAL_VISIBLE && (
            <Box sx={{ mt: 1.5, textAlign: "center" }}>
              <Button size="small" onClick={() => setShowAll(false)}>
                Show fewer
              </Button>
            </Box>
          )}
        </>
      )}
    </Paper>
  );
}

/** Collapsed data-hygiene drawer focused on active record gaps. */
export function DataHygieneDrawer({ hygiene }: { hygiene: HygieneSummary }) {
  const [open, setOpen] = useState(false);

  return (
    <Paper variant="outlined" sx={{ p: 2.5 }}>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        sx={{ alignItems: { sm: "center" }, justifyContent: "space-between", gap: 1.5 }}
      >
        <Box>
          <SectionTitle>Data hygiene</SectionTitle>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            {hygiene.activeGaps.length === 0
              ? "All active applications have a status and role."
              : `${fmtInt(hygiene.activeGaps.length)} active application${
                  hygiene.activeGaps.length === 1 ? "" : "s"
                } missing status or role.`}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", gap: 1 }}>
          <Chip
            size="small"
            variant="outlined"
            label={`Missing role: ${fmtInt(hygiene.missingRole)}`}
            sx={{ fontFamily: "var(--font-mono)" }}
          />
          <Chip
            size="small"
            variant="outlined"
            label={`Missing URL: ${fmtInt(hygiene.missingUrl)}`}
            sx={{ fontFamily: "var(--font-mono)" }}
          />
          <Chip
            size="small"
            variant="outlined"
            label={`No doc: ${fmtInt(hygiene.missingDocument)}`}
            sx={{ fontFamily: "var(--font-mono)" }}
          />
          {hygiene.activeGaps.length > 0 && (
            <Button size="small" variant="text" onClick={() => setOpen((v) => !v)}>
              {open ? "Hide active gaps" : `Inspect active (${fmtInt(hygiene.activeGaps.length)})`}
            </Button>
          )}
        </Stack>
      </Stack>

      <Collapse in={open && hygiene.activeGaps.length > 0}>
        <Stack spacing={1} sx={{ mt: 2, pt: 2, borderTop: "1px solid var(--line)" }}>
          {hygiene.activeGaps.map(({ app, missing }) => (
            <Stack
              key={app.id}
              direction="row"
              spacing={1}
              sx={{ alignItems: "center", flexWrap: "wrap" }}
            >
              <Link
                component={AppLink}
                to={applicationsSearchPath(app.company)}
                underline="hover"
                variant="body2"
                sx={{ fontWeight: 500 }}
              >
                {app.company || "Unnamed"}
              </Link>
              <Typography variant="caption" color="text.secondary" sx={{ fontFamily: "var(--font-mono)" }}>
                {app.applicationDate || "undated"}
              </Typography>
              {missing.map((field) => (
                <Chip
                  key={field}
                  size="small"
                  variant="outlined"
                  label={`missing ${field}`}
                  sx={{
                    color: "var(--flag)",
                    borderColor: "var(--flag)",
                    fontFamily: "var(--font-mono)",
                  }}
                />
              ))}
            </Stack>
          ))}
        </Stack>
      </Collapse>
    </Paper>
  );
}
