import { describe, it, expect } from "vitest";
import { HostError } from "@/host/errors";
import { createHandlers } from "@/host/runner/handlers";
import { RunningJobs, trackJobs } from "@/host/runner/jobs";
import { RunnerStreams } from "@/host/runner/streams";
import { ORDER_RESULTS } from "@/host/protocol/messages";
import type { BackupJob, BackupJobResult, BackupProgress, Host, ServerRef } from "@/host/types";

// While a backup is restored into a server on the node, nothing creates,
// deploys or starts that server's container there: not the panel's order,
// not the runner's own start after a boot or a crash. The runner says which
// jobs run, so the panel gives a server free only when its restore has ended.

const SERVER: ServerRef = { id: "65f000000000000000000001", projectKey: "proj", identifier: "survival" };
const OTHER: ServerRef = { id: "65f000000000000000000002", projectKey: "proj", identifier: "creative" };
const CONTAINERS: Record<string, ServerRef> = { c1: SERVER, c2: OTHER };
const STREAM = "abcdefghijklmnopqrstuv";

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** Has the job under way say how far it is. */
const say: { progress: (p: BackupProgress) => void } = { progress: () => {} };

function stubHost(work: Promise<void>) {
  const started: string[] = [];
  const deployed: string[] = [];
  const host = {
    containers: {
      inspect: async (id: string) => {
        const server = CONTAINERS[id];
        if (!server) return null;
        return {
          id,
          state: { running: false },
          labels: { "aethera.type": "minecraft", "aethera.project": server.projectKey, "aethera.identifier": server.identifier },
        };
      },
      start: async (id: string) => {
        started.push(id);
      },
      deploy: async (server: ServerRef) => {
        deployed.push(server.identifier);
        return { containerId: `new-${server.identifier}` };
      },
    },
    backups: {
      runJob: async (job: BackupJob, sink?: { onProgress?: (p: BackupProgress) => void }): Promise<BackupJobResult> => {
        say.progress = (p) => sink?.onProgress?.(p);
        await work;
        return job.type === "backup:create"
          ? { type: "backup:create", location: `${job.server.id}/${job.filename}`, size: 1 }
          : { type: "backup:restore" };
      },
      restore: async () => {
        await work;
      },
      create: async (server: ServerRef, filename: string) => {
        await work;
        return { location: `${server.id}/${filename}`, size: 1 };
      },
    },
  } as unknown as Host;
  return { host, started, deployed };
}

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err instanceof HostError ? `${err.code}: ${err.message}` : String(err);
  }
  return "nothing thrown";
};

