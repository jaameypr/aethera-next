/**
 * Whether a request that may change something was sent by another site's page.
 *
 * The session cookie is SameSite=Lax, and a browser's "site" is wider than
 * the panel: a page on a sibling subdomain, or on another port of the same
 * machine, sends the cookie along. A content type proves nothing either: a
 * page may send JSON as text/plain, and some routes take no body.
 *
 * Free of Next and Node: the middleware asks it, and the pages take the code
 * from here.
 */

/** The code of the refusal (403). */
export const CROSS_ORIGIN = "CROSS_ORIGIN";
export const CROSS_ORIGIN_TEXT =
  "This request came from another site's page and was refused. If it came from the panel's own page, " +
  "the reverse proxy in front of the panel must pass on the address you opened (Host or X-Forwarded-Host).";

/** Methods that only read. As a server knows them: in capitals. */
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** A host with its port, and nothing else an address may hold. */
const HOST = /^[^\s/\\?#@,]+$/;
const ORIGIN = /^(https?:)\/\/(.+)$/i;

/** A host as the URL standard writes it: lower case, without the scheme's own port. Null if it is none. */
function hostOf(scheme: string, host: string): string | null {
  if (!HOST.test(host)) return null;
  try {
    return new URL(`${scheme}//${host}`).host;
  } catch {
    return null;
  }
}

/**
 * The host the browser asked for, by the rule Next has for server actions:
 * the first X-Forwarded-Host, else Host. A page cannot set either.
 */
function ownHost(headers: Pick<Headers, "get">): string {
  return headers.get("x-forwarded-host")?.split(",")[0].trim() || headers.get("host")?.trim() || "";
}

export function isForeignWrite(method: string, headers: Pick<Headers, "get">): boolean {
  if (READS.has(method)) return false;

  // What the browser itself says of the page. "none": no page, but the user.
  const site = headers.get("sec-fetch-site");
  if (site !== null) return site !== "same-origin" && site !== "none";

  // Browsers send it only to https and localhost, old ones never. Origin
  // comes with every write of a browser; without it, it is none: a runner, a
  // module's callback, a script.
  const origin = headers.get("origin");
  if (origin === null) return false;

  // "null" (a sandboxed frame, a page that hides its address) matches no
  // host: any page can make its browser send it.
  const [, scheme, named] = ORIGIN.exec(origin) ?? [];
  if (!scheme) return true;
  const from = hostOf(scheme, named);
  return from === null || from !== hostOf(scheme, ownHost(headers));
}
