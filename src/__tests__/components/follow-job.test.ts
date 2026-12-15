// @vitest-environment jsdom
import { PANEL_ANSWER_HEADER, PANEL_ANSWER_VALUE } from "@/lib/api/panel-answer";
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
import { noteRenewalFor } from "@/lib/auth/session-renewal";
import type { RefreshOutcome } from "@/lib/auth/token-refresh-loop";

const everyMs = jobPolling.everyMs;
let asked = 0;
/**
 * How the panel answers a renewal of the session: refused (401) unless a
 * test says otherwise; "held" waits until the test lets it go (letRenewalGo)
 * with the status it gives.
 */
let renewal: number | "none" | "held" = 401;
/** The renewals asked for, with what they were asked with. */
let renewals: (RequestInit | undefined)[] = [];
let letRenewalGo: (status: number) => void = () => {};

/** A 401 the page's fetch wrapper asked a renewal for, with what it said, before it handed the 401 back. */
type Noted = { noted: RefreshOutcome };

/**
 * The panel answers each ask for a job with the next of `answers` (the last
 * one again): a status with the panel's JSON error, none for "none", a
 * proxy's page for "proxy403" and "proxy404", a 401 the wrapper renewed for
 * (Noted), or the job.
 */
function answering(
  ...answers: Array<number | "none" | "proxy403" | "proxy404" | "proxyJson403" | "proxyJson404" | Noted | Record<string, unknown>>
) {
  asked = 0;
  renewals = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/auth/refresh") {
        renewals.push(init);
        if (renewal === "none") throw new TypeError("Failed to fetch");
        const status =
          renewal === "held" ? await new Promise<number>((resolve) => (letRenewalGo = resolve)) : renewal;
        return Response.json({ error: "Invalid refresh token" }, { status });
      }
      const answer = answers[Math.min(asked++, answers.length - 1)];
      if (answer === "none") throw new TypeError("Failed to fetch");
      if (answer === "proxy403" || answer === "proxy404") {
        const status = answer === "proxy403" ? 403 : 404;
        return new Response(`<html><body><h1>${status}</h1>Blocked by the firewall</body></html>`, {
          status,
          headers: { "content-type": "text/html" },
        });
      }
      // A proxy that answers JSON with an error text too: it adds no header of the panel's.
      if (answer === "proxyJson403" || answer === "proxyJson404") {
        return Response.json({ error: "Forbidden by policy" }, { status: answer === "proxyJson403" ? 403 : 404 });
      }
      // The panel's own answers carry its header (the middleware sets it).
      if (typeof answer === "number") {
        return Response.json({ error: "No" }, { status: answer, headers: { [PANEL_ANSWER_HEADER]: PANEL_ANSWER_VALUE } });
      }
      if ("noted" in answer) {
        const res = Response.json({ error: "Unauthorized" }, { status: 401 });
        noteRenewalFor(res, answer.noted as RefreshOutcome);
        return res;
      }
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
  it("waits out a 403 or 404 that is JSON with an error text but not the panel's (a proxy's), as it does a proxy's page (#134)", async () => {
    for (const proxy of ["proxyJson403", "proxyJson404"] as const) {
      answering(proxy, { status: "done", progress: 100 });
      expect(await followJob("j1"), proxy).toMatchObject({ status: "done" });
      expect(asked).toBe(2);
    }
    answering("proxyJson403");
    const err = await followJob("j1").catch((e) => e);
    expect(err).toMatchObject({ reason: "lost" });
  });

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

  it("ends at once when stopped while the renewal is on its way, and lets the renewal go on", async () => {
    renewal = "held";
    answering(401);
    const stop = new AbortController();

    const following = followJob("j1", undefined, stop.signal).catch((e) => e);
    await vi.waitFor(() => expect(renewals).toHaveLength(1));
    stop.abort();

    const err = await following;
    expect(err).toMatchObject({ name: "AbortError" });
    // The renewal has not answered yet; it was not cut off.
    expect(renewals[0]?.signal).toBeUndefined();
    letRenewalGo(200);
    // Its answer is had before the next test asks for one.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("asks no second renewal for a 401 the page's fetch wrapper asked one for already", async () => {
    // It got no verdict: waited out.
    answering({ noted: "unavailable" }, { status: "done" });
    expect(await followJob("j1")).toMatchObject({ status: "done" });
    expect(renewals).toHaveLength(0);

    // It was refused: signed out.
    answering({ noted: "rejected" });
    expect(await followJob("j1").catch((e) => e)).toMatchObject({ reason: "signedOut", status: 401 });
    expect(renewals).toHaveLength(0);
  });

  it("shares a renewal on its way among the followings that ask for one", async () => {
    renewal = "held";
    answering(401);

    const both = [followJob("j1").catch((e) => e), followJob("j2").catch((e) => e)];
    await vi.waitFor(() => expect(asked).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    letRenewalGo(401);

    for (const err of await Promise.all(both)) expect(err).toMatchObject({ reason: "signedOut" });
    expect(renewals).toHaveLength(1);
  });

  it("waits out a 403 that is a proxy's page, and does not say the job may not be seen", async () => {
    answering("proxy403", { status: "done", progress: 100 });

    expect(await followJob("j1")).toMatchObject({ status: "done" });
    expect(asked).toBe(2);

    answering("proxy403");
    const err = await followJob("j1").catch((e) => e);
    expect(err).toMatchObject({ reason: "lost", status: 403 });
    expect(asked).toBe(jobPolling.failuresAllowed + 1);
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
