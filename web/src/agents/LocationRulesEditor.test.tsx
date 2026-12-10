// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { LocationRulesEditor } from "./LocationRulesEditor";
import type { LocationRule } from "../api/types";

const RULES: LocationRule[] = [
  { areas: ["Germany"], workModes: ["remote"] },
  { areas: ["Karlsruhe", "Stuttgart"], workModes: ["remote", "hybrid", "on_site"] },
];

function rule(n: number) {
  return within(screen.getByRole("group", { name: `Rule ${n}` }));
}

function setup(rules: LocationRule[]) {
  const onChange = vi.fn();
  const onValidityChange = vi.fn();
  render(<LocationRulesEditor rules={rules} onChange={onChange} onValidityChange={onValidityChange} />);
  return { onChange, onValidityChange };
}

afterEach(cleanup);

describe("LocationRulesEditor", () => {
  it("renders a row per rule with areas and ticked modes", () => {
    setup(RULES);
    expect(screen.getAllByRole("group", { name: /^Rule \d/ })).toHaveLength(2);
    expect((screen.getByRole("textbox", { name: "Areas, rule 2" }) as HTMLInputElement).value).toBe("Karlsruhe, Stuttgart");
    expect((rule(1).getByRole("checkbox", { name: "Remote" }) as HTMLInputElement).checked).toBe(true);
    expect((rule(1).getByRole("checkbox", { name: "Office" }) as HTMLInputElement).checked).toBe(false);
    expect((rule(2).getByRole("checkbox", { name: "Office" }) as HTMLInputElement).checked).toBe(true);
  });

  it("adds a remote-anywhere rule and removes a rule by name", () => {
    const { onChange } = setup(RULES);
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(onChange).toHaveBeenLastCalledWith([...RULES, { areas: [], workModes: ["remote"] }]);
    fireEvent.click(screen.getByRole("button", { name: "Remove rule 1" }));
    expect(onChange).toHaveBeenLastCalledWith([RULES[1]]);
  });

  it("emits on_site when Office is ticked", () => {
    const { onChange } = setup([{ areas: [], workModes: ["remote"] }]);
    fireEvent.click(rule(1).getByRole("checkbox", { name: "Office" }));
    expect(onChange).toHaveBeenLastCalledWith([{ areas: [], workModes: ["remote", "on_site"] }]);
  });

  it("splits comma areas, trims and drops blanks", () => {
    const { onChange } = setup([{ areas: [], workModes: ["remote"] }]);
    fireEvent.change(screen.getByRole("textbox", { name: "Areas, rule 1" }), { target: { value: " Berlin ,, Munich , " } });
    expect(onChange).toHaveBeenLastCalledWith([{ areas: ["Berlin", "Munich"], workModes: ["remote"] }]);
  });

  it("shows an error and reports invalid when a row has no mode", () => {
    const { onValidityChange } = setup([{ areas: ["Berlin"], workModes: [] }]);
    expect(screen.getByText("Tick at least one work mode.")).toBeTruthy();
    expect(onValidityChange).toHaveBeenLastCalledWith(false);
  });

  it("reports valid for good rules and for zero rules", () => {
    expect(setup(RULES).onValidityChange).toHaveBeenLastCalledWith(true);
    cleanup();
    const empty = setup([]);
    expect(empty.onValidityChange).toHaveBeenLastCalledWith(true);
    expect(screen.queryByText("Tick at least one work mode.")).toBeNull();
  });

  it("makes every control focusable with an accessible name", () => {
    setup(RULES);
    const controls = [...screen.getAllByRole("textbox"), ...screen.getAllByRole("checkbox"), ...screen.getAllByRole("button")];
    expect(controls).toHaveLength(2 + 6 + 3);
    for (const c of controls) {
      expect((c as HTMLInputElement).disabled).toBe(false);
      expect(c.tabIndex).toBeGreaterThanOrEqual(0);
    }
  });
});
