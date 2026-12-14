import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Typography from "@mui/material/Typography";
import "./styles/shell.css";
import "./styles/settings.css";
import { useWizard } from "./wizard/store";
import { SideNav } from "./nav/SideNav";
import { SettingsModal } from "./settings/SettingsModal";
import { ModelRoutingSession } from "./modelRouting/ModelRoutingSession";
import { Tour } from "./tour/Tour";
import {
  getOnboarding,
  getSigninQueue,
  listPendingApprovals,
  updateOnboarding,
} from "./api/client";
import { ROUTES } from "./routes";

// Route-level code splitting keeps the initial shell chunk well under 500 kB
// and isolates heavy dependencies (e.g. @novnc/novnc) to their own route.
const ModelRoutingPage = lazy(() =>
  import("./modelRouting/ModelRoutingPage").then((m) => ({ default: m.ModelRoutingPage })),
);
const ApplicationsPage = lazy(() =>
  import("./applications/ApplicationsPage").then((m) => ({ default: m.ApplicationsPage })),
);
const FilledFormPage = lazy(() =>
  import("./applications/FilledFormPage").then((m) => ({ default: m.FilledFormPage })),
);
const AnalyticsPage = lazy(() =>
  import("./analytics/AnalyticsPage").then((m) => ({ default: m.AnalyticsPage })),
);
const AgentsPage = lazy(() =>
  import("./agents/AgentsPage").then((m) => ({ default: m.AgentsPage })),
);
const JobBoardsPage = lazy(() =>
  import("./jobboards/JobBoardsPage").then((m) => ({ default: m.JobBoardsPage })),
);
const ScreeningsPage = lazy(() =>
  import("./screenings/ScreeningsPage").then((m) => ({ default: m.ScreeningsPage })),
);
const CompanyResearchPage = lazy(() =>
  import("./companyresearch/CompanyResearchPage").then((m) => ({
    default: m.CompanyResearchPage,
  })),
);
const ApprovalsPage = lazy(() =>
  import("./approvals/ApprovalsPage").then((m) => ({ default: m.ApprovalsPage })),
);
const UploadCvPage = lazy(() =>
  import("./cv/UploadCvPage").then((m) => ({ default: m.UploadCvPage })),
);
const TruthFilePage = lazy(() =>
  import("./truth/TruthFilePage").then((m) => ({ default: m.TruthFilePage })),
);
const ManualPage = lazy(() =>
  import("./manual/ManualPage").then((m) => ({ default: m.ManualPage })),
);
const WritingStylePage = lazy(() =>
  import("./writingStyle/WritingStylePage").then((m) => ({ default: m.WritingStylePage })),
);
const DocumentEditPage = lazy(() =>
  import("./documents/DocumentEditPage").then((m) => ({ default: m.DocumentEditPage })),
);
const EmailResponsesPage = lazy(() =>
  import("./emailResponses/EmailResponsesPage").then((m) => ({ default: m.EmailResponsesPage })),
);
const OnboardingPage = lazy(() =>
  import("./onboarding/OnboardingPage").then((m) => ({ default: m.OnboardingPage })),
);
const BrowserSessionPage = lazy(() =>
  import("./browser/BrowserSessionPage").then((m) => ({ default: m.BrowserSessionPage })),
);

/** Fallback shown while a lazy-loaded route chunk downloads. */
function RouteLoading() {
  return (
    <Box sx={{ display: "flex", justifyContent: "center", py: 6 }}>
      <CircularProgress size={24} sx={{ color: "var(--attest)" }} />
    </Box>
  );
}

/**
 * A request to open a saved document for re-editing — fired when the user
 * clicks a document in the ledger. `source` is the saved CV HTML / cover-letter
 * text; `appId` is the application the re-save must update.
 */
export type EditRequest = {
  appId: string;
  kind: "cv" | "cover-letter";
  source: string;
};

/** Splash shown while the startup onboarding check is in flight. */
function BootSplash() {
  return (
    <Box
      className="shell shell--booting"
      role="status"
      aria-live="polite"
      sx={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 2 }}
    >
      <CircularProgress size={20} sx={{ color: "var(--attest)" }} />
      <Typography variant="body1" sx={{ color: "text.secondary" }}>
        Looking for your saved profile…
      </Typography>
    </Box>
  );
}

