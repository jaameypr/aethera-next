/**
 * Keeps the access token fresh in the browser. Framework-free so it can be
 * tested without a DOM; the TokenRefresher component wires it to cookies,
 * fetch and navigation.
 */

/**
 * - ok: new tokens are in the cookie jar.
 * - rejected: the server refused the refresh token. The session is over.
 * - unavailable: no verdict (offline, proxy error, server restarting). The
 *   session may well be intact, so this must never sign the user out.
 */
export type RefreshOutcome = "ok" | "rejected" | "unavailable";

export function refreshOutcome(status: number): RefreshOutcome {
  if (status >= 200 && status < 300) return "ok";
  if (status === 400 || status === 401 || status === 403) return "rejected";
  return "unavailable";
}

export interface TokenRefreshDeps {
  /** Expiry of the current access token, or null when there is none. */
  readExpiry: () => Date | null;
  refresh: () => Promise<RefreshOutcome>;
  onRefreshed?: () => void;
  onSessionEnded: () => void;
}

export interface TokenRefreshLoop {
  /** Re-read the expiry and (re)schedule; call when the tab wakes up. */
  check: () => void;
  stop: () => void;
}

/** Refresh this long before the access token expires. */
const REFRESH_LEAD_MS = 60_000;
/**
 * Earliest next refresh after a successful one. A clock that runs ahead of
 * the server's sees every new token as already due; without this floor it
 * would refresh in a tight loop.
 */
const MIN_GAP_MS = 30_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;

export function startTokenRefresh(deps: TokenRefreshDeps): TokenRefreshLoop {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let inFlight = false;
  let failures = 0;

  function msUntilDue(): number {
    const expiry = deps.readExpiry();
    return expiry ? expiry.getTime() - Date.now() - REFRESH_LEAD_MS : 0;
  }

  function arm(delay: number) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, Math.max(delay, 0));
  }

  function check(minDelay = 0) {
    if (stopped) return;
    arm(Math.max(msUntilDue(), minDelay));
  }

  async function run() {
    timer = null;
    if (stopped || inFlight) return;

    // Another tab may have refreshed while this timer was pending.
    if (msUntilDue() > 0) {
      check();
      return;
    }

    inFlight = true;
    const outcome = await deps.refresh();
    inFlight = false;
    if (stopped) return;

    if (outcome === "ok") {
      failures = 0;
      deps.onRefreshed?.();
      check(MIN_GAP_MS);
      return;
    }

    if (outcome === "rejected") {
      // A refusal only ends the session if nobody else renewed it meanwhile.
      if (msUntilDue() > 0) check();
      else deps.onSessionEnded();
      return;
    }

    failures += 1;
    arm(Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS));
  }

  return {
    check: () => check(),
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
