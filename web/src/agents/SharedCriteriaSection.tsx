import { useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { updateAgentConfig } from "../api/client";
import type { AgentConfig, LocationRule } from "../api/types";
import { ButtonSpinner } from "../components/ButtonSpinner";
import { areLocationRulesValid, LocationRulesEditor, parseCommaList } from "./LocationRulesEditor";

/** Editable draft of the three criteria shared by every profile. Role types are
 * held as raw comma-separated text while being edited. */
interface Draft {
  locationRules: LocationRule[];
  acceptedText: string;
  rejectedText: string;
}

function toDraft(config: AgentConfig): Draft {
  return {
    locationRules: config.locationRules,
    acceptedText: config.acceptedRoleTypes.join(", "),
    rejectedText: config.rejectedRoleTypes.join(", "),
  };
}

function toUpdate(draft: Draft) {
  return {
    locationRules: draft.locationRules,
    acceptedRoleTypes: parseCommaList(draft.acceptedText),
    rejectedRoleTypes: parseCommaList(draft.rejectedText),
  };
}

function isChanged(draft: Draft, config: AgentConfig): boolean {
  return JSON.stringify(toUpdate(draft)) !== JSON.stringify(toUpdate(toDraft(config)));
}

/** Location rules and role-type lists applied to every profile; saved as one
 * partial update, independently of the other Agents-page sections. */
export function SharedCriteriaSection({
  config,
  onChange,
}: {
  config: AgentConfig;
  onChange: (c: AgentConfig) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(config));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const edit = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setSaved(false);
  };

  async function handleSave() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const fresh = await updateAgentConfig(toUpdate(draft));
      onChange(fresh);
      setDraft(toDraft(fresh));
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the search criteria.");
    } finally {
      setSaving(false);
    }
  }

  const canSave = !saving && areLocationRulesValid(draft.locationRules) && isChanged(draft, config);
  return (
    <Paper component="section" variant="outlined" sx={{ p: 3 }} aria-labelledby="shared-criteria-title">
      <Stack spacing={2}>
        <Stack spacing={0.5}>
          <Typography id="shared-criteria-title" variant="h6" component="h2">
            Search criteria for all profiles
          </Typography>
          <Typography variant="body2" color="text.secondary">
            These apply to every profile.
          </Typography>
        </Stack>
        <LocationRulesEditor rules={draft.locationRules} onChange={(locationRules) => edit({ locationRules })} />
        <TextField
          size="small"
          label="Accepted role types"
          helperText="Comma-separated."
          value={draft.acceptedText}
          onChange={(e) => edit({ acceptedText: e.target.value })}
          fullWidth
        />
        <TextField
          size="small"
          label="Rejected role types"
          helperText="Comma-separated."
          value={draft.rejectedText}
          onChange={(e) => edit({ rejectedText: e.target.value })}
          fullWidth
        />
        <Box>
          <Button variant="contained" onClick={handleSave} disabled={!canSave}>
            {saving && <ButtonSpinner />}
            {saving ? "Saving…" : "Save search criteria"}
          </Button>
        </Box>
        {error && <Alert severity="error">{error}</Alert>}
        {saved && !error && <Alert severity="success">Search criteria saved.</Alert>}
      </Stack>
    </Paper>
  );
}
