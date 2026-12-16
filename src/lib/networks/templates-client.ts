import "server-only";

import { isHostError } from "@/host/errors";
import { FILE_TREE_MAX_ENTRIES, LISTING_MAX_BYTES } from "@/host/limits";
import {
  isTemplatePart,
  TEMPLATE_LIST_MAX_BYTES,
  templateFileProblem,
  templatePath,
  type RestAnswer,
  type RestCall,
  type TemplateRef,
} from "@/host/protocol/cloudnet";
import { fitsShape, type ShapeLimits } from "@/host/protocol/json-shape";
import { HttpError } from "@/lib/api/errors";
import { cloudnetDownload, cloudnetRest, cloudnetUpload, type CloudnetBytes } from "@/lib/nodes/cloudnet.service";
import type { TransferPurpose } from "@/lib/nodes/transfer";
import { CloudnetAnswerError, readJson } from "./cloudnet-client";
import { sanitizeConsoleLine } from "./console-text";

/**
 * What the panel asks of a node's CloudNet about its templates (#60), as
 * module-rest 0.5.1 of CloudNet 4.0.0-RC17 answers it. CloudNet stays in
 * charge of the files: nothing here knows where they are.
 *
 * What CloudNet says is not trusted: a name that is none the panel could ask
 * for again, or a path that is none inside a template, is never passed on.
 */

/** Template storages, and templates of one, the page is given at most. */
const STORAGES_MAX = 20;
const TEMPLATES_MAX = 2000;
const NAME_SHOWN_MAX = 100;

export interface TemplateRow {
  prefix: string;
  name: string;
  /** False for one whose name the panel cannot ask for: it is shown, and not opened here. */
  usable: boolean;
}

export interface TemplateEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: string;
  children?: TemplateEntry[];
}

const tooOld = () =>
  new HttpError(409, "This node's runner does not know templates yet. Update it under Admin → Nodes.", "RUNNER_TOO_OLD");

/** A call only a runner with #60 takes: an older one refuses its path, or does not know the order. */
async function asNewRunner<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (isHostError(err) && err.code === "PATH_REFUSED") throw tooOld();
    if (err instanceof HttpError && err.code === "UNKNOWN_ORDER") throw tooOld();
    throw err;
  }
}

function rest(nodeId: string, method: RestCall["method"], path: string, query: Record<string, string> = {}): Promise<RestAnswer> {
  return asNewRunner(() => cloudnetRest(nodeId, { method, path, query }));
}

/** The list `name` of an answer's object. */
function listOf(value: unknown, name: string): unknown[] {
  const list = value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
  if (!Array.isArray(list)) throw new CloudnetAnswerError(`CloudNet answered without its ${name}`);
  return list;
}

/** Throws CloudNet's own error for an answer that is no success; a success has no body. */
function succeeded(answer: RestAnswer): void {
  if (answer.status < 200 || answer.status > 299) readJson(answer);
}

/** The names of the node's template storages, those the panel can ask for. */
export async function templateStorages(nodeId: string): Promise<string[]> {
  const names = listOf(readJson(await rest(nodeId, "GET", "/api/v3/templateStorage")), "storages");
  return [...new Set(names.filter(isTemplatePart))].slice(0, STORAGES_MAX);
}

/** The templates of a storage, by name. */
export async function templatesOf(nodeId: string, storage: string): Promise<{ templates: TemplateRow[]; more: boolean }> {
  const found = listOf(readJson(await rest(nodeId, "GET", `/api/v3/templateStorage/${storage}/templates`)), "templates");
  const rows: TemplateRow[] = [];
  for (const one of found.slice(0, TEMPLATES_MAX)) {
    const { prefix, name } = (one ?? {}) as { prefix?: unknown; name?: unknown };
    if (typeof prefix !== "string" || typeof name !== "string") continue;
    if (isTemplatePart(prefix) && isTemplatePart(name)) rows.push({ prefix, name, usable: true });
    else rows.push({ prefix: plain(prefix), name: plain(name), usable: false });
  }
  rows.sort((a, b) => a.prefix.localeCompare(b.prefix) || a.name.localeCompare(b.name));
  return { templates: rows, more: found.length > TEMPLATES_MAX };
}

