import { describe, it, expect, vi } from "vitest";
import type { IServer } from "@/lib/db/models/server";

vi.mock("@/lib/docker/orchestrator", () => ({
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));

import { serverEnvFromDoc, deployConfigFromDoc } from "@/lib/docker/helpers";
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
    env: {},
    properties: {},
    ...overrides,
  } as IServer;
}

describe("the environment of a server's container", () => {
  it("does not carry the server's properties: they live in server.properties", () => {
    // Given as environment, the image writes them into the file on every
    // start, over whatever was changed in it since.
    const env = serverEnvFromDoc(
      server({ properties: { motd: "Hello", "max-players": "50", "white-list": "true" } }),
    );

    expect(env).not.toHaveProperty("MOTD");
    expect(env).not.toHaveProperty("MAX_PLAYERS");
    expect(env).not.toHaveProperty("WHITE_LIST");
  });

  it("still sets the port and RCON, which are the panel's to decide", () => {
    const env = serverEnvFromDoc(server());

    expect(env).toMatchObject({
      SERVER_PORT: "25565",
      RCON_PORT: "25575",
      ENABLE_RCON: "true",
      OVERRIDE_SERVER_PROPERTIES: "true",
    });
  });

  it("still carries what the user set as environment", () => {
    const env = serverEnvFromDoc(server({ env: { MOTD: "From the environment" } }));

    expect(env.MOTD).toBe("From the environment");
  });
});

describe("the container of a server", () => {
  it("stays the same one when only properties differ", () => {
    const one = deployConfigFromDoc(server({ properties: { motd: "One" } }), "/data/mc");
    const other = deployConfigFromDoc(server({ properties: { motd: "Other" } }), "/data/mc");

    expect(one.labels?.[CONFIG_LABEL]).toBeDefined();
    expect(one.labels?.[CONFIG_LABEL]).toBe(other.labels?.[CONFIG_LABEL]);
  });
});
