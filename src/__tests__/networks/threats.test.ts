import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { activeCloudnetNode, cookieFor, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// Who gets through which door (#65), over every route file there is, so that
// a new one is asked the same: what a taken-over VM holds opens the runner's
// routes and no other, a login opens none of the runner's, and the pages of
// all nodes are for who may manage nodes, whatever they are in a network.

setUpNetworkDb();

type Handler = (req: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
interface Door {
  route: string;
  method: string;
  handler: Handler;
}

const API = path.join(process.cwd(), "src", "app", "api");
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

/** The routes anyone may call, and what they ask for instead of a login. */
const WITHOUT_LOGIN: Record<string, string> = {
  "auth/login": "a name and a password",
  "auth/logout": "nothing: it ends the caller's own login",
  "auth/refresh": "a refresh token",
  setup: "a panel without any user",
  "nodes/install.sh": "nothing: the script holds no secret",
  "backups/callback": "the module's own secret",
  "discord/callback/command": "the module's own secret",
  "discord/internal/servers/[id]/logs": "the module's own secret",
};
/** How a runner comes to a session: with a token, or by its key. */
const BEGINS_A_SESSION = ["runner/enroll", "runner/session", "runner/session/challenge"];

let all: Door[];
let f: NetworkFixture;
let node: string;

beforeAll(async () => {
  const files = readdirSync(API, { recursive: true, encoding: "utf-8" }).filter((file) => /(^|[\\/])route\.[jt]sx?$/.test(file));
  all = [];
  for (const file of files) {
    const exports = (await import(/* @vite-ignore */ pathToFileURL(path.join(API, file)).href)) as Record<string, Handler>;
    const route = path.dirname(file).split(path.sep).join("/");
    for (const method of METHODS) if (method in exports) all.push({ route, method, handler: exports[method] });
  }
}, 120_000);

beforeEach(async () => {
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "vm-a");
});

const under = (...folders: string[]) => all.filter(({ route }) => folders.includes(route.split("/")[0]));

/** What each door answers to a call with these headers, about the network and its node: "GET nodes: 200". */
async function answers(doors: Door[], headers: Record<string, string>): Promise<string[]> {
  const params = { key: f.key, nodeId: node, id: node, userId: f.users.viewer, name: "Survival-1" };
  const said: string[] = [];
  for (const { route, method, handler } of doors) {
    const body = method === "GET" || method === "HEAD" ? undefined : "{}";
    const req = new NextRequest("https://panel.example.com/api", { method, headers: { "content-type": "application/json", ...headers }, body });
    const others = Object.fromEntries([...route.matchAll(/\[(?:\.\.\.)?(\w+)\]/g)].map(([, name]) => [name, new mongoose.Types.ObjectId().toString()]));
    const res = await handler(req, { params: Promise.resolve({ ...others, ...params }) });
    said.push(`${method} ${route}: ${res.status}`);
    await res.body?.cancel();
  }
  return said;
}
const each = (doors: Door[], status: number) => doors.map(({ route, method }) => `${method} ${route}: ${status}`);

describe("what a taken-over VM holds", () => {
  it("opens no route but the runner's: its session is no login, in a header or as a cookie", async () => {
    const { openSession } = await import("@/lib/nodes/sessions");
    const { NodeModel } = await import("@/lib/db/models/node");
    const { token } = openSession(node, (await NodeModel.findById(node).lean())!.publicKey!, "a".repeat(43));
    const held = { authorization: `Bearer ${token}`, "x-aethera-node": node, cookie: `access_token=${token}; refresh_token=${token}` };
    // It is a good one, where it belongs.
    const heartbeat = all.filter(({ route }) => route === "runner/heartbeat");
    expect(await answers(heartbeat, held)).toEqual(["POST runner/heartbeat: 200"]);

    const doors = all.filter(({ route }) => !route.startsWith("runner/") && !(route in WITHOUT_LOGIN));
    expect(doors.length).toBeGreaterThan(150);
    expect(await answers(doors, held)).toEqual(each(doors, 401));
  }, 60_000);
});

describe("the runner's routes", () => {
  it("take no login, also not that of an admin of everything: only a runner's session, or what begins one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const doors = under("runner");
    const inside = doors.filter(({ route }) => !BEGINS_A_SESSION.includes(route));
    expect(inside.length).toBeGreaterThan(7);
    for (const headers of [{}, { cookie: await cookieFor(f.users.superadmin), "x-aethera-node": node }] as Record<string, string>[]) {
      expect(await answers(inside, headers)).toEqual(each(inside, 401));
      const begin = await answers(doors.filter((door) => !inside.includes(door)), headers);
      expect(begin.filter((line) => !/: 4\d\d$/.test(line))).toEqual([]);
    }
  });
});

describe("the pages of all nodes", () => {
  it("are for who may manage nodes: the owner of the node's network is no such person", async () => {
    const doors = under("nodes").filter(({ route }) => !(route in WITHOUT_LOGIN));
    expect(doors.length).toBeGreaterThan(15);
    expect(await answers(doors, {})).toEqual(each(doors, 401));
    expect(await answers(doors, { cookie: await cookieFor(f.users.owner) })).toEqual(each(doors, 403));
  });
});