describe("a server being restored into on the node", () => {
  it("has no container started or deployed, by order or by the runner itself, until the restore has ended", async () => {
    const g = gate();
    const stub = stubHost(g.opened);
    const jobs = new RunningJobs();
    const host = trackJobs(stub.host, jobs);
    const handlers = createHandlers({ host, streams: new RunnerStreams(), jobs });

    const restore = handlers["backups.runJob"]({
      job: { type: "backup:restore", server: SERVER, location: `${SERVER.id}/a.tar.gz`, components: ["world"] },
      stream: STREAM,
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(await refusal(handlers["containers.start"]({ containerId: "c1" }))).toMatch(/^REFUSED: .*being restored/);
    expect(await refusal(handlers["containers.deploy"]({ server: SERVER, spec: {} }))).toMatch(/^REFUSED: .*being restored/);
    // What the runner does alone (a start after a boot, after a crash) goes through the same host.
    expect(await refusal(host.containers.start("c1"))).toMatch(/^REFUSED/);
    expect(stub.started).toEqual([]);
    expect(stub.deployed).toEqual([]);
    // Another server is not held back.
    await handlers["containers.start"]({ containerId: "c2" });
    expect(stub.started).toEqual(["c2"]);
    expect(await handlers["backups.running"]({})).toEqual({ restores: [SERVER.id], creates: [] });

    g.open();
    await restore;
    await handlers["containers.start"]({ containerId: "c1" });
    expect(stub.started).toEqual(["c2", "c1"]);
    expect(await handlers["backups.running"]({})).toEqual({ restores: [], creates: [] });
  });

  it("is held back as well while a restore ordered directly runs, and a backup made is named as running", async () => {
    const g = gate();
    const stub = stubHost(g.opened);
    const jobs = new RunningJobs();
    const host = trackJobs(stub.host, jobs);
    const handlers = createHandlers({ host, streams: new RunnerStreams(), jobs });

    const restore = handlers["backups.restore"]({ server: SERVER, location: `${SERVER.id}/a.tar.gz` });
    const made = handlers["backups.create"]({ server: OTHER, filename: "b.tar.gz", components: ["world"] });
    await new Promise((r) => setTimeout(r, 10));

    expect(await refusal(host.containers.start("c1"))).toMatch(/^REFUSED/);
    expect(await handlers["backups.running"]({})).toEqual({ restores: [SERVER.id], creates: [OTHER.id] });

    g.open();
    await Promise.all([restore, made]);
    expect(await handlers["backups.running"]({})).toEqual({ restores: [], creates: [] });
  });

  it("is given free when the restore fails", async () => {
    const jobs = new RunningJobs();
    const stub = stubHost(Promise.reject(new Error("broken archive")));
    const host = trackJobs(stub.host, jobs);
    await expect(host.backups.restore(SERVER, `${SERVER.id}/a.tar.gz`)).rejects.toThrow("broken archive");
    await host.containers.start("c1");
    expect(stub.started).toEqual(["c1"]);
  });

  it("is answered for while the restore runs: how far it is now, whatever became of the panel that ordered it", async () => {
    const g = gate();
    const jobs = new RunningJobs();
    const streams = new RunnerStreams();
    const handlers = createHandlers({ host: trackJobs(stubHost(g.opened).host, jobs), streams, jobs });
    const ask = async (serverId = SERVER.id) =>
      ORDER_RESULTS["backups.progress"](await handlers["backups.progress"]({ serverId }));
    expect(await ask()).toBeNull();

    const restore = handlers["backups.runJob"]({
      job: { type: "backup:restore", server: SERVER, location: `${SERVER.id}/a.tar.gz`, components: ["world"] },
      stream: STREAM,
    });
    await new Promise((r) => setTimeout(r, 10));
    // It runs, and has said nothing yet.
    expect(await ask()).toEqual({ progress: null });
    say.progress({ percent: 20, message: "Extracting config" });
    say.progress({ percent: 63.5, message: "Extracting world" });
    expect(await ask()).toEqual({ progress: { percent: 63.5, message: "Extracting world" } });
    // The panel that followed it is gone: its stream is stopped, the job goes on.
    streams.stop(STREAM);
    say.progress({ percent: 250, message: `Extracting\u0007 ${"x".repeat(400)}` });
    const now = (await ask()) as { progress: BackupProgress };
    expect(now.progress.percent).toBe(100);
    expect(now.progress.message).toHaveLength(200);
    expect(now.progress.message).not.toContain("\u0007");
    say.progress({ percent: Number.NaN, message: "Extracting world" });
    expect(await ask()).toEqual({ progress: { percent: 0, message: "Extracting world" } });
    expect(await ask(OTHER.id)).toBeNull();

    g.open();
    await restore;
    expect(await ask()).toBeNull();
  });

  it("is answered for only as a restore: a backup that is made of the server is none", async () => {
    const g = gate();
    const jobs = new RunningJobs();
    const handlers = createHandlers({ host: trackJobs(stubHost(g.opened).host, jobs), streams: new RunnerStreams(), jobs });
    const made = handlers["backups.runJob"]({
      job: { type: "backup:create", server: SERVER, filename: "a.tar.gz", components: ["world"] },
      stream: STREAM,
    });
    await new Promise((r) => setTimeout(r, 10));
    say.progress({ percent: 10, message: "Archiving" });
    expect(await handlers["backups.progress"]({ serverId: SERVER.id })).toBeNull();
    g.open();
    await made;
  });

  it.each([
    ["no server", {}],
    ["a field more", { serverId: SERVER.id, all: true }],
    ["a server that is no id", { serverId: "../x" }],
    ["an id that is no text", { serverId: 5 }],
    ["more than one id", { serverId: [SERVER.id] }],
  ])("is asked for with the id of one server and nothing else: not with %s", async (_what, args) => {
    const handlers = createHandlers({ host: stubHost(Promise.resolve()).host, streams: new RunnerStreams(), jobs: new RunningJobs() });
    expect(await refusal(handlers["backups.progress"](args))).toMatch(/^REFUSED/);
  });

  it("is named by the runner only as ids, and the order takes no fields", async () => {
    const handlers = createHandlers({ host: trackJobs(stubHost(Promise.resolve()).host, new RunningJobs()), streams: new RunnerStreams(), jobs: new RunningJobs() });
    expect(await refusal(handlers["backups.running"]({ all: true }))).toMatch(/REFUSED|field/i);
  });
});
