import { describe, it, expect } from "vitest";
import { HostError } from "@/host/errors";
import { createHandlers } from "@/host/runner/handlers";
import { RunningJobs, trackJobs } from "@/host/runner/jobs";
import { RunnerStreams } from "@/host/runner/streams";
import type { BackupJob, BackupJobResult, Host, ServerRef } from "@/host/types";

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
      runJob: async (job: BackupJob): Promise<BackupJobResult> => {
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

  it("is named by the runner only as ids, and the order takes no fields", async () => {
    const handlers = createHandlers({ host: trackJobs(stubHost(Promise.resolve()).host, new RunningJobs()), streams: new RunnerStreams(), jobs: new RunningJobs() });
    expect(await refusal(handlers["backups.running"]({ all: true }))).toMatch(/REFUSED|field/i);
  });
});
