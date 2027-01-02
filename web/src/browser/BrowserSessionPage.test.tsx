// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";

import { BrowserSessionPage } from "./BrowserSessionPage";

// `vi.mock` factories are hoisted above the rest of the module, so the mock
// class and the holder that captures its latest instance must be created
// through `vi.hoisted` rather than as ordinary top-level declarations.
const { rfbHolder, getRfbMock } = vi.hoisted(() => {
  const rfbHolder: { current: InstanceType<typeof MockRfbClass> | null } = { current: null };
  class MockRfbClass {
    private listeners: Record<string, Array<(e?: unknown) => void>> = {};
    constructor() {
      rfbHolder.current = this;
    }
    addEventListener(type: string, cb: (e?: unknown) => void) {
      (this.listeners[type] ||= []).push(cb);
    }
    // Fires registered listeners synchronously, like the real RFB does when
    // its socket closes — needed so the Reload test below can actually
    // exercise the disconnect handler's reload-vs-real-close guard, not just
    // call a no-op.
    disconnect() {
      this.listeners["disconnect"]?.forEach((cb) => cb());
    }
    dispatch(type: string, detail?: unknown) {
      this.listeners[type]?.forEach((cb) => cb(detail !== undefined ? { detail } : undefined));
    }
  }
  const getRfbMock = vi.fn((): unknown => MockRfbClass);
  return { rfbHolder, getRfbMock };
});

vi.mock("./rfb", () => ({
  default: getRfbMock,
}));

// Mirrors what the real RFB does: a failed handshake fires `securityfailure`
// immediately followed by `disconnect` on the same socket. The disconnect
// handler must not be allowed to overwrite the securityfailure state.
function triggerSecurityFailureThenDisconnect(reason: string) {
  rfbHolder.current?.dispatch("securityfailure", { reason });
  rfbHolder.current?.dispatch("disconnect");
}

function renderPage(url = "https://example.com/login") {
  return render(
    <MemoryRouter initialEntries={[`/browser-session?url=${encodeURIComponent(url)}`]}>
      <BrowserSessionPage />
    </MemoryRouter>
  );
}

