import { parseDocument } from "yaml";
import { HostError } from "../errors";
import { openInside, readTextAtMost, replaceFileInside } from "../local/contained-file";
import type { ProxyKind } from "../types";

/**
 * The PROXY switch of each loader, in the files its server reads: Paper's
 * config/paper-global.yml, the Fabric mod's JSON and the NeoForge mod's TOML.
 * Every file is reached inside the server's folder without following a link:
 * a link or a non-file where a file or its folder should be is refused.
 *
 * The files are the tenant's: a file larger than PROXY_FILE_MAX_BYTES is not
 * read at all (reading and parsing it would hold up the host process).
 */

const FILE: Record<ProxyKind, readonly string[]> = {
  paper: ["config", "paper-global.yml"],
  fabric: ["config", "proxy_protocol_support.json"],
  neoforge: ["config", "haproxycompat-common.toml"],
};

/**
 * The most of a server's PROXY file the host reads: real ones hold a few KiB,
 * well under 32 KiB. Parsing YAML made to be slow takes about 0.4 s at this size.
 */
export const PROXY_FILE_MAX_BYTES = 128 * 1024;

const LOCAL = ["127.0.0.1", "::1"];
/** One line of the NeoForge mod's TOML that holds the switch (no newline in it: checked line by line). */
const NEOFORGE_SWITCH = /^([ \t]*require_proxy_protocol[ \t]*=[ \t]*)(?:true|false)([ \t]*(?:#.*)?)$/;
const FIX_IT = "Fix or delete the file, then start the server again.";

const nameOf = (kind: ProxyKind) => FILE[kind].join("/");

/** The text of the kind's file, or null if there is none; refused when it is larger than PROXY_FILE_MAX_BYTES. */
async function readProxyFile(serverDir: string, kind: ProxyKind): Promise<string | null> {
  const opened = await openInside(serverDir, FILE[kind], "read");
  if (!opened) return null;
  try {
    const text = await readTextAtMost(opened.handle, opened.size, PROXY_FILE_MAX_BYTES);
    if (text === null) {
      throw new HostError(
        "TOO_LARGE",
        `${nameOf(kind)} is larger than 128 KiB: the host does not read it. Make it smaller or delete it, then start the server again.`,
      );
    }
    return text;
  } finally {
    await opened.handle.close();
  }
}

async function put(serverDir: string, kind: ProxyKind, text: string): Promise<void> {
  // Folders on the way are made as needed; nothing is written through a link.
  await replaceFileInside(serverDir, FILE[kind], text);
}

function paperWith(existing: string | null, on: boolean): string {
  if (existing === null) return `proxies:\n  proxy-protocol: ${on}\n`;
  const doc = parseDocument(existing);
  if (doc.errors.length > 0) {
    // The parser's first line only: the rest is an excerpt of the file.
    const why = doc.errors[0].message.split("\n")[0].replace(/[.:]+$/, "");
    throw new Error(`config/paper-global.yml is not valid YAML: ${why}. ${FIX_IT}`);
  }
  doc.setIn(["proxies", "proxy-protocol"], on);
  return doc.toString();
}

function parseFabric(existing: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {
    throw new Error(`config/proxy_protocol_support.json is not valid JSON. ${FIX_IT}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`config/proxy_protocol_support.json is not a JSON object. ${FIX_IT}`);
  }
  return parsed as Record<string, unknown>;
}

/** The NeoForge file with its first switch set to false; looked at line by line, so its time grows with its length only. */
function neoforgeOff(existing: string): string {
  const lines = existing.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const cr = lines[i].endsWith("\r") ? "\r" : "";
    const match = NEOFORGE_SWITCH.exec(cr ? lines[i].slice(0, -1) : lines[i]);
    if (!match) continue;
    lines[i] = `${match[1]}false${match[2]}${cr}`;
    break;
  }
  return lines.join("\n");
}

/** Turns the PROXY switch on for a server whose traffic comes from `router`. */
export async function writeProxySetup(
  serverDir: string,
  kind: ProxyKind,
  router: string,
): Promise<void> {
  switch (kind) {
    case "paper":
      return put(serverDir, kind, paperWith(await readProxyFile(serverDir, kind), true));
    // Written whole: what was there is not read.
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
  const existing = await readProxyFile(serverDir, kind);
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
      return put(serverDir, kind, neoforgeOff(existing));
  }
}
