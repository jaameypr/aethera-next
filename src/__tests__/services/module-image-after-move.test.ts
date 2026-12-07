import { describe, it, expect, vi } from "vitest";
import type { ModuleManifest } from "@/lib/api/types";

// After a move of the panel a module's container is made again from its
// stored settings. A module whose image is built here takes the image that
// came in the bundle; only when that is missing is it rebuilt from its
// repository (and its version may then have changed). A module that names
// its image takes the one that is here the same way, and is pulled again
// only when it is not.

vi.mock("@/lib/db/connection", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/db/models/installed-module", () => ({ InstalledModuleModel: {} }));

import { buildContainerConfig, Orchestrator } from "@pruefertit/docker-orchestrator";
import { pulledImageRef, resolveModuleImage } from "@/lib/services/module-manager.service";

const built = { id: "stats", version: "1.4.0", docker: { build: { repository: "https://git.example/stats" } } } as unknown as ModuleManifest;
const pulled = { id: "discord", version: "2.0.0", docker: { image: "ghcr.io/x/discord:2.0.0" } } as unknown as ModuleManifest;

describe("the image a module's container is made from", () => {
  it("is built from the repository as before, unless told to reuse one", async () => {
    const build = vi.fn(async () => {});
    const has = vi.fn(async () => true);
    const r = await resolveModuleImage(built, {}, { has, build });
    expect(r).toEqual({ imageName: "aethera-mod-stats", imageTag: "1.4.0", builtLocally: true, how: "rebuilt" });
    expect(build).toHaveBeenCalledOnce();
    expect(has).not.toHaveBeenCalled();
  });

  it("takes the image that is here after a move, without building", async () => {
    const build = vi.fn(async () => {});
    const has = vi.fn(async (ref: string) => ref === "aethera-mod-stats:1.4.0");
    const r = await resolveModuleImage(built, { reuseLocalImage: true }, { has, build });
    expect(r).toMatchObject({ imageName: "aethera-mod-stats", imageTag: "1.4.0", builtLocally: true, how: "image" });
    expect(build).not.toHaveBeenCalled();
  });

  it("rebuilds after a move when the image is not here", async () => {
    const build = vi.fn(async () => {});
    const r = await resolveModuleImage(built, { reuseLocalImage: true }, { has: async () => false, build });
    expect(r.how).toBe("rebuilt");
    expect(build).toHaveBeenCalledWith("aethera-mod-stats", "1.4.0", built.docker!.build);
  });

  it("pulls a module that names its image, as before", async () => {
    const build = vi.fn(async () => {});
    const has = vi.fn(async () => true);
    const r = await resolveModuleImage(pulled, {}, { has, build });
    expect(r).toEqual({ imageName: "ghcr.io/x/discord:2.0.0", imageTag: "latest", builtLocally: false, how: "pulled" });
    expect(build).not.toHaveBeenCalled();
    expect(has).not.toHaveBeenCalled();
  });

  it("takes a pulled module's image that is here after a move, under the ref the container is made from", async () => {
    const build = vi.fn(async () => {});
    const has = vi.fn(async (ref: string) => ref === "ghcr.io/x/discord:latest");
    const r = await resolveModuleImage(pulled, { reuseLocalImage: true }, { has, build });
    expect(r).toEqual({ imageName: "ghcr.io/x/discord:2.0.0", imageTag: "latest", builtLocally: false, how: "image" });
    expect(has).toHaveBeenCalledWith("ghcr.io/x/discord:latest");
    expect(build).not.toHaveBeenCalled();
  });

  it("pulls a module's image after a move only when it is not here", async () => {
    const build = vi.fn(async () => {});
    const r = await resolveModuleImage(pulled, { reuseLocalImage: true }, { has: async () => false, build });
    expect(r).toEqual({ imageName: "ghcr.io/x/discord:2.0.0", imageTag: "latest", builtLocally: false, how: "pulled" });
    expect(build).not.toHaveBeenCalled();
  });
});

describe("the ref a pulled module's container is made from", () => {
  // As the module manager deploys a module's container.
  const DEPLOY = { restartPolicy: "unless-stopped" as const, stopTimeout: 30 };

  it.each(["ghcr.io/x/discord:2.0.0", "ghcr.io/x/discord", "redis:7"])("is the orchestrator's for %s", (image) => {
    const { config } = buildContainerConfig({ ...DEPLOY, name: "aethera-mod-x", image, tag: "latest" });
    expect(pulledImageRef(image, "latest")).toBe(config.Image);
  });

  it("is not pulled by the deploy when it is here", async () => {
    const ref = pulledImageRef("ghcr.io/x/discord:2.0.0", "latest");
    const inspected: string[] = [];
    const pull = vi.fn(async () => {
      throw new Error("pulled");
    });
    const docker = {
      getImage: (name: string) => ({
        inspect: async () => {
          inspected.push(name);
          if (name !== ref) throw Object.assign(new Error("No such image"), { statusCode: 404 });
          return {};
        },
      }),
      pull,
      createContainer: async () => {
        throw new Error("made no container");
      },
    };
    const orchestrator = new Orchestrator(docker as never, { circuitBreaker: false });
    await expect(
      orchestrator.deploy({ ...DEPLOY, name: "aethera-mod-discord", image: "ghcr.io/x/discord:2.0.0", tag: "latest" }),
    ).rejects.toThrow(/made no container/);
    expect(inspected).toEqual([ref]);
    expect(pull).not.toHaveBeenCalled();
  });
});
