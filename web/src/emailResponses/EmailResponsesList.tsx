import { useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Link from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TablePagination from "@mui/material/TablePagination";
import Typography from "@mui/material/Typography";
import { AppLink } from "../components/AppLink";
import { ButtonSpinner } from "../components/ButtonSpinner";
import { applicationsSearchPath } from "../routes";
import type {
  GmailAcceptStatus,
  GmailSuggestion,
  GmailSuggestionView,
} from "../api/types";

export const PAGE_SIZE = 20;

const QUICK_OVERRIDE_STATUSES: GmailAcceptStatus[] = [
  "Waiting",
  "Interviewing",
  "Rejected",
];

function formatDate(raw: string): string {
  const d = new Date(raw);
  if (!raw || Number.isNaN(d.getTime())) return raw;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(d);
}

function capitalise(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

export function companyOf(label: string): string {
  const i = label.lastIndexOf(" — ");
  return i > 0 ? label.slice(0, i) : label;
}

function cardTone(item: GmailSuggestion): string {
  if (item.classification === "interview" || item.suggested_status === "Offer") {
    return "email-responses__card--positive";
  }
  if (item.classification === "assessment" || item.suggested_status === "Waiting") {
    return "email-responses__card--pending";
  }
  if (item.classification === "rejection" || item.suggested_status === "Rejected") {
    return "email-responses__card--flag";
  }
  return "";
}

interface Props {
  view: GmailSuggestionView;
  items: GmailSuggestion[];
  total: number;
  page: number;
  pendingIds: string[];
  bulkBusy: boolean;
  onPageChange: (page: number) => void;
  onDismiss: (ids: string[]) => void;
  onAccept: (item: GmailSuggestion, statusOverride?: GmailAcceptStatus) => void;
}

interface RowProps {
  view: GmailSuggestionView;
  item: GmailSuggestion;
  busy: boolean;
  disabled: boolean;
  onDismiss: (ids: string[]) => void;
  onAccept: (item: GmailSuggestion, statusOverride?: GmailAcceptStatus) => void;
}

function RowActions({ view, item, busy, disabled, onDismiss, onAccept }: RowProps) {
  if (view === "applied" || item.state === "applied") {
    return (
      <Chip
        size="small"
        variant="outlined"
        label={
          item.suggested_status
            ? `Applied: ${item.suggested_status}`
            : "Applied"
        }
        sx={{
          fontFamily: "var(--font-mono)",
          color:
            item.suggested_status === "Rejected"
              ? "var(--flag)"
              : "var(--attest)",
          borderColor:
            item.suggested_status === "Rejected"
              ? "var(--flag)"
              : "var(--attest)",
        }}
      />
    );
  }

  return (
    <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 0.75 }}>
      {item.suggested_status ? (
        <Button
          size="small"
          variant={item.is_stale ? "outlined" : "contained"}
          disabled={disabled}
          aria-label={`Mark ${item.suggested_status}: ${item.subject}`}
          onClick={() => onAccept(item)}
        >
          {busy && <ButtonSpinner />}
          Mark {item.suggested_status}
        </Button>
      ) : (
        QUICK_OVERRIDE_STATUSES.map((st) => (
          <Button
            key={st}
            size="small"
            variant="outlined"
            color={st === "Rejected" ? "error" : "primary"}
            disabled={disabled}
            aria-label={`Set ${st}: ${item.subject}`}
            onClick={() => onAccept(item, st)}
          >
            {st}
          </Button>
        ))
      )}
      <Button
        size="small"
        variant="text"
        disabled={disabled}
        aria-label={`Dismiss: ${item.subject}`}
        onClick={() => onDismiss([item.id])}
      >
        {busy && <ButtonSpinner />}
        Dismiss
      </Button>
    </Stack>
  );
}

