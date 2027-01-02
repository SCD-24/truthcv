import { ROUTES } from "../routes";

export interface TourStep {
  id: string;
  anchor: string; // matches a data-tour attribute value
  title: string;
  body: string;
  navigateTo?: string; // a ROUTES value, if this step lives on another page
}

/**
 * The guided tour, following TruthCV's full workflow in sidebar order:
 *   1. Profile & manual tailoring (Truth file, Writing Style, Manual)
 *   2. Automation & discovery (Agents, Model routing, Job boards, Screenings, Company Research)
 *   3. Review, tracking & insight (Approvals, Applications, Email responses, Analytics, Settings)
 *
 * Every page-bound step carries `navigateTo` so stepping both forward and backward
 * lands on the matching route without bouncing.
 */
export const TOUR_STEPS: TourStep[] = [
  {
    id: "truth-file",
    anchor: "nav-truth-file",
    title: "Start with your Truth file",
    body: "Every fact in TruthCV traces back to a source here. Edit your roles, skills, and verified details anytime; nothing reaches a CV or cover letter unless it comes from this ledger.",
    navigateTo: ROUTES.truthFile,
  },
  {
    id: "writing-style",
    anchor: "nav-writing-style",
    title: "Shape your Writing Style",
    body: "Pick or customize cover letter presets, voice, length, and reusable prompt fragments so every draft sounds like you instead of a generic template.",
    navigateTo: ROUTES.writingStyle,
  },
  {
    id: "manual",
    anchor: "nav-manual",
    title: "Tailor on demand in Manual",
    body: "Paste a single job posting here to generate a tailored CV, cover letter, or both by hand, and optionally file an application record to keep the documents attached.",
    navigateTo: ROUTES.manual,
  },
  {
    id: "agents",
    anchor: "nav-agents",
    title: "Configure Agents and profiles",
    body: "Define target job profiles, schedules, and apply caps, then inspect run history and per-source funnels as your agent searches automatically.",
    navigateTo: ROUTES.agents,
  },
  {
    id: "model-routing",
    anchor: "nav-model-routing",
    title: "Manage Model routing",
    body: "Connect LLM providers and choose which model powers default tasks, screening, and extraction stages.",
    navigateTo: ROUTES.modelRouting,
  },
  {
    id: "job-boards",
    anchor: "nav-job-boards",
    title: "Connect Job boards and sign-ins",
    body: "Manage job feeds and direct company boards. When the agent hits a login wall, a badge appears here so you can sign in through the built-in browser.",
    navigateTo: ROUTES.jobBoards,
  },
  {
    id: "screenings",
    anchor: "nav-screenings",
    title: "Inspect Screenings",
    body: "Review every posting evaluated against your profile rules, including why jobs passed, were deferred for review, or were rejected.",
    navigateTo: ROUTES.screenings,
  },
  {
    id: "company-research",
    anchor: "nav-company-research",
    title: "Check Company Research",
    body: "Review cited employer facts, ratings, and any open contradictions the agent gathered before you decide to apply.",
    navigateTo: ROUTES.companyResearch,
  },
  {
    id: "approvals",
    anchor: "nav-approvals",
    title: "Sign off in Approvals",
    body: "Queued matches land here. Edit cover letters, approve applications for automatic submission, or launch Assisted Apply with live browser handoff for CAPTCHAs and logins.",
    navigateTo: ROUTES.approvals,
  },
  {
    id: "applications",
    anchor: "nav-applications",
    title: "Track everything in Applications",
    body: "Your outbound ledger of every application with its status, notes, attached documents, filled-form audit trail, and full ZIP export.",
    navigateTo: ROUTES.applications,
  },
  {
    id: "email-responses",
    anchor: "nav-email-responses",
    title: "Triage Email responses",
    body: "Sync Gmail to auto-apply confirmed employer replies, inspect snippet previews and match evidence, and clear job-alert noise in one click.",
    navigateTo: ROUTES.emailResponses,
  },
  {
    id: "analytics",
    anchor: "nav-analytics",
    title: "Read your search in Analytics",
    body: "Track weekly pace, outcome funnels, actionable follow-up queues, channel and profile conversion, and your upstream screening pipeline.",
    navigateTo: ROUTES.analytics,
  },
  {
    id: "settings",
    anchor: "nav-settings",
    title: "Tune Settings or replay anytime",
    body: "Adjust job-search policy, Jev cross-checks, and Gmail tracking in Settings, or click Replay tour whenever you want a refresher.",
    navigateTo: ROUTES.analytics,
  },
];
