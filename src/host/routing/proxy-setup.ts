import { parseDocument } from "yaml";
import { readTextInside, replaceFileInside } from "../local/contained-file";
import type { ProxyKind } from "../types";

/**
 * The PROXY switch of each loader, in the files its server reads: Paper's
 * config/paper-global.yml, the Fabric mod's JSON and the NeoForge mod's TOML.
 * Every file is reached inside the server's folder without following a link:
 * a link or a non-file where a file or its folder should be is refused.
 */

const FILE: Record<ProxyKind, readonly string[]> = {
  paper: ["config", "paper-global.yml"],
  fabric: ["config", "proxy_protocol_support.json"],
  neoforge: ["config", "haproxycompat-common.toml"],
};

const LOCAL = ["127.0.0.1", "::1"];
const NEOFORGE_SWITCH = /^(\s*require_proxy_protocol\s*=\s*)(?:true|false)(\s*(?:#.*)?)$/m;

async function put(serverDir: string, kind: ProxyKind, text: string): Promise<void> {
  // Folders on the way are made as needed; nothing is written through a link.
  await replaceFileInside(serverDir, FILE[kind], text);
}

function paperWith(existing: string | null, on: boolean): string {
  if (existing === null) return `proxies:\n  proxy-protocol: ${on}\n`;
  const doc = parseDocument(existing);
  if (doc.errors.length > 0) {
    throw new Error(`config/paper-global.yml is not valid YAML: ${doc.errors[0].message}`);
  }
  doc.setIn(["proxies", "proxy-protocol"], on);
  return doc.toString();
}

function parseFabric(existing: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {
    throw new Error("config/proxy_protocol_support.json is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("config/proxy_protocol_support.json is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** Turns the PROXY switch on for a server whose traffic comes from `router`. */
export async function writeProxySetup(
  serverDir: string,
  kind: ProxyKind,
  router: string,
): Promise<void> {
  const existing = await readTextInside(serverDir, FILE[kind]);
  switch (kind) {
    case "paper":
      return put(serverDir, kind, paperWith(existing, true));
    case "fabric":
      return put(
        serverDir,
        kind,
        JSON.stringify(
          { enableProxyProtocol: true, proxyServerIPs: [router], directAccessIPs: LOCAL },
          null,
          2,
        ) + "\n",
      );
    case "neoforge":
      return put(
        serverDir,
        kind,
        `trusted_proxies = ["${router}/32", "127.0.0.1/32", "::1/128"]\nrequire_proxy_protocol = true\n`,
      );
  }
}

/** Turns the PROXY switch off again; the rest of the file stays. A missing file stays missing. */
export async function turnProxyOff(serverDir: string, kind: ProxyKind): Promise<void> {
  const existing = await readTextInside(serverDir, FILE[kind]);
  if (existing === null) return;
  switch (kind) {
    case "paper":
      return put(serverDir, kind, paperWith(existing, false));
    case "fabric":
      return put(
        serverDir,
        kind,
        JSON.stringify({ ...parseFabric(existing), enableProxyProtocol: false }, null, 2) + "\n",
      );
    case "neoforge":
      return put(
        serverDir,
        kind,
        existing.replace(NEOFORGE_SWITCH, (_all, head: string, tail: string) => `${head}false${tail}`),
      );
  }
}
