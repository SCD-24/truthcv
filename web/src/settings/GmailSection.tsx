import { useEffect, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormHelperText from "@mui/material/FormHelperText";
import Link from "@mui/material/Link";
import Typography from "@mui/material/Typography";
import {
  getGmailStatus,
  getJevSettings,
  saveJevSettings,
  startGmailLogin,
  syncGmailResponses,
} from "../api/client";
import { ButtonSpinner } from "../components/ButtonSpinner";
import { SettingsSection } from "./SettingsModal";
import type { GmailStatus, GmailSyncSummary, JevSettings } from "../api/types";

const MS_PER_SECOND = 1000;

/** Google ends refresh tokens after 7 days while the Cloud app is in Testing. */
function RefreshExpiryWarning({
  expiresAt,
  ended,
}: {
  expiresAt: number;
  /** True once Google has already ended the connection (reauth required). */
  ended: boolean;
}) {
  if (ended) {
    return (
      <Alert severity="warning">
        Google ended this connection. This happens every 7 days while the Google Cloud app is
        in Testing status. To stop it, open Google Cloud Console → OAuth consent screen
        (Audience) → Publish app, then reconnect.
      </Alert>
    );
  }
  const endDate = new Date(expiresAt * MS_PER_SECOND).toLocaleDateString();
  return (
    <Alert severity="warning">
      Google will end this connection on {endDate}. This happens every 7 days while the
      Google Cloud app is in Testing status. To stop it, open Google Cloud Console → OAuth
      consent screen (Audience) → Publish app, then reconnect once.
    </Alert>
  );
}

/** Gmail response tracking: reads Gmail for replies to submitted
 * applications and (when Jev confirms a transition) auto-applies it. Locked
 * behind the same Jev API key as screening cross-checks — Gmail sync
 * auto-applies Jev-confirmed transitions, so it must never run without an
 * explicit opt-in on top of a saved key. Pending suggestions are reviewed on
 * the Email responses page; `onOpenEmailResponses` links there. */
export function GmailSection({
  onOpenEmailResponses,
  jev: controlledJev,
  jevLoadError,
  onJevChange,
}: {
  /** Opens the Email responses page; the link shows only while tracking is on. */
  onOpenEmailResponses?: () => void;
  jev?: JevSettings | null;
  jevLoadError?: string | null;
  onJevChange?: (next: JevSettings) => void;
}) {
  const isControlled = controlledJev !== undefined;
  const [uncontrolledJev, setUncontrolledJev] = useState<JevSettings | null>(null);
  const jev = isControlled ? controlledJev : uncontrolledJev;
  const setJev = (next: JevSettings) => {
    if (isControlled) onJevChange?.(next);
    else setUncontrolledJev(next);
  };
  const [gmail, setGmail] = useState<GmailStatus | null>(null);
  const [toggling, setToggling] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<GmailSyncSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Mirrors the backend gate: saved Jev key AND opt-in (plus a connection).
  const trackingOn = !!(gmail?.connected && jev?.keySet && jev?.useForEmailTracking);

  useEffect(() => {
    let alive = true;
    const req = isControlled
      ? getGmailStatus().then((g) => {
          if (!alive) return;
          setGmail(g);
        })
      : Promise.all([getJevSettings(), getGmailStatus()]).then(([j, g]) => {
          if (!alive) return;
          setUncontrolledJev(j);
          setGmail(g);
        });
    req.catch((e: unknown) => {
      if (!alive) return;
      setError(e instanceof Error ? e.message : "Couldn't load Gmail settings.");
    });
    return () => {
      alive = false;
    };
  }, [isControlled]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const gmailError = params.get("gmailError");
    if (!gmailError) return;
    // Map the callback's machine codes to fixed copy; anything else (or a
    // crafted link) falls back to a generic message rather than rendering
    // arbitrary query text as our own error copy.
    const known: Record<string, string> = {
      access_denied: "Gmail access was declined on the Google consent screen.",
      missing_code: "Google returned no authorization code — try connecting again.",
      auth_failed: "The Gmail sign-in could not be completed — try connecting again.",
      not_enabled: "Email response tracking was turned off before the sign-in finished.",
    };
    setError(known[gmailError] ?? "The Gmail connection failed — try connecting again.");
    params.delete("gmailError");
    const query = params.toString();
    window.history.replaceState(
      null,
      "",
      window.location.pathname + (query ? `?${query}` : "") + window.location.hash,
    );
  }, []);

  async function handleToggle(checked: boolean) {
    if (!jev?.keySet) return;
    setToggling(true);
    setError(null);
    try {
      const next = await saveJevSettings({ useForEmailTracking: checked });
      setJev(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the setting.");
    } finally {
      setToggling(false);
    }
  }

  async function handleConnect() {
    setConnecting(true);
    setError(null);
    try {
      const { authUrl } = await startGmailLogin();
      window.location.href = authUrl;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't start the Gmail connection.");
      setConnecting(false);
    }
  }

  async function handleSync() {
    setSyncing(true);
    setError(null);
    setSyncResult(null);
    try {
      const summary = await syncGmailResponses();
      setSyncResult(summary);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't sync Gmail responses.");
    } finally {
      setSyncing(false);
    }
  }

  const loadError = error ?? (isControlled ? jevLoadError ?? null : null);

  if (!jev || !gmail) {
    return (
      <SettingsSection
        title="Gmail"
        description="Track replies to submitted applications by reading Gmail."
      >
        {loadError ? (
          <Alert severity="error">{loadError}</Alert>
        ) : (
          <Typography color="text.secondary">Loading…</Typography>
        )}
      </SettingsSection>
    );
  }

  if (!jev.keySet) {
    return (
      <SettingsSection
        title="Gmail"
        description="Track replies to submitted applications by reading Gmail."
      >
        {error && <Alert severity="error">{error}</Alert>}
        <Typography color="text.secondary">
          Gmail response tracking needs Jev: Jev reads each employer reply and decides whether it's a rejection or an interview invite, so the application's status can update on its own. Save a Jev API key in the Jev section above to unlock this.
        </Typography>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      title="Gmail"
      description="Track replies to submitted applications by reading Gmail."
    >
      {error && <Alert severity="error">{error}</Alert>}
      <Box>
        <FormControlLabel
          control={
            <Checkbox
              checked={jev.useForEmailTracking}
              disabled={toggling}
              onChange={(e) => handleToggle(e.target.checked)}
            />
          }
          label="Enable email response tracking"
        />
        <FormHelperText>
          When on, Jev checks each matched reply. Confirmed rejections and interview invites that clearly match an application update its status automatically; anything else, including uncertain matches, is left for you to review.
        </FormHelperText>
      </Box>

      {gmail.connected && gmail.email && (
        <Typography color="text.secondary">Connected as {gmail.email}</Typography>
      )}

      {gmail.connected && gmail.refreshExpiresAt !== null && (
        <RefreshExpiryWarning
          expiresAt={gmail.refreshExpiresAt}
          ended={gmail.reauthRequired}
        />
      )}

      {gmail.reauthRequired && (
        <Alert severity="warning">
          Gmail needs to be reconnected — its access has expired or was revoked.
        </Alert>
      )}

      <Button
        variant="contained"
        onClick={handleConnect}
        disabled={!jev.useForEmailTracking || connecting}
        sx={{ alignSelf: "flex-start" }}
      >
        {connecting && <ButtonSpinner />}
        {connecting
          ? "Connecting…"
          : gmail.reauthRequired
            ? "Reconnect Gmail"
            : gmail.connected
              ? "Reconnect Gmail"
              : "Connect Gmail"}
      </Button>

      {gmail.connected && (
        <Button
          variant="outlined"
          onClick={handleSync}
          disabled={!jev.useForEmailTracking || syncing}
          sx={{ alignSelf: "flex-start" }}
        >
          {syncing && <ButtonSpinner />}
          {syncing ? "Syncing…" : "Sync now"}
        </Button>
      )}

      {gmail.connected && syncResult && (
        <Typography color="text.secondary">
          Scanned {syncResult.processed} new messages — {syncResult.suggestions} suggestions pending
        </Typography>
      )}

      {trackingOn && onOpenEmailResponses && (
        <Link
          component="button"
          type="button"
          onClick={onOpenEmailResponses}
          sx={{ alignSelf: "flex-start" }}
        >
          Review email responses
        </Link>
      )}
    </SettingsSection>
  );
}
