import { describe, it, expect, vi } from "vitest";
import type { ModuleManifest } from "@/lib/api/types";

// After a move of the panel a module's container is made again from its
// stored settings. A module whose image is built here takes the image that
// came in the bundle; only when that is missing is it rebuilt from its
// repository (and its version may then have changed).

vi.mock("@/lib/db/connection", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/db/models/installed-module", () => ({ InstalledModuleModel: {} }));

import { resolveModuleImage } from "@/lib/services/module-manager.service";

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
    const r = await resolveModuleImage(pulled, { reuseLocalImage: true }, { has: async () => true, build });
    expect(r).toEqual({ imageName: "ghcr.io/x/discord:2.0.0", imageTag: "latest", builtLocally: false, how: "pulled" });
    expect(build).not.toHaveBeenCalled();
  });
});
