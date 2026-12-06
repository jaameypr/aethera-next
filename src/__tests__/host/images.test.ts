import { describe, it, expect, vi } from "vitest";
import { DEFAULT_SERVER_IMAGE, imageRepository, isAllowedImage, parseAllowedImages } from "@/host/rules/images";
import { guardHost } from "@/host/guard";
import type { Host } from "@/host/types";

// Which images a server may run: itzg/minecraft-server with any tag or
// digest, and the repositories AETHERA_ALLOWED_IMAGES adds. The panel checks
// new values with this rule; a node's guard checks every deploy and pull
// with its own list, so a node never runs an image it was not given leave for.

describe("the rule for images", () => {
  it("names the repository of a reference, whatever its tag, digest or registry port", () => {
    expect(imageRepository("itzg/minecraft-server")).toBe("itzg/minecraft-server");
    expect(imageRepository("itzg/minecraft-server:java21")).toBe("itzg/minecraft-server");
    expect(imageRepository(`itzg/minecraft-server@sha256:${"a".repeat(64)}`)).toBe("itzg/minecraft-server");
    expect(imageRepository("docker.io/itzg/minecraft-server:java21")).toBe("itzg/minecraft-server");
    expect(imageRepository("registry.example.com:5000/me/mc:1.0")).toBe("registry.example.com:5000/me/mc");
  });

  it("allows itzg/minecraft-server and the repositories added, nothing else", () => {
    const extra = parseAllowedImages(" ghcr.io/me/mc , registry.example.com:5000/me/mc,, not a name ;rm ");
    expect(extra).toEqual(["ghcr.io/me/mc", "registry.example.com:5000/me/mc"]);
    expect(isAllowedImage(DEFAULT_SERVER_IMAGE, [])).toBe(true);
    expect(isAllowedImage("itzg/minecraft-server:java8", [])).toBe(true);
    expect(isAllowedImage("ghcr.io/me/mc:2", extra)).toBe(true);
    expect(isAllowedImage("ghcr.io/me/mc", [])).toBe(false);
    expect(isAllowedImage("ghcr.io/me/mc-evil", extra)).toBe(false);
    expect(isAllowedImage("itzg/minecraft-server-evil", [])).toBe(false);
    expect(isAllowedImage("evil/itzg/minecraft-server", [])).toBe(false);
  });

  it("takes a reference only as Docker reads it: lowercase, nothing around it, a digest only as sha256", () => {
    // Docker reads a first part with an uppercase letter as a registry host.
    for (const ref of [
      "Itzg/minecraft-server",
      "ITZG/minecraft-server:java21",
      " itzg/minecraft-server ",
      "itzg/minecraft-server\n",
      "itzg/minecraft-server@x@evil.io/y",
      "itzg/minecraft-server@sha256:abc",
      `itzg/minecraft-server@sha512:${"a".repeat(64)}`,
    ]) {
      expect(isAllowedImage(ref, []), ref).toBe(false);
    }
    for (const ref of [
      "itzg/minecraft-server",
      "itzg/minecraft-server:java21",
      `itzg/minecraft-server@sha256:${"a".repeat(64)}`,
      "docker.io/itzg/minecraft-server",
    ]) {
      expect(isAllowedImage(ref, []), ref).toBe(true);
    }
  });

  it("leaves a list entry out that has an uppercase letter, rather than fold it", () => {
    expect(parseAllowedImages("Ghcr.io/me/mc, ghcr.io/me/other")).toEqual(["ghcr.io/me/other"]);
    expect(isAllowedImage("ghcr.io/me/mc", parseAllowedImages("Ghcr.io/me/mc"))).toBe(false);
  });
});

describe("a node's guard", () => {
  const SERVER = { id: "65f0000000000000000000a1", projectKey: "proj", identifier: "smp" };
  function inner() {
    return {
      containers: {
        deploy: vi.fn(async () => ({ containerId: "a".repeat(64), status: "running" })),
        pullImage: vi.fn(async () => {}),
      },
    } as unknown as Host & { containers: { deploy: ReturnType<typeof vi.fn>; pullImage: ReturnType<typeof vi.fn> } };
  }

  it("refuses to deploy or pull an image that is not allowed on it", async () => {
    const host = inner();
    const guarded = guardHost(host);
    for (const image of ["evil/miner", "ghcr.io/me/mc"]) {
      await expect(guarded.containers.deploy(SERVER, { preset: "minecraft", image, tag: "latest" })).rejects.toMatchObject({
        code: "REFUSED",
        message: expect.stringMatching(/image/i),
      });
      await expect(guarded.containers.pullImage(`${image}:latest`)).rejects.toMatchObject({ code: "REFUSED" });
    }
    expect(host.containers.deploy).not.toHaveBeenCalled();
    expect(host.containers.pullImage).not.toHaveBeenCalled();

    await guarded.containers.deploy(SERVER, { preset: "minecraft", image: DEFAULT_SERVER_IMAGE, tag: "java21" });
    expect(host.containers.deploy).toHaveBeenCalledTimes(1);
  });

  it("allows what its own list adds", async () => {
    const host = inner();
    const guarded = guardHost(host, { allowedImages: ["ghcr.io/me/mc"] });
    await guarded.containers.deploy(SERVER, { preset: "minecraft", image: "ghcr.io/me/mc", tag: "1" });
    await guarded.containers.pullImage("ghcr.io/me/mc:1");
    await expect(guarded.containers.deploy(SERVER, { preset: "minecraft", image: "evil/miner" })).rejects.toMatchObject({
      code: "REFUSED",
    });
  });
});
