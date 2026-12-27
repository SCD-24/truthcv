import { useEffect, useRef, useState } from "react";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Button from "@mui/material/Button";
import Alert from "@mui/material/Alert";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import Slider from "@mui/material/Slider";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import CircularProgress from "@mui/material/CircularProgress";
import Chip from "@mui/material/Chip";
import Autocomplete from "@mui/material/Autocomplete";
import Link from "@mui/material/Link";
import {
  getAgentConfig,
  getProfileAnswers,
  saveProfileAnswers,
  updateAgentConfig,
} from "../api/client";
import { ButtonSpinner } from "../components/ButtonSpinner";
import { SettingsModal } from "../settings/SettingsModal";
import { SharedCriteriaSection } from "./SharedCriteriaSection";
import {
  DEFAULT_TIMEZONE,
  isValidRunTime,
  isValidTimezone,
  TIMEZONES,
  WEEKDAYS,
} from "./schedule";
import type { AgentConfig, ProfileAnswers } from "../api/types";
import { Section } from "./SectionCard";
import { RunNowSection, STATUS_POLL_IDLE_MS } from "./RunNowSection";
import { RecentRunsSection } from "./RecentRunsSection";
import { ProfilesSection } from "./ProfilesSection";

export { RecentRunsSection, STATUS_POLL_IDLE_MS };

/** The 20 text answers to ATS screening questions and cover-letter claim sources.
 * Salary is deliberately absent: it comes from the matched job profile's
 * band via recommend_salary. canonicalCvAssetId is read-only, never sent in saves. */
const EMPTY_ANSWERS: ProfileAnswers = {
  phone: "",
  workAuthorisation: "",
  noticePeriod: "",
  locationPreference: "",
  canonicalCvAssetId: null,
  name: "",
  email: "",
  linkedin: "",
  github: "",
  website: "",
  workAuthorisationNote: "",
  requiresSponsorship: "",
  authorizedNonGermanCountry: "",
  languages: "",
  highestRelevantDegree: "",
  otherDegree: "",
  csDegree: "",
  gpa: "",
  gender: "",
  yearsOfExperience: "",
  currentRole: "",
  howDidYouHear: "",
};

/**
 * The Agents page — enable/disable the unattended application agent, edit its
 * run schedule and blocklist, and edit the ATS profile answers it submits.
 * Reached from the rail (wired in a later task).
 *
 * Each section owns its own error/success state and saves independently, so a
 * failure in one (e.g. a bad schedule save) never blocks or clobbers another.
 */
export function AgentsPage() {
  const [config, setConfig] = useState<AgentConfig | null>(null);
  const [answers, setAnswers] = useState<ProfileAnswers>(EMPTY_ANSWERS);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Set when the user asks to edit a setting that lives in the Settings
  // modal (e.g. the cooldown windows) — opens it scrolled to that section.
  const [settingsSection, setSettingsSection] = useState<"job-search-policy" | null>(null);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let alive = true;
    Promise.all([getAgentConfig(), getProfileAnswers()])
      .then(([c, a]) => {
        if (!alive) return;
        setConfig(c);
        setAnswers(a);
      })
      .catch((e: unknown) =>
        setLoadError(e instanceof Error ? e.message : "Couldn't load the agent's configuration."),
      )
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
      mountedRef.current = false;
    };
  }, []);

  return (
    <Box aria-labelledby="agents-title">
      <Stack
        direction="row"
        sx={{ mb: 3, alignItems: "flex-start", justifyContent: "space-between", gap: 2 }}
      >
        <Typography id="agents-title" variant="h4" component="h1">
          Agents
        </Typography>
      </Stack>

      {loadError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {loadError}
        </Alert>
      )}

      {loading ? (
        <Stack direction="row" spacing={2} sx={{ py: 6, justifyContent: "center" }}>
          <CircularProgress size={20} sx={{ color: "var(--attest)" }} />
          <Typography color="text.secondary">Loading agent configuration…</Typography>
        </Stack>
      ) : config ? (
        <Stack spacing={3}>
          <ModeSection
            config={config}
            onChange={(updater) => setConfig((cur) => (cur ? updater(cur) : cur))}
          />
          <RunNowSection agentEnabled={config.enabled} />
          <RecentRunsSection timeZone={config.runTimezone || DEFAULT_TIMEZONE} />
          <ScheduleSection config={config} onChange={setConfig} />
          <SharedCriteriaSection config={config} onChange={setConfig} />
          <ProfilesSection
            config={config}
            onChange={setConfig}
            onOpenSettings={() => setSettingsSection("job-search-policy")}
          />
          <BlocklistSection config={config} onChange={setConfig} />
          {settingsSection && (
            <SettingsModal
              initialSection={settingsSection}
              onClose={() => {
                setSettingsSection(null);
                getAgentConfig()
                  .then((fresh) => {
                    if (mountedRef.current) setConfig(fresh);
                  })
                  .catch(() => {});
              }}
            />
          )}
          <CanonicalCvSection answers={answers} />
          <ProfileAnswersSection answers={answers} onChange={setAnswers} />
        </Stack>
      ) : null}
    </Box>
  );
}

