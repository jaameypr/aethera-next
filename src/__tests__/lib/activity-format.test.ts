import { describe, it, expect } from "vitest";
import { formatActivityLabel } from "@/lib/utils/activity-format";
import { buildT } from "@/lib/i18n/index";
import { en } from "@/lib/i18n/locales/en";
import { de } from "@/lib/i18n/locales/de";

const t = buildT(en);

describe("formatActivityLabel", () => {
  it("renders a version-update label with from/to interpolation", () => {
    const label = formatActivityLabel(
      t,
      "SERVER_VERSION_UPDATED",
      "alice",
      { serverName: "mc-1", from: "1.21.4", to: "1.21.5" },
    );
    expect(label).toBe("alice updated server mc-1 from 1.21.4 to 1.21.5");
  });

  it("falls back to the raw action key for unknown actions", () => {
    const label = formatActivityLabel(t, "TOTALLY_UNKNOWN", "alice", {});
    expect(label).toBe("activity.actions.TOTALLY_UNKNOWN");
  });

  it("uses empty strings for missing detail fields", () => {
    const label = formatActivityLabel(t, "SERVER_STARTED", "bob", {});
    expect(label).toBe("bob started server ");
  });
});

describe("formatActivityLabel for moves", () => {
  const NODE = "65f0000000000000000000a1";

  it("names the server and the hosts of a move, the panel's machine in words", () => {
    const details = { serverId: "s1", name: "mc-1", from: "local", to: "berlin", fromId: "local", toId: NODE };
    expect(formatActivityLabel(t, "SERVER_MOVED", "alice", { ...details, result: "moved" })).toBe(
      "alice moved server mc-1 from This machine to berlin",
    );
    expect(
      formatActivityLabel(t, "SERVER_MOVED", "alice", { ...details, result: "failed", error: "No space left" }),
    ).toBe("alice tried to move server mc-1 from This machine to berlin: the move failed");
  });

  it("says that a move went back, from the host it left (from and to are swapped already)", () => {
    const label = formatActivityLabel(t, "SERVER_MOVED", "alice", {
      serverId: "s1",
      name: "mc-1",
      from: "berlin",
      to: "local",
      fromId: NODE,
      toId: "local",
      result: "reverted",
    });
    expect(label).toBe("alice took server mc-1 back from berlin to This machine, to the state before its move");
  });

  it("says that an admin gave a move up, in English and in German", () => {
    const details = {
      serverId: "s1",
      name: "mc-1",
      from: "local",
      to: "berlin",
      fromId: "local",
      toId: NODE,
      result: "givenUp",
    };
    expect(formatActivityLabel(t, "SERVER_MOVED", "alice", details)).toBe(
      "alice gave up the move of server mc-1 from This machine to berlin",
    );
    expect(formatActivityLabel(buildT(de), "SERVER_MOVED", "alice", details)).toBe(
      "alice hat den Umzug des Servers mc-1 von Diese Maschine nach berlin aufgegeben",
    );
  });

  it("says where the deleted copy of a move or of an emptied host was, and how large", () => {
    expect(
      formatActivityLabel(t, "SERVER_MOVE_SOURCE_DELETED", "alice", {
        serverId: "s1",
        name: "mc-1",
        host: "local",
        hostId: "local",
        bytes: 3 * 2 ** 30,
      }),
    ).toBe("alice deleted what a move left on This machine (3 GB)");
    expect(
      formatActivityLabel(t, "SERVER_MOVE_SOURCE_DELETED", "alice", { serverId: "s1", name: "mc-1", host: "berlin", hostId: NODE, bytes: null }),
    ).toBe("alice deleted what a move left on berlin (size not known)");
    expect(
      formatActivityLabel(t, "SERVER_MOVE_SOURCE_DELETED", "alice", {
        runId: "r1",
        host: "berlin",
        hostId: NODE,
        backups: 2,
        bytes: 512 * 2 ** 20,
      }),
    ).toBe("alice deleted what a move left on berlin (512 MB)");
  });

  it("counts what emptying a host moved, failed and skipped", () => {
    const label = formatActivityLabel(t, "HOST_EMPTIED", "alice", {
      runId: "r1",
      from: "berlin",
      to: "local",
      fromId: NODE,
      toId: "local",
      state: "done",
      moved: 3,
      failed: 1,
      skipped: 0,
    });
    expect(label).toBe("alice emptied berlin to This machine: moved 3, failed 1, skipped 0");
  });

  it("leaves the name of other actions alone, and a version's from and to as they are", () => {
    expect(formatActivityLabel(t, "BACKUP_CREATED", "bob", { serverId: "s1", name: "nightly" })).toBe(
      "bob created a backup of ",
    );
    expect(formatActivityLabel(t, "SERVER_VERSION_UPDATED", "bob", { serverName: "mc-1", from: "local", to: "1.21" })).toBe(
      "bob updated server mc-1 from local to 1.21",
    );
  });

  it("says how a runner's update ended: done, failed, or done by hand on the node", () => {
    expect(
      formatActivityLabel(t, "NODE_UPDATED", "alice", { nodeName: "berlin", result: "updated", from: "1.2.0", to: "1.3.0" }),
    ).toBe("alice updated the runner of node berlin from 1.2.0 to 1.3.0");
    expect(
      formatActivityLabel(t, "NODE_UPDATED", "alice", { nodeName: "berlin", result: "failed", from: "1.2.0", error: "x" }),
    ).toBe("alice tried to update the runner of node berlin from 1.2.0: the update failed");
    expect(
      formatActivityLabel(t, "NODE_UPDATED", "alice", {
        nodeName: "berlin",
        result: "updated",
        byHand: true,
        from: "",
        to: "1.3.0",
      }),
    ).toBe("The runner of node berlin was updated on the node from ? to 1.3.0");
    expect(formatActivityLabel(buildT(de), "NODE_REMOVED", "alice", { nodeName: "berlin" })).toBe(
      "alice hat den Node berlin entfernt",
    );
  });
});