const plain = (text: string) => sanitizeConsoleLine(text).slice(0, NAME_SHOWN_MAX);

/** `exists` of an answer. */
function exists(answer: RestAnswer): boolean {
  const body = readJson(answer) as { exists?: unknown } | null;
  if (typeof body?.exists !== "boolean") throw new CloudnetAnswerError("CloudNet did not say whether it is there");
  return body.exists;
}

/** Whether the template is there; CloudNet answers 404 for one in a storage it does not have. */
export async function templateExists(nodeId: string, t: TemplateRef): Promise<boolean> {
  const answer = await rest(nodeId, "GET", templatePath(t, "exists"));
  return answer.status !== 404 && exists(answer);
}

/** An empty template; false where there is one of that name. */
export async function createTemplate(nodeId: string, t: TemplateRef): Promise<boolean> {
  const answer = await rest(nodeId, "POST", templatePath(t, "create"));
  if (answer.status === 400) return false;
  succeeded(answer);
  return true;
}

/** The template with all it holds; false where there is none. */
export async function deleteTemplate(nodeId: string, t: TemplateRef): Promise<boolean> {
  const answer = await rest(nodeId, "DELETE", templatePath(t));
  if (answer.status === 404) return false;
  succeeded(answer);
  return true;
}

/** An empty folder; false where something of that name is. */
export async function makeTemplateFolder(nodeId: string, t: TemplateRef, path: string): Promise<boolean> {
  const answer = await rest(nodeId, "POST", templatePath(t, "directory/create"), { path });
  if (answer.status === 400) return false;
  succeeded(answer);
  return true;
}

/** Whether a file or a folder is at `path`. */
export async function templateFileExists(nodeId: string, t: TemplateRef, path: string): Promise<boolean> {
  return exists(await rest(nodeId, "GET", templatePath(t, "file/exists"), { path }));
}

/** One file; false where there is none (or a folder, which CloudNet's REST API does not remove). */
export async function deleteTemplateFile(nodeId: string, t: TemplateRef, path: string): Promise<boolean> {
  const answer = await rest(nodeId, "DELETE", templatePath(t, "file"), { path });
  if (answer.status === 404) return false;
  succeeded(answer);
  return true;
}

export function writeTemplateBytes(
  nodeId: string,
  t: TemplateRef,
  path: string,
  data: Uint8Array | ReadableStream<Uint8Array>,
  size: number,
  purpose: TransferPurpose,
): Promise<void> {
  return asNewRunner(() => cloudnetUpload(nodeId, { path: templatePath(t, "file/create"), query: { path } }, data, size, purpose));
}

/** A file of the template, or all of it as a zip (`path` null). */
export function templateBytes(
  nodeId: string,
  t: TemplateRef,
  path: string | null,
  maxBytes: number,
  purpose: TransferPurpose,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null }> {
  const from: CloudnetBytes =
    path === null ? { path: templatePath(t, "download"), query: {} } : { path: templatePath(t, "file/download"), query: { path } };
  return asNewRunner(() => cloudnetDownload(nodeId, from, maxBytes, purpose));
}

/** A whole stream of a transfer whose bytes are limited already. */
export async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts);
    parts.push(value);
  }
}

/** The list as JSON: an object with a list of objects, and room for more fields of each than the eight CloudNet gives. */
const LIST_SHAPE: ShapeLimits = { depth: 4, values: 14 * FILE_TREE_MAX_ENTRIES };

declare global {
  var aetheraTemplateLists: Map<string, Promise<void>> | undefined;
}

