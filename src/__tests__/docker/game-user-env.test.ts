import { describe, it, expect, vi } from "vitest";
import type { IServer } from "@/lib/db/models/server";

vi.mock("@/lib/docker/orchestrator", () => ({
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));

import { deployConfigFromDoc, serverEnvFromDoc } from "@/lib/docker/helpers";
import { CONFIG_LABEL } from "@/lib/docker/config-fingerprint";
import { toContainerSpec } from "@/host/container-spec";
import { droppedEnvKeys } from "@/lib/docker/reserved-env";

// itzg's start (/image/scripts/start) runs as root and then drops to UID:GID.
// With UID=0 or GID=0 it stays root, with SKIP_SUDO=true it never drops, and
// with SKIP_CHOWN_DATA=true it does not give /data to the game's user. Anyone
// who may change a server's env (server.settings) could so run the game as
// root in its container. The panel sets these itself, after the user's env.

const GAME_USER = { UID: "1000", GID: "1000", SKIP_SUDO: "false", SKIP_CHOWN_DATA: "false" };
const AS_ROOT = { UID: "0", GID: "0", SKIP_SUDO: "true", SKIP_CHOWN_DATA: "true" };

function server(overrides: Partial<IServer> = {}): IServer {
  return {
    name: "MC",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    serverType: "paper",
    version: "1.21.4",
    image: "itzg/minecraft-server",
    tag: "java21",
    port: 25565,
    rconPort: 25575,
    memory: 4096,
    cpu: 2,
    env: { MOTD: "Hello" },
    properties: {},
    ...overrides,
  } as unknown as IServer;
}

const env = (values: Record<string, string>) => values as unknown as IServer["env"];

describe("the user a server's game runs as", () => {
  it("is uid and gid 1000 in the container spec, whatever the server's env says", () => {
    const envs: Record<string, string>[] = [{}, { MOTD: "Hello" }, AS_ROOT, { UID: "1001", GID: "1001" }, { UID: "0" }];
    for (const own of envs) {
      const spec = toContainerSpec(deployConfigFromDoc(server({ env: env(own) }), "/d"));
      expect(spec.env).toMatchObject(GAME_USER);
    }
  });

  it("is the panel's for a routed server, and for an env kept as a Map, too", () => {
    const routed = deployConfigFromDoc(
      server({ env: env(AS_ROOT), route: { name: "play", proxy: "paper" } }),
      "/d",
    );
    expect(toContainerSpec(routed).env).toMatchObject(GAME_USER);

    const map = new Map(Object.entries(AS_ROOT)) as unknown as IServer["env"];
    expect(serverEnvFromDoc(server({ env: map }))).toMatchObject(GAME_USER);
  });

  it("leaves the rest of the user's env as it is", () => {
    expect(serverEnvFromDoc(server({ env: env({ ...AS_ROOT, MOTD: "Hi", UMASK: "0022" }) }))).toMatchObject({
      ...GAME_USER,
      MOTD: "Hi",
      UMASK: "0022",
    });
  });

  it("keeps the container of a server that never set them: its fingerprint does not move", () => {
    delete process.env.CURSEFORGE_API_KEY;
    // container-config.test.ts: what the panel has been stamping on it.
    expect(deployConfigFromDoc(server(), "/data/run/proj-mc").labels?.[CONFIG_LABEL]).toBe("83177c483ccc1ec2");
  });

  it("makes a container that was made to run as root anew", () => {
    delete process.env.CURSEFORGE_API_KEY;
    // What the panel stamped on a container made from this env before the user was the panel's.
    const before = "8576c956d1061836";
    const now = deployConfigFromDoc(server({ env: env({ MOTD: "Hello", ...AS_ROOT }) }), "/data/run/proj-mc");
    expect(now.labels?.[CONFIG_LABEL]).not.toBe(before);
    // The same container as for a server that never set them.
    expect(now.labels?.[CONFIG_LABEL]).toBe("83177c483ccc1ec2");
  });
});

describe("a key of a server's env that runs code as root before the game starts", () => {
  // Stored before the panel refused them: dropped when the container is made.
  const STORED = {
    MOTD: "Hello",
    LD_PRELOAD: "/data/x.so",
    LD_LIBRARY_PATH: "/data",
    BASH_ENV: "/data/x.sh",
    PATH: "/data:/usr/bin",
    HOME: "/data",
    IFS: "/",
    "BASH_FUNC_id%%": "() { /data/x; }",
  };
  const DROPPED = ["LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "PATH", "HOME", "IFS", "BASH_FUNC_id%%"];

  it("never reaches the container spec, from a stored object or Map", () => {
    const fromObject = toContainerSpec(deployConfigFromDoc(server({ env: env(STORED) }), "/d")).env ?? {};
    const map = new Map(Object.entries(STORED)) as unknown as IServer["env"];
    const fromMap = toContainerSpec(deployConfigFromDoc(server({ env: map }), "/d")).env ?? {};
    const routed = toContainerSpec(
      deployConfigFromDoc(server({ env: env(STORED), route: { name: "play", proxy: "paper" } }), "/d"),
    ).env ?? {};
    for (const spec of [fromObject, fromMap, routed]) {
      for (const key of DROPPED) expect(Object.keys(spec)).not.toContain(key);
      expect(spec).toMatchObject({ MOTD: "Hello", ...GAME_USER });
    }
  });

  it("lets the keys that are allowed through", () => {
    const allowed = { MEMORY: "6G", TYPE: "FABRIC", VERSION: "1.21.1", MODRINTH_PROJECTS: "lithium", ld_preload: "x" };
    expect(toContainerSpec(deployConfigFromDoc(server({ env: env(allowed) }), "/d")).env).toMatchObject(allowed);
  });

  it("makes a container that was made with one anew", () => {
    delete process.env.CURSEFORGE_API_KEY;
    // What the panel stamped on a container made from this env before it dropped LD_PRELOAD.
    const before = "24df37f45e277f83";
    const now = deployConfigFromDoc(server({ env: env({ MOTD: "Hello", LD_PRELOAD: "/data/x.so" }) }), "/data/run/proj-mc");
    expect(now.labels?.[CONFIG_LABEL]).not.toBe(before);
    expect(now.labels?.[CONFIG_LABEL]).toBe("83177c483ccc1ec2");
  });
});

describe("the keys of a stored env that a container no longer gets", () => {
  it("are the reserved keys and the names that are not plain, from an object or a Map", () => {
    const stored = { MOTD: "Hi", LD_PRELOAD: "/data/x.so", "PATH=/data:": "/usr/bin", GID: "0", ld_preload: "x" };
    expect(droppedEnvKeys(stored)).toEqual(["LD_PRELOAD", "PATH=/data:", "GID"]);
    expect(droppedEnvKeys(new Map(Object.entries(stored)))).toEqual(["LD_PRELOAD", "PATH=/data:", "GID"]);
  });

  it("leave out the game's user as the panel sets it: the container gets that all the same", () => {
    expect(droppedEnvKeys({ ...GAME_USER, MOTD: "Hi" })).toEqual([]);
    expect(droppedEnvKeys({ UID: "1000", SKIP_SUDO: "true" })).toEqual(["SKIP_SUDO"]);
  });

  it("are none for an env that is not there", () => {
    expect(droppedEnvKeys(undefined)).toEqual([]);
    expect(droppedEnvKeys(null)).toEqual([]);
    expect(droppedEnvKeys({})).toEqual([]);
  });
});

describe("a name in a server's env that is no plain env name", () => {
  // Docker takes the text before the first `=` as the name (review round 2, B1).
  const STORED = {
    MOTD: "Hello",
    "BASH_ENV=$(sh /data/x)": "",
    "PATH=/data:": "/usr/bin",
    "UID=0": "",
    "GLIBC_TUNABLES=glibc.malloc.check": "1",
    "1ABC": "x",
    GLIBC_TUNABLES: "glibc.malloc.check=1",
    MALLOC_TRACE: "/data/t",
  };

  it("never reaches the container spec, from a stored object or Map", () => {
    const map = new Map(Object.entries(STORED)) as unknown as IServer["env"];
    for (const stored of [env(STORED), map]) {
      const spec = toContainerSpec(deployConfigFromDoc(server({ env: stored }), "/d")).env ?? {};
      for (const key of Object.keys(spec)) expect(key).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
      for (const key of ["GLIBC_TUNABLES", "MALLOC_TRACE", "BASH_ENV", "PATH"]) expect(Object.keys(spec)).not.toContain(key);
      expect(spec).toMatchObject({ MOTD: "Hello", ...GAME_USER });
    }
  });

  it("makes a container that was made with one anew", () => {
    delete process.env.CURSEFORGE_API_KEY;
    // What the panel stamped on a container made from this env while such names passed.
    const before = "b7d2a73f210f5f73";
    const now = deployConfigFromDoc(server({ env: env({ MOTD: "Hello", "PATH=/data:": "/usr/bin" }) }), "/data/run/proj-mc");
    expect(now.labels?.[CONFIG_LABEL]).not.toBe(before);
    expect(now.labels?.[CONFIG_LABEL]).toBe("83177c483ccc1ec2");
  });
});
