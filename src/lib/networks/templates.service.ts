import "server-only";

import { createHash } from "node:crypto";
import { isHostError } from "@/host/errors";
import { TEXT_FILE_MAX_BYTES } from "@/host/limits";
import {
  isTemplatePart,
  TEMPLATE_DOWNLOAD_MAX_BYTES,
  templateFileProblem,
  type TemplateRef,
} from "@/host/protocol/cloudnet";
import { badRequest, HttpError, publicError } from "@/lib/api/errors";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { assertCloudnetTransfer } from "@/lib/nodes/cloudnet.service";
import { assertStillHolding, type NetworkAccess } from "./network-access";
import { logNetworkAction } from "./network-log";
import { nodeOfNetwork, type NetworkNodeRow } from "./network-nodes";
import { assertNoLinks } from "./template-links";
import { asTransfer, assertNoTransfer, transferOf, type RunningTransfer } from "./template-transfers";
import {
  bytesOf,
  createTemplate,
  deleteTemplate,
  deleteTemplateFile,
  makeTemplateFolder,
  templateBytes,
  templateExists,
  templateFileExists,
  templatesOf,
  templateStorages,
  templateTree,
  writeTemplateBytes,
  type TemplateEntry,
  type TemplateRow,
} from "./templates-client";

/**
 * The templates of a network (#60): what its services are made of, through
 * the CloudNet of one of its nodes. A template's files are code that the
 * network's services run, so changing one is for network.templates only, and
 * every change is in the network's log with its path, by an entry written
 * before anything is sent.
 *
 * Every name and path is checked here (and by the node's runner again):
 * CloudNet itself would follow a `..` out of the template.
 */

/** The page's version of a file that is not there (file-source.ts). */
const NO_FILE = "none";
/** Files one request removes with their folder, at most: each is a call to CloudNet. */
export const FOLDER_DELETE_MAX = 1000;

/** A template on one node of the network. */
export interface TemplatePlace {
  access: NetworkAccess;
  node: NetworkNodeRow;
  ref: TemplateRef;
}

export const templateName = (ref: TemplateRef) => `${ref.storage}/${ref.prefix}/${ref.name}`;

/** The node of this network a request names; 409 NODE_OFFLINE for one that cannot be asked. */
async function nodeFor(access: NetworkAccess, nodeId: unknown): Promise<NetworkNodeRow> {
  const node = await nodeOfNetwork(access, nodeId as string);
  if (!node.online) throw new HttpError(409, "The node is offline", "NODE_OFFLINE");
  return node;
}

/** The template a request names, with every part of its name in the form the node takes. */
export async function templatePlace(
  access: NetworkAccess,
  nodeId: unknown,
  ref: { storage: unknown; prefix: unknown; name: unknown },
): Promise<TemplatePlace> {
  const { storage, prefix, name } = ref;
  if (!isTemplatePart(storage) || !isTemplatePart(prefix) || !isTemplatePart(name)) {
    throw new HttpError(
      400,
      "The storage, prefix and name of a template have 1 to 64 letters, digits, dots, dashes and underscores each",
      "TEMPLATE_NAME_INVALID",
    );
  }
  return { access, node: await nodeFor(access, nodeId), ref: { storage, prefix, name } };
}

/** The path of a file or folder in a template, as a request gave it. */
export function templatePathOf(value: unknown): string {
  const problem = templateFileProblem(value);
  if (problem) throw new HttpError(400, problem, "PATH_INVALID");
  return value as string;
}

/** Looked at before a change: CloudNet makes a template that is not there by writing a file to it. */
export async function assertTemplate({ node, ref }: TemplatePlace): Promise<void> {
  if (!(await templateExists(node.id, ref))) throw new HttpError(404, "Template not found", "TEMPLATE_NOT_FOUND");
}

// ---------------------------------------------------------------------------
// The log
// ---------------------------------------------------------------------------

/**
 * `change` with its entry in the network's log, written first: without one,
 * nothing is sent. `change` answers false when CloudNet did nothing, and the
 * entry goes again. When it fails the entry stays, marked as failed with the
 * reason's code: part of the change may have been made.
 */
