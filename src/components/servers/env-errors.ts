import type { TFunction } from "@/lib/i18n";

/**
 * The codes with which a server's env is refused, each with a text of its own
 * (`servers.env.errors.*`): by the panel (reserved-env), or by its host's
 * hardening (AUTOPAUSE_HARDENED, lib/servers/hardening).
 */
const CODES = new Set(["ENV_KEY_INVALID", "ENV_KEY_RESERVED", "AUTOPAUSE_HARDENED"]);

/**
 * The user's words for a refusal of a server's env, naming the keys the panel
 * refused (the answer's `keys`), or null for any other code: the page then
 * shows the panel's own text. For an env editor.
 */
export function envCodeText(t: TFunction, body: { code?: unknown; keys?: unknown }): string | null {
  const code = typeof body.code === "string" ? body.code : undefined;
  if (!code || !CODES.has(code)) return null;
  const keys = Array.isArray(body.keys) ? body.keys.map(String).join(", ") : "";
  return t(`servers.env.errors.${code}`, { keys });
}
