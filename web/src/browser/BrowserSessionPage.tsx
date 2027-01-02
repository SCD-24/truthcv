import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import Alert from "@mui/material/Alert";
import AppBar from "@mui/material/AppBar";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Toolbar from "@mui/material/Toolbar";
import Typography from "@mui/material/Typography";
import getRfb, { type RFB } from "./rfb";
import { Countdown } from "./Countdown";

import {
  BrowserSessionError,
  closeBrowserSession,
  getBrowserSession,
  openBrowserSession,
  resumeAssistedApply,
  startAssistedApply,
} from "../api/client";
import type { BrowserSession } from "../api/types";
import { ROUTES, assistedApplySessionPath, browserSessionPath } from "../routes";

/** Refusal copy, keyed by the session server's `detail.reason`. Covers every
 * reason `REFUSAL_STATUS` in browser/session-server.js can send, across all
 * of the statuses they arrive with — this map is consulted whatever the
 * status is, so a 500 (`launch_failed`) or a 503 (`probe_failed`,
 * `agent_unreachable`) gets its own words rather than the generic "the
 * browser is unavailable". A reason the server didn't send, or one this page
 * doesn't recognize, falls back per status below. */
const REFUSAL_COPY: Record<string, string> = {
  agent_running: "The agent is applying right now. Try again in a few minutes.",
  profile_busy: "The browser could not be started — its profile is busy. Try again shortly.",
  cancelled: "The browser was not started — the session was taken. Try again.",
  bad_url: "That is not an address the browser can open.",
  launch_failed: "The browser could not be started.",
  probe_failed:
    "The browser could not be started — it could not tell whether the profile was free.",
  agent_unreachable:
    "The agent could not be reached, so the browser was not started. Try again shortly.",
};

/** How long to wait for a session the operator asked to close to actually go
 * away, before retrying the open. `close()` answers `{closing:true}` and waits
 * for the browser to exit (SIGKILL at 10s), so an immediate retry would just
 * be refused again. */
const CLOSE_WAIT_MS = 15000;
const CLOSE_POLL_MS = 500;

/** How many consecutive failed eviction polls it takes to declare the
 * session unavailable. A single failure tearing down a live viewer over a
 * momentary blip is worse than staying live a little past a real outage. */
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

/** Shown when the viewport never connected, whether noVNC reported it or the
 * viewer could not even be created. */
const VIEWPORT_CONNECT_FAILED =
  "The viewport could not connect to the browser. Try again; if it keeps failing, check that the browser service is running.";

type State = "starting" | "live" | "refused" | "unavailable" | "closed";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Status and handoff action banner shown above the noVNC viewport during Assisted Apply. */
function AssistedBanner({
  session,
  resuming,
  onContinue,
}: {
  session: BrowserSession | null;
  resuming: boolean;
  onContinue: () => void;
}) {
  const phase = session?.phase || "filling";
  if (phase === "waiting_for_operator") {
    return (
      <Alert
        severity="warning"
        action={
          <Button color="inherit" variant="outlined" size="small" disabled={resuming} onClick={onContinue}>
            Continue / Confirm Submitted
          </Button>
        }
      >
        {session?.prompt || "Action needed in the browser below. Click Continue once done."}
      </Alert>
    );
  }
  return (
    <Alert severity="info">
      {phase === "resuming"
        ? "Agent is checking the page and recording your application..."
        : "Agent is filling out the form. Watch live below..."}
    </Alert>
  );
}

/** The attended sign-in viewport.
 *
 * The noVNC socket is same-origin (`/api/browser/session/stream`) and the
 * server rejects any other Origin — the browser container's own port is not
 * published, so this is the only route to it. */