/** Blocking screen shown when the startup onboarding check fails. */
function BootError({ onRetry }: { onRetry: () => void }) {
  return (
    <Box
      className="shell shell--booting"
      role="alert"
      sx={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 2,
      }}
    >
      <Typography variant="body1" sx={{ color: "text.secondary" }}>
        Can't reach the backend, so we can't tell whether setup is finished.
      </Typography>
      <Button variant="outlined" onClick={onRetry}>
        Retry
      </Button>
    </Box>
  );
}

const BADGE_MIN_INTERVAL_MS = 15_000;

/** Hook: pending-approvals badge count, refreshed on navigation once the app is
 * ready (throttled across rapid navigations unless leaving /approvals). */
function usePendingApprovalsBadge(pathname: string, enabled: boolean): number {
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const seqRef = useRef(0);
  const prevPathRef = useRef<string | null>(null);
  const lastFetchedAtRef = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    const prevPath = prevPathRef.current;
    prevPathRef.current = pathname;
    const now = Date.now();
    const leavingSource = prevPath === ROUTES.approvals || pathname === ROUTES.approvals;
    if (lastFetchedAtRef.current > 0 && !leavingSource && now - lastFetchedAtRef.current < BADGE_MIN_INTERVAL_MS) {
      return;
    }
    let alive = true;
    const seq = ++seqRef.current;
    listPendingApprovals()
      .then((rows) => {
        if (!alive || seq !== seqRef.current) return;
        lastFetchedAtRef.current = Date.now();
        setPendingApprovals(rows.length);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [pathname, enabled]);

  return pendingApprovals;
}

/** Hook: sign-in-queue badge count, refreshed on navigation once the app is
 * ready (throttled across rapid navigations unless leaving sign-in pages). */
function useSigninQueueBadge(pathname: string, enabled: boolean): number {
  const [signinSites, setSigninSites] = useState(0);
  const seqRef = useRef(0);
  const prevPathRef = useRef<string | null>(null);
  const lastFetchedAtRef = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    const prevPath = prevPathRef.current;
    prevPathRef.current = pathname;
    const now = Date.now();
    const relevantRoute =
      prevPath === ROUTES.jobBoards ||
      prevPath === ROUTES.browserSession ||
      pathname === ROUTES.jobBoards;
    if (lastFetchedAtRef.current > 0 && !relevantRoute && now - lastFetchedAtRef.current < BADGE_MIN_INTERVAL_MS) {
      return;
    }
    let alive = true;
    const seq = ++seqRef.current;
    getSigninQueue()
      .then((queue) => {
        if (!alive || seq !== seqRef.current) return;
        lastFetchedAtRef.current = Date.now();
        setSigninSites(queue.sites.length);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [pathname, enabled]);

  return signinSites;
}

/** 404 view for any route this app doesn't recognize — offers a way back in
 * rather than silently redirecting somewhere the URL didn't ask for. */
function NotFoundPage() {
  const navigate = useNavigate();
  return (
    <Box
      sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2, py: 6 }}
    >
      <Typography variant="h5">Page not found</Typography>
      <Typography variant="body1" sx={{ color: "text.secondary" }}>
        That page doesn't exist.
      </Typography>
      <Button variant="contained" onClick={() => navigate(ROUTES.analytics)}>
        Go to Analytics
      </Button>
    </Box>
  );
}

