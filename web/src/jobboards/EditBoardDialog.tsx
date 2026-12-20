import { useEffect, useState } from "react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";

import type { BoardApiSpec, JobBoard } from "../api/types";
import { ApiDiscoveryPanel } from "./ApiDiscoveryPanel";
import { sourceKey } from "./sourceKey";

/** Edit dialog for a single job board. Default (catalog) boards only allow a
 * sign-in URL override; custom boards can also have their source renamed and
 * their search URL template edited (shown only in "direct" mode, since a
 * dork-only board never uses it). The posting-link pattern is also shown
 * only in "direct" mode but, unlike the search URL, is editable even for
 * default/catalog boards since it only affects link recognition. A source
 * rename is refused client-side
 * when it collides, casefolded and trimmed, with another board already on
 * the list — the server still enforces the rest of the searchUrl rules and
 * any 422 it returns is surfaced by the caller's own error Alert. */
export function EditBoardDialog({
  board,
  existingSources,
  onClose,
  onSave,
  saving,
}: {
  board: JobBoard;
  existingSources: Set<string>;
  onClose: () => void;
  onSave: (updated: JobBoard) => void;
  saving: boolean;
}) {
  const [source, setSource] = useState(board.source);
  const [signinUrl, setSigninUrl] = useState(board.signinUrl);
  const [mode, setMode] = useState<JobBoard["mode"]>(board.mode);
  const [searchUrl, setSearchUrl] = useState(board.searchUrl);
  const [postingUrlPattern, setPostingUrlPattern] = useState(board.postingUrlPattern);
  const [apiSpec, setApiSpec] = useState<BoardApiSpec | null>(board.apiSpec ?? null);
  const [collisionError, setCollisionError] = useState("");
  const [patternError, setPatternError] = useState("");

  useEffect(() => {
    setSource(board.source);
    setSigninUrl(board.signinUrl);
    setMode(board.mode);
    setSearchUrl(board.searchUrl);
    setPostingUrlPattern(board.postingUrlPattern);
    setApiSpec(board.apiSpec ?? null);
    setCollisionError("");
    setPatternError("");
  }, [board]);

  function handleSave() {
    const trimmedSource = source.trim();
    if (!board.isDefault) {
      const key = sourceKey(trimmedSource);
      if (!trimmedSource || existingSources.has(key)) {
        setCollisionError("Another board already uses this source.");
        return;
      }
    }
    // Direct boards (and custom API boards with direct fallback) expose these
    // fields; other modes keep their stored postingUrlPattern untouched.
    const showsDirectFields = mode === "direct" || (!board.isDefault && mode === "api");
    const trimmedPattern = showsDirectFields ? postingUrlPattern.trim() : board.postingUrlPattern;
    if (showsDirectFields && trimmedPattern && !/^https?:\/\//.test(trimmedPattern)) {
      setPatternError("Must start with http:// or https://");
      return;
    }
    setCollisionError("");
    setPatternError("");
    const updated: JobBoard = {
      ...board,
      source: board.isDefault ? board.source : trimmedSource,
      signinUrl: signinUrl.trim(),
      mode,
      searchUrl: board.isDefault
        ? board.searchUrl
        : showsDirectFields
          ? searchUrl.trim()
          : "",
      postingUrlPattern: trimmedPattern,
    };
    if (apiSpec !== null || board.apiSpec !== undefined) {
      updated.apiSpec = apiSpec;
    }
    onSave(updated);
  }

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Edit board</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {collisionError && <Alert severity="error">{collisionError}</Alert>}
          {!board.isDefault && (
            <TextField
              label="Source"
              size="small"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              autoFocus
            />
          )}
          <TextField
            label="Sign-in URL"
            size="small"
            value={signinUrl}
            onChange={(e) => setSigninUrl(e.target.value)}
            autoFocus={board.isDefault}
          />
          {!board.isDefault && !board.isApi && (
            <ApiDiscoveryPanel
              targetUrl={source || board.domain}
              searchUrl={searchUrl}
              apiSpec={apiSpec}
              onApplySpec={(spec, activate) => {
                setApiSpec(spec);
                if (activate) setMode("api");
              }}
              onClearSpec={() => {
                setApiSpec(null);
                if (mode === "api") setMode("direct");
              }}
              onToggleFallback={(fallbackToDirect) =>
                setApiSpec((prev) => (prev ? { ...prev, fallbackToDirect } : prev))
              }
            />
          )}
          {!board.isDefault && (mode === "direct" || mode === "api") && (
            <TextField
              label="Search URL template"
              size="small"
              value={searchUrl}
              onChange={(e) => setSearchUrl(e.target.value)}
              helperText={
                searchUrl.trim() && !searchUrl.includes("{location}")
                  ? "No {location} in this URL — your profiles' locations won't be applied on this board."
                  : "e.g. https://www.adzuna.de/search?q={keywords}&w={location} — {keywords} required, {location} optional"
              }
              slotProps={{
                formHelperText: {
                  sx: searchUrl.trim() && !searchUrl.includes("{location}") ? { color: "warning.main" } : undefined,
                },
              }}
            />
          )}
          {(mode === "direct" || (!board.isDefault && mode === "api")) && (
            <TextField
              label="Posting link pattern (optional)"
              size="small"
              value={postingUrlPattern}
              onChange={(e) => setPostingUrlPattern(e.target.value)}
              error={!!patternError}
              helperText={patternError || "e.g. https://www.example.com/jobs/*"}
            />
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" disabled={saving} onClick={handleSave}>
          Save
        </Button>
      </DialogActions>
    </Dialog>
  );
}
