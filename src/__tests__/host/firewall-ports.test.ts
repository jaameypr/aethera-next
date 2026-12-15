import { describe, it, expect } from "vitest";
import { firewallList, firewallPorts, portsFileText, type FirewallContainer } from "@/host/firewall/ports";
import { FIREWALL_FILE_MAX_BYTES, FIREWALL_PORTS_MAX, RCON_PORT_DEFAULT } from "@/host/rules/firewall";

// The list the runner writes for the node's firewall: the ports Aethera's
// servers and its router publish on the host, without RCON and without what
// only loopback reaches.

type Binding = FirewallContainer["bindings"][number];

const bind = (containerPort: number, hostPort: string, proto = "tcp", hostIp = ""): Binding => ({
  containerPort,
  proto,
  hostIp,
  hostPort,
});

function server(identifier: string, bindings: Binding[], env: string[] = [], running = true): FirewallContainer {
  return {
    name: `aethera-mc-p1-${identifier}`,
    labels: { "aethera.type": "minecraft", "aethera.project": "p1", "aethera.identifier": identifier },
    env,
    bindings,
    running,
  };
}

const ROUTER: FirewallContainer = {
  name: "aethera-router",
  labels: { "aethera.type": "router" },
  env: [],
  bindings: [bind(25565, "25565")],
  running: true,
};