function EmailResponseCard(props: RowProps) {
  const { item } = props;
  const company = companyOf(item.application_label);
  const currentStatus = item.current_status;

  return (
    <Paper variant="outlined" className={`email-responses__card ${cardTone(item)}`}>
      <Stack
        direction={{ xs: "column", md: "row" }}
        sx={{ justifyContent: "space-between", alignItems: { md: "flex-start" }, gap: 2 }}
      >
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Stack
            direction="row"
            spacing={1.5}
            sx={{ alignItems: "baseline", justifyContent: "space-between", flexWrap: "wrap" }}
          >
            <Typography
              variant="subtitle1"
              sx={{ fontWeight: 600, overflowWrap: "anywhere", lineHeight: 1.3 }}
            >
              {item.subject || "(no subject)"}
            </Typography>
            <span className="email-responses__date">{formatDate(item.date)}</span>
          </Stack>

          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ mt: 0.5, overflowWrap: "anywhere" }}
          >
            {item.sender || item.sender_email} ·{" "}
            <Link
              component={AppLink}
              to={applicationsSearchPath(company)}
              underline="hover"
              sx={{ fontWeight: 500 }}
            >
              {item.application_label}
            </Link>
          </Typography>

          {item.snippet && (
            <div className="email-responses__snippet">{item.snippet}</div>
          )}

          <Stack direction="row" spacing={0.75} sx={{ mt: 1.25, flexWrap: "wrap", gap: 0.75 }}>
            <Chip
              size="small"
              variant="outlined"
              label={`${capitalise(item.classification || "other")} · ${item.match_confidence || "unknown"} confidence`}
              sx={{ fontFamily: "var(--font-mono)" }}
            />
            {currentStatus !== undefined && (
              <Chip
                size="small"
                variant="outlined"
                label={
                  currentStatus === null
                    ? "App deleted"
                    : `Current: ${currentStatus || "Unset"}`
                }
                sx={{
                  fontFamily: "var(--font-mono)",
                  ...(item.is_stale && {
                    color: "var(--pending)",
                    borderColor: "var(--pending)",
                  }),
                }}
              />
            )}
            {item.is_stale && (
              <Chip
                size="small"
                variant="outlined"
                label="Already handled"
                sx={{
                  fontFamily: "var(--font-mono)",
                  color: "var(--pending)",
                  borderColor: "var(--pending)",
                }}
              />
            )}
            {item.is_noise && (
              <Chip
                size="small"
                variant="outlined"
                label="Job alert noise"
                sx={{
                  fontFamily: "var(--font-mono)",
                  color: "var(--flag)",
                  borderColor: "var(--flag)",
                }}
              />
            )}
            {item.match_evidence.map((ev) => (
              <Chip
                key={ev}
                size="small"
                label={ev}
                sx={{
                  fontFamily: "var(--font-mono)",
                  fontSize: "0.7rem",
                  bgcolor: "var(--ground)",
                }}
              />
            ))}
          </Stack>
        </Box>

        <Box sx={{ flexShrink: 0 }}>
          <RowActions {...props} />
        </Box>
      </Stack>
    </Paper>
  );
}

function dismissBody(items: GmailSuggestion[]): string {
  const n = items.filter((s) => s.suggested_status).length;
  if (n === 0) return "These email responses will no longer be shown.";
  return `${n} of these would change an application's status. Dismissing them means you'll update those applications yourself.`;
}

/** Filtered email responses list with rich cards, actions, and page-level bulk dismiss. */
export function EmailResponsesList(props: Props) {
  const { view, items, total, page, pendingIds, bulkBusy } = props;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const canDismiss = view !== "applied";

  return (
    <Box>
      {items.length > 0 && (
        <>
          <Stack spacing={1.5}>
            {items.map((s) => (
              <EmailResponseCard
                key={s.id}
                view={view}
                item={s}
                busy={pendingIds.includes(s.id)}
                disabled={pendingIds.includes(s.id) || bulkBusy}
                onDismiss={props.onDismiss}
                onAccept={props.onAccept}
              />
            ))}
          </Stack>

          {canDismiss && (
            <Box sx={{ mt: 2 }}>
              <Button
                variant="outlined"
                size="small"
                disabled={bulkBusy}
                onClick={() => setConfirmOpen(true)}
              >
                {bulkBusy && <ButtonSpinner />}
                Dismiss all on this page
              </Button>
            </Box>
          )}
        </>
      )}

      <TablePagination
        component="div"
        count={total}
        page={page}
        rowsPerPage={PAGE_SIZE}
        rowsPerPageOptions={[PAGE_SIZE]}
        onPageChange={(_, p) => props.onPageChange(p)}
      />

      <Dialog open={confirmOpen} onClose={() => setConfirmOpen(false)}>
        <DialogTitle>
          Dismiss {items.length} email response{items.length === 1 ? "" : "s"}?
        </DialogTitle>
        <DialogContent>
          <Typography>{dismissBody(items)}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmOpen(false)}>Cancel</Button>
          <Button
            onClick={() => {
              setConfirmOpen(false);
              props.onDismiss(items.map((s) => s.id));
            }}
          >
            Dismiss
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
