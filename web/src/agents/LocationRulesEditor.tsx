import { useEffect, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormGroup from "@mui/material/FormGroup";
import FormHelperText from "@mui/material/FormHelperText";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type { LocationRule, WorkMode } from "../api/types";

const MODES: { mode: WorkMode; label: string }[] = [
  { mode: "remote", label: "Remote" },
  { mode: "hybrid", label: "Hybrid" },
  { mode: "on_site", label: "Office" },
];

const NO_MODE_ERROR = "Tick at least one work mode.";

/** Splits comma-separated text into trimmed, non-blank items. */
export function parseCommaList(text: string): string[] {
  return text.split(",").map((a) => a.trim()).filter(Boolean);
}

export function areLocationRulesValid(rules: LocationRule[]): boolean {
  return rules.every((r) => r.workModes.length > 0);
}

function AreasField({ index, areas, onChange }: { index: number; areas: string[]; onChange: (a: string[]) => void }) {
  const [text, setText] = useState(areas.join(", "));
  useEffect(() => {
    // Resync only when the parent changed the areas (e.g. a row was removed),
    // so a trailing comma typed by the user is not eaten.
    if (parseCommaList(text).join("\n") !== areas.join("\n")) setText(areas.join(", "));
  }, [areas]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <TextField
      size="small"
      label={`Areas, rule ${index + 1}`}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseCommaList(e.target.value));
      }}
      helperText="Comma-separated. Blank means anywhere. List nearby towns by name; no distance matching."
      fullWidth
    />
  );
}

interface RowProps {
  index: number;
  rule: LocationRule;
  onChange: (rule: LocationRule) => void;
  onRemove: () => void;
}

function RuleRow({ index, rule, onChange, onRemove }: RowProps) {
  const toggle = (mode: WorkMode, on: boolean) => {
    const workModes = MODES.map((m) => m.mode).filter((m) => (m === mode ? on : rule.workModes.includes(m)));
    onChange({ ...rule, workModes });
  };
  const invalid = rule.workModes.length === 0;
  return (
    <Box component="fieldset" sx={{ border: 1, borderColor: "divider", borderRadius: 1, p: 1.5, m: 0 }}>
      <Typography component="legend" variant="subtitle2" sx={{ px: 0.5 }}>{`Rule ${index + 1}`}</Typography>
      <AreasField index={index} areas={rule.areas} onChange={(areas) => onChange({ ...rule, areas })} />
      <FormGroup row sx={{ mt: 1 }}>
        {MODES.map(({ mode, label }) => (
          <FormControlLabel
            key={mode}
            label={label}
            control={
              <Checkbox checked={rule.workModes.includes(mode)} onChange={(e) => toggle(mode, e.target.checked)} />
            }
          />
        ))}
      </FormGroup>
      {invalid && <FormHelperText error>{NO_MODE_ERROR}</FormHelperText>}
      <Button size="small" onClick={onRemove} aria-label={`Remove rule ${index + 1}`} sx={{ mt: 1 }}>Remove</Button>
    </Box>
  );
}

export interface LocationRulesEditorProps {
  rules: LocationRule[];
  onChange: (rules: LocationRule[]) => void;
}

export function LocationRulesEditor({ rules, onChange }: LocationRulesEditorProps) {
  return (
    <Box component="fieldset" sx={{ border: 0, p: 0, m: 0, display: "grid", gap: 1.5 }}>
      <Typography component="legend" variant="subtitle1">Location rules</Typography>
      <FormHelperText>
        Each rule allows the ticked work modes in its areas. With no rules there is no location or work-mode filter.
      </FormHelperText>
      {rules.map((rule, i) => (
        <RuleRow
          key={i}
          index={i}
          rule={rule}
          onChange={(r) => onChange(rules.map((x, j) => (j === i ? r : x)))}
          onRemove={() => onChange(rules.filter((_, j) => j !== i))}
        />
      ))}
      <Box>
        <Button variant="outlined" onClick={() => onChange([...rules, { areas: [], workModes: ["remote"] }])}>Add rule</Button>
      </Box>
    </Box>
  );
}