describe("an admin who had a move's folder set aside anyway", () => {
  const details = { serverId: "s1", name: "mc-1", host: "berlin", hostId: "n1", moveId: "m1" };

  it("is named with the server and the host, in both languages", () => {
    expect(formatActivityLabel(t, "SERVER_MOVE_MARKED_AGAIN", "alice", details)).toBe(
      "alice marked the folder of server mc-1 on berlin for its move again, and going back went on",
    );
    expect(formatActivityLabel(buildT(de), "SERVER_MOVE_MARKED_AGAIN", "alice", { ...details, host: "local" })).toBe(
      "alice hat den Ordner des Servers mc-1 auf Diese Maschine wieder für seinen Umzug markiert, die Rückkehr ging weiter",
    );
  });
});

describe("formatActivityLabel for hostname routing", () => {
  const server = { serverId: "s1", serverName: "mc-1" };

  it("says how a server's address changed, in English and in German", () => {
    const label = (tr: typeof t, change: string, from: string, to: string) =>
      formatActivityLabel(tr, "SERVER_ROUTING_CHANGED", "alice", { ...server, change, from, to });
    const tde = buildT(de);
    expect(label(t, "routed", "25570", "lobby")).toBe("alice made server mc-1 reachable by the name lobby");
    expect(label(t, "renamed", "lobby", "hub")).toBe("alice renamed the address of server mc-1 from lobby to hub");
    expect(label(t, "port", "hub", "25580")).toBe("alice switched server mc-1 back to its own port 25580");
    expect(label(tde, "routed", "25570", "lobby")).toBe("alice hat Server mc-1 über den Namen lobby erreichbar gemacht");
    expect(label(tde, "renamed", "lobby", "hub")).toBe("alice hat die Adresse von Server mc-1 von lobby in hub umbenannt");
    expect(label(tde, "port", "hub", "25580")).toBe("alice hat Server mc-1 wieder auf seinen eigenen Port 25580 umgestellt");
  });

  it("says that a router restart failed", () => {
    expect(formatActivityLabel(t, "ROUTER_RESTARTED", "alice", { host: "berlin", result: "failed", error: "x" })).toBe(
      "alice tried to restart the router of berlin: the restart failed",
    );
    expect(formatActivityLabel(buildT(de), "ROUTER_RESTARTED", "alice", { host: "local", result: "failed" })).toBe(
      "alice wollte den Router von Diese Maschine neu starten: Der Neustart ist fehlgeschlagen",
    );
    expect(formatActivityLabel(t, "ROUTER_RESTARTED", "alice", { host: "berlin" })).toBe("alice restarted the router of berlin");
  });
});

