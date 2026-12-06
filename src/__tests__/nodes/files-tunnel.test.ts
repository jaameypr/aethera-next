import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { guardHost } from "@/host/guard";
import { createLocalHost } from "@/host/local";
import type { Host, ServerRef } from "@/host/types";
import { TestPanel, runnerRoutes } from "./harness/test-panel";

// A large upload and download between the panel and a node through a
// Cloudflare quick tunnel (trycloudflare.com), compared by checksum, with a
// broken connection on the way each time. The panel is the real runner
// handlers served by this process, the runner runs in this process, and the
// tunnel carries only random bytes of a throwaway server. Opt in; it needs
// cloudflared and the internet, sends about 200 MiB up and down, and stops
// the tunnel at the end:
//
//   NODES_TEST_TUNNEL=1 npx vitest run src/__tests__/nodes/files-tunnel.test.ts

const ENABLED = process.env.NODES_TEST_TUNNEL === "1";
const MiB = 1024 * 1024;
const SIZE = 100 * MiB;
const OWNER = new mongoose.Types.ObjectId().toString();

let mongo: MongoMemoryServer;
let root: string;
let panel: TestPanel;
let tunnel: ChildProcess | null = null;
let panelUrl = "";
const stop = new AbortController();
const said: string[] = [];

let nodes: typeof import("@/lib/nodes/node.service");
let presence: typeof import("@/lib/nodes/presence");
let outbox: typeof import("@/lib/nodes/outbox");
let hosts: typeof import("@/lib/hosts");
let nodeId = "";
let data = "";

async function until(what: string, check: () => Promise<boolean> | boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${ms / 1000} s. The runner said:\n${said.join("\n")}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** The node's host: this machine's, on its own folder, behind the runner's guard. */
function nodeHost(folder: string): Host {
  const dirOf = (projectKey: string, identifier: string) => path.join(folder, `${projectKey}-${identifier}`);
  const local = createLocalHost({
    docker: {} as never,
    storage: {
      getDataDir: () => folder,
      getBackupDir: () => path.join(folder, "backups"),
      getUploadDir: () => path.join(folder, "uploads"),
      getServerDataPath: dirOf,
      resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
      ensureServerDir: async (projectKey, identifier) => {
        await mkdir(dirOf(projectKey, identifier), { recursive: true });
      },
      deleteServerDir: async (projectKey, identifier) => {
        await rm(dirOf(projectKey, identifier), { recursive: true, force: true });
      },
      getServerDirSize: async () => 0,
    },
  });
  return guardHost({ ...local, ports: { check: async () => ({ status: "free" }) } });
}

/** The quick tunnel's address, once cloudflared has said it and it answers. */
async function openTunnel(port: number): Promise<string> {
  const child = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  tunnel = child;
  const url = await new Promise<string>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`no tunnel address:\n${out}`)), 60_000);
    const look = (chunk: Buffer) => {
      out += chunk.toString();
      const found = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(out);
      if (found) {
        clearTimeout(timer);
        resolve(found[0]);
      }
    };
    child.stdout!.on("data", look);
    child.stderr!.on("data", look);
    child.once("exit", (code) => reject(new Error(`cloudflared ended (${code}):\n${out}`)));
  });
  // The address takes a moment to be known.
  await until(
    "the tunnel answers",
    async () => {
      try {
        const res = await fetch(`${url}/api/runner/heartbeat`, { method: "POST", signal: AbortSignal.timeout(10_000) });
        return res.status !== 530 && res.status !== 502;
      } catch {
        return false;
      }
    },
    120_000,
  );
  return url;
}

function source(size: number, sum: ReturnType<typeof createHash>): ReadableStream<Uint8Array> {
  const block = randomBytes(MiB);
  let made = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (made >= size) return controller.close();
      const chunk = Buffer.from(block);
      chunk.writeUInt32BE(made / MiB, 0);
      made += chunk.byteLength;
      sum.update(chunk);
      controller.enqueue(chunk);
    },
  });
}