export async function loggedChange(
  { access, node, ref }: TemplatePlace,
  action: ProjectLogAction,
  actorId: string,
  details: Record<string, unknown>,
  change: () => Promise<boolean>,
): Promise<boolean> {
  const entry = await logNetworkAction(access.id, action, actorId, {
    networkId: access.id,
    networkKey: access.key,
    networkName: access.name,
    nodeId: node.id,
    nodeName: node.name,
    template: templateName(ref),
    ...details,
  });
  const unmarked = (err: unknown) => console.warn(`[networks] An entry (${action}) could not be changed afterwards:`, err);
  let changed: boolean;
  try {
    changed = await change();
  } catch (err) {
    const error = publicError(err).code ?? "FAILED";
    await ProjectLogModel.updateOne({ _id: entry }, { $set: { "details.result": "failed", "details.error": error } }).catch(unmarked);
    throw err;
  }
  if (!changed) await ProjectLogModel.deleteOne({ _id: entry }).catch(unmarked);
  return changed;
}

/** After how long a change of many steps asks again whether its user may still make it. */
export const RIGHT_AGAIN_MS = 30_000;

/**
 * For each step of a change that can go on for long, as a zip of 10,000
 * files does: fails once the user's right to it is gone. A template's files
 * are code, and who was taken out of the network writes no more of them.
 */
export function stillAllowed({ access }: TemplatePlace, userId: string): () => Promise<void> {
  let asked = Date.now();
  return async () => {
    if (Date.now() - asked < RIGHT_AGAIN_MS) return;
    await assertStillHolding(access.id, userId, "network.templates");
    asked = Date.now();
  };
}

// ---------------------------------------------------------------------------
// The templates
// ---------------------------------------------------------------------------

export interface StorageRow {
  name: string;
  templates: TemplateRow[];
  /** It has more templates than are listed. */
  more: boolean;
}

export async function listTemplates(access: NetworkAccess, nodeId: unknown): Promise<{ storages: StorageRow[] }> {
  const node = await nodeFor(access, nodeId);
  const storages: StorageRow[] = [];
  // One after the other: CloudNet answers them so anyway.
  for (const name of await templateStorages(node.id)) storages.push({ name, ...(await templatesOf(node.id, name)) });
  return { storages };
}

/** The large transfer the node has now. Asks no node: the page asks often. */
export async function transferNow(access: NetworkAccess, nodeId: unknown): Promise<RunningTransfer | null> {
  return transferOf((await nodeOfNetwork(access, nodeId as string)).id);
}

export async function makeTemplate(place: TemplatePlace, actorId: string): Promise<void> {
  // Only in a storage CloudNet names: what it does with another is its own affair.
  if (!(await templateStorages(place.node.id)).includes(place.ref.storage)) {
    throw new HttpError(404, "The node has no such template storage", "STORAGE_NOT_FOUND");
  }
  const made = await loggedChange(place, "NETWORK_TEMPLATE_CREATED", actorId, {}, () => createTemplate(place.node.id, place.ref));
  if (!made) throw new HttpError(409, "There is a template of that name already", "TEMPLATE_EXISTS");
}

/** Refused while a link is in it (template-links.ts), as every delete here: nothing is sent, and nothing in the log. */
export async function removeTemplate(place: TemplatePlace, actorId: string): Promise<void> {
  await assertNoLinks(place.node, place.ref);
  const gone = await loggedChange(place, "NETWORK_TEMPLATE_DELETED", actorId, {}, () => deleteTemplate(place.node.id, place.ref));
  if (!gone) throw new HttpError(404, "Template not found", "TEMPLATE_NOT_FOUND");
}

export async function listTemplateFiles(place: TemplatePlace): Promise<{ entries: TemplateEntry[]; leftOut: number }> {
  await assertTemplate(place);
  return templateTree(place.node.id, place.ref);
}

