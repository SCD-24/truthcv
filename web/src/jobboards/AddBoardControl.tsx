import { useState } from "react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";

import { discoverBoardApi } from "../api/client";
import type { BoardApiSpec, JobBoard } from "../api/types";
import { ApiDiscoveryPanel } from "./ApiDiscoveryPanel";
import { BOARD_LABELS } from "./boardLabels";

// Known board keys offered by the "add a board" control. This carries no
// sign-in URLs or domains — those are resolved server-side per board — it
// only lists the catalog keys a user can pick instead of typing a domain.
const KNOWN_BOARDS = [
  "ashby",
  "greenhouse",
  "lever",
  "personio",
  "linkedin",
  "workday",
  "remoterocketship",
];

export function AddBoardControl({ onAdd, existing }: { onAdd: (board: JobBoard) => void; existing: Set<string> }) {
  const [choice, setChoice] = useState("");
  const [customDomain, setCustomDomain] = useState("");
  const [customSigninUrl, setCustomSigninUrl] = useState("");
  const [customSearchUrl, setCustomSearchUrl] = useState("");
  const [customPostingUrlPattern, setCustomPostingUrlPattern] = useState("");
  const [customApiSpec, setCustomApiSpec] = useState<BoardApiSpec | null>(null);
  const [patternError, setPatternError] = useState("");
  const [probing, setProbing] = useState(false);
  const [addNotice, setAddNotice] = useState<{ severity: "success" | "info"; text: string } | null>(null);

  async function handleAdd() {
    if (choice === "__custom__") {
      const domain = customDomain.trim();
      if (!domain) return;
      const pattern = customPostingUrlPattern.trim();
      if (pattern && !/^https?:\/\//.test(pattern)) {
        setPatternError("Must start with http:// or https://");
        return;
      }
      setPatternError("");
      setAddNotice(null);

      let resolvedSpec = customApiSpec;
      let notice: { severity: "success" | "info"; text: string } | null = null;
      const searchUrl = customSearchUrl.trim();

      // Automatically run a fast Tier 1 HTTP/JSON/RSS probe when the user
      // hasn't already discovered an API spec manually. Never blocks adding
      // the board if no API is found or the probe fails.
      if (!resolvedSpec && !existing.has(domain.toLowerCase())) {
        setProbing(true);
        try {
          const result = await discoverBoardApi({
            url: domain,
            searchUrl: searchUrl || undefined,
            allowBrowserProbe: false,
          });
          if (result?.status === "discovered" && result.spec) {
            resolvedSpec = result.spec;
            notice = {
              severity: "success",
              text: `Added ${domain} in Custom API mode — ${result.note}`,
            };
          } else if (result?.status === "cloudflare_blocked") {
            notice = {
              severity: "info",
              text: `Added ${domain} in Direct mode — ${result.note}`,
            };
          }
        } catch {
          // Best-effort auto-probe: fall back to Direct mode silently.
        } finally {
          setProbing(false);
        }
      }

      const board: JobBoard = {
        source: domain,
        signinUrl: customSigninUrl.trim(),
        enabled: true,
        mode: resolvedSpec ? "api" : "direct",
        modeLocked: false,
        domain,
        effectiveSigninUrl: customSigninUrl.trim(),
        isDefault: false,
        isApi: false,
        keyRequired: false,
        searchUrl,
        postingUrlPattern: pattern,
      };
      if (resolvedSpec) {
        board.apiSpec = resolvedSpec;
      }
      onAdd(board);
      setCustomDomain("");
      setCustomSigninUrl("");
      setCustomSearchUrl("");
      setCustomPostingUrlPattern("");
      setCustomApiSpec(null);
      setAddNotice(notice);
    } else if (choice) {
      // The response-only fields are placeholders here: the PUT strips them
      // and the GET that follows carries the server's resolved values, which
      // is where isApi/isDefault actually come from.
      setAddNotice(null);
      onAdd({
        source: choice,
        signinUrl: "",
        enabled: true,
        mode: "dork",
        modeLocked: true,
        domain: "",
        effectiveSigninUrl: "",
        isDefault: false,
        isApi: false,
        keyRequired: false,
        searchUrl: "",
        postingUrlPattern: "",
      });
    }
    setChoice("");
  }

  return (
    <Stack spacing={1}>
      {addNotice && (
        <Alert severity={addNotice.severity} onClose={() => setAddNotice(null)}>
          {addNotice.text}
        </Alert>
      )}
      <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
        <Select
          size="small"
          displayEmpty
          disabled={probing}
          value={choice}
          onChange={(e) => {
            setChoice(e.target.value);
            setAddNotice(null);
          }}
          sx={{ minWidth: 200 }}
        >
          <MenuItem value="">
            <em>Add a board…</em>
          </MenuItem>
          {KNOWN_BOARDS.filter((source) => !existing.has(source)).map((source) => (
            <MenuItem key={source} value={source}>
              {BOARD_LABELS[source] ?? source}
            </MenuItem>
          ))}
          <MenuItem value="__custom__">Custom domain…</MenuItem>
        </Select>
        <Button size="small" variant="outlined" disabled={!choice || probing} onClick={handleAdd}>
          {probing ? "Checking API…" : "Add"}
        </Button>
      </Stack>
      {choice === "__custom__" && (
        <Stack spacing={1.5}>
          <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
            <TextField
              size="small"
              label="Domain"
              value={customDomain}
              onChange={(e) => {
                setCustomDomain(e.target.value);
                if (customApiSpec) setCustomApiSpec(null);
              }}
            />
            <TextField
              size="small"
              label="Sign-in URL (optional)"
              value={customSigninUrl}
              onChange={(e) => setCustomSigninUrl(e.target.value)}
            />
            <TextField
              size="small"
              label="Search URL template (optional)"
              value={customSearchUrl}
              onChange={(e) => setCustomSearchUrl(e.target.value)}
              helperText={
                customSearchUrl.trim() && !customSearchUrl.includes("{location}")
                  ? "No {location} in this URL — your profiles' locations won't be applied on this board."
                  : "e.g. https://www.adzuna.de/search?q={keywords}&w={location} — {keywords} required, {location} optional"
              }
              slotProps={{
                formHelperText: {
                  sx:
                    customSearchUrl.trim() && !customSearchUrl.includes("{location}")
                      ? { color: "warning.main" }
                      : undefined,
                },
              }}
              sx={{ minWidth: 320 }}
            />
            <TextField
              size="small"
              label="Posting link pattern (optional)"
              value={customPostingUrlPattern}
              onChange={(e) => setCustomPostingUrlPattern(e.target.value)}
              error={!!patternError}
              helperText={patternError || "e.g. https://www.example.com/jobs/*"}
              sx={{ minWidth: 320 }}
            />
          </Stack>
          <ApiDiscoveryPanel
            targetUrl={customDomain}
            searchUrl={customSearchUrl}
            apiSpec={customApiSpec}
            caption="Adding a custom domain automatically checks for a public JSON or RSS/Atom feed. Click Discover API to preview samples or capture browser XHR traffic first."
            onApplySpec={(spec) => setCustomApiSpec(spec)}
            onClearSpec={() => setCustomApiSpec(null)}
            onToggleFallback={(fallbackToDirect) =>
              setCustomApiSpec((prev) => (prev ? { ...prev, fallbackToDirect } : prev))
            }
          />
        </Stack>
      )}
    </Stack>
  );
}
