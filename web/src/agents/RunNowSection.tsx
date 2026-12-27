import { useEffect, useRef, useState } from "react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { cancelAgentRun, getAgentStatus, triggerAgentRun } from "../api/client";
import type { AgentStatus } from "../api/types";
import { ButtonSpinner } from "../components/ButtonSpinner";
import { Section } from "./SectionCard";

/** Polling interval (ms) for the run-now status poller in idle state. */
export const STATUS_POLL_IDLE_MS = 10_000;

/** Faster polling interval used while a run is active or was just triggered. */
const STATUS_POLL_ACTIVE_MS = 2_000;

/**
 * Run now control with live running/idle status.
 * Polls GET /api/agent/status every 10 s in idle state, every 2 s while active.
 */
export function RunNowSection({ agentEnabled }: { agentEnabled: boolean }) {
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null);
  const [triggering, setTriggering] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [unreachable, setUnreachable] = useState<string | null>(null);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aliveRef = useRef(true);
  const intervalRef = useRef(STATUS_POLL_IDLE_MS);
  const seqRef = useRef(0);
  const inFlightRef = useRef(false);

  function clearPollTimer() {
    if (pollTimerRef.current != null) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = null;
  }

  function pollOnce() {
    clearPollTimer();
    if (!aliveRef.current) return;
    if (inFlightRef.current) return;
    if (document.hidden) {
      pollTimerRef.current = setTimeout(pollOnce, intervalRef.current);
      return;
    }
    const seq = ++seqRef.current;
    inFlightRef.current = true;
    getAgentStatus()
      .then((s) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        setAgentStatus(s);
        setUnreachable(null);
        if (!s.running) setCancelling(false);
        intervalRef.current = s.running ? STATUS_POLL_ACTIVE_MS : STATUS_POLL_IDLE_MS;
      })
      .catch((e: unknown) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        setUnreachable(e instanceof Error ? e.message : "Agent service unreachable");
      })
      .finally(() => {
        if (seq === seqRef.current) {
          inFlightRef.current = false;
          if (aliveRef.current && pollTimerRef.current === null) {
            pollTimerRef.current = setTimeout(pollOnce, intervalRef.current);
          }
        }
      });
  }

  function setPoll(intervalMs: number) {
    intervalRef.current = intervalMs;
    clearPollTimer();
    if (!aliveRef.current) return;
    pollTimerRef.current = setTimeout(pollOnce, intervalMs);
  }

  useEffect(() => {
    aliveRef.current = true;
    let alive = true;

    const onVisibilityChange = () => {
      if (!document.hidden) pollOnce();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const seq = ++seqRef.current;
    inFlightRef.current = true;
    getAgentStatus()
      .then((s) => {
        if (!alive || seq !== seqRef.current) return;
        setAgentStatus(s);
        setUnreachable(null);
        setPoll(s.running ? STATUS_POLL_ACTIVE_MS : STATUS_POLL_IDLE_MS);
      })
      .catch((e: unknown) => {
        if (!alive || seq !== seqRef.current) return;
        setUnreachable(e instanceof Error ? e.message : "Agent service unreachable");
        setPoll(STATUS_POLL_IDLE_MS);
      })
      .finally(() => {
        if (seq === seqRef.current) inFlightRef.current = false;
      });

    return () => {
      alive = false;
      aliveRef.current = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearPollTimer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const running = agentStatus?.running ?? false;
  const stopping = cancelling || (agentStatus?.cancelling ?? false);
  const buttonDisabled = !agentEnabled || triggering || running;

  async function handleCancel() {
    setCancelling(true);
    setUnreachable(null);
    try {
      await cancelAgentRun();
      seqRef.current += 1;
      inFlightRef.current = false;
      setPoll(STATUS_POLL_ACTIVE_MS);
    } catch (e: unknown) {
      setUnreachable(e instanceof Error ? e.message : "Agent service unreachable");
      setCancelling(false);
    }
  }

  async function handleRunNow() {
    setTriggering(true);
    setUnreachable(null);
    try {
      const result = await triggerAgentRun();
      if (result.running) {
        seqRef.current += 1;
        inFlightRef.current = false;
        setAgentStatus((prev) =>
          prev
            ? { ...prev, running: true }
            : {
                running: true,
                cancelling: false,
                lastStartedAt: null,
                lastFinishedAt: null,
                lastExitCode: null,
                lastCancelled: false,
              },
        );
        setPoll(STATUS_POLL_ACTIVE_MS);
      }
    } catch (e: unknown) {
      setUnreachable(e instanceof Error ? e.message : "Agent service unreachable");
    } finally {
      setTriggering(false);
    }
  }

  return (
    <Section
      title="Run now"
      description="Trigger an immediate agent run outside the scheduled slots, or stop the one in progress."
    >
      <Stack direction="row" spacing={2} sx={{ alignItems: "center" }}>
        {agentEnabled ? (
          <Button
            variant="outlined"
            onClick={handleRunNow}
            disabled={buttonDisabled}
            aria-label="Run agent now"
          >
            {(triggering || running) && <ButtonSpinner />}
            {running ? "Running…" : triggering ? "Starting…" : "Run now"}
          </Button>
        ) : (
          <Button variant="outlined" disabled aria-label="Run agent now">
            Run now
          </Button>
        )}
        {running && (
          <Button
            variant="outlined"
            color="warning"
            onClick={handleCancel}
            disabled={stopping}
            aria-label="Cancel agent run"
          >
            {stopping && <ButtonSpinner />}
            {stopping ? "Stopping…" : "Cancel run"}
          </Button>
        )}
        {agentStatus && !running && agentStatus.lastFinishedAt && (
          <Typography variant="body2" color="text.secondary">
            Last run {agentStatus.lastCancelled ? "cancelled" : "finished"} at{" "}
            {new Date(agentStatus.lastFinishedAt).toLocaleString(undefined, {
              dateStyle: "short",
              timeStyle: "short",
            })}
            {!agentStatus.lastCancelled &&
              agentStatus.lastExitCode !== null &&
              agentStatus.lastExitCode !== 0 && (
                <> &mdash; exit&nbsp;{agentStatus.lastExitCode}</>
              )}
          </Typography>
        )}
      </Stack>
      {!agentEnabled && (
        <Typography variant="body2" color="text.secondary">
          Enable the agent above to trigger a run.
        </Typography>
      )}
      {unreachable && (
        <Alert severity="warning" sx={{ mt: 1 }}>
          {unreachable}
        </Alert>
      )}
    </Section>
  );
}
