import { lstat } from "node:fs/promises";
import { isMap, isScalar, parseDocument, Parser, type CST, type YAMLMap } from "yaml";
import { HostError } from "../errors";
import { openInside, readTextAtMost, replaceFileInside, type Owner } from "../local/contained-file";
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
 * The most of a server's PROXY file the host reads: real ones hold a few KiB.
 * A YAML file made to be slow takes well under 0.1 s to edit at this size.
 */
export const PROXY_FILE_MAX_BYTES = 32 * 1024;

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
        `${nameOf(kind)} is larger than ${PROXY_FILE_MAX_BYTES / 1024} KiB: the host does not read it. Make it smaller or delete it, then start the server again.`,
      );
    }
    return text;
  } finally {
    await opened.handle.close();
  }
}

/** Whether this process may hand what it makes to another user. */
function runsAsRoot(): boolean {
  return process.getuid?.() === 0;
}

/**
 * Who gets config/ and the file where the host makes them. As root: the
 * owner of the server's folder (the game's user, 1000 in itzg's image), or
 * the game cannot write its own config next to them (Paper crash-loops).
 * Otherwise nobody else: what this process makes is its own.
 */
async function ownerFor(serverDir: string): Promise<Owner | undefined> {
  if (!runsAsRoot()) return undefined;
  // Not there or no folder: replaceFileInside says so, or makes it as before.
  const folder = await lstat(serverDir).catch(() => null);
  return folder?.isDirectory() ? { uid: folder.uid, gid: folder.gid } : undefined;
}

async function put(serverDir: string, kind: ProxyKind, text: string): Promise<void> {
  // Folders on the way are made as needed; nothing is written through a link.
  await replaceFileInside(serverDir, FILE[kind], text, { owner: await ownerFor(serverDir) });
}

const PAPER = "config/paper-global.yml";
const NO_PLACE = `${PAPER} must be a map of settings with proxies a map in it: the host cannot set proxies.proxy-protocol there. ${FIX_IT}`;

/**
 * The deepest a paper-global.yml may nest (Paper's own: 4). yaml composes a
 * file by recursion: about a thousand levels run out of stack, and a later
 * parse can then end the whole process (V8: "RegExpCompiler Allocation
 * failed"), which a 32 KiB file can easily reach.
 */
const PAPER_DEPTH_MAX = 32;

/** Whether the text nests deeper than PAPER_DEPTH_MAX: yaml's token parser and this walk keep their own stacks, so neither recurses. */
function nestsTooDeep(text: string): boolean {
  const todo: [CST.Token, number][] = [];
  for (const token of new Parser().parse(text)) todo.push([token, 0]);
  for (let next = todo.pop(); next; next = todo.pop()) {
    const [token, depth] = next;
    if (depth > PAPER_DEPTH_MAX) return true;
    if (token.type === "document") {
      if (token.value) todo.push([token.value, depth]);
    } else if (token.type === "block-map" || token.type === "block-seq" || token.type === "flow-collection") {
      for (const item of token.items) {
        if (item.key) todo.push([item.key, depth + 1]);
        if (item.value) todo.push([item.value, depth + 1]);
      }
    }
  }
  return false;
}

/** How often a map holds the key. */
function countKey(map: YAMLMap<unknown, unknown>, key: string): number {
  return map.items.filter((pair) => (isScalar(pair.key) ? pair.key.value : pair.key) === key).length;
}

function paperWith(existing: string | null, on: boolean): string {
  if (existing === null) return `proxies:\n  proxy-protocol: ${on}\n`;
  if (nestsTooDeep(existing)) {
    throw new Error(`${PAPER} is nested more than ${PAPER_DEPTH_MAX} levels deep: the host does not read it. ${FIX_IT}`);
  }
  // Without yaml's check of each key against every earlier one: in a file of
  // many short keys it takes seconds. Only the two keys the edit touches are
  // counted, below.
  const doc = parseDocument(existing, { uniqueKeys: false });
  if (doc.errors.length > 0) {
    // The parser's first line only: the rest is an excerpt of the file.
    const why = doc.errors[0].message.split("\n")[0].replace(/[.:]+$/, "");
    throw new Error(`${PAPER} is not valid YAML: ${why}. ${FIX_IT}`);
  }
  const top = doc.contents;
  if (top !== null) {
    if (!isMap(top)) throw new Error(NO_PLACE);
    // The host edits the first of a key held twice; Paper may read the other.
    const twice = (key: string) =>
      new Error(`${PAPER} holds ${key} more than once: the host cannot tell which one Paper uses. ${FIX_IT}`);
    if (countKey(top, "proxies") > 1) throw twice("proxies");
    const proxies = top.get("proxies", true);
    if (proxies !== undefined) {
      if (!isMap(proxies)) throw new Error(NO_PLACE);
      if (countKey(proxies, "proxy-protocol") > 1) throw twice("proxies.proxy-protocol");
    }
  }
  try {
    doc.setIn(["proxies", "proxy-protocol"], on);
  } catch {
    throw new Error(NO_PLACE);
  }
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
