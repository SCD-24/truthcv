import { useEffect, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TablePagination from "@mui/material/TablePagination";
import Typography from "@mui/material/Typography";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutlined";
import { listRejectedPage } from "../api/client";
import type { RejectedScreening, RejectedScreeningPage, ScreeningRecord } from "../api/types";
import { cooldownBlockLabel } from "../screenings/ScreeningsPage";
import { isCooldownActive } from "../settings/cooldown";
import { ClearRejectedButton } from "./ClearRejectedButton";
import { PostingUrl } from "./PostingUrl";
import { RejectionFilter } from "./RejectionFilter";
import { categoryLabel, categoryOf } from "./rejectionCategories";

const WRAPPING_CHIP = {
  height: "auto",
  maxWidth: "100%",
  "& .MuiChip-label": {
    display: "block",
    whiteSpace: "normal",
    overflowWrap: "anywhere",
    py: 0.25,
  },
} as const;

const REJECTED_PAGE_SIZE = 50;

export function rejectedTotal(data: RejectedScreeningPage | null): number {
  return (data?.categories ?? []).reduce((sum, c) => sum + c.count, 0);
}

function clearableCount(data: RejectedScreeningPage | null, category: string): number {
  if (category === "all") return rejectedTotal(data);
  return data?.categories.find((c) => c.key === category)?.count ?? 0;
}

function correctedPosition(
  res: RejectedScreeningPage,
  page: number,
  category: string,
): { page: number; category: string } | null {
  if (category !== "all" && !res.categories.some((c) => c.key === category)) {
    return { page: 0, category: "all" };
  }
  if (res.items.length === 0 && page > 0 && res.total > 0) return { page: page - 1, category };
  return null;
}

/** The Rejected tab's server page, fetched on mount and when page/category/refetch changes. */
export function useRejectedPage() {
  const [pos, setPos] = useState({ page: 0, category: "all" });
  const [nonce, setNonce] = useState(0);
  const [data, setData] = useState<RejectedScreeningPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    setLoading(true);
    const { page, category } = pos;
    listRejectedPage({ limit: REJECTED_PAGE_SIZE, offset: page * REJECTED_PAGE_SIZE, category })
      .then((res) => {
        if (!live) return;
        setError("");
        setData(res);
        const next = correctedPosition(res, page, category);
        if (next) setPos(next);
      })
      .catch((e) => live && setError(String(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [pos, nonce]);

  const patchItem = (updated: ScreeningRecord) =>
    setData(
      (d) =>
        d && {
          ...d,
          items: d.items.map((r) => (r.id === updated.id ? { ...updated, rejectedBy: r.rejectedBy } : r)),
        },
    );

  return {
    ...pos,
    data,
    loading,
    error,
    setPage: (page: number) => setPos((p) => ({ ...p, page })),
    setCategory: (category: string) => setPos({ page: 0, category }),
    refetch: () => setNonce((n) => n + 1),
    patchItem,
  };
}

export type RejectedView = ReturnType<typeof useRejectedPage>;

function ReviewRow({
  record,
  busy,
  checked,
  onToggle,
  onMoveToApprovals,
  onSaveUrl,
  onDelete,
  rejectedLabel,
}: {
  record: ScreeningRecord;
  busy: boolean;
  checked: boolean;
  onToggle: (id: string) => void;
  onMoveToApprovals: (id: string) => void;
  onSaveUrl: (id: string, url: string) => void;
  onDelete: (id: string) => void;
  rejectedLabel?: string;
}) {
  const active = isCooldownActive(record.cooldownExpires);
  return (
    <Paper variant="outlined" sx={{ p: 2, overflow: "hidden" }}>
      <Stack direction="row" spacing={2} sx={{ alignItems: "flex-start" }}>
        <Checkbox
          checked={checked}
          onChange={() => onToggle(record.id)}
          slotProps={{ input: { "aria-label": `Select ${record.company}` } }}
        />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="subtitle1" sx={{ overflowWrap: "anywhere" }}>
            {record.company}
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
            {record.role}
          </Typography>
          <PostingUrl url={record.url} busy={busy} onSave={(url) => onSaveUrl(record.id, url)} />
          {active && record.failingCriterion === "cooldown" ? (
            <Chip
              size="small"
              variant="outlined"
              color="warning"
              label={cooldownBlockLabel(record.cooldownWindow ?? null)}
              sx={{ mt: 0.5 }}
            />
          ) : null}
          <Stack
            direction="row"
            spacing={1}
            sx={{ mt: 0.5, alignItems: "flex-start", flexWrap: "wrap", rowGap: 1 }}
          >
            {rejectedLabel ? (
              <Chip size="small" label={rejectedLabel} sx={{ flexShrink: 0 }} />
            ) : null}
            {record.failingCriterion ? (
              <Chip
                size="small"
                label={
                  categoryOf(record) === record.failingCriterion
                    ? categoryLabel(record.failingCriterion)
                    : record.failingCriterion
                }
                sx={WRAPPING_CHIP}
              />
            ) : null}
            {record.reason ? (
              <Typography
                variant="body2"
                sx={{ color: "text.secondary", minWidth: 0, overflowWrap: "anywhere" }}
              >
                {record.reason}
              </Typography>
            ) : null}
          </Stack>
        </Box>
        <Button
          variant="outlined"
          size="small"
          disabled={busy}
          onClick={() => onMoveToApprovals(record.id)}
          sx={{ flexShrink: 0 }}
        >
          Move to approvals
        </Button>
        <IconButton
          aria-label={`Delete rejected posting for ${record.company}`}
          disabled={busy}
          onClick={() => onDelete(record.id)}
          sx={{ flexShrink: 0 }}
        >
          <DeleteOutlineIcon />
        </IconButton>
      </Stack>
    </Paper>
  );
}

export function RejectedToolbar({
  view,
  busy,
  allSelected,
  anySelected,
  onToggleAll,
  onCategoryChange,
  onDeleteSelected,
}: {
  view: RejectedView;
  busy: boolean;
  allSelected: boolean;
  anySelected: boolean;
  onToggleAll: () => void;
  onCategoryChange: (key: string) => void;
  onDeleteSelected: () => void;
}) {
  return (
    <Stack direction="row" spacing={2} sx={{ alignItems: "center" }}>
      <FormControlLabel
        control={
          <Checkbox
            checked={allSelected}
            onChange={onToggleAll}
            disabled={busy}
            slotProps={{ input: { "aria-label": "Select all rejected on this page" } }}
          />
        }
        label="Select all on this page"
      />
      <RejectionFilter
        categories={view.data?.categories ?? []}
        value={view.category}
        onChange={onCategoryChange}
      />
      <Button
        variant="outlined"
        color="error"
        size="small"
        disabled={busy || !anySelected}
        onClick={onDeleteSelected}
      >
        Delete selected
      </Button>
      <ClearRejectedButton
        category={view.category}
        count={clearableCount(view.data, view.category)}
        categoryLabel={categoryLabel(view.category)}
        onCleared={view.refetch}
      />
    </Stack>
  );
}

export function RejectedPanel({
  view,
  busy,
  selected,
  toolbar,
  onToggle,
  onPageChange,
  onMoveToApprovals,
  onSaveUrl,
  onDelete,
}: {
  view: RejectedView;
  busy: boolean;
  selected: string[];
  toolbar: React.ReactNode;
  onToggle: (id: string) => void;
  onPageChange: (page: number) => void;
  onMoveToApprovals: (id: string) => void;
  onSaveUrl: (id: string, url: string) => void;
  onDelete: (id: string) => void;
}) {
  const { data, error } = view;
  const alert = error ? <Alert severity="error">{error}</Alert> : null;
  if (!data) return alert ?? <CircularProgress />;
  if (rejectedTotal(data) === 0) {
    return alert ?? <Typography variant="body1">Nothing rejected.</Typography>;
  }
  const row = (r: RejectedScreening) => (
    <ReviewRow
      key={r.id}
      record={r}
      busy={busy}
      checked={selected.includes(r.id)}
      onToggle={onToggle}
      onMoveToApprovals={onMoveToApprovals}
      onSaveUrl={onSaveUrl}
      onDelete={onDelete}
      rejectedLabel={r.rejectedBy === "agent" ? "Rejected by agent" : "Rejected by you"}
    />
  );
  return (
    <Stack spacing={2} aria-busy={view.loading}>
      {alert}
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        Postings set aside by the agent's criteria or by you. You can send either kind back
        to the queue, or delete them for good.
      </Typography>
      {toolbar}
      {data.items.length === 0 ? (
        <Typography variant="body1">No rejections in this category.</Typography>
      ) : null}
      {data.items.map(row)}
      <TablePagination
        component="div"
        count={data.total}
        page={view.page}
        rowsPerPage={REJECTED_PAGE_SIZE}
        rowsPerPageOptions={[REJECTED_PAGE_SIZE]}
        onPageChange={(_, p) => onPageChange(p)}
      />
    </Stack>
  );
}
