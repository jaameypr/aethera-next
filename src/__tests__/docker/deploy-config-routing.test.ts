import { describe, it, expect, vi } from "vitest";
import type { IServer } from "@/lib/db/models/server";

vi.mock("@/lib/docker/orchestrator", () => ({
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));

import { deployConfigFromDoc } from "@/lib/docker/helpers";
import { CONFIG_LABEL } from "@/lib/docker/config-fingerprint";

function server(overrides: Partial<IServer> = {}): IServer {
  return {
    name: "MC",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    rconPort: 25575,
    memory: 2048,
    serverType: "fabric",
    version: "1.21.1",
    env: {},
    properties: {},
    ...overrides,
  } as IServer;
}

describe("the container config of a server", () => {
  it("gives a server without a route exactly today's config and fingerprint (#78 Done when 3)", () => {
    expect(deployConfigFromDoc(server(), "/d")).toMatchInlineSnapshot(`
      {
        "env": {
          "ENABLE_RCON": "true",
          "EULA": "TRUE",
          "GID": "1000",
          "MEMORY": "2048M",
          "OVERRIDE_SERVER_PROPERTIES": "true",
          "RCON_PORT": "25575",
          "SERVER_PORT": "25565",
          "SKIP_CHOWN_DATA": "false",
          "SKIP_SUDO": "false",
          "TYPE": "FABRIC",
          "UID": "1000",
          "VERSION": "1.21.1",
        },
        "image": "itzg/minecraft-server",
        "interactive": true,
        "labels": {
          "aethera.config": "b602c482ce3c749f",
          "aethera.identifier": "mc",
          "aethera.project": "proj",
          "aethera.type": "minecraft",
        },
        "mounts": [
          {
            "readOnly": false,
            "source": "/d",
            "target": "/data",
            "type": "bind",
          },
        ],
        "name": "aethera-mc-proj-mc",
        "ports": [
          {
            "container": 25565,
            "host": 25565,
            "protocol": "tcp",
          },
          {
            "container": 25575,
            "host": 25575,
            "protocol": "tcp",
          },
        ],
        "preset": "minecraft",
        "resources": {
          "memory": {
            "limit": "3072m",
          },
        },
        "restartPolicy": "unless-stopped",
        "stopTimeout": 70,
        "tag": "stable",
      }
    `);
  });

  it("publishes only RCON for a routed server and adds the kind's environment after the user's", () => {
    const config = deployConfigFromDoc(
      server({
        env: { MODRINTH_PROJECTS: "foo" } as unknown as IServer["env"],
        route: { name: "play", proxy: "fabric", modVersion: "abc", modFile: "p.jar", modFor: "fabric@1.21.1" },
      }),
      "/d",
    );

    expect(config.ports).toEqual([{ container: 25575, host: 25575, protocol: "tcp" }]);
    expect(config.routing).toEqual({ proxy: "fabric" });
    expect(config.env?.MODRINTH_PROJECTS).toBe("foo,mfONdVnp:abc");
    expect(config.proxyOff).toBeUndefined();
  });

  it("adds both for NeoForge and USES_PROXY_PROTOCOL alone for Paper", () => {
    const neo = deployConfigFromDoc(
      server({ serverType: "neoforge", route: { name: "n", proxy: "neoforge", modVersion: "v9" } }),
      "/d",
    );
    expect(neo.env).toMatchObject({ MODRINTH_PROJECTS: "qepfBTp0:v9", USES_PROXY_PROTOCOL: "true" });

    const paper = deployConfigFromDoc(server({ serverType: "paper", route: { name: "p", proxy: "paper" } }), "/d");
    expect(paper.env?.USES_PROXY_PROTOCOL).toBe("true");
    expect(paper.env?.MODRINTH_PROJECTS).toBeUndefined();
  });

  it("keeps the panel's port and PROXY settings over the user's own env for a routed server", () => {
    const env = (values: Record<string, string>) => values as unknown as IServer["env"];
    const fabric = deployConfigFromDoc(
      server({
        env: env({
          SERVER_PORT: "",
          OVERRIDE_SERVER_PROPERTIES: "false",
          USES_PROXY_PROTOCOL: "true",
          MODRINTH_PROJECTS: "lithium, proxy-protocol-support:old\nmfONdVnp:older,Proxy-Protocol-Support,sodium",
        }),
        route: { name: "play", proxy: "fabric", modVersion: "pvePrqOz" },
      }),
      "/d",
    );
    // The router reaches the game on SERVER_PORT, and only through the mod the panel picked.
    expect(fabric.env).toMatchObject({
      SERVER_PORT: "25565",
      OVERRIDE_SERVER_PROPERTIES: "true",
      MODRINTH_PROJECTS: "lithium,sodium,mfONdVnp:pvePrqOz",
    });
    expect(fabric.env?.USES_PROXY_PROTOCOL).toBeUndefined();

    const none = deployConfigFromDoc(
      server({ env: env({ SERVER_PORT: "25575", USES_PROXY_PROTOCOL: "true" }), route: { name: "p", proxy: "none" } }),
      "/d",
    );
    expect(none.env?.SERVER_PORT).toBe("25565");
    expect(none.env?.USES_PROXY_PROTOCOL).toBeUndefined();

    const paper = deployConfigFromDoc(
      server({ serverType: "paper", env: env({ USES_PROXY_PROTOCOL: "false" }), route: { name: "p", proxy: "paper" } }),
      "/d",
    );
    expect(paper.env?.USES_PROXY_PROTOCOL).toBe("true");

    // A server with its own port keeps the user's env as before.
    const own = deployConfigFromDoc(server({ env: env({ SERVER_PORT: "25570", USES_PROXY_PROTOCOL: "true" }) }), "/d");
    expect(own.env).toMatchObject({ SERVER_PORT: "25570", USES_PROXY_PROTOCOL: "true" });
  });

  it("changes the fingerprint with the kind, not with proxyOff", () => {
    const fabric = deployConfigFromDoc(server({ route: { name: "play", proxy: "fabric", modVersion: "abc" } }), "/d");
    const none = deployConfigFromDoc(server({ route: { name: "play", proxy: "none" } }), "/d");
    expect(fabric.labels?.[CONFIG_LABEL]).not.toBe(none.labels?.[CONFIG_LABEL]);

    const before = deployConfigFromDoc(server({ route: { name: "play", proxy: "none" } }), "/d");
    const after = deployConfigFromDoc(
      server({ route: { name: "play", proxy: "none" }, proxySetUp: "paper" }),
      "/d",
    );
    expect(after.proxyOff).toBe("paper");
    expect(after.labels?.[CONFIG_LABEL]).toBe(before.labels?.[CONFIG_LABEL]);
  });

  it("turns the old kind off for a server that is no longer routed, and not for the kind it has", () => {
    const unrouted = deployConfigFromDoc(server({ proxySetUp: "fabric" }), "/d");
    expect(unrouted.proxyOff).toBe("fabric");
    expect(unrouted.routing).toBeUndefined();
    expect(unrouted.ports).toHaveLength(2);

    const same = deployConfigFromDoc(
      server({ proxySetUp: "fabric", route: { name: "play", proxy: "fabric", modVersion: "abc" } }),
      "/d",
    );
    expect(same.proxyOff).toBeUndefined();
  });
});
