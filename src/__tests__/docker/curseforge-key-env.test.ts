import { describe, it, expect, vi, afterEach } from "vitest";
import type { IServer } from "@/lib/db/models/server";

vi.mock("@/lib/docker/orchestrator", () => ({
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));

import { serverEnvFromDoc } from "@/lib/docker/helpers";

// Design 6.5, "Keys in a server's settings": the panel's CurseForge key goes
// into the environment of a CurseForge modpack server's container (itzg
// needs it to fetch the pack), and so to the node the server runs on. That
// key is readable inside every such container already and opens nothing of
// the panel: an accepted risk. This test keeps it where it is, and nowhere
// else.

const KEY = "test-curseforge-key-not-a-secret";

function server(overrides: Partial<IServer>): IServer {
  return {
    name: "MC",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    serverType: "paper",
    version: "1.21.4",
    port: 25565,
    rconPort: 25575,
    memory: 4096,
    env: {},
    properties: {},
    ...overrides,
  } as unknown as IServer;
}

afterEach(() => {
  delete process.env.CURSEFORGE_API_KEY;
});

describe("the panel's CurseForge key in a server's container (accepted risk)", () => {
  it("is given to a CurseForge modpack server only", () => {
    process.env.CURSEFORGE_API_KEY = KEY;
    const pack = serverEnvFromDoc(
      server({ serverType: "curseforge", packReference: { slug: "all-the-mods" } } as Partial<IServer>),
    );
    expect(pack.CF_API_KEY).toBe(KEY);

    for (const other of [
      server({ serverType: "paper" }),
      server({ serverType: "modrinth", packReference: { slug: "fabulously-optimized" } } as Partial<IServer>),
      // A CurseForge server without a pack to fetch needs no key.
      server({ serverType: "curseforge" }),
    ]) {
      expect(Object.values(serverEnvFromDoc(other))).not.toContain(KEY);
    }
  });
});
