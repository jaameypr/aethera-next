"use client";

import { useEffect } from "react";
import { startTokenRefresh, type RefreshOutcome } from "@/lib/auth/token-refresh-loop";
import { noteRenewalFor, renewSession } from "@/lib/auth/session-renewal";
import { clearConsoleHistory } from "@/lib/utils/console-history";

/** Read the client-visible access_token_exp cookie (not httpOnly). */
function readAccessTokenExp(): Date | null {
  if (typeof document === "undefined") return null;
  const row = document.cookie
    .split("; ")
    .find((r) => r.startsWith("access_token_exp="));
  if (!row) return null;
  const d = new Date(decodeURIComponent(row.split("=")[1]));
  return isNaN(d.getTime()) ? null : d;
}

// Module-level singletons — shared across re-renders.
let _originalFetch: typeof globalThis.fetch | null = null;

/** The renewal on its way is shared with everything else on the page that asks for one. */
function callRefreshEndpoint(): Promise<RefreshOutcome> {
  return renewSession(_originalFetch ?? globalThis.fetch);
}

function goToLogin() {
  // The next to sign in here may be somebody else.
  clearConsoleHistory();
  window.location.href = "/login";
}

/**
 * Mounts inside the authenticated app layout.
 * - Proactively refreshes the access token ~60 s before it expires.
 * - Coordinates across tabs via BroadcastChannel so only one tab refreshes.
 * - Re-checks expiry on tab visibility change (handles sleep/resume).
 * - Patches window.fetch as a reactive fallback: retries once on 401.
 *
 * Only an explicit refusal from the server ends the session. A refresh that
 * could not be completed (offline after resume, the panel restarting during
 * an update) is retried instead.
 */
export function TokenRefresher() {
  useEffect(() => {
    const channel =
      typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("aethera-auth")
        : null;

    const loop = startTokenRefresh({
      readExpiry: readAccessTokenExp,
      refresh: callRefreshEndpoint,
      onRefreshed: () => channel?.postMessage({ type: "refreshed" }),
      onSessionEnded: goToLogin,
    });
    loop.check();

    // When another tab successfully refreshes, reschedule our own timer.
    if (channel) {
      channel.onmessage = (e: MessageEvent) => {
        if (e.data?.type === "refreshed") loop.check();
      };
    }

    // Re-check on tab focus/visibility (handles long sleep periods).
    function onVisible() {
      if (document.visibilityState === "visible") loop.check();
    }
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", loop.check);

    return () => {
      loop.stop();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", loop.check);
      channel?.close();
    };
  }, []);

  // Patch window.fetch once — reactive fallback for any 401 that slips through.
  useEffect(() => {
    if (_originalFetch !== null) return; // already patched
    _originalFetch = window.fetch.bind(window);

    window.fetch = async (input, init) => {
      const res = await _originalFetch!(input, init);
      if (res.status !== 401) return res;

      // Never intercept auth endpoints to avoid loops.
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/api/auth/")) return res;

      const outcome = await callRefreshEndpoint();
      // A 401 handed back carries what the renewal said: a following of a job
      // asks no second time.
      if (outcome === "rejected") {
        noteRenewalFor(res, outcome);
        goToLogin();
        return res;
      }
      // No verdict on the session: hand the 401 back and let the caller cope.
      if (outcome === "unavailable") {
        noteRenewalFor(res, outcome);
        return res;
      }
      // Retry the original request once with fresh cookies.
      return _originalFetch!(input, init);
    };
  }, []);

  return null;
}
