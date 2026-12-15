import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// A panel restored onto a machine where a runner runs already: that runner is
// the machine's host, and the panel's own host takes no servers
// (AETHERA_LOCAL_HOST=off). Without the switch nothing changes.

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let hosts: typeof import("@/lib/hosts");

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  hosts = await import("@/lib/hosts");
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

afterEach(() => {
  delete process.env.AETHERA_LOCAL_HOST;
});

describe("the panel's own host", () => {
  it("is offered and taken as before without the switch", async () => {
    expect(hosts.localHostOff()).toBe(false);
    expect((await nodes.hostsOpenTo("alpha")).map((h) => h.id)).toEqual(["local"]);
    expect(await nodes.placementFor("alpha", undefined)).toBeUndefined();
    expect(await nodes.placementFor("alpha", "local")).toBeUndefined();
  });

  it("is neither offered nor taken when switched off", async () => {
    process.env.AETHERA_LOCAL_HOST = "off";
    expect(hosts.localHostOff()).toBe(true);
    expect((await nodes.hostsOpenTo("alpha")).map((h) => h.id)).toEqual([]);
    await expect(nodes.placementFor("alpha", undefined)).rejects.toMatchObject({ statusCode: 409 });
    await expect(nodes.placementFor("alpha", "local")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("is said to be switched off on the node page's row of this machine, and only then", async () => {
    expect((await nodes.localHostRow()).switchedOff).toBe(false);
    process.env.AETHERA_LOCAL_HOST = "off";
    expect((await nodes.localHostRow()).switchedOff).toBe(true);
  });

  it("takes only the word off", async () => {
    process.env.AETHERA_LOCAL_HOST = "on";
    expect(hosts.localHostOff()).toBe(false);
    process.env.AETHERA_LOCAL_HOST = " OFF ";
    expect(hosts.localHostOff()).toBe(true);
  });
});
