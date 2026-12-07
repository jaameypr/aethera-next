import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

// Maintenance (design 6.9): while a move of the panel is prepared, and after
// a restore until an admin ends it, every request that would change
// something is refused with 503 MAINTENANCE. Reading goes on, signing in and
// out goes on, the move's own routes go on, and runners stay connected.

let mongo: MongoMemoryServer;
let guards: typeof import("@/lib/auth/guards");
let maintenance: typeof import("@/lib/services/maintenance");
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let PanelMoveModel: typeof import("@/lib/db/models/panel-move").PanelMoveModel;
let userId: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  guards = await import("@/lib/auth/guards");
  maintenance = await import("@/lib/services/maintenance");
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  PanelMoveModel = (await import("@/lib/db/models/panel-move")).PanelMoveModel;
  const user = await UserModel.create({
    username: "admin",
    email: "admin@test.com",
    passwordHash: "x",
    roles: [],
    permissions: [{ name: "admin.system", allow: true }],
  });
  userId = user._id.toString();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  maintenance.forgetMaintenance();
  await PanelMoveModel.deleteMany({});
});

async function request(method: string, cookie = true): Promise<NextRequest> {
  const { token } = await signAccessToken(userId, []);
  return new NextRequest("http://localhost:3000/api/anything", {
    method,
    headers: cookie ? { cookie: `access_token=${token}` } : {},
  });
}

const ctx = { params: Promise.resolve({}) };

describe("a route behind withAuth", () => {
  it("runs as before when the panel is not in maintenance (and never was read)", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const res = await guards.withAuth(handler)(await request("POST"), ctx);
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("refuses a change with 503 MAINTENANCE, and does not run", async () => {
    await maintenance.setMaintenance({ reason: "move", by: userId });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const handler = vi.fn(async () => Response.json({ ok: true }));
      const res = await guards.withAuth(handler)(await request(method), ctx);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "MAINTENANCE" });
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it("still reads", async () => {
    await maintenance.setMaintenance({ reason: "restored", by: null });
    for (const method of ["GET", "HEAD"]) {
      const handler = vi.fn(async () => new Response(null, { status: 204 }));
      const res = await guards.withAuth(handler)(await request(method), ctx);
      expect(res.status).toBe(204);
    }
  });

  it("answers 401 before it says anything of maintenance", async () => {
    await maintenance.setMaintenance({ reason: "move", by: userId });
    const res = await guards.withAuth(vi.fn())(await request("POST", false), ctx);
    expect(res.status).toBe(401);
  });

  it("lets a route that is part of the move through", async () => {
    await maintenance.setMaintenance({ reason: "move", by: userId });
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const res = await guards.withAuth(handler, { duringMaintenance: true })(await request("POST"), ctx);
    expect(res.status).toBe(200);
  });

  it("checks maintenance in withPermission too, after the permission", async () => {
    await maintenance.setMaintenance({ reason: "move", by: userId });
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const denied = await guards.withPermission("nodes.manage", handler)(await request("POST"), ctx);
    expect(denied.status).toBe(403);
    const refused = await guards.withPermission("admin.system", handler)(await request("POST"), ctx);
    expect(refused.status).toBe(503);
    const passed = await guards.withPermission("admin.system", handler, { duringMaintenance: true })(
      await request("POST"),
      ctx,
    );
    expect(passed.status).toBe(200);
  });
});

describe("the maintenance state", () => {
  it("is read from the database at start, and kept", async () => {
    await PanelMoveModel.create({
      key: "panel",
      maintenance: { since: new Date("2026-12-06T10:00:00Z"), reason: "restored", by: null },
    });
    expect(maintenance.maintenanceNow()).toBeNull();
    await maintenance.loadMaintenance();
    expect(maintenance.maintenanceNow()).toMatchObject({ reason: "restored" });
    expect(maintenance.getMaintenanceNotice()).toEqual({ since: "2026-12-06T10:00:00.000Z", reason: "restored" });
  });

  it("ends in the database and here at once", async () => {
    await maintenance.setMaintenance({ reason: "move", by: userId });
    await maintenance.setMaintenance(null);
    expect(maintenance.maintenanceNow()).toBeNull();
    maintenance.forgetMaintenance();
    await maintenance.loadMaintenance();
    expect(maintenance.maintenanceNow()).toBeNull();
    expect((await PanelMoveModel.findOne({ key: "panel" }).lean())?.maintenance).toBeNull();
  });

  it("refuses changes while it could not be read yet, until a read succeeds", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const findOne = vi.spyOn(PanelMoveModel, "findOne").mockImplementationOnce(() => {
      throw new Error("The database is not reachable");
    });
    try {
      await maintenance.loadMaintenance();
      expect(findOne).toHaveBeenCalledOnce();

      const handler = vi.fn(async () => Response.json({ ok: true }));
      const refused = await guards.withAuth(handler)(await request("POST"), ctx);
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ code: "MAINTENANCE", error: expect.stringMatching(/could not read whether it is in maintenance/) });
      expect(handler).not.toHaveBeenCalled();
      expect(() => maintenance.assertNotInMaintenance()).toThrow(/could not read whether it is in maintenance/);
      expect(maintenance.maintenanceResponse()?.status).toBe(503);
      // Reading goes on.
      expect((await guards.withAuth(handler)(await request("GET"), ctx)).status).toBe(200);

      // The retry reads it: changes go on.
      await maintenance.loadMaintenance();
      expect((await guards.withAuth(handler)(await request("POST"), ctx)).status).toBe(200);
      expect(maintenance.maintenanceResponse()).toBeNull();
    } finally {
      findOne.mockRestore();
      quiet.mockRestore();
      maintenance.forgetMaintenance();
    }
  });

  it("goes on once maintenance is set or ended here, even before a read succeeded", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const findOne = vi.spyOn(PanelMoveModel, "findOne").mockImplementationOnce(() => {
      throw new Error("The database is not reachable");
    });
    try {
      await maintenance.loadMaintenance();
      expect(maintenance.maintenanceResponse()?.status).toBe(503);
      await maintenance.setMaintenance(null);
      expect(maintenance.maintenanceResponse()).toBeNull();
      expect(() => maintenance.assertNotInMaintenance()).not.toThrow();
    } finally {
      findOne.mockRestore();
      quiet.mockRestore();
      maintenance.forgetMaintenance();
    }
  });

  it("throws a 503 with the reason's text", async () => {
    await maintenance.setMaintenance({ reason: "move", by: userId });
    expect(() => maintenance.assertNotInMaintenance()).toThrow(/maintenance/);
    try {
      maintenance.assertNotInMaintenance();
    } catch (err) {
      expect(err).toMatchObject({ statusCode: 503, code: "MAINTENANCE" });
    }
  });
});
