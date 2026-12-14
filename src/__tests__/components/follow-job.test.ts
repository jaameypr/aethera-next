// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildT, getTranslations } from "@/lib/i18n";

// A page follows a job (a restore, or the hand-over of an add-on, a file or a
// world) by asking for it until it has ended. Asks that get no answer, or a
// 5xx, are waited out, as while the panel restarts. A 401, 403 or 404 of the
// panel's ends the following at once: asking again will not change it. A 401
// is the panel's once it refuses to renew the session too; a 404 is when its
// body is the panel's JSON error. What it says when it ends names no kind of
// job, and a page says it in its user's words.

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { FollowError, followEndTexts, followInToast, followJob, jobPolling } from "@/components/backups/follow-job";

const everyMs = jobPolling.everyMs;
let asked = 0;
/** How the panel answers a renewal of the session: refused (401) unless a test says otherwise. */
let renewal: number | "none" = 401;
/** The renewals asked for, with what they were asked with. */
let renewals: (RequestInit | undefined)[] = [];

/**
 * The panel answers each ask for a job with the next of `answers` (the last
 * one again): a status with the panel's JSON error, none for "none", a
 * proxy's page for "proxy404", or the job.
 */
function answering(...answers: Array<number | "none" | "proxy404" | Record<string, unknown>>) {
  asked = 0;
  renewals = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/auth/refresh") {
        renewals.push(init);
        if (renewal === "none") throw new TypeError("Failed to fetch");
        return Response.json({ error: "Invalid refresh token" }, { status: renewal });
      }
      const answer = answers[Math.min(asked++, answers.length - 1)];
      if (answer === "none") throw new TypeError("Failed to fetch");
      if (answer === "proxy404") {
        return new Response("<html><body><h1>404 Not Found</h1>nginx</body></html>", {
          status: 404,
          headers: { "content-type": "text/html" },
        });
      }
      if (typeof answer === "number") return Response.json({ error: "No" }, { status: answer });
      return Response.json(answer);
    }),
  );
}

beforeEach(() => {
  jobPolling.everyMs = 0;
  renewal = 401;
  for (const fn of Object.values(toast)) fn.mockReset();
});
afterEach(() => {
  jobPolling.everyMs = everyMs;
  vi.unstubAllGlobals();
});

describe("following a job", () => {
  it("ends at once on a 401, 403 or 404, says why, and names no restore", async () => {
    for (const [status, reason] of [
      [401, "signedOut"],
      [403, "forbidden"],
      [404, "notFound"],
    ] as const) {
      answering(status);

      const err = await followJob("j1").catch((e) => e);

      expect(err).toBeInstanceOf(FollowError);
      expect(err).toMatchObject({ reason, status });
      expect(asked, String(status)).toBe(1);
      expect(err.message).not.toMatch(/restore/i);
    }
  });

  it("ends as signed out on a 401 only once the panel refuses to renew the session, asked once", async () => {
    for (const refused of [400, 401, 403]) {
      renewal = refused;
      answering(401);

      const err = await followJob("j1").catch((e) => e);

      expect(err).toMatchObject({ reason: "signedOut", status: 401 });
      expect(asked).toBe(1);
      expect(renewals, String(refused)).toHaveLength(1);
      expect(renewals[0]).toMatchObject({ method: "POST" });
    }
  });

  it("waits out a 401 while the session may still be renewed: the renewal got no answer, a 5xx, or went through", async () => {
    for (const answer of ["none", 502, 200] as const) {
      renewal = answer;
      answering(401, { status: "done", progress: 100 });

      expect(await followJob("j1"), String(answer)).toMatchObject({ status: "done" });
      expect(asked).toBe(2);
      expect(renewals).toHaveLength(1);
    }
  });

  it("gives up on a 401 that stays while the session may still be renewed, as on failed asks", async () => {
    renewal = 503;
    answering(401);

    const err = await followJob("j1").catch((e) => e);

    expect(err).toMatchObject({ reason: "lost", status: 401 });
    expect(asked).toBe(jobPolling.failuresAllowed + 1);
  });

  it("does not cut a renewal off when the following is stopped: it is asked without its signal", async () => {
    renewal = 503;
    answering(401, { status: "done" });
    const stop = new AbortController();

    await followJob("j1", undefined, stop.signal);

    expect(renewals[0]?.signal).toBeUndefined();
  });

  it("waits out a 404 that is a proxy's page, not the panel's error", async () => {
    answering("proxy404", { status: "done", progress: 100 });

    expect(await followJob("j1")).toMatchObject({ status: "done" });
    expect(asked).toBe(2);

    answering("proxy404");
    const err = await followJob("j1").catch((e) => e);
    expect(err).toMatchObject({ reason: "lost", status: 404 });
    expect(asked).toBe(jobPolling.failuresAllowed + 1);
  });

  it("waits out an ask without an answer, a 5xx, a 408 and a 429", async () => {
    answering("none", 502, 408, 429, { status: "done", progress: 100 });

    expect(await followJob("j1")).toMatchObject({ status: "done" });
    expect(asked).toBe(5);
  });

  it("gives up after its failed asks in a row with a text that names no restore, and the last status", async () => {
    answering(503);

    const err = await followJob("j1").catch((e) => e);

    expect(err).toBeInstanceOf(FollowError);
    expect(err).toMatchObject({ reason: "lost", status: 503 });
    expect(asked).toBe(jobPolling.failuresAllowed + 1);
    expect(err.message).not.toMatch(/restore/i);
  });

  it("is said in the user's words in its toast when it ends before the job did", async () => {
    const t = buildT(getTranslations("de"));
    answering(404);

    const restored = await followInToast("j1", {
      restoring: (percent) => `${percent}`,
      restored: "Fertig",
      failed: "Fehlgeschlagen",
      unknown: "Unbekannt",
      followEnded: followEndTexts(t),
    });

    expect(restored).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(`Fehlgeschlagen: ${t("jobFollow.notFound")}`, expect.anything());
    expect(t("jobFollow.notFound")).not.toBe("jobFollow.notFound");
  });
});