/** `read` once no other list of the node is read: the panel holds each whole, and a node decides how large it is. */
async function oneAtATime<T>(nodeId: string, read: () => Promise<T>): Promise<T> {
  // The panel is one process; its routes may each have a copy of this module.
  const lists = (globalThis.aetheraTemplateLists ??= new Map());
  const before = lists.get(nodeId);
  let done = () => {};
  const mine = new Promise<void>((resolve) => (done = resolve));
  lists.set(nodeId, mine);
  await before;
  try {
    return await read();
  } finally {
    done();
    if (lists.get(nodeId) === mine) lists.delete(nodeId);
  }
}

/**
 * All files and folders of the template, as a tree: folders first, then by
 * name. CloudNet gives a folder's entries only with all below them, so the
 * whole list is asked for at once. `leftOut`: how many have a name the panel
 * cannot ask for.
 */
export function templateTree(nodeId: string, t: TemplateRef): Promise<{ entries: TemplateEntry[]; leftOut: number }> {
  return oneAtATime(nodeId, () => readTree(nodeId, t));
}

async function readTree(nodeId: string, t: TemplateRef): Promise<{ entries: TemplateEntry[]; leftOut: number }> {
  const from = { path: templatePath(t, "directory/list"), query: { deep: "true" } };
  const { stream } = await asNewRunner(() => cloudnetDownload(nodeId, from, TEMPLATE_LIST_MAX_BYTES, { kind: "user-download" }));
  let body: unknown;
  try {
    const text = (await bytesOf(stream)).toString("utf-8");
    if (!fitsShape(text, LIST_SHAPE)) throw tooMany();
    body = JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) throw new CloudnetAnswerError("CloudNet answered with something that is not JSON");
    throw err;
  }
  return treeOf(listOf(body, "files"));
}

const tooMany = () => new HttpError(413, "The template holds too many files to list them here", "TREE_TOO_LARGE");

export function treeOf(files: unknown[]): { entries: TemplateEntry[]; leftOut: number } {
  if (files.length > FILE_TREE_MAX_ENTRIES) throw tooMany();
  const top: TemplateEntry[] = [];
  const folders = new Map<string, TemplateEntry>();
  let leftOut = 0;
  let bytes = 0;

  const add = (entry: TemplateEntry) => {
    // About what it takes as JSON: its name is in it twice.
    bytes += 120 + Buffer.byteLength(entry.path) + Buffer.byteLength(entry.name);
    if (bytes > LISTING_MAX_BYTES) throw tooMany();
    const at = entry.path.lastIndexOf("/");
    (at < 0 ? top : folder(entry.path.slice(0, at)).children!).push(entry);
  };
  /** The folder at `path`, made where the list does not name it (or names it later). */
  const folder = (path: string): TemplateEntry => {
    const known = folders.get(path);
    if (known) return known;
    const made: TemplateEntry = {
      name: path.slice(path.lastIndexOf("/") + 1),
      path,
      isDirectory: true,
      size: 0,
      modifiedAt: new Date(0).toISOString(),
      children: [],
    };
    folders.set(path, made);
    add(made);
    return made;
  };

  const seen = new Set<string>();
  for (const one of files) {
    const { path, directory, size, lastModified } = (one ?? {}) as Record<string, unknown>;
    if (typeof path !== "string" || templateFileProblem(path) !== null) {
      leftOut++;
      continue;
    }
    const modifiedAt = dateOf(lastModified);
    if (directory === true) {
      folder(path).modifiedAt = modifiedAt;
      continue;
    }
    if (seen.has(path)) continue;
    seen.add(path);
    const bytesOfFile = typeof size === "number" && Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0;
    add({ name: path.slice(path.lastIndexOf("/") + 1), path, isDirectory: false, size: bytesOfFile, modifiedAt });
  }

  const sort = (entries: TemplateEntry[]) => {
    entries.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
    for (const e of entries) if (e.children) sort(e.children);
  };
  sort(top);
  return { entries: top, leftOut };
}

/** A time in milliseconds, as CloudNet gives it. */
function dateOf(value: unknown): string {
  const ms = typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 8.64e15 ? value : 0;
  return new Date(ms).toISOString();
}
