import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, imageExists } from "@pruefertit/docker-orchestrator";
import { createLocalHost } from "@/host/local";
import { CONTAINER_RUNNING_TEXT, isContainerNotFound } from "@/host/errors";

// Removing a container only if it is stopped, against a real Docker: what
// Docker refuses, and in which words, is Docker's. Not part of the normal
// run: it starts containers. Run it with
//
//   NODES_TEST_DOCKER=1 npx vitest run src/__tests__/host/container-removal.docker.test.ts
//
// It pulls nothing: NODES_TEST_IMAGE (default node:22-alpine) must be on the
// machine and have `node` in it. Every container it makes is named
// nodes-test-removal-… and is removed again.

const ENABLED = !!process.env.NODES_TEST_DOCKER;
const IMAGE = process.env.NODES_TEST_IMAGE ?? "node:22-alpine";
const SOCKET =
  process.env.NODES_TEST_DOCKER_SOCKET ??
  (process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock");

type Docker = Awaited<ReturnType<typeof createClient>>["docker"];

describe.skipIf(!ENABLED)("removing a container only if it is stopped, against a real Docker", () => {
  let docker: Docker;
  let host: ReturnType<typeof createLocalHost>;
  const made: string[] = [];
  const script: Record<string, string> = {
    stays: "setTimeout(() => {}, 120000)",
    fails: "process.exit(1)",
  };

  async function container(name: string, runs: keyof typeof script, restart = "no") {
    const c = await docker.createContainer({
      name: `nodes-test-removal-${process.pid}-${name}`,
      Image: IMAGE,
      Entrypoint: ["node", "-e", script[runs]],
      Cmd: [],
      HostConfig: { RestartPolicy: { Name: restart } },
    });
    made.push(c.id);
    await c.start();
    return c;
  }
  const remove = (id: string) => host.containers.remove(id, { mode: "stopped" });
  const refused = { code: "REFUSED", message: CONTAINER_RUNNING_TEXT };

  beforeAll(async () => {
    ({ docker } = await createClient({ socketPath: SOCKET }));
    if (!(await imageExists(docker, IMAGE))) {
      throw new Error(`The image ${IMAGE} is not on this machine, and this test pulls nothing`);
    }
    host = createLocalHost({
      docker: {
        getDockerClient: (async () => docker) as never,
        getOrchestrator: (async () => {
          throw new Error("not used");
        }) as never,
      },
      storage: {} as never,
      portProbe: { image: async () => null },
    });
  }, 30_000);

  afterAll(async () => {
    for (const id of made) {
      await docker
        .getContainer(id)
        .remove({ force: true })
        .catch(() => {});
    }
  }, 60_000);

  it("keeps one that runs, and one that is paused, and removes it once it is stopped", async () => {
    const c = await container("runs", "stays");
    await expect(remove(c.id)).rejects.toMatchObject(refused);

    await c.pause();
    await expect(remove(c.id)).rejects.toMatchObject(refused);
    expect((await c.inspect()).State.Paused).toBe(true);
    await c.unpause();

    await c.kill();
    await c.wait();
    await remove(c.id);
    const gone = await c.inspect().catch((err: unknown) => err);
    expect(isContainerNotFound(gone)).toBe(true);
  }, 60_000);

  it("keeps one that Docker is starting again", async () => {
    const c = await container("restarts", "fails", "always");
    const end = Date.now() + 30_000;
    while (!(await c.inspect()).State.Restarting) {
      if (Date.now() > end) throw new Error("Docker never restarted the container");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await expect(remove(c.id)).rejects.toMatchObject(refused);
    expect((await c.inspect()).State.Status).toMatch(/^(restarting|running)$/);
  }, 60_000);

  it("says that one is gone", async () => {
    const gone = await remove("nodes-test-removal-nothing").catch((err: unknown) => err);
    expect(isContainerNotFound(gone)).toBe(true);
  }, 30_000);
});