describe("formatActivityLabel for the follow-ups of a move (#69)", () => {
  const tde = buildT(de);

  it("says one backup, not one backups, in both languages (beh 8)", () => {
    const back = { name: "mc-1", from: "berlin", to: "local", count: 1 };
    expect(formatActivityLabel(t, "SERVER_MOVE_BACKUPS_BACK", "alice", back)).toBe(
      "alice moved 1 backup of server mc-1 made on berlin back to This machine",
    );
    expect(formatActivityLabel(tde, "SERVER_MOVE_BACKUPS_BACK", "alice", back)).toBe(
      "alice hat 1 Backup des Servers mc-1 von berlin zurück nach Diese Maschine verschoben",
    );
    expect(formatActivityLabel(t, "SERVER_MOVE_BACKUPS_BACK", "alice", { ...back, count: 2 })).toBe(
      "alice moved 2 backups of server mc-1 made on berlin back to This machine",
    );
    const kept = { name: "mc-1", host: "berlin", count: 1 };
    expect(formatActivityLabel(t, "SERVER_MOVE_BACKUPS_KEPT", "alice", kept)).toBe(
      "alice kept 1 backup of server mc-1 made on berlin there",
    );
    expect(formatActivityLabel(tde, "SERVER_MOVE_BACKUPS_KEPT", "alice", kept)).toBe(
      "alice hat 1 Backup des Servers mc-1 auf berlin gelassen",
    );
  });

  it("says what stayed on a host when a confirmation left it (sec 4)", () => {
    const details = { name: "mc-1", host: "berlin", bytes: null, stayed: ["proj-mc-1"] };
    expect(formatActivityLabel(t, "SERVER_MOVE_SOURCE_DELETED", "alice", details)).toBe(
      "alice deleted what a move left on berlin; what an admin stopped waiting for stayed there: proj-mc-1",
    );
    expect(formatActivityLabel(tde, "SERVER_MOVE_SOURCE_DELETED", "alice", details)).toBe(
      "alice hat gelöscht, was ein Umzug auf berlin gelassen hat; was ein Admin nicht mehr abgewartet hat, blieb dort: proj-mc-1",
    );
  });
});

describe("formatActivityLabel for CloudNet", () => {
  const tde = buildT(de);
  const port = { nodeId: "n1", nodeName: "lobby", port: 25570, proto: "tcp" };

  it("names the network that was created", () => {
    const details = { networkId: "x", networkName: "Main", networkKey: "main" };
    expect(formatActivityLabel(t, "NETWORK_CREATED", "alice", details)).toBe("alice created network Main");
    expect(formatActivityLabel(tde, "NETWORK_CREATED", "alice", details)).toBe("alice hat das Netzwerk Main angelegt");
  });

  it("names the port and the node of a port opened or closed, and of CloudNet's restart", () => {
    expect(formatActivityLabel(t, "NODE_PORT_OPENED", "alice", port)).toBe("alice opened port 25570/tcp on node lobby");
    expect(formatActivityLabel(t, "NODE_PORT_CLOSED", "alice", port)).toBe("alice closed port 25570/tcp on node lobby");
    expect(formatActivityLabel(tde, "NODE_PORT_OPENED", "alice", port)).toBe(
      "alice hat den Port 25570/tcp auf dem Node lobby geöffnet",
    );
    expect(formatActivityLabel(tde, "NODE_PORT_CLOSED", "alice", port)).toBe(
      "alice hat den Port 25570/tcp auf dem Node lobby geschlossen",
    );
    expect(formatActivityLabel(t, "CLOUDNET_RESTARTED", "alice", { nodeName: "lobby" })).toBe(
      "alice restarted CloudNet on node lobby",
    );
    expect(formatActivityLabel(tde, "CLOUDNET_RESTARTED", "alice", { nodeName: "lobby" })).toBe(
      "alice hat CloudNet auf dem Node lobby neu gestartet",
    );
  });
});

