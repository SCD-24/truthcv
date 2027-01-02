import Typography from "@mui/material/Typography";

/** Format a 0-1 ratio as a whole-number percentage. */
export function pct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

/** Format an integer with locale thousands separators. */
export function fmtInt(n: number): string {
  return n.toLocaleString();
}

const KEY_LABELS: Record<string, string> = {
  remote_model: "Remote model",
  working_language: "Working language",
  role_fit: "Role fit",
  employment_country: "Employment country",
  location: "Location",
  rejected_role_types: "Rejected role type",
  salary_floor: "Salary floor",
  eor_allowed: "EOR / PEO",
  posting_age: "Posting age",
  cooldown: "Cooldown",
  company_blocked: "Blocked company",
  login_required: "Login required",
  captcha_required: "CAPTCHA required",
  needs_input: "Needs input",
  not_found: "Not found (404)",
  unreadable: "Unreadable page",
  expired: "Expired listing",
  unspecified: "Unspecified",
  other: "Other",
};

/** Turn a snake_case category or blocker key into a readable label. */
export function humanizeKey(key: string): string {
  if (KEY_LABELS[key]) return KEY_LABELS[key];
  return key
    .replaceAll("_", " ")
    .replace(/^\w/, (c) => c.toUpperCase());
}

/** Mono record-voice section heading used across analytics panels. */
export function SectionTitle({
  children,
  sx,
}: {
  children: React.ReactNode;
  sx?: object;
}) {
  return (
    <Typography
      variant="subtitle2"
      sx={{
        fontFamily: "var(--font-mono)",
        letterSpacing: "var(--track-eyebrow)",
        textTransform: "uppercase",
        color: "var(--ink-soft)",
        ...sx,
      }}
    >
      {children}
    </Typography>
  );
}
