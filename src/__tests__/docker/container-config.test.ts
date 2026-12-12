import { describe, it, expect, vi } from "vitest";
import type { IServer } from "@/lib/db/models/server";

vi.mock("@/lib/docker/orchestrator", () => ({
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));

import { deployConfigFromDoc } from "@/lib/docker/helpers";
import { CONFIG_LABEL } from "@/lib/docker/config-fingerprint";

// A kept container is started again only if the fingerprint it was created
// with still matches. If the same settings ever hashed to something else,
// every server would get a new container on its next start. These values are
// what the panel has been stamping on containers; they must not move.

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

describe("the configuration a server's container is created from", () => {
  it("is exactly this for a given server and data folder", () => {
    delete process.env.CURSEFORGE_API_KEY;

    expect(deployConfigFromDoc(server(), "/data/run/proj-mc")).toMatchInlineSnapshot(`
      {
        "env": {
          "ENABLE_RCON": "true",
          "EULA": "TRUE",
          "GID": "1000",
          "MEMORY": "4096M",
          "MOTD": "Hello",
          "OVERRIDE_SERVER_PROPERTIES": "true",
          "RCON_PORT": "25575",
          "SERVER_PORT": "25565",
          "SKIP_CHOWN_DATA": "false",
          "SKIP_SUDO": "false",
          "TYPE": "PAPER",
          "UID": "1000",
          "VERSION": "1.21.4",
        },
        "image": "itzg/minecraft-server",
        "interactive": true,
        "labels": {
          "aethera.config": "83177c483ccc1ec2",
          "aethera.identifier": "mc",
          "aethera.project": "proj",
          "aethera.type": "minecraft",
        },
        "mounts": [
          {
            "readOnly": false,
            "source": "/data/run/proj-mc",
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
            "limit": "5120m",
          },
        },
        "restartPolicy": "unless-stopped",
        "stopTimeout": 70,
        "tag": "java21",
      }
    `);
  });

  it("has this fingerprint for it", () => {
    delete process.env.CURSEFORGE_API_KEY;

    expect(
      deployConfigFromDoc(server(), "/data/run/proj-mc").labels?.[CONFIG_LABEL],
    ).toMatchInlineSnapshot(`"83177c483ccc1ec2"`);
  });

  it("has another fingerprint when the data folder is another one", () => {
    const one = deployConfigFromDoc(server(), "/data/run/proj-mc").labels?.[CONFIG_LABEL];
    const other = deployConfigFromDoc(server(), "/elsewhere/proj-mc").labels?.[CONFIG_LABEL];

    expect(other).not.toBe(one);
  });
});