export function BrowserSessionPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const urlParam = params.get("url") || "";
  const assistedId = params.get("assisted") || "";
  const isAssisted = Boolean(assistedId);
  const [activeUrl, setActiveUrl] = useState(urlParam);
  const [assistedSession, setAssistedSession] = useState<BrowserSession | null>(null);
  const [resuming, setResuming] = useState(false);
  const [state, setState] = useState<State>("starting");
  const [message, setMessage] = useState("");
  const [conflictUrl, setConflictUrl] = useState<string | null>(null);
  const [conflictAssistedId, setConflictAssistedId] = useState<string | null>(null);
  // Bumped to re-run the open effect after the operator closes a session that
  // was in the way. `url` alone cannot do it: the retry is at the same URL.
  const [attempt, setAttempt] = useState(0);
  const [deadline, setDeadline] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<RFB | null>(null);
  const mountedRef = useRef(true);
  // Set once a failure has put the page in "unavailable" state, so the
  // disconnect that noVNC fires right after doesn't clobber it back to
  // "closed". Cleared per connection in `connect()`.
  const failedRef = useRef(false);
  // Set when noVNC reports the RFB handshake actually completed, so an
  // unclean disconnect can say whether the viewport never connected at all
  // or connected and then dropped. Cleared per connection in `connect()`.
  const connectedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Open the session on mount, whenever `urlParam`/`assistedId` changes, and on every retry (`attempt`).
  useEffect(() => {
    let live = true;
    setState("starting");
    setMessage("");
    setConflictUrl(null);
    setConflictAssistedId(null);
    setDeadline(null);
    setAssistedSession(null);
    setActiveUrl(urlParam);

    const handleFailure = (e: BrowserSessionError) => {
      if (!live) return;
      if (!isAssisted && e.status === 409 && e.reason === "session_open" && e.conflictUrl === urlParam) {
        setState("live");
        getBrowserSession()
          .then((open) => {
            if (live) setDeadline(open.evictDeadline);
          })
          .catch(() => {});
        return;
      }
      if (isAssisted && e.status === 409 && e.reason === "session_open") {
        getBrowserSession()
          .then((open) => {
            if (!live) return;
            if (open.open && open.mode === "assisted" && open.screeningId === assistedId) {
              setActiveUrl(open.url || "");
              setAssistedSession(open);
              setDeadline(open.evictDeadline);
              setState("live");
              return;
            }
            setState("refused");
            setMessage(`A session is already open at ${hostOf(e.conflictUrl || "")}.`);
            setConflictUrl(e.conflictUrl);
            setConflictAssistedId(open.mode === "assisted" ? open.screeningId || null : null);
          })
          .catch(() => {
            if (!live) return;
            setState("refused");
            setMessage(`A session is already open at ${hostOf(e.conflictUrl || "")}.`);
            setConflictUrl(e.conflictUrl);
            setConflictAssistedId(null);
          });
        return;
      }
      if (e.status === 409 && e.reason === "session_open") {
        setState("refused");
        setMessage(`A sign-in session is already open at ${hostOf(e.conflictUrl || "")}.`);
        setConflictUrl(e.conflictUrl);
        return;
      }
      setState(e.status === 409 ? "refused" : "unavailable");
      setMessage(
        (e.reason && REFUSAL_COPY[e.reason]) ||
          (e.status === 409
            ? "The agent is applying right now. Try again in a few minutes."
            : "The browser is unavailable."),
      );
    };

    if (isAssisted) {
      startAssistedApply(assistedId)
        .then((res) => {
          if (!live) return;
          setActiveUrl(res.url);
          setAssistedSession(res.session);
          setDeadline(res.session.evictDeadline);
          setState("live");
        })
        .catch(handleFailure);
    } else {
      openBrowserSession(urlParam)
        .then((s) => {
          if (!live) return;
          setState("live");
          setDeadline(s.evictDeadline);
        })
        .catch(handleFailure);
    }
    return () => {
      live = false;
    };
  }, [urlParam, assistedId, isAssisted, attempt]);

  // Build a fresh RFB against the viewer socket. Used both to attach on
  // first live render and to re-attach on Reload — Reload re-makes only
  // this viewer connection, never the session server's session.
  function connect() {
    failedRef.current = false;
    connectedRef.current = false;
    if (!canvasRef.current) return;
    const wsUrl = `${location.origin.replace(/^http/, "ws")}/api/browser/session/stream`;
    let rfb: RFB;
    try {
      rfb = new (getRfb())(canvasRef.current, wsUrl);
    } catch (error) {
      console.error("Could not start the noVNC viewer", error);
      failedRef.current = true;
      setState("unavailable");
      setMessage(VIEWPORT_CONNECT_FAILED);
      return;
    }
    // noVNC 1.6.0 defaults to rendering the full remote 1920x1080 desktop
    // at native size, which overflows this page's <Box> with no way to pan
    // to the right/bottom of the desktop. Scale-and-clip it to the box instead.
    rfb.clipViewport = true;
    rfb.scaleViewport = true;
    rfb.addEventListener("connect", () => {
      if (rfbRef.current !== rfb) return;
      connectedRef.current = true;
    });
    rfb.addEventListener("disconnect", (e: CustomEvent<{ clean?: boolean }>) => {
      // Ignore disconnects from superseded or torn-down RFB instances (Reload,
      // unmount, or URL switch clears `rfbRef.current` before calling disconnect()).
      if (rfbRef.current !== rfb) return;
      if (failedRef.current) return;
      // noVNC sets `clean: false` for every failure, including the one the
      // relay produces: `truthcv/adapters/http/browser_stream.py` closes a socket it refuses
      // (peer, Origin or "no session open") with 1008 BEFORE accepting it,
      // and the browser container being down looks the same. RFB is still
      // in `connecting` then, so it reports the close as a failure rather
      // than an end-of-session. Reporting that as "Closed" told the operator
      // their sign-in had been shown and finished when nothing was ever
      // displayed — and "the next run will get through" was flatly wrong.
      // `failedRef` is set for the same reason securityfailure sets it: the
      // attach effect's cleanup disconnects the RFB when this state change
      // unmounts the viewport, which would otherwise re-enter here and
      // clobber the message back to "closed".
      if (e?.detail?.clean === false) {
        failedRef.current = true;
        setState("unavailable");
        setMessage(
          connectedRef.current
            ? "The connection to the browser dropped. Nothing was saved on the way out — try again."
            : VIEWPORT_CONNECT_FAILED,
        );
        return;
      }
      setState("closed");
    });
    // A failed handshake (bad Origin, relay rejection, etc.) previously
    // looked identical to a normal close — the operator saw "Closed" for a
    // session that never actually connected. Surface it distinctly.
    rfb.addEventListener("securityfailure", (e: CustomEvent<{ reason?: string }>) => {
      if (rfbRef.current !== rfb) return;
      failedRef.current = true;
      setState("unavailable");
      setMessage(e.detail?.reason || "The viewport could not connect to the browser.");
    });
    rfbRef.current = rfb;
  }

  // Attach noVNC once the session is live.
  useEffect(() => {
    if (state !== "live" || rfbRef.current) return;
    connect();
    return () => {
      const prev = rfbRef.current;
      rfbRef.current = null;
      prev?.disconnect();
    };
  }, [state]);

  function onReload() {
    const prev = rfbRef.current;
    if (!prev) return;
    rfbRef.current = null;
    prev.disconnect();
    connect();
  }

  // Poll for eviction (or live Assisted Apply handoff phase transitions).
  useEffect(() => {
    if (state !== "live") return;
    let cancelled = false;
    let inFlight = false;
    let consecutiveFails = 0;
    const pollMs = isAssisted ? 2000 : 5000;
    const id = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      getBrowserSession()
        .then((s) => {
          if (cancelled) return;
          consecutiveFails = 0;
          if (!s.open) {
            setState("closed");
          } else {
            setDeadline(s.evictDeadline);
            if (isAssisted) setAssistedSession(s);
          }
        })
        .catch(() => {
          if (cancelled) return;
          consecutiveFails += 1;
          if (consecutiveFails >= MAX_CONSECUTIVE_POLL_FAILURES) {
            failedRef.current = true;
            setMessage("Lost contact with the browser session.");
            setState("unavailable");
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, pollMs);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [state, isAssisted]);

  async function onContinueAssisted() {
    if (resuming) return;
    setResuming(true);
    try {
      const updated = await resumeAssistedApply("continue");
      if (mountedRef.current) setAssistedSession(updated);
    } catch {
      // Poll loop will refresh live phase state if the click raced a close.
    } finally {
      if (mountedRef.current) setResuming(false);
    }
  }

  async function onDone() {
    if (closing) return;
    setClosing(true);
    try {
      if (isAssisted) {
        await resumeAssistedApply("cancel").catch(() => closeBrowserSession());
      } else {
        await closeBrowserSession();
      }
    } catch {
      // The session is going away either way; the operator does not need to
      // hear about a failure to close something they are finished with.
    } finally {
      if (mountedRef.current) setClosing(false);
    }
    if (mountedRef.current) setState("closed");
  }

  /** Close the session that is in the way, then open this one. The refusal
   * screen's other way out ("Go to the open session") keeps the other site's
   * session; this one gives it up. Without either, a session opened for
   * another site and forgotten locks the operator out until a scheduled run
   * evicts it — which can be hours. */
  async function onCloseAndStart() {
    setState("starting");
    setMessage("");
    setConflictUrl(null);
    setConflictAssistedId(null);
    try {
      await closeBrowserSession();
    } catch {
      // Nothing useful to say: the retry below reports what actually happens.
    }
    // The server answers the close before the browser has exited, so wait for
    // the slot to actually be free rather than racing straight into the same
    // refusal. Bounded: a stuck session still lands back on a screen with a
    // working button rather than spinning forever.
    const until = Date.now() + CLOSE_WAIT_MS;
    while (mountedRef.current && Date.now() < until) {
      try {
        const open = await getBrowserSession();
        if (!open.open || !mountedRef.current) break;
      } catch {
        break; // The retry will surface whatever is wrong.
      }
      await new Promise((resolve) => setTimeout(resolve, CLOSE_POLL_MS));
    }
    if (mountedRef.current) setAttempt((n) => n + 1);
  }

  const back = isAssisted ? (
    <Button onClick={() => navigate(ROUTES.approvals)}>Back to approvals</Button>
  ) : (
    <Button onClick={() => navigate(ROUTES.jobBoards)}>Back to job boards</Button>
  );

  /** Re-run the open effect from the failure screen. Reload only exists on
   * the live view, so without this a viewport that never connected leaves
   * "Back to job boards" as the only way out — and the only thing that
   * button leads back to is the same Sign in. Opening again while the
   * session is still open is not a second session: the open effect's
   * `conflictUrl === url` branch attaches to the existing one. */
  function onRetry() {
    setState("starting");
    setMessage("");
    setConflictUrl(null);
    setConflictAssistedId(null);
    setAttempt((n) => n + 1);
  }

  if (state === "starting") {
    return (
      <Stack spacing={2} sx={{ p: 3 }}>
        <Typography>Starting the browser…</Typography>
      </Stack>
    );
  }

  if (state === "refused" || state === "unavailable") {
    return (
      <Stack spacing={2} sx={{ p: 3 }}>
        <Alert severity={state === "refused" ? "info" : "error"}>{message}</Alert>
        {conflictUrl && (
          <Button
            variant="contained"
            onClick={() =>
              navigate(
                conflictAssistedId
                  ? assistedApplySessionPath(conflictAssistedId)
                  : browserSessionPath(conflictUrl),
              )
            }
          >
            Go to the open session
          </Button>
        )}
        {conflictUrl && (
          <Button variant="outlined" onClick={onCloseAndStart}>
            Close it and start here
          </Button>
        )}
        {state === "unavailable" && (
          <Button variant="contained" onClick={onRetry}>
            Try again
          </Button>
        )}
        {back}
      </Stack>
    );
  }

  if (state === "closed") {
    return (
      <Stack spacing={2} sx={{ p: 3 }}>
        {isAssisted ? (
          <>
            <Typography>
              Assisted apply session ended. Check Applications to confirm the recorded submission, or return to Approvals.
            </Typography>
            <Stack direction="row" spacing={1}>
              <Button variant="contained" onClick={() => navigate(ROUTES.applications)}>
                View applications
              </Button>
              {back}
            </Stack>
          </>
        ) : (
          <>
            {/* Deliberately not a success message. Nothing here checks whether the
                sign-in worked — only the next run finds out. */}
            <Typography>
              Closed. If it worked, the next run will get through; if not, this site
              will show up here again.
            </Typography>
            {back}
          </>
        )}
      </Stack>
    );
  }

  return (
    <Stack sx={{ height: "100%" }}>
      <AppBar position="static" color="default" elevation={0}>
        <Toolbar sx={{ gap: 2 }}>
          <Typography variant="subtitle1" sx={{ flexGrow: 1 }}>
            {isAssisted ? `Assisted Apply: ${hostOf(activeUrl)}` : hostOf(activeUrl)}
          </Typography>
          <Button size="small" onClick={onReload}>
            Reload
          </Button>
          <Button size="small" variant="contained" disabled={closing} onClick={onDone}>
            {isAssisted ? "Cancel & Close" : "Done"}
          </Button>
        </Toolbar>
      </AppBar>
      {isAssisted ? (
        <AssistedBanner
          session={assistedSession}
          resuming={resuming}
          onContinue={onContinueAssisted}
        />
      ) : null}
      {deadline && (
        <Alert severity="warning">
          The agent needs the browser in <Countdown deadline={deadline} /> — finish up.
        </Alert>
      )}
      <Box ref={canvasRef} sx={{ flexGrow: 1, minHeight: 480, bgcolor: "black" }} />
    </Stack>
  );
}