type Mode = "off" | "semi" | "full";

/**
 * The modes this UI offers. `full` is deliberately absent.
 *
 * Its per-run application cap is only enforced where the agent is HANDED work:
 * get_approved_applications caps and leases what it returns. A posting the
 * agent discovers itself in full auto never passes through that hand-out, and
 * record_application counts an over-cap write rather than refusing it — by then
 * the form is submitted in the real world. So in full auto the cap is a
 * sentence in the prompt, not a bound, and the loop's turn budget is 400.
 *
 * The backend still understands `full`; only the way to choose it is gone. Add
 * it back here once discovered postings go through a pre-submit claim gate.
 */
const SELECTABLE_MODES: readonly Mode[] = ["off", "semi"];

const MODE_LABEL: Record<Mode, string> = {
  off: "Off",
  semi: "Semi-auto",
  full: "Full auto",
};

const MODE_HELP: Record<Mode, string> = {
  off: "Scheduled runs wake, log that the agent is off, and exit. Nothing is submitted.",
  semi: "The agent finds and screens roles, then waits. You draft the cover letter and approve; approved roles are applied on the next scheduled run.",
  full: "The agent finds, screens, writes the letter and applies on its own. Not offered here for now — its per-run application cap is not enforced on roles it finds itself. Move to semi-auto and this setting will not come back.",
};

/** Agent autonomy slider. Optimistic — moves immediately on commit, reverts
 * and surfaces an error if the PUT fails.
 *
 * `onChange` takes an updater over the *current* config rather than a
 * snapshot, so the optimistic set and its revert only ever touch the
 * `mode` field against whatever the latest state is — a save from
 * another section (e.g. Schedule) that lands while this PUT is in flight
 * is never clobbered by a stale full-config revert.
 *
 * The network write happens on `onChangeCommitted`, not `onChange`: MUI's
 * `Slider` fires `onChange` for every mark the thumb crosses during a drag,
 * so wiring the PUT to `onChange` sends one request per intermediate mark,
 * unordered and uncancellable — a drag from full auto to off could land on
 * semi-auto if the requests resolve out of order. `onChangeCommitted` fires
 * once per interaction (drag release; each keypress is its own interaction
 * for the keyboard path), so exactly one PUT goes out per operator gesture,
 * carrying only the final value. `localIndex` tracks the thumb during the
 * drag so it still moves live; it is display-only and never itself triggers
 * a save. */
