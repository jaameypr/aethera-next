/**
 * The shared fixture of the network tests (#57): a database, a network with
 * an owner and one member of each role, a user who is in no network, and a
 * superadmin (permission `*`) who is in no network either; plus helpers that
 * sign a user in and call a route handler the way Next does.
 *
 * Members are written straight into the record, so the tests of access and
 * routes do not depend on the members service they may be testing.
 */
import { afterAll, beforeAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { generateKeyPair } from "@/host/protocol/keys";
import { PROTOCOL } from "@/host/protocol/messages";

export type FixtureUser = "owner" | "admin" | "manager" | "viewer" | "outsider" | "superadmin";

export interface NetworkFixture {
  key: string;
  id: string;
  users: Record<FixtureUser, string>;
}

let mongo: MongoMemoryServer | null = null;

/**
 * Starts an in-memory database for the test file, and empties the users,
 * networks, nodes, tokens and log before each test.
 */
export function setUpNetworkDb(): void {
  beforeAll(async () => {
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.JWT_ISSUER = "aethera-test";
    process.env.JWT_ACCESS_TTL = "15m";
    await (await import("@/lib/db/connection")).connectDB();
    await (await import("@/lib/db/models/network")).NetworkModel.syncIndexes();
    await (await import("@/lib/db/models/node")).NodeModel.syncIndexes();
    await (await import("@/lib/db/models/user")).UserModel.syncIndexes();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
    mongo = null;
  });

  beforeEach(async () => {
    const db = mongoose.connection.db!;
    for (const name of ["users", "networks", "nodes", "installtokens", "projectlogs", "roles", "networkservices"]) {
      await db.collection(name).deleteMany({});
    }
  });
}

let made = 0;

/** A user with these global permissions and no role. */
export async function makeUser(name: string, permissions: { name: string; allow: boolean }[] = []): Promise<string> {
  const { UserModel } = await import("@/lib/db/models/user");
  made += 1;
  const user = await UserModel.create({
    username: `${name}${made}`,
    email: `${name}${made}@test.com`,
    passwordHash: "x",
    roles: [],
    permissions,
  });
  return user._id.toString();
}

/**
 * A network owned by `owner`, with `admin`, `manager` and `viewer` as its
 * members; `outsider` is in no network, `superadmin` holds `*` and is in no
 * network.
 */
export async function networkFixture(): Promise<NetworkFixture> {
  const { createNetwork } = await import("@/lib/networks/network.service");
  const { NetworkModel } = await import("@/lib/db/models/network");
  const users = {
    owner: await makeUser("owner"),
    admin: await makeUser("admin"),
    manager: await makeUser("manager"),
    viewer: await makeUser("viewer"),
    outsider: await makeUser("outsider"),
    superadmin: await makeUser("superadmin", [{ name: "*", allow: true }]),
  };
  made += 1;
  const row = await createNetwork("Lobby net", `lobby-${made}`, users.owner, "The lobby");
  const addedAt = new Date();
  await NetworkModel.updateOne(
    { _id: row.id },
    {
      $set: {
        members: (["admin", "manager", "viewer"] as const).map((role) => ({
          userId: new mongoose.Types.ObjectId(users[role]),
          role,
          addedAt,
        })),
      },
    },
  );
  return { key: row.key, id: row.id, users };
}

/** An active CloudNet node in that network, made directly as #56's tests do; its id. */
export async function activeCloudnetNode(networkId: string, name: string): Promise<string> {
  const { NodeModel } = await import("@/lib/db/models/node");
  const key = generateKeyPair();
  const node = await NodeModel.create({
    name,
    state: "active",
    publicKey: key.publicKey,
    createdBy: new mongoose.Types.ObjectId(),
    allowedProjects: null,
    runnerVersion: "1.2.3",
    runnerProtocol: PROTOCOL,
    role: "cloudnet",
    network: new mongoose.Types.ObjectId(networkId),
  });
  return node._id.toString();
}

/** The cookie a signed-in user's browser sends. */
export async function cookieFor(userId: string): Promise<string> {
  const { signAccessToken } = await import("@/lib/auth/jwt");
  const { token } = await signAccessToken(userId, []);
  return `access_token=${token}`;
}

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

/** Calls a route handler as Next does: a request with the user's cookie (none for `user: null`) and the params. */
export async function callRoute(
  handler: unknown,
  opts: { method: string; user: string | null; params?: Record<string, string>; body?: unknown; url?: string },
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.user) headers.cookie = await cookieFor(opts.user);
  const req = new NextRequest(`http://localhost:3000${opts.url ?? "/api/networks"}`, {
    method: opts.method,
    headers,
    body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
  });
  return (handler as Handler)(req, { params: Promise.resolve(opts.params ?? {}) });
}