describe("the firewall's list of published ports", () => {
  it("lists an own-port server's TCP game port and a UDP exception, and the router's 25565/tcp", () => {
    const own = server("alpha", [bind(25565, "25570"), bind(19132, "19132", "udp")]);
    expect(firewallPorts([own, ROUTER])).toEqual([
      { port: 25565, proto: "tcp" },
      { port: 25570, proto: "tcp" },
      { port: 19132, proto: "udp" },
    ]);
  });

  it("leaves out RCON: 25575, or the port in RCON_PORT", () => {
    expect(RCON_PORT_DEFAULT).toBe(25575);
    const plain = server("alpha", [bind(25565, "25565"), bind(25575, "25575")]);
    expect(firewallPorts([plain])).toEqual([{ port: 25565, proto: "tcp" }]);

    // RCON_PORT=25580: its binding is out, and 25575 is a port like any other.
    const moved = server("bravo", [bind(25565, "25566"), bind(25580, "25580"), bind(25575, "25575")], ["RCON_PORT=25580"]);
    expect(firewallPorts([moved])).toEqual([
      { port: 25566, proto: "tcp" },
      { port: 25575, proto: "tcp" },
    ]);

    // RCON on UDP is no RCON: it stays. An RCON_PORT that is no port is 25575.
    const odd = server("charlie", [bind(25575, "30000"), bind(25575, "30001", "udp")], ["RCON_PORT=70000"]);
    expect(firewallPorts([odd])).toEqual([{ port: 30001, proto: "udp" }]);
  });

  it("never leaves out the game port, even on 25575", () => {
    const game = server("alpha", [bind(25575, "25575")], ["SERVER_PORT=25575"]);
    expect(firewallPorts([game])).toEqual([{ port: 25575, proto: "tcp" }]);

    // Both on one port: the game's.
    const both = server("bravo", [bind(25580, "25580")], ["SERVER_PORT=25580", "RCON_PORT=25580"]);
    expect(firewallPorts([both])).toEqual([{ port: 25580, proto: "tcp" }]);

    // A SERVER_PORT that is no port is 25565, so RCON's 25575 stays out.
    const bad = server("charlie", [bind(25565, "25565"), bind(25575, "25575")], ["SERVER_PORT=0"]);
    expect(firewallPorts([bad])).toEqual([{ port: 25565, proto: "tcp" }]);
  });

  it("leaves out ports bound to loopback, ports without a fixed host port, and sctp", () => {
    const alpha = server("alpha", [
      bind(25565, "25565", "tcp", "127.0.0.1"),
      bind(25566, "25566", "tcp", "127.1.2.3"),
      bind(25567, "25567", "tcp", "::1"),
      bind(25568, "25568", "tcp", "::ffff:127.0.0.1"),
      bind(25569, ""),
      bind(25570, "25570", "sctp"),
      bind(25571, "0"),
      bind(25572, "65536"),
      bind(25573, "2557x"),
      bind(25574, "25600-25610"),
      // Bound to all addresses, or one that is not loopback: in.
      bind(8080, "8080", "tcp", "0.0.0.0"),
      bind(8081, "8081", "tcp", "::"),
      bind(8082, "8082", "tcp", "192.168.1.5"),
      bind(8083, "8083", "tcp", "::ffff:10.0.0.1"),
      bind(8084, "65535"),
    ]);
    expect(firewallPorts([alpha])).toEqual([
      { port: 8080, proto: "tcp" },
      { port: 8081, proto: "tcp" },
      { port: 8082, proto: "tcp" },
      { port: 8083, proto: "tcp" },
      { port: 65535, proto: "tcp" },
    ]);
  });

  it("ignores containers that are not Aethera's servers or its router", () => {
    const fakeRouter: FirewallContainer = { name: "aethera-router", labels: {}, env: [], bindings: [bind(25565, "25565")], running: true };
    const otherRouter: FirewallContainer = {
      name: "my-router",
      labels: { "aethera.type": "router" },
      env: [],
      bindings: [bind(25565, "25566")],
      running: true,
    };
    const plain: FirewallContainer = { name: "nginx", labels: {}, env: [], bindings: [bind(80, "80")], running: true };
    const helper: FirewallContainer = {
      name: "aethera-port-probe",
      labels: { "aethera.type": "port-probe" },
      env: [],
      bindings: [bind(25600, "25600")],
      running: true,
    };
    const noIdentifier: FirewallContainer = {
      name: "aethera-mc-p1-",
      labels: { "aethera.type": "minecraft", "aethera.project": "p1" },
      env: [],
      bindings: [bind(25565, "25601")],
      running: true,
    };
    expect(firewallPorts([fakeRouter, otherRouter, plain, helper, noIdentifier])).toEqual([]);
  });

  it("gives each port once, tcp first, by port", () => {
    const alpha = server("alpha", [bind(25565, "25570"), bind(19132, "19132", "udp"), bind(25565, "25570", "tcp", "0.0.0.0")]);
    const bravo = server("bravo", [bind(24454, "24454", "udp"), bind(25565, "25570", "tcp", "::"), bind(25565, "2000")]);
    const ports = firewallPorts([alpha, bravo, ROUTER]);
    expect(ports).toEqual([
      { port: 2000, proto: "tcp" },
      { port: 25565, proto: "tcp" },
      { port: 25570, proto: "tcp" },
      { port: 19132, proto: "udp" },
      { port: 24454, proto: "udp" },
    ]);
    expect(portsFileText({ ports, running: ports.slice(1, 2) })).toBe(
      '{"ports":[{"port":2000,"proto":"tcp"},{"port":25565,"proto":"tcp"},{"port":25570,"proto":"tcp"},' +
        '{"port":19132,"proto":"udp"},{"port":24454,"proto":"udp"}],"running":[{"port":25565,"proto":"tcp"}]}',
    );
    expect(portsFileText({ ports: [], running: [] })).toBe('{"ports":[],"running":[]}');
  });

  it("names the ports whose container runs apart: a stopped server's stay on the list, but are not running", () => {
    const alpha = server("alpha", [bind(25565, "25570"), bind(19132, "19132", "udp")], [], false);
    const bravo = server("bravo", [bind(25565, "25571")]);
    // Two servers on one port, one of them stopped: it runs.
    const charlie = server("charlie", [bind(25565, "25571")], [], false);
    expect(firewallList([alpha, bravo, charlie, ROUTER])).toEqual({
      ports: [
        { port: 25565, proto: "tcp" },
        { port: 25570, proto: "tcp" },
        { port: 25571, proto: "tcp" },
        { port: 19132, proto: "udp" },
      ],
      running: [
        { port: 25565, proto: "tcp" },
        { port: 25571, proto: "tcp" },
      ],
    });
    expect(firewallList([])).toEqual({ ports: [], running: [] });
  });

  it("keeps the longest list the sync takes, every port running, far under its 64 KiB", () => {
    const widest = Array.from({ length: FIREWALL_PORTS_MAX }, (_, i) => ({ port: 65535 - i, proto: "udp" as const }));
    expect(Buffer.byteLength(portsFileText({ ports: widest, running: widest }))).toBeLessThan(FIREWALL_FILE_MAX_BYTES / 2);
  });
});
