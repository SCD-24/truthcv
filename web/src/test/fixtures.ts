import type { AgentConfig, AgentStatus, JobProfile, ProfileAnswers, Routing } from "../api/types";

export function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    mode: "full",
    enabled: true,
    blockedCompanies: [],
    runAt: ["09:00"],
    runDays: ["mon"],
    runTimezone: "UTC",
    profiles: [],
    jobBoards: [],
    targetCompanies: [],
    cooldownDays: null,
    cooldownDaysSameRole: null,
    cooldownDaysSameCompany: null,
    maxApplicationsPerRun: null,
    maxPostingAgeDays: null,
    dorkRecency: "d",
    companyBoards: [],
    locationRules: [],
    acceptedRoleTypes: [],
    rejectedRoleTypes: [],
    ...overrides,
  };
}

export function makeProfileAnswers(overrides: Partial<ProfileAnswers> = {}): ProfileAnswers {
  return {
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
    ...overrides,
  };
}

export function makeRouting(overrides: Partial<Routing> = {}): Routing {
  return { tasks: {}, agent: null, default: null, ...overrides };
}

export function makeAgentStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    running: false,
    cancelling: false,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastExitCode: null,
    lastCancelled: false,
    ...overrides,
  };
}

export function makeJobProfile(overrides: Partial<JobProfile> = {}): JobProfile {
  return {
    name: "",
    enabled: true,
    keywords: [],
    titleKeywords: [],
    employmentCountry: null,
    eorAllowed: null,
    requireEntityVerification: true,
    salaryFloor: null,
    salaryAskMin: null,
    salaryAskMax: null,
    currency: "EUR",
    workingLanguage: null,
    glassdoorMin: null,
    glassdoorMinReviews: null,
    ...overrides,
  };
}