describe("formatActivityLabel for a CloudNet change whose outcome is not known", () => {
  const tde = buildT(de);
  const port = { nodeId: "n1", nodeName: "lobby", port: 25570, proto: "udp", result: "unknown", error: "TIMEOUT" };

  it("says so, in English and in German", () => {
    expect(formatActivityLabel(t, "NODE_PORT_OPENED", "alice", port)).toBe(
      "alice tried to open port 25570/udp on node lobby: outcome unknown, the node did not say whether it was opened",
    );
    expect(formatActivityLabel(t, "NODE_PORT_CLOSED", "alice", port)).toBe(
      "alice tried to close port 25570/udp on node lobby: outcome unknown, the node did not say whether it was closed",
    );
    expect(formatActivityLabel(tde, "NODE_PORT_OPENED", "alice", port)).toBe(
      "alice wollte den Port 25570/udp auf dem Node lobby öffnen: Ergebnis unbekannt, der Node hat nicht gesagt, ob er geöffnet wurde",
    );
    expect(
      formatActivityLabel(tde, "CLOUDNET_RESTARTED", "alice", { nodeName: "lobby", result: "unknown", error: "TIMEOUT" }),
    ).toBe("alice wollte CloudNet auf dem Node lobby neu starten: Ergebnis unbekannt, der Node hat nicht gesagt, ob es neu startet");
  });

  it("tells the request from its outcome: asked for, done, refused (S-M1)", () => {
    const asked = { ...port, result: "requested" };
    delete (asked as Record<string, unknown>).error;
    const refused = { ...port, result: "refused", error: "FIXED_PORT", request: "65f0000000000000000000b2" };
    const done = { nodeId: "n1", nodeName: "lobby", port: 25570, proto: "udp", request: "65f0000000000000000000b2" };
    expect(formatActivityLabel(t, "NODE_PORT_OPENED", "alice", asked)).toBe("alice asked node lobby to open port 25570/udp");
    expect(formatActivityLabel(t, "NODE_PORT_OPENED", "alice", done)).toBe("alice opened port 25570/udp on node lobby");
    expect(formatActivityLabel(t, "NODE_PORT_CLOSED", "alice", refused)).toBe(
      "alice could not close port 25570/udp on node lobby: refused, nothing was changed",
    );
    expect(formatActivityLabel(t, "CLOUDNET_RESTARTED", "alice", { nodeName: "lobby", result: "requested" })).toBe(
      "alice asked node lobby to restart CloudNet",
    );
    expect(formatActivityLabel(tde, "NODE_PORT_OPENED", "alice", asked)).toBe(
      "alice hat den Node lobby gebeten, den Port 25570/udp zu öffnen",
    );
    expect(formatActivityLabel(tde, "CLOUDNET_RESTARTED", "alice", { nodeName: "lobby", result: "refused" })).toBe(
      "alice konnte CloudNet auf dem Node lobby nicht neu starten: abgelehnt, nichts wurde geändert",
    );
  });
});

describe("formatActivityLabel for a planned restart that was dropped", () => {
  const tde = buildT(de);
  const at = "2026-12-15T10:00:00.000Z";

  it("says why: its time passed during maintenance, or while the panel was not running", () => {
    const details = { serverId: "s1", serverName: "mc-1", at };
    expect(formatActivityLabel(t, "SERVER_RESTART_DROPPED", "alice", { ...details, reason: "maintenance" })).toBe(
      "The restart of server mc-1 that alice planned was dropped: its time passed while the panel was in maintenance",
    );
    expect(formatActivityLabel(t, "SERVER_RESTART_DROPPED", "alice", { ...details, reason: "panelStopped" })).toBe(
      "The restart of server mc-1 that alice planned was dropped: its time passed while the panel was not running",
    );
    expect(formatActivityLabel(tde, "SERVER_RESTART_DROPPED", "alice", { ...details, reason: "maintenance" })).toBe(
      "Der von alice geplante Neustart von Server mc-1 wurde verworfen: Seine Zeit ist verstrichen, während das Panel in Wartung war",
    );
    expect(formatActivityLabel(tde, "SERVER_RESTART_DROPPED", "alice", { ...details, reason: "panelStopped" })).toBe(
      "Der von alice geplante Neustart von Server mc-1 wurde verworfen: Seine Zeit ist verstrichen, während das Panel nicht lief",
    );
  });
});

describe("formatActivityLabel for a server its node kept stopped", () => {
  const tde = buildT(de);

  it("says that it was stopped from inside it while the panel could not reach the node", () => {
    const details = { serverId: "s1", serverName: "mc-1", nodeName: "berlin" };
    expect(formatActivityLabel(t, "SERVER_STOPPED_BY_NODE", "alice", details)).toBe(
      "Node berlin kept server mc-1 stopped: it was stopped from inside the server while the panel could not reach the node",
    );
    expect(formatActivityLabel(tde, "SERVER_STOPPED_BY_NODE", "alice", details)).toBe(
      "Node berlin hat Server mc-1 gestoppt gelassen: Er wurde im Server selbst gestoppt, während das Panel den Node nicht erreichen konnte",
    );
  });
});

