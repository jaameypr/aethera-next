import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";
import type { BackupStatus } from "@/lib/db/models/backup";

let mongo: MongoMemoryServer;
let access: typeof import("@/lib/services/backup-access");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let RoleModel: typeof import("@/lib/db/models/role").RoleModel;

const oid = () => new mongoose.Types.ObjectId();
const NO_SERVER = "000000000000000000000000"; // what an imported backup carries

// People
const OWNER = oid().toString(); // owns project "alpha"
const BACKUPPER = oid().toString(); // server.backups on alpha's server
const CONSOLE_ONLY = oid().toString(); // on alpha's server, without server.backups
const OUTSIDER = oid().toString(); // plain user, in no project
const FILE_ADMIN = oid().toString(); // global files.manage through a role
const OTHER_OWNER = oid().toString(); // owns project "beta"

let alphaServerId: string;
let betaServerId: string;
let seq = 0;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();

  access = await import("@/lib/services/backup-access");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  RoleModel = (await import("@/lib/db/models/role")).RoleModel;

  await RoleModel.create({
    name: "filekeeper",
    permissions: [{ name: "files.manage", allow: true }],
  });
  const user = (id: string, name: string, roles: string[] = []) => ({
    _id: id, username: name, email: `${name}@example.test`, passwordHash: "x", roles,
  });
  await UserModel.create([
    user(OWNER, "owner"),
    user(BACKUPPER, "backupper"),
    user(CONSOLE_ONLY, "consoleonly"),
    user(OUTSIDER, "outsider"),
    user(FILE_ADMIN, "fileadmin", ["filekeeper"]),
    user(OTHER_OWNER, "otherowner"),
  ]);

  await ProjectModel.create([
    { name: "Alpha", key: "alpha", owner: OWNER, members: [] },
    { name: "Beta", key: "beta", owner: OTHER_OWNER, members: [] },
  ]);
  const server = (projectKey: string, accessList: { userId: string; permissions: string[] }[]) => ({
    name: `S-${projectKey}`, projectKey, identifier: `srv-${projectKey}`, runtime: "minecraft" as const,
    image: "itzg/minecraft-server", tag: "stable", port: 25565, memory: 2048, status: "stopped" as const,
    access: accessList,
  });
  const alpha = await ServerModel.create(
    server("alpha", [
      { userId: BACKUPPER, permissions: ["server.backups"] },
      { userId: CONSOLE_ONLY, permissions: ["server.console"] },
    ]),
  );
  const beta = await ServerModel.create(server("beta", []));
  alphaServerId = String(alpha._id);
  betaServerId = String(beta._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await BackupModel.deleteMany({});
});

async function makeBackup(serverId: string, createdBy: string, status: BackupStatus = "completed") {
  seq++;
  const b = await BackupModel.create({
    serverId, name: `b${seq}`, filename: `b${seq}.tar.gz`, path: `/data/backup/b${seq}.tar.gz`,
    components: ["world"], status, strategy: serverId === NO_SERVER ? "import" : "sync", createdBy,
  });
  return String(b._id);
}

async function statusOf(p: Promise<unknown>): Promise<number | "ok"> {
  try {
    await p;
    return "ok";
  } catch (err) {
    if (err instanceof HttpError) return err.statusCode;
    throw err;
  }
}

describe("assertBackupAccess", () => {
  it("answers 404 for a malformed or unknown id", async () => {
    expect(await statusOf(access.assertBackupAccess("not-an-id", OWNER))).toBe(404);
    expect(await statusOf(access.assertBackupAccess(oid().toString(), OWNER))).toBe(404);
  });

  it("follows server.backups for a backup of an existing server", async () => {
    const id = await makeBackup(alphaServerId, BACKUPPER);

    expect(await statusOf(access.assertBackupAccess(id, OWNER))).toBe("ok");
    expect(await statusOf(access.assertBackupAccess(id, BACKUPPER))).toBe("ok");
    expect(await statusOf(access.assertBackupAccess(id, CONSOLE_ONLY))).toBe(403);
    expect(await statusOf(access.assertBackupAccess(id, OUTSIDER))).toBe(403);
    expect(await statusOf(access.assertBackupAccess(id, OTHER_OWNER))).toBe(403);
  });

  it("does not let files.manage or authorship override a server's permissions", async () => {
    const id = await makeBackup(alphaServerId, CONSOLE_ONLY);

    expect(await statusOf(access.assertBackupAccess(id, CONSOLE_ONLY))).toBe(403);
    expect(await statusOf(access.assertBackupAccess(id, FILE_ADMIN))).toBe(403);
  });

  it("gives a backup without a server to its creator and to files.manage", async () => {
    const imported = await makeBackup(NO_SERVER, OUTSIDER);
    const ofDeletedServer = await makeBackup(oid().toString(), OUTSIDER);

    for (const id of [imported, ofDeletedServer]) {
      expect(await statusOf(access.assertBackupAccess(id, OUTSIDER))).toBe("ok");
      expect(await statusOf(access.assertBackupAccess(id, FILE_ADMIN))).toBe("ok");
      expect(await statusOf(access.assertBackupAccess(id, OWNER))).toBe(403);
      expect(await statusOf(access.assertBackupAccess(id, BACKUPPER))).toBe(403);
    }
  });
});

