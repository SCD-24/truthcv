import { useEffect, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Collapse from "@mui/material/Collapse";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  generateScreeningLetter,
  getScreeningLetter,
  GuardrailBlockedError,
  saveScreeningLetter,
  setScreeningPostingText,
} from "../api/client";
import type {
  BlockedClaim,
  CoverLetterApprovals,
  CoverLetterDraft,
  ScreeningRecord,
} from "../api/types";
import { approvalsFrom, BlockedClaimsPanel, type Decision } from "../components/BlockedClaimsPanel";

/** The cover-letter draft editor for one pending screening card. */
export function CoverLetterSection({
  record,
  letterStyle,
  draftCache,
  onPostingTextSaved,
}: {
  record: ScreeningRecord;
  letterStyle: { length: string; presetId?: string };
  draftCache: Map<string, CoverLetterDraft | null>;
  onPostingTextSaved: (id: string, text: string) => void;
}) {
  const cached = draftCache.has(record.id) ? (draftCache.get(record.id) ?? null) : undefined;
  const [draft, setDraft] = useState<CoverLetterDraft | null>(cached ?? null);
  const [loaded, setLoaded] = useState(cached !== undefined);
  const [text, setText] = useState(cached?.text ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showPosting, setShowPosting] = useState(false);
  const [postingText, setPostingText] = useState(record.postingText);
  const [postingTextDraft, setPostingTextDraft] = useState("");
  const [blockedClaims, setBlockedClaims] = useState<BlockedClaim[]>([]);
  const [blockedParagraphs, setBlockedParagraphs] = useState<unknown[]>([]);
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [blockedStyle, setBlockedStyle] = useState<{ length: string; presetId?: string }>({
    length: "standard",
  });

  useEffect(() => {
    setPostingText(record.postingText);
  }, [record.postingText]);

  useEffect(() => {
    if (draftCache.has(record.id)) {
      const hit = draftCache.get(record.id) ?? null;
      setDraft(hit);
      setText(hit?.text ?? "");
      setLoaded(true);
      return;
    }
    let live = true;
    getScreeningLetter(record.id)
      .then((d) => {
        draftCache.set(record.id, d);
        if (!live) return;
        setDraft(d);
        setText(d?.text ?? "");
        setLoaded(true);
      })
      .catch((e) => {
        if (!live) return;
        setError(String(e));
        setLoaded(true);
      });
    return () => {
      live = false;
    };
  }, [record.id, draftCache]);

  async function generate(opts?: {
    approvals?: CoverLetterApprovals;
    paragraphs?: unknown[];
    length?: string;
    presetId?: string;
  }) {
    setBusy(true);
    setError("");
    const style = opts
      ? { length: opts.length ?? letterStyle.length, presetId: opts.presetId }
      : { length: letterStyle.length, presetId: letterStyle.presetId };
    try {
      const d = await generateScreeningLetter(record.id, { ...opts, ...style });
      draftCache.set(record.id, d);
      setDraft(d);
      setText(d.text);
      setBlockedClaims([]);
      setBlockedParagraphs([]);
      setDecisions({});
    } catch (e) {
      if (e instanceof GuardrailBlockedError && e.claims.length > 0) {
        setBlockedClaims(e.claims);
        setBlockedParagraphs(e.paragraphs);
        setBlockedStyle(style);
        setDecisions({});
      } else {
        setError(String(e));
      }
    } finally {
      setBusy(false);
    }
  }

  function decide(claimId: string, choice: Decision) {
    setDecisions((prev) => ({ ...prev, [claimId]: choice }));
  }

  function recheck() {
    generate({
      approvals: approvalsFrom(blockedClaims, decisions),
      paragraphs: blockedParagraphs,
      ...blockedStyle,
    });
  }

  async function save() {
    setBusy(true);
    setError("");
    try {
      const d = await saveScreeningLetter(record.id, text);
      draftCache.set(record.id, d);
      setDraft(d);
      setText(d.text);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function savePostingText() {
    setBusy(true);
    setError("");
    try {
      const r = await setScreeningPostingText(record.id, postingTextDraft);
      setPostingText(r.postingText);
      onPostingTextSaved(record.id, r.postingText);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return null;

  return (
    <Box sx={{ mt: 1 }}>
      {(record.postedDate || record.screenedDate) && (
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {record.postedDate ? `Posted ${record.postedDate}` : null}
          {record.postedDate && record.screenedDate ? " · " : null}
          {record.screenedDate ? `Found ${record.screenedDate}` : null}
        </Typography>
      )}
      {postingText ? (
        <>
          <Button size="small" onClick={() => setShowPosting((s) => !s)} sx={{ mt: 0.5 }}>
            {showPosting ? "Hide posting text" : "Show posting text"}
          </Button>
          <Collapse in={showPosting}>
            <Typography
              variant="body2"
              sx={{ whiteSpace: "pre-wrap", color: "text.secondary", mt: 0.5 }}
            >
              {postingText}
            </Typography>
          </Collapse>
        </>
      ) : null}

      {blockedClaims.length > 0 ? (
        <Box sx={{ mt: 1 }}>
          <BlockedClaimsPanel
            claims={blockedClaims}
            decisions={decisions}
            onDecide={decide}
            onRecheck={recheck}
            busy={busy}
            ariaLabel="Blocked cover letter claims"
          />
        </Box>
      ) : error ? (
        <Alert severity="error" sx={{ mt: 1 }}>
          {error}
        </Alert>
      ) : null}

      {draft ? (
        <Stack spacing={1} sx={{ mt: 1 }}>
          <TextField
            label="Cover letter"
            multiline
            minRows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <Button
              variant="outlined"
              size="small"
              disabled={busy || !text.trim() || text === draft.text}
              onClick={save}
            >
              Save letter
            </Button>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              {draft.source === "generated"
                ? "As generated — checked against your truth file before sending."
                : "Your words — not checked against the truth file."}
            </Typography>
          </Stack>
        </Stack>
      ) : (
        <Button
          variant="outlined"
          size="small"
          disabled={busy || !postingText}
          onClick={() => generate()}
        >
          Generate cover letter
        </Button>
      )}
      {!draft && !postingText ? (
        <Typography variant="body2" sx={{ color: "text.secondary", mt: 0.5 }}>
          No posting text was captured for this screening — there is nothing to draft from.
        </Typography>
      ) : null}
      {!postingText ? (
        <Stack spacing={1} sx={{ mt: 1 }}>
          <TextField
            label="Posting text"
            multiline
            minRows={4}
            value={postingTextDraft}
            onChange={(e) => setPostingTextDraft(e.target.value)}
          />
          <Button
            variant="outlined"
            size="small"
            disabled={busy || !postingTextDraft.trim()}
            onClick={savePostingText}
          >
            Save posting text
          </Button>
        </Stack>
      ) : null}
    </Box>
  );
}
