import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { deleteScreening } from "../api/client";
import { isCooldownActive } from "../settings/cooldown";
import { cooldownBlockLabel, roleUnchanged } from "./ScreeningsPage";

/** A stub for a 204 No Content response — request<T>() must resolve
 * `undefined` for these without ever calling .json(). */
function noContentResponse(status = 204): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new Error("204 response body should never be read");
    },
  } as unknown as Response;
}

let originalFetch: typeof fetch;
let fetchMock: Mock<typeof fetch>;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchMock = vi.fn<typeof fetch>();
  globalThis.fetch = fetchMock;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Pins the cooldown predicate's contract: only a parseable, still-future
 * expiry counts as active. A malformed or missing record must read as NOT
 * in cooldown — an agent bug that writes a bad timestamp must never
 * silently and permanently block a company. */
describe("isCooldownActive", () => {
  const now = new Date("2024-06-15T00:00:00Z");

  it("is active when the expiry is in the future", () => {
    expect(isCooldownActive("2024-06-20T00:00:00Z", now)).toBe(true);
  });

  it("is not active when the expiry is in the past", () => {
    expect(isCooldownActive("2024-06-01T00:00:00Z", now)).toBe(false);
  });

  it("is not active for an empty string (no cooldown recorded)", () => {
    expect(isCooldownActive("", now)).toBe(false);
  });

  it("is not active for a garbage/unparseable string — a bad record must never silently block a company forever", () => {
    expect(isCooldownActive("not-a-real-date", now)).toBe(false);
  });

  it("is not active when the expiry is exactly now", () => {
    expect(isCooldownActive("2024-06-15T00:00:00Z", now)).toBe(false);
  });
});

describe("screening list", () => {
  it("deleteScreening DELETEs /api/screenings/<percent-encoded id> and resolves on a 204 with no body", async () => {
    fetchMock.mockResolvedValueOnce(noContentResponse());

    const result = await deleteScreening("abc 123/x");

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe(`/api/screenings/${encodeURIComponent("abc 123/x")}`);
    expect(init?.method).toBe("DELETE");
    expect(result).toBeUndefined();
  });
});

describe("roleUnchanged", () => {
  it("is true when the draft matches the stored role exactly", () => {
    expect(roleUnchanged("Engineer", "Engineer")).toBe(true);
  });

  it("is false when the draft differs from the stored role", () => {
    expect(roleUnchanged("Senior Engineer", "Engineer")).toBe(false);
  });

  it("is false for a whitespace-only difference (server normalizes, not this check)", () => {
    expect(roleUnchanged("Engineer ", "Engineer")).toBe(false);
  });
});

describe("cooldownBlockLabel", () => {
  it("names the role window when the block is same_role", () => {
    expect(cooldownBlockLabel("same_role")).toBe(
      "blocked: already applied to this role",
    );
  });

  it("names the company window when the block is same_company", () => {
    expect(cooldownBlockLabel("same_company")).toBe(
      "blocked: recently applied to this company",
    );
  });

  it("falls back to the blocklist wording when there is no window (blocked: true, no expiry)", () => {
    expect(cooldownBlockLabel(null)).toBe("blocked: on the blocklist");
  });
});
