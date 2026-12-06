import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { hostFor, serverRef } from "@/lib/hosts";
import { assertNotMoving, whileWriting } from "@/lib/services/server-move-gate";
import { parseProperties, patchProperties } from "@/lib/minecraft/properties-file";
import { badRequest, conflict, notFound } from "@/lib/api/errors";

/**
 * The server's server.properties, as the Configuration tab reads and saves it.
 *
 * The file is the truth. It holds every key the game and its mods know, and
 * the game, the Files tab and the players page change it too, so the panel
 * changes single lines of it and never writes it from a copy of its own.
 *
 *   server down   a save goes straight into the file
 *   server up     the game owns the file and rewrites it from memory on some
 *                 commands, so a save waits on the server record and is
 *                 written into the file at the next start
 *   no file yet   a server that has never run has none: the values chosen at
 *                 creation are shown, and become the file at the first start
 *
 * The file is in the server's folder on the server's host, which the game and
 * its plugins write. It is only ever read or written as a plain file of that
 * folder: a link in its place is refused, not followed (the host's text
 * files).
 */

const FILE_NAME = "server.properties";

/**
 * Keys the panel sets through the container on every start (port and RCON,
 * see serverEnvFromDoc). A value written here would not last.
 */
export const LOCKED_PROPERTIES: ReadonlySet<string> = new Set([
  "server-port",
  "enable-rcon",
  "rcon.port",
  "rcon.password",
]);

/** Never sent to the browser. */
const SECRET_PROPERTIES: ReadonlySet<string> = new Set(["rcon.password"]);

const PROPERTY_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const MAX_VALUE_LENGTH = 4096;

/** The user the game runs as inside its container. */
const GAME_UID = 1000;

export interface ServerPropertyView {
  key: string;
  value: string;
  /** Set by the panel; cannot be changed here */
  locked?: true;
  /** Saved, but not in the file yet: waits for the next start */
  staged?: true;
}

export interface ServerPropertiesView {
  /** "seed": the server has no file yet, these become it at the first start */
  source: "file" | "seed";
  entries: ServerPropertyView[];
  /** Saved changes wait for the next start */
  staged: boolean;
}

export interface PropertiesWriteResult {
  /** Where the change went: into the file, or waiting for the next start */
  applied: "file" | "seed" | "staged";
}

type ServerDoc = Pick<IServer, "_id" | "projectKey" | "identifier" | "host">;

/** A link, or something else that is no plain file, is where the file should be. */
class NotAPlainFileError extends Error {
  constructor() {
    super(`${FILE_NAME} is not a plain file in the server's folder`);
    this.name = "NotAPlainFileError";
  }
}

function isUp(status: IServer["status"]): boolean {
  return status === "running" || status === "starting" || status === "stopping";
}

function toRecord(value: unknown): Record<string, string> {
  if (!value) return {};
  const entries = value instanceof Map ? [...value] : Object.entries(value as object);
  return Object.fromEntries(entries.map(([key, v]) => [String(key), String(v)]));
}

function withoutLocked(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([key]) => !LOCKED_PROPERTIES.has(key)));
}

/** The file's text, or null while the server has no file. */
async function readText(server: ServerDoc): Promise<string | null> {
  const read = await hostFor(server).textFiles.read(serverRef(server), FILE_NAME);
  if (read.status === "ok") return read.content;
  if (read.status === "missing") return null;
  throw new NotAPlainFileError();
}

/** Writes the text into the file that is there. */
async function writeText(server: ServerDoc, text: string): Promise<void> {
  const written = await hostFor(server).textFiles.write(serverRef(server), FILE_NAME, text);
  if (written.status === "ok") return;
  if (written.status === "missing") throw new Error(`${FILE_NAME} is gone`);
  throw new NotAPlainFileError();
}

/** Says what is wrong with the file to whoever asked, instead of "internal error". */
function refused(err: unknown): never {
  if (err instanceof NotAPlainFileError) {
    throw conflict(
      `${FILE_NAME} is not a plain file in the server's folder, so the panel leaves it alone`,
    );
  }
  throw err;
}

async function requireServer(serverId: string): Promise<IServer> {
  await connectDB();
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server) throw notFound("Server not found");
  return server;
}

