import { refreshOutcome, type RefreshOutcome } from "@/lib/auth/token-refresh-loop";

/**
 * The renewal of the session in the browser (POST /api/auth/refresh), shared
 * by everything on the page that asks for one: the TokenRefresher (its timer
 * and its fetch wrapper) and a page that follows a job. Framework-free.
 */

/** The renewal on its way, if one is. */
let renewing: Promise<RefreshOutcome> | null = null;
/** The 401s the fetch wrapper asked a renewal for before it handed them back, with what that said. */
const renewedFor = new WeakMap<Response, RefreshOutcome>();

/**
 * Asks the panel to renew the session, with `fetcher` (the fetch as it was
 * before the TokenRefresher wrapped it, where it did). An ask while one is
 * on its way shares it. Never rejects: no answer is "unavailable".
 */
export function renewSession(fetcher: typeof fetch = globalThis.fetch): Promise<RefreshOutcome> {
  if (renewing) return renewing;
  renewing = fetcher("/api/auth/refresh", { method: "POST" })
    .then((r) => refreshOutcome(r.status))
    .catch((): RefreshOutcome => "unavailable")
    .finally(() => {
      renewing = null;
    });
  return renewing;
}

/** Notes what the renewal asked for the 401 `res` said, before `res` is handed back to its caller. */
export function noteRenewalFor(res: Response, outcome: RefreshOutcome): void {
  renewedFor.set(res, outcome);
}

/**
 * What a renewal for the 401 `res` says: the one the fetch wrapper asked
 * already, where it did (noteRenewalFor); else one asked now (renewSession).
 */
export function renewalFor(res: Response): Promise<RefreshOutcome> {
  const known = renewedFor.get(res);
  return known ? Promise.resolve(known) : renewSession();
}
