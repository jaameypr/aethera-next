import type { TFunction } from "@/lib/i18n/index";
import { networkErrorText, type FailedBody } from "./error-text";

/** What the panel answers when a CloudNet node is added: shown once. */
export interface AddedNode {
  nodeId: string;
  nodeName: string;
  expiresAt: string;
  command: string;
}

/** Same rule as the panel's: lower-case letters, digits, dashes; 1–40; no dash at either end. */
export const NODE_NAME = /^(?:[a-z0-9][a-z0-9-]{0,38}[a-z0-9]|[a-z0-9])$/;

/** CloudNet's own ports and WireGuard's: the panel does not put a proxy there. */
const RESERVED_PORTS = new Set([1410, 2812, 51820]);

/** A proxy port the panel takes: a whole number from 1024 to 65535 that is not reserved. */
export function isProxyPortText(value: string): boolean {
  if (!/^\d{1,5}$/.test(value.trim())) return false;
  const port = Number(value.trim());
  return port >= 1024 && port <= 65535 && !RESERVED_PORTS.has(port);
}

/** Where the proxy and CloudNet's services listen on the panel's own machine, as its install sets them up. */
export const LOCAL_PROXY_PORT = 44950;
export const LOCAL_SERVICE_PORTS = { from: 44955, to: 45954 } as const;

/** A proxy port the panel takes for its own machine: also none of the services'. */
export function isLocalProxyPortText(value: string): boolean {
  if (!isProxyPortText(value)) return false;
  const port = Number(value.trim());
  return port < LOCAL_SERVICE_PORTS.from || port > LOCAL_SERVICE_PORTS.to;
}

export type AddResult = { ok: true; added: AddedNode } | { ok: false; text: string };

/**
 * Adds a CloudNet node to the network (or asks again for a pending node of
 * that name: a new command). The failure comes back as the text to show.
 * `local`: the command for the panel's own machine (#64).
 */
export async function addNetworkNode(
  networkKey: string,
  name: string,
  proxyPort: number,
  t: TFunction,
  options: { local?: boolean } = {},
): Promise<AddResult> {
  const generic = t("networks.nodes.errors.add");
  try {
    const res = await fetch(`/api/networks/${networkKey}/nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, proxyPort, ...(options.local ? { local: true } : {}) }),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<AddedNode> & FailedBody;
    if (!res.ok) return { ok: false, text: networkErrorText(body, t, generic) };
    return { ok: true, added: body as AddedNode };
  } catch {
    return { ok: false, text: generic };
  }
}
