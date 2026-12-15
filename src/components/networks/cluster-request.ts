import type { TFunction } from "@/lib/i18n/index";
import { networkErrorText, type FailedBody } from "./error-text";

export type ClusterAnswer = { ok: true; body: Record<string, unknown> } | { ok: false; text: string };

/** Sends a change of a network's cluster (#63), and has the text for an answer that is none. */
export async function clusterRequest(
  path: string,
  body: Record<string, unknown>,
  t: TFunction,
  method: "POST" | "PUT" = "POST",
): Promise<ClusterAnswer> {
  const generic = t("networkCluster.errors.generic");
  try {
    const res = await fetch(`/api/networks/${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer = (await res.json().catch(() => ({}))) as FailedBody & Record<string, unknown>;
    return res.ok ? { ok: true, body: answer } : { ok: false, text: networkErrorText(answer, t, generic) };
  } catch {
    return { ok: false, text: generic };
  }
}

/** An address with its port, as it is written: an IPv6 one in brackets. */
export function withPort(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}