function ModeSection({
  config,
  onChange,
}: {
  config: AgentConfig;
  onChange: (updater: (prev: AgentConfig) => AgentConfig) => void;
}) {
  const [error, setError] = useState<string | null>(null);

  // A config already stored as `full` keeps its mark rather than being dropped
  // from the scale. Without this the thumb would rest on "Off" while the agent
  // applied on its own — the one thing this control must never show. Because
  // the mark is only present while that is the stored value, leaving full auto
  // is a one-way door.
  const modes = SELECTABLE_MODES.includes(config.mode)
    ? SELECTABLE_MODES
    : [...SELECTABLE_MODES, config.mode];
  const configIndex = Math.max(0, modes.indexOf(config.mode));
  const [localIndex, setLocalIndex] = useState(configIndex);

  // Keeps the thumb in sync when the mode changes for a reason other than
  // this control's own commit — the initial load, and a failed PUT's revert.
  useEffect(() => {
    setLocalIndex(configIndex);
  }, [configIndex]);

  async function handleMode(mode: Mode) {
    const previous = config.mode;
    setError(null);
    onChange((prev) => ({ ...prev, mode }));
    try {
      const fresh = await updateAgentConfig({ mode });
      onChange((prev) => ({ ...prev, mode: fresh.mode, enabled: fresh.enabled }));
    } catch (e) {
      onChange((prev) => ({ ...prev, mode: previous }));
      setError(e instanceof Error ? e.message : "Couldn't update the agent.");
    }
  }

  return (
    <Section title="Agent">
      <Slider
        value={localIndex}
        min={0}
        max={modes.length - 1}
        step={null}
        marks={modes.map((mode, index) => ({ value: index, label: MODE_LABEL[mode] }))}
        onChange={(_e, v) => setLocalIndex(v as number)}
        onChangeCommitted={(_e, v) => handleMode(modes[v as number])}
        sx={{ maxWidth: 360, ml: 1 }}
        aria-label="Agent autonomy"
      />
      <Typography variant="body2" color="text.secondary">
        {MODE_HELP[config.mode]}
      </Typography>
      {error && <Alert severity="error">{error}</Alert>}
    </Section>
  );
}

/** Run-time chips + weekday checkboxes. Guards: at least one run time and one
 * weekday must remain; Add is gated on isValidRunTime with an inline error. */
function ScheduleSection({
  config,
  onChange,
}: {
  config: AgentConfig;
  onChange: (c: AgentConfig) => void;
}) {
  const [runAt, setRunAt] = useState<string[]>(config.runAt);
  const [runDays, setRunDays] = useState<string[]>(config.runDays);
  const [runTimezone, setRunTimezone] = useState<string>(
    config.runTimezone || DEFAULT_TIMEZONE,
  );
  const [newTime, setNewTime] = useState("");
  const [timeError, setTimeError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  function handleAddTime() {
    if (!isValidRunTime(newTime)) {
      setTimeError("Enter a 24-hour time as HH:MM, e.g. 09:00.");
      return;
    }
    if (runAt.includes(newTime)) {
      setTimeError("That run time is already in the schedule.");
      return;
    }
    setTimeError(null);
    setRunAt([...runAt, newTime]);
    setNewTime("");
  }

  function handleRemoveTime(time: string) {
    if (runAt.length <= 1) return;
    setRunAt(runAt.filter((t) => t !== time));
  }

  function handleToggleDay(key: string, checked: boolean) {
    if (!checked && runDays.length <= 1) return;
    setRunDays(checked ? [...runDays, key] : runDays.filter((d) => d !== key));
  }

  async function handleSave() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const fresh = await updateAgentConfig({ runAt, runDays, runTimezone });
      onChange(fresh);
      setRunAt(fresh.runAt);
      setRunDays(fresh.runDays);
      setRunTimezone(fresh.runTimezone || DEFAULT_TIMEZONE);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the schedule.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="Schedule"
      description={`Run times are wall-clock times in the selected timezone (${runTimezone}). Changes take effect within about five minutes; the agent re-reads its schedule between runs.`}
    >
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
        {runAt.map((time) => (
          <Chip
            key={time}
            variant="outlined"
            label={time}
            onDelete={runAt.length > 1 ? () => handleRemoveTime(time) : undefined}
          />
        ))}
      </Stack>
      <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
        <TextField
          size="small"
          label="Add run time"
          placeholder="HH:MM"
          value={newTime}
          onChange={(e) => {
            setNewTime(e.target.value);
            setTimeError(null);
          }}
          error={!!timeError}
          helperText={timeError || undefined}
        />
        <Button variant="outlined" onClick={handleAddTime} disabled={!newTime}>
          Add
        </Button>
      </Stack>
      <Autocomplete
        options={TIMEZONES}
        value={runTimezone}
        onChange={(_e, value) => setRunTimezone(value || DEFAULT_TIMEZONE)}
        disableClearable
        sx={{ maxWidth: 360 }}
        renderInput={(params) => (
          <TextField
            {...params}
            size="small"
            label="Timezone"
            error={!isValidTimezone(runTimezone)}
            helperText={
              isValidTimezone(runTimezone)
                ? "Run times are interpreted in this zone."
                : "Pick a valid timezone."
            }
          />
        )}
      />
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
        {WEEKDAYS.map((day) => (
          <FormControlLabel
            key={day.key}
            control={
              <Checkbox
                checked={runDays.includes(day.key)}
                onChange={(e) => handleToggleDay(day.key, e.target.checked)}
              />
            }
            label={day.label}
          />
        ))}
      </Stack>
      <Box>
        <Button
          variant="contained"
          onClick={handleSave}
          disabled={
            saving ||
            runAt.length < 1 ||
            runDays.length < 1 ||
            !isValidTimezone(runTimezone)
          }
        >
          {saving && <ButtonSpinner />}
          {saving ? "Saving…" : "Save schedule"}
        </Button>
      </Box>
      {error && <Alert severity="error">{error}</Alert>}
      {saved && !error && <Alert severity="success">Schedule saved.</Alert>}
    </Section>
  );
}

