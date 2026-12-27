import { useState } from "react";
import Button from "@mui/material/Button";
import Link from "@mui/material/Link";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { safeHref } from "../utils/safeUrl";

/** Editable posting URL: empty input when missing, clickable safe link + Edit toggle when set. */
export function PostingUrl({
  url,
  busy,
  onSave,
}: {
  url: string;
  busy: boolean;
  onSave: (url: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(url);

  if (!url) {
    return (
      <Stack direction="row" spacing={1} sx={{ mt: 1, alignItems: "center" }}>
        <TextField
          label="Posting URL"
          size="small"
          placeholder="https://..."
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <Button
          variant="outlined"
          size="small"
          disabled={busy || !draft.trim()}
          onClick={() => onSave(draft)}
        >
          Save URL
        </Button>
      </Stack>
    );
  }

  if (!editing) {
    const safe = safeHref(url);
    return (
      <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
        {safe ? (
          <Link href={safe} title={url} target="_blank" rel="noreferrer" variant="body2">
            link
          </Link>
        ) : (
          <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
            {url}
          </Typography>
        )}
        <Button
          size="small"
          onClick={() => {
            setDraft(url);
            setEditing(true);
          }}
        >
          Edit URL
        </Button>
      </Stack>
    );
  }

  return (
    <Stack direction="row" spacing={1} sx={{ mt: 1, alignItems: "center" }}>
      <TextField
        label="Posting URL"
        size="small"
        placeholder="https://..."
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <Button
        variant="outlined"
        size="small"
        disabled={busy || !draft.trim()}
        onClick={() => {
          onSave(draft);
          setEditing(false);
        }}
      >
        Save URL
      </Button>
      <Button
        size="small"
        onClick={() => {
          setDraft(url);
          setEditing(false);
        }}
      >
        Cancel
      </Button>
    </Stack>
  );
}