describe("BrowserSessionPage", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    rfbHolder.current = null;
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ open: true, url: "https://example.com/login", startedAt: "x", evictDeadline: null }),
    })));
  });

  it("shows a starting state before the session is open", () => {
    renderPage();
    expect(screen.getByText(/starting/i)).toBeTruthy();
  });

  it("shows the site host once the session is live", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("example.com")).toBeTruthy();
    });
  });

  it("explains that the agent is busy when the session is refused with 409", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ detail: "Session refused" }),
    })));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/agent is applying right now/i)).toBeTruthy();
    });
  });

  it("counts down when a run has asked for the browser back", async () => {
    const deadline = new Date(Date.now() + 165000).toISOString();
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ open: true, url: "https://example.com/login", startedAt: "x", evictDeadline: deadline }),
    })));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/the agent needs the browser in 2:4/i)).toBeTruthy();
    });
  });

  it("Reload re-establishes the viewport instead of ending the session", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ open: true, url: "https://example.com/login", startedAt: "x", evictDeadline: null }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("example.com")).toBeTruthy();
    });

    const reload = screen.getByRole("button", { name: /reload/i });
    fireEvent.click(reload);

    // Give any state update from the disconnect handler a chance to land,
    // then confirm it's still the live view, not "closed" — Reload tore
    // down and rebuilt only the viewer socket.
    await waitFor(() => {
      expect(screen.getByText("example.com")).toBeTruthy();
    });
    expect(screen.queryByText(/if it worked, the next run will get through/i)).toBeNull();
    // And it never told the session server to close the session.
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")).toBe(
      false,
    );
  });

  it("keeps showing the securityfailure reason after the disconnect that follows it", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("example.com")).toBeTruthy();
      expect(rfbHolder.current).not.toBeNull();
    });

    triggerSecurityFailureThenDisconnect("bad handshake");

    await waitFor(() => {
      expect(screen.getByText(/bad handshake/i)).toBeTruthy();
    });
    expect(screen.queryByText(/if it worked, the next run will get through/i)).toBeNull();
  });

  it("does not report a viewport that never connected as a finished session", async () => {
    // What the relay in truthcv/adapters/http/browser_stream.py does when it refuses (1008
    // before accept), and what a browser container that is down looks like:
    // RFB is still in `connecting`, so it reports the close as unclean. That
    // used to land on the "Closed. If it worked, the next run will get
    // through" screen — telling the operator their sign-in had been shown
    // and finished when nothing was ever displayed. Both ways out of the
    // "a session is already open" refusal end here, which is where it was
    // seen: they attach a viewport, and the viewport is what failed.
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("example.com")).toBeTruthy();
      expect(rfbHolder.current).not.toBeNull();
    });

    rfbHolder.current?.dispatch("disconnect", { clean: false });

    await waitFor(() => {
      expect(screen.getByText(/could not connect to the browser/i)).toBeTruthy();
    });
    expect(screen.queryByText(/if it worked, the next run will get through/i)).toBeNull();
    // And the operator is not stranded on a screen whose only way out is the
    // Sign in button that brought them here.
    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
  });

  it("says the connection dropped when an established viewport fails", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("example.com")).toBeTruthy();
      expect(rfbHolder.current).not.toBeNull();
    });

    rfbHolder.current?.dispatch("connect", {});
    rfbHolder.current?.dispatch("disconnect", { clean: false });

    await waitFor(() => {
      expect(screen.getByText(/connection to the browser dropped/i)).toBeTruthy();
    });
  });

  it("still reports a clean disconnect as the session having closed", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("example.com")).toBeTruthy();
      expect(rfbHolder.current).not.toBeNull();
    });

    rfbHolder.current?.dispatch("connect", {});
    rfbHolder.current?.dispatch("disconnect", { clean: true });

    await waitFor(() => {
      expect(screen.getByText(/if it worked, the next run will get through/i)).toBeTruthy();
    });
  });

  it("does not claim the sign-in succeeded when closed", async () => {
    renderPage();
    const done = await screen.findByRole("button", { name: /done/i });
    done.click();
    await waitFor(() => {
      expect(screen.getByText(/if it worked, the next run will get through/i)).toBeTruthy();
    });
    expect(screen.queryByText(/signed in/i)).toBeNull();
  });

  it("reports when the browser service is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ detail: "Browser service unreachable" }),
    })));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/browser is unavailable/i)).toBeTruthy();
    });
  });

  it("offers to return to the already-open session on a session_open refusal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ detail: { reason: "session_open", url: "https://other.example.com/login" } }),
    })));
    renderPage();
    const goTo = await screen.findByRole("button", { name: /go to the open session/i });
    expect(goTo).toBeTruthy();
    expect(screen.getByText(/other\.example\.com/)).toBeTruthy();
  });

  it("attaches to the session when the refusal names the URL this page wants", async () => {
    // The operator left this page without pressing Done and came back. The
    // POST is refused with the SAME url — which is not a refusal to show
    // them anything, it is the session they asked for. Before this, the page
    // showed a refusal whose only button navigated to the page it was
    // already on, stranding them until a run evicted the session.
    const url = "https://example.com/login";
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return {
          ok: false,
          status: 409,
          json: async () => ({ detail: { reason: "session_open", url } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ open: true, url, startedAt: "x", evictDeadline: null }),
      };
    }));
    renderPage(url);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /done/i })).toBeTruthy();
    });
    expect(screen.queryByText(/already open/i)).toBeNull();
  });

  it("closes the session that is in the way and starts this one", async () => {
    const url = "https://example.com/login";
    let sessionOpen = true;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        sessionOpen = false;
        return { ok: true, status: 200, json: async () => ({ closed: true }) };
      }
      if (init?.method === "POST") {
        if (sessionOpen) {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              detail: { reason: "session_open", url: "https://other.example.com/login" },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ open: true, url, startedAt: "x", evictDeadline: null }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ open: sessionOpen, url, startedAt: "x", evictDeadline: null }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPage(url);

    const closeIt = await screen.findByRole("button", { name: /close it and start here/i });
    fireEvent.click(closeIt);

    // Ends up live on THIS url, having actually closed the other session.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /done/i })).toBeTruthy();
    });
    expect(
      fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "DELETE"),
    ).toBe(true);
  });

  it("gives a 503 agent_unreachable its own words", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ detail: { reason: "agent_unreachable" } }),
    })));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/agent could not be reached/i)).toBeTruthy();
    });
  });

  it("keeps the viewer live after a single failed eviction poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let pollCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === undefined) {
          // GET /api/browser/session — the 5s eviction poll.
          pollCount += 1;
          if (pollCount === 2) throw new TypeError("network blip");
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ open: true, url: "https://example.com/login", startedAt: "x", evictDeadline: null }),
        };
      }),
    );
    renderPage();
    await vi.waitFor(() => expect(screen.getByText("example.com")).toBeTruthy());

    // Advance past one poll tick (the rejected one) and confirm still live.
    await vi.advanceTimersByTimeAsync(5000);
    expect(screen.getByText("example.com")).toBeTruthy();
    expect(screen.queryByText(/browser is unavailable/i)).toBeNull();
    vi.useRealTimers();
  });

  it("shows unavailable after three consecutive failed eviction polls", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let firstFetchDone = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === undefined && firstFetchDone) {
          throw new TypeError("network down");
        }
        firstFetchDone = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({ open: true, url: "https://example.com/login", startedAt: "x", evictDeadline: null }),
        };
      }),
    );
    renderPage();
    await vi.waitFor(() => expect(screen.getByText("example.com")).toBeTruthy());

    // Three consecutive 5s poll ticks, all failing.
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);

    await vi.waitFor(() =>
      expect(screen.getByText(/lost contact with the browser session/i)).toBeTruthy(),
    );
    vi.useRealTimers();
  });

  it("stays unavailable, not closed, when the viewer disconnects after poll failures", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let firstFetchDone = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === undefined && firstFetchDone) {
          throw new TypeError("network down");
        }
        firstFetchDone = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({ open: true, url: "https://example.com/login", startedAt: "x", evictDeadline: null }),
        };
      }),
    );
    renderPage();
    await vi.waitFor(() => expect(screen.getByText("example.com")).toBeTruthy());
    const rfb = rfbHolder.current;

    await vi.advanceTimersByTimeAsync(15000);
    await vi.waitFor(() =>
      expect(screen.getByText(/lost contact with the browser session/i)).toBeTruthy(),
    );

    // The viewer being torn down (or the socket closing) disconnects after the failure.
    rfb?.dispatch("disconnect");
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByText(/lost contact with the browser session/i)).toBeTruthy();
    expect(screen.queryByText(/^closed\./i)).toBeNull();
    vi.useRealTimers();
  });

  it("distinguishes a launch failure from the agent being busy", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ detail: { reason: "launch_failed" } }),
    })));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/browser could not be started/i)).toBeTruthy();
    });
    expect(screen.queryByText(/agent is applying right now/i)).toBeNull();
  });

  describe("when the viewer cannot be created", () => {
    const failureCopy = /viewport could not connect to the browser/i;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    it("shows the error screen with Try again when the RFB constructor throws", async () => {
      getRfbMock.mockImplementationOnce(
        () =>
          class {
            constructor() {
              throw new Error("constructor boom");
            }
          },
      );
      renderPage();

      expect(await screen.findByText(failureCopy)).toBeTruthy();
      expect(screen.getByRole("alert")).toBeTruthy();
      expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /back to job boards/i })).toBeTruthy();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it("reaches the live view when Try again finds a working constructor", async () => {
      getRfbMock.mockImplementationOnce(
        () =>
          class {
            constructor() {
              throw new Error("constructor boom");
            }
          },
      );
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: /try again/i }));

      expect(await screen.findByRole("button", { name: /done/i })).toBeTruthy();
      expect(screen.queryByText(failureCopy)).toBeNull();
      expect(rfbHolder.current).not.toBeNull();
    });

    it("shows the same error screen when resolving the constructor throws", async () => {
      getRfbMock.mockImplementationOnce(() => {
        throw new Error("resolver boom");
      });
      renderPage();

      expect(await screen.findByText(failureCopy)).toBeTruthy();
      expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("assisted apply mode", () => {
    function renderAssisted(screeningId = "scr-1") {
      return render(
        <MemoryRouter initialEntries={[`/browser-session?assisted=${encodeURIComponent(screeningId)}`]}>
          <BrowserSessionPage />
        </MemoryRouter>,
      );
    }

    it("starts an assisted apply run, pauses for operator handoff, and resumes on Continue", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const startedSession = {
        open: true,
        url: "https://jobs.example.com/role",
        startedAt: "2027-01-02T12:00:00Z",
        evictDeadline: null,
        mode: "assisted",
        screeningId: "scr-1",
        phase: "filling",
        reason: null,
        prompt: null,
      };
      const pausedSession = {
        ...startedSession,
        phase: "waiting_for_operator",
        reason: "captcha_required",
        prompt: "Complete the hCaptcha and click Submit.",
      };
      const resumingSession = {
        ...startedSession,
        phase: "resuming",
        reason: null,
        prompt: null,
      };

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith("/api/screenings/scr-1/assisted-apply") && init?.method === "POST") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              started: true,
              screeningId: "scr-1",
              url: startedSession.url,
              session: startedSession,
            }),
          };
        }
        if (path.endsWith("/api/browser/session/assisted/resume") && init?.method === "POST") {
          return {
            ok: true,
            status: 200,
            json: async () => resumingSession,
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => pausedSession,
        };
      });
      vi.stubGlobal("fetch", fetchMock);

      renderAssisted("scr-1");

      await vi.waitFor(() => {
        expect(screen.getByText("Assisted Apply: jobs.example.com")).toBeTruthy();
        expect(screen.getByText(/agent is filling out the form/i)).toBeTruthy();
      });

      // Next 2s poll picks up the waiting_for_operator handoff prompt.
      await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(() => {
        expect(screen.getByText("Complete the hCaptcha and click Submit.")).toBeTruthy();
      });

      const continueBtn = screen.getByRole("button", { name: /continue \/ confirm submitted/i });
      fireEvent.click(continueBtn);

      await vi.waitFor(() => {
        expect(screen.getByText(/agent is checking the page and recording your application/i)).toBeTruthy();
      });
      const resumeCall = fetchMock.mock.calls.find(([u]) =>
        String(u).endsWith("/api/browser/session/assisted/resume"),
      );
      expect(resumeCall).toBeTruthy();
      expect(JSON.parse(String((resumeCall?.[1] as RequestInit)?.body))).toEqual({
        action: "continue",
      });
      vi.useRealTimers();
    });

    it("re-attaches to an already open assisted session for the same screening", async () => {
      const existingSession = {
        open: true,
        url: "https://jobs.example.com/role",
        startedAt: "2027-01-02T12:00:00Z",
        evictDeadline: null,
        mode: "assisted",
        screeningId: "scr-1",
        phase: "waiting_for_operator",
        reason: "login_required",
        prompt: "Sign in to JOIN.",
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = String(input);
          if (path.endsWith("/api/screenings/scr-1/assisted-apply") && init?.method === "POST") {
            return {
              ok: false,
              status: 409,
              json: async () => ({
                detail: { reason: "session_open", url: existingSession.url },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => existingSession,
          };
        }),
      );

      renderAssisted("scr-1");

      await waitFor(() => {
        expect(screen.getByText("Assisted Apply: jobs.example.com")).toBeTruthy();
        expect(screen.getByText("Sign in to JOIN.")).toBeTruthy();
      });
    });

    it("cancels assisted apply and shows post-close navigation on Cancel & Close", async () => {
      const startedSession = {
        open: true,
        url: "https://jobs.example.com/role",
        startedAt: "2027-01-02T12:00:00Z",
        evictDeadline: null,
        mode: "assisted",
        screeningId: "scr-1",
        phase: "filling",
        reason: null,
        prompt: null,
      };
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith("/api/screenings/scr-1/assisted-apply") && init?.method === "POST") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              started: true,
              screeningId: "scr-1",
              url: startedSession.url,
              session: startedSession,
            }),
          };
        }
        if (path.endsWith("/api/browser/session/assisted/resume") && init?.method === "POST") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ open: false, url: null, startedAt: null, evictDeadline: null }),
          };
        }
        return { ok: true, status: 200, json: async () => startedSession };
      });
      vi.stubGlobal("fetch", fetchMock);

      renderAssisted("scr-1");
      const cancelBtn = await screen.findByRole("button", { name: /cancel & close/i });
      fireEvent.click(cancelBtn);

      await waitFor(() => {
        expect(screen.getByText(/assisted apply session ended/i)).toBeTruthy();
        expect(screen.getByRole("button", { name: /view applications/i })).toBeTruthy();
        expect(screen.getByRole("button", { name: /back to approvals/i })).toBeTruthy();
      });
      const resumeCall = fetchMock.mock.calls.find(([u]) =>
        String(u).endsWith("/api/browser/session/assisted/resume"),
      );
      expect(JSON.parse(String((resumeCall?.[1] as RequestInit)?.body))).toEqual({
        action: "cancel",
      });
    });
  });
});