/** Blocked-company list. Saves immediately on add/remove — no separate Save
 * button, since each change is a small, self-contained edit. */
function BlocklistSection({
  config,
  onChange,
}: {
  config: AgentConfig;
  onChange: (c: AgentConfig) => void;
}) {
  const [newCompany, setNewCompany] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function persist(blockedCompanies: string[]) {
    setSaving(true);
    setError(null);
    try {
      const fresh = await updateAgentConfig({ blockedCompanies });
      onChange(fresh);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't update the blocklist.");
    } finally {
      setSaving(false);
    }
  }

  function handleAdd() {
    const trimmed = newCompany.trim();
    if (!trimmed) return;
    const exists = config.blockedCompanies.some(
      (c) => c.toLowerCase() === trimmed.toLowerCase(),
    );
    if (exists) {
      setNewCompany("");
      return;
    }
    setNewCompany("");
    persist([...config.blockedCompanies, trimmed]);
  }

  function handleRemove(company: string) {
    persist(config.blockedCompanies.filter((c) => c !== company));
  }

  return (
    <Section
      title="Blocked companies"
      description="The agent will never apply to a blocked company, and its queued postings move to Rejected. Matching ignores case and legal suffixes like GmbH or SE."
    >
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
        {config.blockedCompanies.map((company) => (
          <Chip
            key={company}
            variant="outlined"
            label={company}
            onDelete={() => handleRemove(company)}
            disabled={saving}
          />
        ))}
      </Stack>
      <Stack direction="row" spacing={1}>
        <TextField
          size="small"
          label="Add company"
          value={newCompany}
          onChange={(e) => setNewCompany(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !saving) handleAdd();
          }}
        />
        <Button variant="outlined" onClick={handleAdd} disabled={saving || !newCompany.trim()}>
          Add
        </Button>
      </Stack>
      {error && <Alert severity="error">{error}</Alert>}
    </Section>
  );
}

/**
 * Read-only canonical CV notice. The CV is registered out-of-band by
 * truthcv.domain.truth.answers.register_canonical_cv, not from this page. This section
 * simply surfaces what file (if any) the unattended agent will attach.
 */
