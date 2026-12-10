import { useState } from "react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { clearRejected } from "../api/client";
import { ButtonSpinner } from "../components/ButtonSpinner";

/** The page's sentinel category meaning "no filter". */
const ALL_CATEGORY = "all";
const TITLE_ID = "clear-rejected-title";
const BODY_ID = "clear-rejected-body";

/** Props for {@link ClearRejectedButton}. */
export interface ClearRejectedButtonProps {
  /** Active category key, or "all" when unfiltered. */
  category: string;
  /** How many rejections the clear will remove (the active category's count). */
  count: number;
  /** Human label for the active category; named in the title when filtered. */
  categoryLabel?: string;
  /** Called after a successful clear, to refetch the list. */
  onCleared: () => void;
}

function dialogTitle(count: number, category: string, label?: string): string {
  const scope = category !== ALL_CATEGORY && label ? ` ${label}` : "";
  return `Delete all ${count}${scope} ${count === 1 ? "rejection" : "rejections"}?`;
}

/** "Delete all rejections" button with a confirm dialog. Clearing empties the
 * active category (everything when unfiltered). Failures show an inline alert
 * and leave the list untouched; success calls `onCleared`. */
export function ClearRejectedButton({
  category,
  count,
  categoryLabel,
  onCleared,
}: ClearRejectedButtonProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      await clearRejected(category === ALL_CATEGORY ? undefined : category);
      setOpen(false);
      onCleared();
    } catch (e) {
      setOpen(false);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack spacing={1}>
      <Button
        variant="outlined"
        color="error"
        size="small"
        disabled={busy || count === 0}
        onClick={() => setOpen(true)}
      >
        {busy && <ButtonSpinner />}
        Delete all rejections
      </Button>
      {error && <Alert severity="error">{error}</Alert>}
      <Dialog
        open={open}
        onClose={() => !busy && setOpen(false)}
        aria-labelledby={TITLE_ID}
        aria-describedby={BODY_ID}
      >
        <DialogTitle id={TITLE_ID}>{dialogTitle(count, category, categoryLabel)}</DialogTitle>
        <DialogContent>
          <Typography id={BODY_ID}>
            This empties the Rejected list. These jobs stay blocked and will not come back to your
            approval queue. You cannot undo this.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)} disabled={busy}>
            Cancel
          </Button>
          <Button color="error" onClick={confirm} disabled={busy}>
            Delete all
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