function validate(changes: unknown): Record<string, string> {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
    throw badRequest("Properties must be given as names with their values");
  }

  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (!PROPERTY_NAME.test(key)) {
      throw badRequest(`${JSON.stringify(key)} is not a valid property name`);
    }
    if (LOCKED_PROPERTIES.has(key)) {
      throw badRequest(`"${key}" is set by the panel and cannot be changed here`);
    }
    if (typeof value !== "string" || value.length > MAX_VALUE_LENGTH) {
      throw badRequest(`The value of "${key}" must be text of at most ${MAX_VALUE_LENGTH} characters`);
    }
    clean[key] = value;
  }

  if (Object.keys(clean).length === 0) throw badRequest("Nothing to change");
  return clean;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export async function readServerProperties(serverId: string): Promise<ServerPropertiesView> {
  const server = await requireServer(serverId);
  const text = await readText(server).catch(refused);

  const base =
    text === null
      ? Object.entries(toRecord(server.properties)).map(([key, value]) => ({ key, value }))
      : parseProperties(text);
  const staged = new Map((server.pendingProperties ?? []).map((p) => [p.key, p.value]));

  const view = (key: string, value: string): ServerPropertyView => ({
    key,
    value: SECRET_PROPERTIES.has(key) ? "" : (staged.get(key) ?? value),
    ...(LOCKED_PROPERTIES.has(key) ? { locked: true as const } : {}),
    ...(staged.has(key) ? { staged: true as const } : {}),
  });

  const known = new Set(base.map((entry) => entry.key));
  return {
    source: text === null ? "seed" : "file",
    entries: [
      ...base.map((entry) => view(entry.key, entry.value)),
      ...[...staged.keys()].filter((key) => !known.has(key)).map((key) => view(key, "")),
    ],
    staged: staged.size > 0,
  };
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

export async function writeServerProperties(
  serverId: string,
  changes: unknown,
): Promise<PropertiesWriteResult> {
  const clean = validate(changes);
  // A move marked meanwhile waits for it to end (whileWriting).
  return whileWriting(serverId, () => writeProperties(serverId, clean));
}

async function writeProperties(
  serverId: string,
  clean: ReturnType<typeof validate>,
): Promise<PropertiesWriteResult> {
  const server = await requireServer(serverId);
  assertNotMoving(server);
  const waiting = new Map((server.pendingProperties ?? []).map((p) => [p.key, p.value]));

  if (isUp(server.status)) {
    for (const [key, value] of Object.entries(clean)) waiting.set(key, value);
    await ServerModel.updateOne(
      { _id: server._id },
      {
        $set: { pendingProperties: [...waiting].map(([key, value]) => ({ key, value })) },
        // The running server does not have these: a restart is pending.
        $inc: { configRevision: 1 },
      },
    );
    return { applied: "staged" };
  }

  const text = await readText(server).catch(refused);

  if (text !== null) {
    // What still waited from the last run goes in with it, under the new
    // values: otherwise it would overwrite them at the next start.
    await writeText(
      server,
      patchProperties(text, { ...Object.fromEntries(waiting), ...clean }),
    ).catch(refused);
    if (waiting.size > 0) {
      await ServerModel.updateOne({ _id: server._id }, { $unset: { pendingProperties: 1 } });
    }
    return { applied: "file" };
  }

  // No file yet. These are kept on the record, whose map cannot hold a dot.
  const dotted = Object.keys(clean).find((key) => key.includes("."));
  if (dotted) {
    throw badRequest(`"${dotted}" can be set once the server has been started for the first time`);
  }
  for (const key of Object.keys(clean)) waiting.delete(key);
  await ServerModel.updateOne(
    { _id: server._id },
    {
      $set: {
        properties: { ...toRecord(server.properties), ...clean },
        pendingProperties: [...waiting].map(([key, value]) => ({ key, value })),
      },
    },
  );
  return { applied: "seed" };
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

/**
 * Brings server.properties up to date before the server's container starts:
 * writes the changes that waited for this start, and creates the file from the
 * values chosen at creation if the server has none.
 *
 * Never throws. A file that cannot be written must not keep the server down;
 * the changes then stay waiting, and the panel keeps saying so.
 */
export async function applyPropertiesBeforeStart(
  server: ServerDoc & Pick<IServer, "properties">,
): Promise<void> {
  try {
    await connectDB();
    const current = await ServerModel.findById(server._id)
      .select("pendingProperties seedProperties")
      .lean();
    const waiting = current?.pendingProperties ?? [];
    const staged = withoutLocked(Object.fromEntries(waiting.map((p) => [p.key, p.value])));
    // The values chosen at creation, before the first start only: they win
    // over a file a restore put there (a server created from a backup).
    const seed = current?.seedProperties ? withoutLocked(toRecord(server.properties)) : {};

    const text = await readText(server);

    if (text === null) {
      const values = { ...withoutLocked(toRecord(server.properties)), ...staged };
      if (Object.keys(values).length > 0) {
        // The game rewrites this file as its own user.
        await hostFor(server).textFiles.create(
          serverRef(server),
          FILE_NAME,
          patchProperties("", values),
          { uid: GAME_UID, gid: GAME_UID },
        );
      }
    } else if (waiting.length > 0 || Object.keys(seed).length > 0) {
      await writeText(server, patchProperties(text, { ...seed, ...staged }));
    }

    if (current?.seedProperties) {
      await ServerModel.updateOne({ _id: server._id }, { $unset: { seedProperties: 1 } });
    }

    if (waiting.length > 0) {
      // Only what was just written: a change saved in this moment stays.
      await ServerModel.updateOne(
        { _id: server._id, pendingProperties: waiting },
        { $unset: { pendingProperties: 1 } },
      );
    }
  } catch (err) {
    console.warn(
      `[server] Could not write server.properties of ${server._id}; saved changes keep waiting:`,
      err,
    );
  }
}
