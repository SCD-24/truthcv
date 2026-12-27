import { useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import { updateAgentConfig } from "../api/client";
import type { AgentConfig, JobProfile } from "../api/types";
import { ButtonSpinner } from "../components/ButtonSpinner";
import { parseCommaList } from "./LocationRulesEditor";
import { Section } from "./SectionCard";

interface ProfileDraft {
  name: string;
  enabled: boolean;
  keywordsText: string;
  titleKeywordsText: string;
  employmentCountry: string;
  eorAllowed: "" | "true" | "false";
  requireEntityVerification: boolean;
  salaryFloor: string;
  salaryAskMin: string;
  salaryAskMax: string;
  currency: string;
  workingLanguage: string;
  glassdoorMin: string;
  glassdoorMinReviews: string;
}

function listToText(values: string[]): string {
  return values.join(", ");
}

function numberToText(n: number | null): string {
  return n === null ? "" : String(n);
}

function textToIntOrNull(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function textToFloatOrNull(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function profileToDraft(p: JobProfile): ProfileDraft {
  return {
    name: p.name,
    enabled: p.enabled,
    keywordsText: listToText(p.keywords),
    titleKeywordsText: listToText(p.titleKeywords ?? []),
    employmentCountry: p.employmentCountry ?? "",
    eorAllowed: p.eorAllowed === null ? "" : p.eorAllowed ? "true" : "false",
    requireEntityVerification: p.requireEntityVerification,
    salaryFloor: numberToText(p.salaryFloor),
    salaryAskMin: numberToText(p.salaryAskMin),
    salaryAskMax: numberToText(p.salaryAskMax),
    currency: p.currency ?? "",
    workingLanguage: p.workingLanguage ?? "",
    glassdoorMin: numberToText(p.glassdoorMin),
    glassdoorMinReviews: numberToText(p.glassdoorMinReviews),
  };
}

function emptyDraft(): ProfileDraft {
  return {
    name: "New profile",
    enabled: true,
    keywordsText: "",
    titleKeywordsText: "",
    employmentCountry: "Germany",
    eorAllowed: "false",
    requireEntityVerification: true,
    salaryFloor: "70000",
    salaryAskMin: "80000",
    salaryAskMax: "100000",
    currency: "",
    workingLanguage: "",
    glassdoorMin: "",
    glassdoorMinReviews: "",
  };
}

function draftToProfile(d: ProfileDraft): JobProfile {
  return {
    name: d.name.trim(),
    enabled: d.enabled,
    keywords: parseCommaList(d.keywordsText),
    titleKeywords: parseCommaList(d.titleKeywordsText),
    employmentCountry: d.employmentCountry.trim() || null,
    eorAllowed: d.eorAllowed === "" ? null : d.eorAllowed === "true",
    requireEntityVerification: d.requireEntityVerification,
    salaryFloor: textToIntOrNull(d.salaryFloor),
    salaryAskMin: textToIntOrNull(d.salaryAskMin),
    salaryAskMax: textToIntOrNull(d.salaryAskMax),
    currency: d.currency.trim() || null,
    workingLanguage: d.workingLanguage.trim() || null,
    glassdoorMin: textToFloatOrNull(d.glassdoorMin),
    glassdoorMinReviews: textToIntOrNull(d.glassdoorMinReviews),
  };
}

function validateSalaryField(text: string, label: string): string | null {
  const n = textToIntOrNull(text);
  if (n !== null && n <= 0) return `${label} must be > 0`;
  return null;
}

function validateDrafts(drafts: ProfileDraft[]): string | null {
  const seenNames = new Set<string>();
  for (const draft of drafts) {
    const name = draft.name.trim();
    if (!name) return "Profile name is required";
    if (seenNames.has(name)) return `Duplicate profile name: ${name}`;
    seenNames.add(name);

    const salaryError =
      validateSalaryField(draft.salaryFloor, "Salary floor") ||
      validateSalaryField(draft.salaryAskMin, "Salary ask minimum") ||
      validateSalaryField(draft.salaryAskMax, "Salary ask maximum");
    if (salaryError) return salaryError;

    const floor = textToIntOrNull(draft.salaryFloor);
    const askMin = textToIntOrNull(draft.salaryAskMin);
    const askMax = textToIntOrNull(draft.salaryAskMax);
    if (floor !== null && askMin !== null && floor > askMin) {
      return "Salary floor must be <= ask minimum";
    }
    if (askMin !== null && askMax !== null && askMin > askMax) {
      return "Salary ask minimum must be <= ask maximum";
    }

    const glassdoorMin = textToFloatOrNull(draft.glassdoorMin);
    if (glassdoorMin !== null && (glassdoorMin < 0 || glassdoorMin > 5)) {
      return "Glassdoor min rating must be 0-5";
    }
  }
  return null;
}

/** Job search profiles and run-shaping caps. */
export function ProfilesSection({
  config,
  onChange,
  onOpenSettings,
}: {
  config: AgentConfig;
  onChange: (c: AgentConfig) => void;
  onOpenSettings: (section: "job-search-policy") => void;
}) {
  const [drafts, setDrafts] = useState<ProfileDraft[]>(() => config.profiles.map(profileToDraft));
  const cooldownDays = numberToText(config.cooldownDays);
  const [maxApplicationsPerRun, setMaxApplicationsPerRun] = useState(
    numberToText(config.maxApplicationsPerRun),
  );
  const [maxPostingAgeDays, setMaxPostingAgeDays] = useState(
    numberToText(config.maxPostingAgeDays),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  function updateDraft(index: number, patch: Partial<ProfileDraft>) {
    setDrafts((cur) => cur.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  }

  function handleAdd() {
    setDrafts((cur) => [...cur, emptyDraft()]);
  }

  function handleRemove(index: number) {
    setDrafts((cur) => cur.filter((_, i) => i !== index));
  }

  async function handleSave() {
    const validationError = validateDrafts(drafts);
    if (validationError) {
      setError(validationError);
      setSaved(false);
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const fresh = await updateAgentConfig({
        profiles: drafts.map(draftToProfile),
        maxApplicationsPerRun: textToIntOrNull(maxApplicationsPerRun),
        maxPostingAgeDays: textToIntOrNull(maxPostingAgeDays),
      });
      onChange(fresh);
      setDrafts(fresh.profiles.map(profileToDraft));
      setMaxApplicationsPerRun(numberToText(fresh.maxApplicationsPerRun));
      setMaxPostingAgeDays(numberToText(fresh.maxPostingAgeDays));
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the job profiles.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="Job profiles"
      description="Search criteria the agent matches postings against. A blank field means that criterion is off — the agent won't filter on it."
    >
      <TextField
        label="Only postings from the last (days)"
        size="small"
        value={maxPostingAgeDays}
        onChange={(e) => setMaxPostingAgeDays(e.target.value)}
        slotProps={{ htmlInput: { inputMode: "numeric" } }}
        sx={{ maxWidth: 420 }}
        helperText="Applies to all profiles. Filters discovery and rejects older postings when screening. Leave blank for no age filter. Press Save profiles below to apply."
      />
      <Stack spacing={2}>
        {drafts.map((draft, index) => (
          <Card key={index} variant="outlined">
            <CardContent>
              <Stack spacing={2}>
                <Stack direction="row" spacing={2} sx={{ alignItems: "center", flexWrap: "wrap" }}>
                  <TextField
                    label="Name"
                    size="small"
                    value={draft.name}
                    onChange={(e) => updateDraft(index, { name: e.target.value })}
                  />
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={draft.enabled}
                        onChange={(e) => updateDraft(index, { enabled: e.target.checked })}
                      />
                    }
                    label="Enabled"
                  />
                  <Button variant="outlined" color="error" onClick={() => handleRemove(index)}>
                    Remove
                  </Button>
                </Stack>
                <TextField
                  label="Keywords"
                  size="small"
                  fullWidth
                  value={draft.keywordsText}
                  onChange={(e) => updateDraft(index, { keywordsText: e.target.value })}
                  helperText="Comma-separated. Blank means no keyword filter."
                />
                <TextField
                  label="Job titles (search)"
                  size="small"
                  fullWidth
                  value={draft.titleKeywordsText}
                  onChange={(e) => updateDraft(index, { titleKeywordsText: e.target.value })}
                  helperText="Comma-separated job titles used for Google searches. Blank means titles are picked out of Keywords automatically."
                />
                <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap" }}>
                  <TextField
                    label="Employment country"
                    size="small"
                    value={draft.employmentCountry}
                    onChange={(e) => updateDraft(index, { employmentCountry: e.target.value })}
                  />
                  <TextField
                    label="Working language"
                    size="small"
                    value={draft.workingLanguage}
                    onChange={(e) => updateDraft(index, { workingLanguage: e.target.value })}
                  />
                  <TextField
                    select
                    label="EOR allowed"
                    size="small"
                    value={draft.eorAllowed}
                    onChange={(e) =>
                      updateDraft(index, {
                        eorAllowed: e.target.value as ProfileDraft["eorAllowed"],
                      })
                    }
                    sx={{ minWidth: 140 }}
                  >
                    <MenuItem value="">Not set</MenuItem>
                    <MenuItem value="true">Allowed</MenuItem>
                    <MenuItem value="false">Not allowed</MenuItem>
                  </TextField>
                </Stack>
                <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap" }}>
                  <TextField
                    label="Salary floor"
                    size="small"
                    value={draft.salaryFloor}
                    onChange={(e) => updateDraft(index, { salaryFloor: e.target.value })}
                  />
                  <TextField
                    label="Salary ask min"
                    size="small"
                    value={draft.salaryAskMin}
                    onChange={(e) => updateDraft(index, { salaryAskMin: e.target.value })}
                  />
                  <TextField
                    label="Salary ask max"
                    size="small"
                    value={draft.salaryAskMax}
                    onChange={(e) => updateDraft(index, { salaryAskMax: e.target.value })}
                  />
                  <TextField
                    label="Glassdoor min"
                    size="small"
                    value={draft.glassdoorMin}
                    onChange={(e) => updateDraft(index, { glassdoorMin: e.target.value })}
                  />
                  <TextField
                    label="Glassdoor min reviews"
                    size="small"
                    value={draft.glassdoorMinReviews}
                    onChange={(e) => updateDraft(index, { glassdoorMinReviews: e.target.value })}
                  />
                </Stack>
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={draft.requireEntityVerification}
                      onChange={(e) =>
                        updateDraft(index, { requireEntityVerification: e.target.checked })
                      }
                    />
                  }
                  label="Require entity verification"
                />
              </Stack>
            </CardContent>
          </Card>
        ))}
      </Stack>
      <Box>
        <Button variant="outlined" onClick={handleAdd}>
          Add profile
        </Button>
      </Box>
      <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap" }}>
        <TextField
          label="Cooldown (same role / same company)"
          size="small"
          value={`${numberToText(config.cooldownDaysSameRole)} / ${numberToText(
            config.cooldownDaysSameCompany,
          )}`}
          slotProps={{ input: { readOnly: true } }}
          helperText="Blank inherits Cooldown days, then 90; 0 disables. Changed in Settings."
        />
        {cooldownDays !== "" && (
          <TextField
            label="Cooldown days"
            size="small"
            value={cooldownDays}
            slotProps={{ input: { readOnly: true } }}
            helperText="Legacy fallback window — changed in Settings too."
          />
        )}
        <Button variant="text" onClick={() => onOpenSettings("job-search-policy")}>
          Edit in Settings
        </Button>
        <TextField
          label="Max applications per run"
          size="small"
          value={maxApplicationsPerRun}
          onChange={(e) => setMaxApplicationsPerRun(e.target.value)}
          helperText="The per-run application cap. Enforced when the agent asks for its approved queue, and MAX_APPLICATIONS_PER_RUN is the fallback only when this is unset."
        />
      </Stack>
      <Box>
        <Button variant="contained" onClick={handleSave} disabled={saving}>
          {saving && <ButtonSpinner />}
          {saving ? "Saving…" : "Save profiles"}
        </Button>
      </Box>
      {error && <Alert severity="error">{error}</Alert>}
      {saved && !error && <Alert severity="success">Job profiles saved.</Alert>}
    </Section>
  );
}
