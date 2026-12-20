import { useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import FormControlLabel from "@mui/material/FormControlLabel";
import Link from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import Typography from "@mui/material/Typography";

import { discoverBoardApi, testBoardApi } from "../api/client";
import type { BoardApiDiscoverResult, BoardApiSamplePosting, BoardApiSpec } from "../api/types";

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Interactive API discovery and live test control for a custom job board.
 * Probes the board for a public JSON or RSS/Atom feed, previews live sample
 * postings, and attaches a declarative `BoardApiSpec` when one is verified. */
export function ApiDiscoveryPanel({
  targetUrl,
  searchUrl = "",
  apiSpec,
  caption = "Probe for a public JSON or RSS/Atom feed so runs skip browser scraping on this board.",
  onApplySpec,
  onClearSpec,
  onToggleFallback,
}: {
  targetUrl: string;
  searchUrl?: string;
  apiSpec: BoardApiSpec | null;
  caption?: string;
  onApplySpec: (spec: BoardApiSpec, activateApiMode: boolean) => void;
  onClearSpec: () => void;
  onToggleFallback: (fallbackToDirect: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [discoverResult, setDiscoverResult] = useState<BoardApiDiscoverResult | null>(null);
  const [testNotice, setTestNotice] = useState("");
  const [samples, setSamples] = useState<BoardApiSamplePosting[]>([]);

  const trimmedTarget = targetUrl.trim();

  async function handleDiscover() {
    if (!trimmedTarget) return;
    setBusy(true);
    setError("");
    setTestNotice("");
    setDiscoverResult(null);
    setSamples([]);
    try {
      const result = await discoverBoardApi({
        url: trimmedTarget,
        searchUrl: searchUrl.trim() || undefined,
      });
      setDiscoverResult(result);
      setSamples(result.samplePostings.slice(0, 5));
      if (result.status === "discovered" && result.spec) {
        onApplySpec(result.spec, true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't probe this board for an API.");
    } finally {
      setBusy(false);
    }
  }

  async function handleTest() {
    if (!apiSpec) return;
    setTesting(true);
    setError("");
    setTestNotice("");
    try {
      const result = await testBoardApi({ spec: apiSpec });
      setSamples(result.samplePostings.slice(0, 5));
      if (result.ok) {
        setTestNotice(`API verified — returned ${result.totalFound} postings.`);
      } else {
        setError(
          result.error ||
            (result.wafDetected
              ? `Blocked by ${result.wafDetected} WAF — Direct browser mode is recommended.`
              : "API test returned 0 postings."),
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't test the API recipe.");
    } finally {
      setTesting(false);
    }
  }

  function handleClear() {
    setDiscoverResult(null);
    setTestNotice("");
    setError("");
    setSamples([]);
    onClearSpec();
  }

  const discoverSeverity =
    discoverResult?.status === "discovered"
      ? "success"
      : discoverResult?.status === "cloudflare_blocked" || discoverResult?.status === "browser_busy"
        ? "warning"
        : "info";

  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      <Stack spacing={1.25}>
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", justifyContent: "space-between" }}>
          <Stack spacing={0.25}>
            <Typography variant="subtitle2">API discovery</Typography>
            <Typography variant="caption" color="text.secondary">
              {caption}
            </Typography>
          </Stack>
          <Button
            size="small"
            variant="outlined"
            disabled={!trimmedTarget || busy || testing}
            onClick={handleDiscover}
          >
            {busy ? "Discovering…" : "Discover API"}
          </Button>
        </Stack>

        {error && <Alert severity="error">{error}</Alert>}
        {discoverResult && <Alert severity={discoverSeverity}>{discoverResult.note}</Alert>}
        {testNotice && <Alert severity="success">{testNotice}</Alert>}

        {apiSpec && (
          <Stack spacing={1}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
              <Chip
                label={apiSpec.format === "rss" ? "RSS / Atom" : "JSON API"}
                size="small"
                color="primary"
                variant="outlined"
              />
              <Typography
                variant="caption"
                sx={{ fontFamily: "monospace", wordBreak: "break-all" }}
              >
                {apiSpec.method} {apiSpec.url}
              </Typography>
            </Stack>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
              <Button
                size="small"
                variant="outlined"
                disabled={busy || testing}
                onClick={handleTest}
              >
                {testing ? "Testing…" : "Test API"}
              </Button>
              <Button size="small" color="error" disabled={busy || testing} onClick={handleClear}>
                Clear API recipe
              </Button>
            </Stack>
            <FormControlLabel
              control={
                <Switch
                  size="small"
                  checked={apiSpec.fallbackToDirect}
                  onChange={(e) => onToggleFallback(e.target.checked)}
                />
              }
              label={
                <Typography variant="caption">
                  Fall back to Direct browser mode automatically if the API fails
                </Typography>
              }
            />
          </Stack>
        )}

        {samples.length > 0 && (
          <Box sx={{ borderTop: 1, borderColor: "divider", pt: 1 }}>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 0.5 }}>
              Sample postings ({samples.length} shown):
            </Typography>
            <Stack spacing={0.5}>
              {samples.map((item, idx) => (
                <Stack
                  key={`${item.url || item.title}-${idx}`}
                  direction="row"
                  spacing={1}
                  sx={{ alignItems: "center", justifyContent: "space-between" }}
                >
                  <Box sx={{ minWidth: 0 }}>
                    {isHttpUrl(item.url) ? (
                      <Link
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        variant="body2"
                        underline="hover"
                        noWrap
                        sx={{ display: "block" }}
                      >
                        {item.title || item.url}
                      </Link>
                    ) : (
                      <Typography variant="body2" noWrap>
                        {item.title || item.url}
                      </Typography>
                    )}
                    {(item.company || item.location) && (
                      <Typography variant="caption" color="text.secondary" noWrap sx={{ display: "block" }}>
                        {[item.company, item.location].filter(Boolean).join(" · ")}
                      </Typography>
                    )}
                  </Box>
                  {item.hasDescription && (
                    <Chip label="Inline description" size="small" variant="outlined" />
                  )}
                </Stack>
              ))}
            </Stack>
          </Box>
        )}
      </Stack>
    </Paper>
  );
}