// ---------------------------------------------------------------------------
// A text file
// ---------------------------------------------------------------------------

/** What a file was when it was read: its content's SHA-256. */
const versionOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("base64url");

/** A file for the editor: at most TEXT_FILE_MAX_BYTES (413 TOO_LARGE), and text (400 NOT_TEXT). */
export async function readTemplateFile({ node, ref }: TemplatePlace, path: string): Promise<{ content: string; version: string }> {
  const bytes = await contentOf(node.id, ref, path);
  let content: string;
  try {
    // The mark at a file's start is kept: it is saved again as it was.
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw notText();
  }
  if (content.includes("\u0000")) throw notText();
  return { content, version: versionOf(bytes) };
}

const notText = () => new HttpError(400, "This is not a text file", "NOT_TEXT");

async function contentOf(nodeId: string, ref: TemplateRef, path: string): Promise<Buffer> {
  const { stream } = await templateBytes(nodeId, ref, path, TEXT_FILE_MAX_BYTES, { kind: "user-download" });
  return bytesOf(stream);
}

// The saves of one file, one after the other: of two who began with the same
// version, the second finds the first one's. The panel is one process.
declare global {
  var aetheraTemplateSaves: Map<string, Promise<void>> | undefined;
}

async function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const saves = (globalThis.aetheraTemplateSaves ??= new Map());
  const run = (saves.get(key) ?? Promise.resolve()).then(work);
  const tail = run.then(
    () => {},
    () => {},
  );
  saves.set(key, tail);
  void tail.then(() => {
    if (saves.get(key) === tail) saves.delete(key);
  });
  return run;
}

const changed = () => new HttpError(409, "The file changed since you opened it", "FILE_CHANGED");

/**
 * Writes a text file whole. `seen` is the version the edit began with (NO_FILE
 * for a file that is to be new): where the file is another one by now,
 * nothing is written (409 FILE_CHANGED). Without it the file is replaced.
 *
 * CloudNet has no write with a condition: a change made past the panel (by a
 * service or on the node) between the look at the file and the write is lost.
 */
export async function writeTemplateFile(
  place: TemplatePlace,
  actorId: string,
  path: string,
  content: unknown,
  seen: unknown,
): Promise<{ version: string }> {
  if (typeof content !== "string") throw badRequest("The content must be a text");
  if (seen !== undefined && typeof seen !== "string") throw badRequest("The version must be a text");
  const bytes = Buffer.from(content, "utf-8");
  if (bytes.byteLength > TEXT_FILE_MAX_BYTES) {
    throw new HttpError(413, "The file is larger than the editor saves", "TOO_LARGE");
  }
  const { node, ref } = place;
  return inTurn(`${node.id}:${templateName(ref)}:${path}`, async () => {
    await assertTemplate(place);
    if (seen === NO_FILE) {
      if (await templateFileExists(node.id, ref, path)) throw changed();
    } else if (seen !== undefined) {
      const now = await contentOf(node.id, ref, path).catch((err: unknown) => {
        // Gone, or grown past what the editor opens: another file than the one that was read.
        if (isHostError(err) && (err.code === "NOT_FOUND" || err.code === "TOO_LARGE")) throw changed();
        throw err;
      });
      if (versionOf(now) !== seen) throw changed();
    }
    await loggedChange(place, "NETWORK_TEMPLATE_FILE_WRITTEN", actorId, { path, size: bytes.byteLength }, async () => {
      await writeTemplateBytes(node.id, ref, path, bytes, bytes.byteLength, { kind: "user-upload", userId: actorId });
      return true;
    });
    return { version: versionOf(bytes) };
  });
}

// ---------------------------------------------------------------------------
// Folders, and deleting
// ---------------------------------------------------------------------------

export async function makeFolder(place: TemplatePlace, actorId: string, path: string): Promise<void> {
  await assertTemplate(place);
  const made = await loggedChange(place, "NETWORK_TEMPLATE_FOLDER_CREATED", actorId, { path }, () =>
    makeTemplateFolder(place.node.id, place.ref, path),
  );
  if (!made) throw new HttpError(409, "Something of that name is there already", "FILE_EXISTS");
}