describe("formatActivityLabel for a change to a network's template", () => {
  const details = { networkName: "Lobby net", template: "local/Lobby/default", path: "plugins/a.jar" };

  it("says the template and the path, and a folder's files as that", () => {
    expect(formatActivityLabel(t, "NETWORK_TEMPLATE_FILE_WRITTEN", "alice", details)).toBe(
      "alice wrote plugins/a.jar in template local/Lobby/default of network Lobby net",
    );
    expect(formatActivityLabel(t, "NETWORK_TEMPLATE_FILE_DELETED", "alice", { ...details, path: "plugins", folder: true, count: 3 })).toBe(
      "alice deleted all files in plugins (3) in template local/Lobby/default of network Lobby net",
    );
  });

  it("says what was in a zip as text that can be seen, and how much is not named", () => {
    const zip = { ...details, zip: "pack\u202egpj.zip", count: 5, paths: ["plugins/a.jar", "b, c\u0000.yml"] };
    expect(formatActivityLabel(t, "NETWORK_TEMPLATE_UNPACKED", "alice", zip)).toBe(
      'alice unpacked "pack\\u{202e}gpj.zip" with 5 files into template local/Lobby/default of network Lobby net: "plugins/a.jar", "b, c\\u{0}.yml" and 3 more',
    );
    expect(formatActivityLabel(t, "NETWORK_TEMPLATE_UNPACKED", "alice", { ...zip, count: 2, result: "failed" })).toMatch(/yml" \(ended in an error/);
    // One without a name, or from before they were noted.
    expect(formatActivityLabel(buildT(de), "NETWORK_TEMPLATE_UNPACKED", "alice", { ...details, count: 5 })).toBe(
      "alice hat eine Zip mit 5 Dateien in das Template local/Lobby/default des Netzwerks Lobby net entpackt",
    );
  });

  it("says which nodes a copy went to, and which it did not reach", () => {
    const copied = { ...details, nodeName: "cn-1", nodes: ["cn-2", "cn-3"], away: [] as string[] };
    expect(formatActivityLabel(t, "NETWORK_TEMPLATE_COPIED", "alice", copied)).toBe(
      "alice copied template local/Lobby/default of network Lobby net from node cn-1 to cn-2, cn-3",
    );
    expect(formatActivityLabel(buildT(de), "NETWORK_TEMPLATE_COPIED", "alice", { ...copied, away: ["cn-4"] })).toBe(
      "alice hat das Template local/Lobby/default des Netzwerks Lobby net von Node cn-1 auf cn-2, cn-3 kopiert; nicht erreicht: cn-4",
    );
  });

  it("says of one that ended in an error that it may have been done all the same, in both languages", () => {
    const failed = { ...details, result: "failed", error: "CLOUDNET_UNREACHABLE" };
    expect(formatActivityLabel(t, "NETWORK_TEMPLATE_DELETED", "alice", failed)).toMatch(/some or all of it may have been done\)$/);
    expect(formatActivityLabel(buildT(de), "NETWORK_TEMPLATE_DELETED", "alice", failed)).toMatch(/ganz oder teilweise geschehen sein\)$/);
  });
});

describe("formatActivityLabel for the files and backups of a static service", () => {
  const details = { networkName: "Lobby net", service: "Survival-1", path: "server.properties", backup: "65f0000000000000000000b1" };

  it("says the path of every write, and where a file was moved to", () => {
    expect(formatActivityLabel(t, "NETWORK_FILE_WRITTEN", "alice", details)).toBe(
      "alice wrote server.properties of service Survival-1 in network Lobby net",
    );
    expect(formatActivityLabel(t, "NETWORK_FILE_MOVED", "alice", { ...details, to: "old/server.properties" })).toBe(
      "alice moved server.properties to old/server.properties in service Survival-1 of network Lobby net",
    );
  });

  it("says a backup deleted by the network's rule as that, not as what somebody did", () => {
    expect(formatActivityLabel(t, "NETWORK_BACKUP_DELETED", "alice", details)).toBe(
      "alice deleted a backup of service Survival-1 in network Lobby net",
    );
    expect(formatActivityLabel(t, "NETWORK_BACKUP_DELETED", "alice", { ...details, byRule: true })).toBe(
      "A backup of service Survival-1 in network Lobby net was deleted: the network keeps no more",
    );
  });

  it("says when it failed, and when the node did not say how it ended, in both languages", () => {
    const tde = buildT(de);
    expect(formatActivityLabel(t, "NETWORK_BACKUP_RESTORED", "alice", { ...details, result: "failed" })).toMatch(/Lobby net \(it failed\)$/);
    expect(formatActivityLabel(t, "NETWORK_FILE_DELETED", "alice", { ...details, result: "unknown" })).toContain("the node did not say");
    expect(formatActivityLabel(tde, "NETWORK_BACKUP_RESTORED", "alice", { ...details, result: "failed" })).toMatch(/\(fehlgeschlagen\)$/);
    expect(formatActivityLabel(t, "NETWORK_FILE_DELETED", "alice", { ...details, result: "partly" })).toContain("part of it may be gone");
    expect(formatActivityLabel(tde, "NETWORK_FILE_DELETED", "alice", { ...details, result: "partly" })).toContain("auf halbem Weg");
    expect(formatActivityLabel(tde, "NETWORK_FILE_DELETED", "alice", { ...details, result: "unknown" })).toContain("Der Node hat nicht gesagt");
  });
});