/** The app's top-level page routes. */
function TopLevelRoutes({
  onOnboardingComplete,
  onOpenSettings,
}: {
  onOnboardingComplete: () => void;
  onOpenSettings: () => void;
}) {
  const navigate = useNavigate();
  const onEditDocument = (req: EditRequest) =>
    navigate(ROUTES.documentEdit, { state: { editRequest: req } });

  return (
    <Suspense fallback={<RouteLoading />}>
      <Routes>
        <Route path="/" element={<Navigate to={ROUTES.analytics} replace />} />
        <Route
          path={ROUTES.onboarding}
          element={<OnboardingPage onComplete={onOnboardingComplete} />}
        />
        <Route path={ROUTES.analytics} element={<AnalyticsPage />} />
        <Route
          path={ROUTES.applications}
          element={<ApplicationsPage onEditDocument={onEditDocument} />}
        />
        <Route
          path={ROUTES.filledForm}
          element={<FilledFormPage />}
        />
        <Route path={ROUTES.agents} element={<AgentsPage />} />
        <Route path={ROUTES.modelRouting} element={<ModelRoutingPage />} />
        <Route path={ROUTES.jobBoards} element={<JobBoardsPage />} />
        <Route path={ROUTES.screenings} element={<ScreeningsPage />} />
        <Route
          path={ROUTES.companyResearch}
          element={<CompanyResearchPage />}
        />
        <Route path={ROUTES.approvals} element={<ApprovalsPage />} />
        <Route
          path={ROUTES.uploadCv}
          element={<UploadCvPage onDone={() => navigate(ROUTES.analytics)} />}
        />
        <Route path={ROUTES.truthFile} element={<TruthFilePage />} />
        <Route path={ROUTES.documentEdit} element={<DocumentEditPage />} />
        <Route path={ROUTES.manual} element={<ManualPage />} />
        <Route path={ROUTES.writingStyle} element={<WritingStylePage />} />
        <Route
          path={ROUTES.emailResponses}
          element={<EmailResponsesPage onOpenSettings={onOpenSettings} />}
        />
        <Route
          path={ROUTES.browserSession}
          element={<BrowserSessionPage />}
        />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Suspense>
  );
}

/**
 * App shell. Every page is a real URL, so a browser refresh lands back on the
 * same page. A flat side nav replaces the old numbered wizard rail.
 */
export function App() {
  const { bootstrap, onboarding, setOnboarding, retryBootstrap } = useWizard();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const onboardingIncomplete = onboarding !== null && !onboarding.complete;
  const badgesEnabled = bootstrap === "ready" && !onboardingIncomplete;
  const pendingApprovals = usePendingApprovalsBadge(location.pathname, badgesEnabled);
  const signinSites = useSigninQueueBadge(location.pathname, badgesEnabled);

  if (bootstrap === "pending") return <BootSplash />;
  if (bootstrap === "error") return <BootError onRetry={retryBootstrap} />;

  // Gate every route but Onboarding itself until onboarding is complete.
  const showOnboardingGate =
    onboardingIncomplete && location.pathname !== ROUTES.onboarding;

  // Once onboarding is complete, show the guided tour exactly once.
  const showTour = onboarding !== null && onboarding.complete && !onboarding.tourSeenAt;

  // Both handlers navigate onward even if the server call fails — a
  // transient failure here must never strand the user on /onboarding or in
  // a tour that never ends.
  const finishOnboarding = async () => {
    try {
      setOnboarding(await getOnboarding());
    } catch (err) {
      console.error("Failed to refresh onboarding state", err);
      setOnboarding({
        providerDone: true,
        hasProfile: true,
        cvReviewedAt: new Date().toISOString(),
        tourSeenAt: null,
        complete: true,
      });
    }
    navigate(ROUTES.analytics);
  };

  const finishTour = async () => {
    try {
      setOnboarding(await updateOnboarding({ tourSeenAt: new Date().toISOString() }));
    } catch (err) {
      console.error("Failed to record tour completion", err);
      setOnboarding(
        onboarding && { ...onboarding, tourSeenAt: new Date().toISOString() },
      );
    }
    navigate(ROUTES.analytics);
  };

  return (
    <div className="shell">
      <SideNav
        pathname={location.pathname}
        onNavigate={navigate}
        onOpenSettings={() => setSettingsOpen(true)}
        pendingApprovals={pendingApprovals}
        signinSites={signinSites}
      />
      <main className="stage">
        <div className="stage__inner stage__inner--wide">
          <ModelRoutingSession>
            {showOnboardingGate ? (
              <Navigate to={ROUTES.onboarding} replace />
            ) : (
              <TopLevelRoutes
                onOnboardingComplete={finishOnboarding}
                onOpenSettings={() => setSettingsOpen(true)}
              />
            )}
          </ModelRoutingSession>
        </div>
      </main>

      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} onNavigate={navigate} />}
      {showTour && <Tour onDone={finishTour} />}
    </div>
  );
}
