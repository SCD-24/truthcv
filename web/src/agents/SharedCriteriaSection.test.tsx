// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { updateAgentConfig } from "../api/client";
import type { AgentConfig } from "../api/types";
import { SharedCriteriaSection } from "./SharedCriteriaSection";

vi.mock("../api/client", () => ({ updateAgentConfig: vi.fn() }));

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    mode: "full",
    enabled: true,
    blockedCompanies: [],
    runAt: ["09:00"],
    runDays: ["mon"],
    runTimezone: "UTC",
    profiles: [],
    locationRules: [{ areas: ["Germany"], workModes: ["remote"] }],
    acceptedRoleTypes: ["Backend", "Platform"],
    rejectedRoleTypes: ["Intern"],
    jobBoards: [],
    targetCompanies: [],
    cooldownDays: null,
    cooldownDaysSameRole: null,
    cooldownDaysSameCompany: null,
    maxApplicationsPerRun: null,
    maxPostingAgeDays: null,
    dorkRecency: "d",
    companyBoards: [],
    ...overrides,
  };
}

function setup(config = makeConfig()) {
  const onChange = vi.fn();
  render(<SharedCriteriaSection config={config} onChange={onChange} />);
  return { onChange };
}

const accepted = () => screen.getByRole("textbox", { name: "Accepted role types" }) as HTMLInputElement;
const rejected = () => screen.getByRole("textbox", { name: "Rejected role types" }) as HTMLInputElement;
const save = () => screen.getByRole("button", { name: "Save search criteria" }) as HTMLButtonElement;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SharedCriteriaSection", () => {
  it("renders the title, helper text, rules and both role-type lists from the config", () => {
    setup();
    expect(screen.getByRole("heading", { name: "Search criteria for all profiles" })).toBeTruthy();
    expect(screen.getByText(/apply to every profile/i)).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Areas, rule 1" }) as HTMLInputElement).value).toBe("Germany");
    expect(accepted().value).toBe("Backend, Platform");
    expect(rejected().value).toBe("Intern");
  });

  it("saves the three keys in exactly one PUT, splitting and trimming the lists", async () => {
    const fresh = makeConfig({ acceptedRoleTypes: ["Data", "ML"], rejectedRoleTypes: [] });
    vi.mocked(updateAgentConfig).mockResolvedValue(fresh);
    const { onChange } = setup();
    fireEvent.change(accepted(), { target: { value: " Data ,, ML , " } });
    fireEvent.change(rejected(), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    fireEvent.click(save());
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(fresh));
    expect(updateAgentConfig).toHaveBeenCalledTimes(1);
    expect(updateAgentConfig).toHaveBeenCalledWith({
      locationRules: [
        { areas: ["Germany"], workModes: ["remote"] },
        { areas: [], workModes: ["remote"] },
      ],
      acceptedRoleTypes: ["Data", "ML"],
      rejectedRoleTypes: [],
    });
    expect(await screen.findByText("Search criteria saved.")).toBeTruthy();
  });

  it("disables Save until something changes, and again when a change is reverted", () => {
    setup();
    expect(save().disabled).toBe(true);
    fireEvent.change(rejected(), { target: { value: "Intern, Junior" } });
    expect(save().disabled).toBe(false);
    fireEvent.change(rejected(), { target: { value: "Intern" } });
    expect(save().disabled).toBe(true);
  });

  it("disables Save while a rule has no work mode", () => {
    setup();
    fireEvent.click(screen.getByRole("checkbox", { name: "Remote" }));
    expect(screen.getByText("Tick at least one work mode.")).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it("shows an inline error on a failed save and keeps the edits", async () => {
    vi.mocked(updateAgentConfig).mockRejectedValue(new Error("422 bad rule"));
    const { onChange } = setup();
    fireEvent.change(accepted(), { target: { value: "Data" } });
    fireEvent.click(save());
    expect(await screen.findByText("422 bad rule")).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(accepted().value).toBe("Data");
    expect(save().disabled).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("is operable by keyboard: every control is focusable and named", () => {
    setup();
    fireEvent.change(rejected(), { target: { value: "Intern, Junior" } });
    const controls = [...screen.getAllByRole("textbox"), ...screen.getAllByRole("checkbox"), ...screen.getAllByRole("button")];
    for (const c of controls) expect(c.tabIndex).toBeGreaterThanOrEqual(0);
    accepted().focus();
    expect(document.activeElement).toBe(accepted());
    expect(screen.getByRole("checkbox", { name: "Remote" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove rule 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add rule" })).toBeTruthy();
  });
});