async function fileSum(file: string): Promise<string> {
  const sum = createHash("sha256");
  for await (const chunk of createReadStream(file)) sum.update(chunk as Buffer);
  return sum.digest("hex");
}

const piece = (method: string, index: number) => (m: string, p: string) =>
  m === method && new RegExp(`^/api/runner/bulk/[^/]+/${index}$`).test(p);

describe.skipIf(!ENABLED)("files of a node server through a Cloudflare quick tunnel", () => {
  beforeAll(async () => {
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    root = await mkdtemp(path.join(os.tmpdir(), "nodes-test-tunnel-"));
    process.env.AETHERA_DATA_DIR = path.join(root, "panel");
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    presence = await import("@/lib/nodes/presence");
    outbox = await import("@/lib/nodes/outbox");
    hosts = await import("@/lib/hosts");
    const { ProjectModel } = await import("@/lib/db/models/project");
    await ProjectModel.create({ name: "Proj", key: "proj", owner: OWNER, members: [] });

    const port = 18_000 + Math.floor(Math.random() * 2_000);
    panel = new TestPanel({ host: "127.0.0.1", port, routes: await runnerRoutes() });
    await panel.start();
    panelUrl = await openTunnel(port);
    process.env.APP_PUBLIC_URL = panelUrl;

    const added = await nodes.addNode("tunnel", OWNER);
    nodeId = added.nodeId;
    const stateDir = path.join(root, "runner");
    await mkdir(stateDir, { recursive: true });
    const { enroll } = await import("@/host/runner/enroll");
    await enroll({ panelUrl, token: added.token, stateDir });
    data = path.join(root, "node");
    await mkdir(data, { recursive: true });
    const { runRunner } = await import("@/host/runner/runner");
    void runRunner({ stateDir, host: nodeHost(data), signal: stop.signal, log: (line) => said.push(line), bootId: async () => null });
    await until("the runner is online", () => presence.isOnline(nodeId) && !presence.isFresh(nodeId), 120_000);
  }, 5 * 60_000);

  afterAll(async () => {
    stop.abort();
    tunnel?.kill();
    await panel?.stop();
    presence?.forgetAll();
    outbox?.dropAll();
    await mongoose.disconnect();
    await mongo?.stop();
    await rm(root, { recursive: true, force: true }).catch(() => {});
    delete process.env.AETHERA_DATA_DIR;
    delete process.env.APP_PUBLIC_URL;
  }, 60_000);

  it("moves 100 MiB to the node and back, whole, with a broken connection each way", async () => {
    const host = hosts.hostFor({ host: nodeId });
    const ref: ServerRef = { id: new mongoose.Types.ObjectId().toString(), projectKey: "proj", identifier: "tunnel" };
    await mkdir(path.join(data, "proj-tunnel"), { recursive: true });

    // To the node: the panel drops one fetch before it sees it, another after
    // it handed the piece out.
    panel.cutOnce(piece("GET", 2), "before");
    panel.cutOnce(piece("GET", 5), "after");
    const sent = createHash("sha256");
    await host.files.uploadStream(ref, "big.bin", source(SIZE, sent));
    const sum = sent.digest("hex");
    expect(panel.cutsLeft).toBe(0);
    expect(await fileSum(path.join(data, "proj-tunnel", "big.bin"))).toBe(sum);

    // From the node: one piece dropped before the panel takes it, another after.
    panel.cutOnce(piece("PUT", 3), "before");
    panel.cutOnce(piece("PUT", 8), "after");
    const down = await host.files.download(ref, "big.bin");
    expect(down.size).toBe(SIZE);
    const got = createHash("sha256");
    let bytes = 0;
    const reader = down.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got.update(value);
      bytes += value.byteLength;
    }
    expect(panel.cutsLeft).toBe(0);
    expect(bytes).toBe(SIZE);
    expect(got.digest("hex")).toBe(sum);
  }, 20 * 60_000);
});