export async function removeFile(place: TemplatePlace, actorId: string, path: string): Promise<void> {
  await assertNoLinks(place.node, place.ref, path, false);
  const gone = await loggedChange(place, "NETWORK_TEMPLATE_FILE_DELETED", actorId, { path }, () =>
    deleteTemplateFile(place.node.id, place.ref, path),
  );
  if (!gone) throw new HttpError(404, "File not found", "NOT_FOUND");
}

function filesBelow(entries: TemplateEntry[], folder: string): string[] {
  const found: string[] = [];
  const visit = (list: TemplateEntry[]) => {
    for (const e of list) {
      if (!e.isDirectory) {
        if (e.path.startsWith(`${folder}/`)) found.push(e.path);
      } else if (e.path === folder || e.path.startsWith(`${folder}/`) || folder.startsWith(`${e.path}/`)) {
        visit(e.children ?? []);
      }
    }
  };
  visit(entries);
  return found;
}

/**
 * Deletes every file in a folder. The folders themselves stay, empty:
 * CloudNet's REST API removes none. Answers how many files went.
 */
export async function emptyFolder(place: TemplatePlace, actorId: string, path: string): Promise<{ files: number }> {
  const { node, ref } = place;
  // CloudNet's list goes through links, too: it would name the files behind one as the folder's own.
  await assertNoLinks(node, ref, path);
  const { entries } = await listTemplateFiles(place);
  const files = filesBelow(entries, path);
  if (files.length > FOLDER_DELETE_MAX) {
    throw new HttpError(
      409,
      `The folder holds ${files.length} files, more than the ${FOLDER_DELETE_MAX} that are deleted at once: delete its folders one by one`,
      "FOLDER_TOO_LARGE",
    );
  }
  if (files.length === 0) return { files: 0 };
  await loggedChange(place, "NETWORK_TEMPLATE_FILE_DELETED", actorId, { path, folder: true, count: files.length }, async () => {
    const allowed = stillAllowed(place, actorId);
    for (const file of files) {
      await allowed();
      // One that is gone by now is fine.
      await deleteTemplateFile(node.id, ref, file);
    }
    return true;
  });
  return { files: files.length };
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/** Whether a download may start now: a browser shows nothing of a refusal of one it started. */
export async function checkTemplateDownload(place: TemplatePlace, userId: string, path: string | null): Promise<void> {
  await assertTemplate(place);
  if (path !== null && !(await templateFileExists(place.node.id, place.ref, path))) {
    throw new HttpError(404, "File not found", "NOT_FOUND");
  }
  assertNoTransfer(place.node.id);
  await assertCloudnetTransfer(place.node.id, { kind: "user-download", userId });
}

/**
 * A file of the template, or all of it as a zip that CloudNet packs (`path`
 * null). The node's line of transfers is free again once the runner has it:
 * a slow browser holds up nobody's CloudNet.
 */
export async function downloadTemplate(
  place: TemplatePlace,
  userId: string,
  path: string | null,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null; filename: string }> {
  const { node, ref } = place;
  await assertTemplate(place);
  const what = { kind: path === null ? ("pack" as const) : ("download" as const), template: templateName(ref) };
  try {
    const { stream, size } = await asTransfer(node.id, what, () =>
      templateBytes(node.id, ref, path, TEMPLATE_DOWNLOAD_MAX_BYTES, { kind: "user-download", userId }),
    );
    return { stream, size, filename: path === null ? `${ref.prefix}-${ref.name}.zip` : path.slice(path.lastIndexOf("/") + 1) };
  } catch (err) {
    // CloudNet closes a connection nothing came over for 30 s, also while it packs.
    if (path === null && isHostError(err) && err.code === "CLOUDNET_UNREACHABLE") {
      throw new HttpError(409, "CloudNet did not pack the template in time: it has 30 seconds for it", "TEMPLATE_PACK_FAILED");
    }
    throw err;
  }
}