function CanonicalCvSection({ answers }: { answers: ProfileAnswers }) {
  const downloadUrl = answers.canonicalCvAssetId
    ? `/api/download/${encodeURIComponent(answers.canonicalCvAssetId)}`
    : null;

  return (
    <Section
      title="CV"
      description="The canonical CV you uploaded is what the agent attaches to every automated application. It is not tailored per posting."
    >
      {downloadUrl ? (
        <Link href={downloadUrl} target="_blank" rel="noreferrer">
          {answers.canonicalCvAssetId}
        </Link>
      ) : (
        <Alert severity="warning">
          No CV is registered. The agent will skip applications rather than substitute another file.
        </Alert>
      )}
    </Section>
  );
}

/** The 20 ATS answers and cover-letter claim sources. Each has its own MUI
 * TextField and is sent on Save. Salary is absent; canonicalCvAssetId is never
 * sent from the form (the read-only CV section above surfaces it instead).
 * The agent uses these; the cover-letter writer sources facts from them. */
function ProfileAnswersSection({
  answers,
  onChange,
}: {
  answers: ProfileAnswers;
  onChange: (a: ProfileAnswers) => void;
}) {
  const [draft, setDraft] = useState<ProfileAnswers>(answers);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setDraft(answers);
  }, [answers]);

  const ANSWER_FIELDS = [
    { key: "name" as const, label: "Name" },
    { key: "email" as const, label: "Email" },
    { key: "phone" as const, label: "Phone" },
    { key: "linkedin" as const, label: "LinkedIn" },
    { key: "github" as const, label: "GitHub" },
    { key: "website" as const, label: "Website" },
    { key: "locationPreference" as const, label: "Location preference" },
    { key: "workAuthorisation" as const, label: "Work authorisation" },
    { key: "noticePeriod" as const, label: "Notice period" },
    { key: "requiresSponsorship" as const, label: "Requires sponsorship" },
    {
      key: "authorizedNonGermanCountry" as const,
      label: "Authorised in a non-German country",
    },
    { key: "languages" as const, label: "Languages" },
    { key: "highestRelevantDegree" as const, label: "Highest relevant degree" },
    { key: "otherDegree" as const, label: "Other degree" },
    { key: "csDegree" as const, label: "CS degree" },
    { key: "gpa" as const, label: "GPA" },
    { key: "gender" as const, label: "Gender" },
    { key: "yearsOfExperience" as const, label: "Years of experience" },
    { key: "currentRole" as const, label: "Current role" },
    { key: "howDidYouHear" as const, label: "How did you hear about us" },
  ];

  async function handleSave() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const body: Partial<ProfileAnswers> = {};
      for (const field of ANSWER_FIELDS) {
        body[field.key] = draft[field.key];
      }
      const fresh = await saveProfileAnswers(body);
      setDraft(fresh);
      onChange(fresh);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the profile answers.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="Profile answers"
      description="Answers to ATS screening questions (name, email, location, work rights, etc.) which the unattended application agent submits on your behalf and the cover-letter writer receives as allowed claim sources. Keep them accurate. Salary is not one of them: the agent derives its figure from the matched job profile's ask band below."
    >
      {ANSWER_FIELDS.map((field) => (
        <TextField
          key={field.key}
          fullWidth
          label={field.label}
          value={draft[field.key]}
          onChange={(e) =>
            setDraft((prev) => ({
              ...prev,
              [field.key]: e.target.value,
            }))
          }
        />
      ))}
      <Box>
        <Button variant="contained" onClick={handleSave} disabled={saving}>
          {saving && <ButtonSpinner />}
          {saving ? "Saving…" : "Save answers"}
        </Button>
      </Box>
      {error && <Alert severity="error">{error}</Alert>}
      {saved && !error && <Alert severity="success">Profile answers saved.</Alert>}
    </Section>
  );
}