describe("accessibleBackupFilter", () => {
  async function visibleTo(userId: string): Promise<string[]> {
    const filter = await access.accessibleBackupFilter(userId);
    const found = await BackupModel.find(filter).select("_id").lean();
    return found.map((b) => String(b._id)).sort();
  }

  it("lists exactly the backups assertBackupAccess would allow", async () => {
    const ids = {
      alpha: await makeBackup(alphaServerId, BACKUPPER),
      alphaByConsoleUser: await makeBackup(alphaServerId, CONSOLE_ONLY),
      beta: await makeBackup(betaServerId, OTHER_OWNER),
      importOutsider: await makeBackup(NO_SERVER, OUTSIDER),
      importOwner: await makeBackup(NO_SERVER, OWNER),
      deletedServer: await makeBackup(oid().toString(), BACKUPPER),
      // an import whose creator is no user at all (written by the old import worker)
      importNobody: await makeBackup(NO_SERVER, oid().toString()),
    };
    const all = Object.values(ids);

    for (const user of [OWNER, BACKUPPER, CONSOLE_ONLY, OUTSIDER, FILE_ADMIN, OTHER_OWNER]) {
      const allowed: string[] = [];
      for (const id of all) {
        if ((await statusOf(access.assertBackupAccess(id, user))) === "ok") allowed.push(id);
      }
      expect(await visibleTo(user)).toEqual(allowed.sort());
    }

    expect(await visibleTo(OWNER)).toEqual(
      [ids.alpha, ids.alphaByConsoleUser, ids.importOwner].sort(),
    );
    expect(await visibleTo(BACKUPPER)).toEqual(
      [ids.alpha, ids.alphaByConsoleUser, ids.deletedServer].sort(),
    );
    expect(await visibleTo(CONSOLE_ONLY)).toEqual([]);
    expect(await visibleTo(OUTSIDER)).toEqual([ids.importOutsider]);
    expect(await visibleTo(OTHER_OWNER)).toEqual([ids.beta]);
    expect(await visibleTo(FILE_ADMIN)).toEqual(
      [ids.importOutsider, ids.importOwner, ids.deletedServer, ids.importNobody].sort(),
    );
  });

  it("can be combined with another condition", async () => {
    const done = await makeBackup(NO_SERVER, OUTSIDER, "completed");
    await makeBackup(NO_SERVER, OUTSIDER, "failed");

    const filter = await access.accessibleBackupFilter(OUTSIDER);
    const found = await BackupModel.find({ $and: [filter, { status: "completed" }] }).lean();
    expect(found.map((b) => String(b._id))).toEqual([done]);
  });
});

describe("assertBackupBelongsToServer", () => {
  it("passes for a backup of that server", async () => {
    const id = await makeBackup(alphaServerId, OWNER);
    expect(await statusOf(access.assertBackupBelongsToServer(id, alphaServerId))).toBe("ok");
  });

  it("answers 404 for a backup of another server, an unknown or a malformed id", async () => {
    const id = await makeBackup(betaServerId, OTHER_OWNER);
    expect(await statusOf(access.assertBackupBelongsToServer(id, alphaServerId))).toBe(404);
    expect(
      await statusOf(access.assertBackupBelongsToServer(oid().toString(), alphaServerId)),
    ).toBe(404);
    expect(await statusOf(access.assertBackupBelongsToServer("../x", alphaServerId))).toBe(404);
  });
});
