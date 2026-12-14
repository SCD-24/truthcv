import { useEffect, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormHelperText from "@mui/material/FormHelperText";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { getJevSettings, saveJevSettings, testJevKey } from "../api/client";
import { ButtonSpinner } from "../components/ButtonSpinner";
import { SettingsSection } from "./SettingsModal";
import type { JevSettings } from "../api/types";

type TestState =
  | { kind: "idle" }
  | { kind: "testing" }
  | { kind: "ok"; detail: string }
  | { kind: "fail"; detail: string };

/** Jev settings: an optional third-party verification service used both to
 * cross-check screening decisions and (required) for Gmail response tracking,
 * which is enabled separately in the Gmail section. The screening check only
 * runs when a key is saved AND the checkbox is on, so the checkbox stays disabled until a key exists — flipping it can never
 * silently do nothing. */
export function JevSection({
  jev: controlledJev,
  jevLoadError,
  onJevChange,
}: {
  jev?: JevSettings | null;
  jevLoadError?: string | null;
  onJevChange?: (next: JevSettings) => void;
} = {}) {
  const isControlled = controlledJev !== undefined;
  const [uncontrolledStatus, setUncontrolledStatus] = useState<JevSettings | null>(null);
  const status = isControlled ? controlledJev : uncontrolledStatus;
  const setStatus = (next: JevSettings) => {
    if (isControlled) onJevChange?.(next);
    else setUncontrolledStatus(next);
  };
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isControlled) return;
    let alive = true;
    getJevSettings()
      .then((s) => alive && setUncontrolledStatus(s))
      .catch((e: unknown) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : "Couldn't load Jev settings.");
      });
    return () => {
      alive = false;
    };
  }, [isControlled]);

  async function handleSaveKey() {
    setSaving(true);
    setError(null);
    try {
      // An empty apiKey is a deliberate clear — the button is disabled unless
      // there's either a typed key or an existing one to clear.
      const next = await saveJevSettings({ apiKey });
      setStatus(next);
      setApiKey("");
      setTest({ kind: "idle" });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the Jev key.");
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTest({ kind: "testing" });
    try {
      const res = await testJevKey();
      setTest(
        res.ok
          ? { kind: "ok", detail: res.detail || "Connected." }
          : { kind: "fail", detail: res.detail || "Couldn't connect." },
      );
    } catch (e) {
      setTest({
        kind: "fail",
        detail: e instanceof Error ? e.message : "Couldn't connect.",
      });
    }
  }

  async function handleToggle(checked: boolean) {
    if (!status?.keySet) return;
    setToggling(true);
    setError(null);
    try {
      const next = await saveJevSettings({ useForScreening: checked });
      setStatus(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the setting.");
    } finally {
      setToggling(false);
    }
  }

  const loadError = error ?? jevLoadError ?? null;
  if (!status) {
    // A failed load must surface, not spin forever: without this branch the
    // error set by the load catch above would be computed and never rendered.
    return (
      <SettingsSection
        title="Jev (TypeSafe System One)"
        description="An optional third-party verification service. TruthCV can use it to double-check screening decisions, and it's required for Gmail response tracking, where it reads employer replies to spot rejections and interview invites."
      >
        {loadError ? (
          <Alert severity="error">{loadError}</Alert>
        ) : (
          <Typography color="text.secondary">Loading…</Typography>
        )}
      </SettingsSection>
    );
  }

  const canSaveKey = apiKey !== "" || status.keySet;

  return (
    <SettingsSection
      title="Jev (TypeSafe System One)"
      description="An optional third-party verification service. TruthCV can use it to double-check screening decisions, and it's required for Gmail response tracking, where it reads employer replies to spot rejections and interview invites."
    >
      {error && <Alert severity="error">{error}</Alert>}
      <TextField
        label="Jev API key"
        type="password"
        autoComplete="off"
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
        placeholder={status.keySet ? "•••••  key saved" : "Paste your Jev API key"}
        helperText={
          status.keySet
            ? "Key saved. Leave blank and save to clear it, or type a new one to replace it."
            : "Stored encrypted on the server — never sent back to the browser."
        }
      />
      <Stack direction="row" spacing={1.5}>
        <Button variant="contained" onClick={handleSaveKey} disabled={saving || !canSaveKey}>
          {saving && <ButtonSpinner />}
          {saving ? "Saving…" : "Save key"}
        </Button>
        <Button
          variant="outlined"
          onClick={handleTest}
          disabled={!status.keySet || test.kind === "testing"}
        >
          {test.kind === "testing" && <ButtonSpinner />}
          {test.kind === "testing" ? "Testing…" : "Test key"}
        </Button>
      </Stack>
      {test.kind === "ok" && <Alert severity="success">{test.detail}</Alert>}
      {test.kind === "fail" && <Alert severity="error">{test.detail}</Alert>}
      <Box>
        <FormControlLabel
          control={
            <Checkbox
              checked={status.useForScreening}
              disabled={!status.keySet || toggling}
              onChange={(e) => handleToggle(e.target.checked)}
            />
          }
          label="Use Jev for screening"
        />
        <FormHelperText>
          {status.keySet
            ? "When on, Jev double-checks a posting's hard requirements (role type, salary floor, country, EOR, remote) once a posting has passed TruthCV's own checks, and can still reject it. Gmail response tracking is switched on separately in the Gmail section."
            : "Save a Jev API key first — Jev only runs when a key is saved and this is on."}
        </FormHelperText>
      </Box>
    </SettingsSection>
  );
}
