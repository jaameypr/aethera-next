import { describe, it, expect } from "vitest";
import { OPEN_PORTS_MAX, parsePortList, type PortSpec } from "@/host/protocol/cloudnet";
import { closeProblem, openProblem, portList, reservedPorts } from "@/host/cloudnet/port-rules";
import type { CloudnetConfig } from "@/host/cloudnet/config";

// The port rules of a CloudNet node, as the runner checks them for a good
// error (the root helper checks them again, and is the boundary): SSH's
// ports, CloudNet's node and REST ports, WireGuard's and every port below
// 1024 are never opened, on either protocol; SSH's and the proxy's stay
// open; only a port that was opened is closed; at most 64 are open.

const CONFIG: CloudnetConfig = {
  cloudnetDir: "/opt/cloudnet",
  restUrl: "http://127.0.0.1:2812",
  cloudnetVersion: "4.0.0-RC17",
  proxyPort: 25565,
  sshPorts: [2222],
  nodePort: 1410,
  restPort: 2812,
  wireguardPort: 51820,
  eulaAcceptedAt: "2026-12-13T10:00:00Z",
};

const PROTOS = ["tcp", "udp"] as const;
const spec = (port: number, proto: "tcp" | "udp" = "tcp"): PortSpec => ({ port, proto });

describe("the reserved ports", () => {
  it("are SSH's, CloudNet's node and REST ports and WireGuard's", () => {
    expect([...reservedPorts(CONFIG)].sort((a, b) => a - b)).toEqual([1410, 2222, 2812, 51820]);
    expect([...reservedPorts({ ...CONFIG, sshPorts: [22, 2222] })].sort((a, b) => a - b)).toEqual([22, 1410, 2222, 2812, 51820]);
  });
});

describe("CloudNet's own ports", () => {
  const OTHER = { ...CONFIG, nodePort: 1411, restPort: 2813, wireguardPort: 51821 };

  it("are reserved at 1410, 2812 and 51820 whatever the config names, and at the config's ports too", () => {
    expect([...reservedPorts(OTHER)].sort((a, b) => a - b)).toEqual([1410, 1411, 2222, 2812, 2813, 51820, 51821]);
  });

  it.each(PROTOS)("are never opened over %s, under a config that names others", (proto) => {
    for (const port of [1410, 2812, 51820, 1411, 2813, 51821]) {
      expect(openProblem(spec(port, proto), OTHER, []), `${port}/${proto}`).toBe("RESERVED_PORT");
    }
  });
});

describe("opening a port", () => {
  it.each(PROTOS)("refuses a port below 1024 or a reserved one over %s", (proto) => {
    for (const port of [1, 22, 80, 443, 1023, 2222, 1410, 2812, 51820]) {
      expect(openProblem(spec(port, proto), CONFIG, []), `${port}/${proto}`).toBe("RESERVED_PORT");
    }
  });

  it("refuses 1410/udp, 2812/tcp and 51820/udp; 1023 is refused, 1024 opens", () => {
    expect(openProblem(spec(1410, "udp"), CONFIG, [])).toBe("RESERVED_PORT");
    expect(openProblem(spec(2812, "tcp"), CONFIG, [])).toBe("RESERVED_PORT");
    expect(openProblem(spec(51820, "udp"), CONFIG, [])).toBe("RESERVED_PORT");
    expect(openProblem(spec(1023), CONFIG, [])).toBe("RESERVED_PORT");
    expect(openProblem(spec(1024), CONFIG, [])).toBeNull();
    expect(openProblem(spec(1024, "udp"), CONFIG, [])).toBeNull();
  });

  it("refuses a reserved port even when it is in the list already", () => {
    expect(openProblem(spec(2812), CONFIG, [spec(2812)])).toBe("RESERVED_PORT");
  });

  it("changes nothing for the proxy port over tcp, or a port opened already", () => {
    expect(openProblem(spec(25565, "tcp"), CONFIG, [])).toBeNull();
    expect(openProblem(spec(25570, "udp"), CONFIG, [spec(25570, "udp")])).toBeNull();
    // At the limit too: nothing is added.
    const full = Array.from({ length: OPEN_PORTS_MAX }, (_, i) => spec(30000 + i));
    expect(openProblem(spec(25565, "tcp"), CONFIG, full)).toBeNull();
    expect(openProblem(spec(30000), CONFIG, full)).toBeNull();
  });

  it.each(PROTOS)("refuses a new port over %s when 64 are open, and takes one at 63", (proto) => {
    const full = Array.from({ length: OPEN_PORTS_MAX }, (_, i) => spec(30000 + i));
    expect(openProblem(spec(40000, proto), CONFIG, full)).toBe("TOO_MANY_PORTS");
    expect(openProblem(spec(40000, proto), CONFIG, full.slice(1))).toBeNull();
  });

  it("opens the proxy port over udp like any other", () => {
    expect(openProblem(spec(25565, "udp"), CONFIG, [])).toBeNull();
  });
});

describe("closing a port", () => {
  it.each(PROTOS)("refuses an SSH port over %s", (proto) => {
    expect(closeProblem(spec(2222, proto), CONFIG, [spec(2222, proto)])).toBe("FIXED_PORT");
    expect(closeProblem(spec(2222, proto), CONFIG, [])).toBe("FIXED_PORT");
  });

  it("refuses the proxy port over tcp, and closes it over udp only once it was opened", () => {
    expect(closeProblem(spec(25565, "tcp"), CONFIG, [])).toBe("FIXED_PORT");
    expect(closeProblem(spec(25565, "udp"), CONFIG, [])).toBe("NOT_OPENED");
    expect(closeProblem(spec(25565, "udp"), CONFIG, [spec(25565, "udp")])).toBeNull();
  });

  it.each(PROTOS)("refuses a port over %s that was not opened, and closes one that was", (proto) => {
    expect(closeProblem(spec(25570, proto), CONFIG, [])).toBe("NOT_OPENED");
    expect(closeProblem(spec(25570, proto), CONFIG, [spec(25570, proto === "tcp" ? "udp" : "tcp")])).toBe("NOT_OPENED");
    expect(closeProblem(spec(25570, proto), CONFIG, [spec(25570, proto)])).toBeNull();
    for (const port of [1410, 2812, 51820, 80]) {
      expect(closeProblem(spec(port, proto), CONFIG, []), `${port}/${proto}`).toBe("NOT_OPENED");
    }
  });
});

describe("on the panel's own machine", () => {
  const HERE: CloudnetConfig = {
    ...CONFIG,
    proxyPort: 44950,
    local: { servicePorts: [44955, 45954], memoryMaxMb: 4096, proxyAddress: "172.17.0.1" },
  };

  it.each(PROTOS)("no port is opened or closed over %s, whatever it is, and before every other rule", (proto) => {
    for (const port of [80, 1410, 2222, 25570, 44950, 44960]) {
      expect(openProblem(spec(port, proto), HERE, []), `${port}/${proto}`).toBe("FIREWALL_NOT_OURS");
      expect(openProblem(spec(port, proto), HERE, [spec(port, proto)]), `${port}/${proto}`).toBe("FIREWALL_NOT_OURS");
      expect(closeProblem(spec(port, proto), HERE, [spec(port, proto)]), `${port}/${proto}`).toBe("FIREWALL_NOT_OURS");
      expect(closeProblem(spec(port, proto), HERE, []), `${port}/${proto}`).toBe("FIREWALL_NOT_OURS");
    }
  });
});

describe("the list", () => {
  it("names the opened ports, and SSH's and the proxy's as fixed over tcp, sorted", () => {
    const list = portList({ ...CONFIG, sshPorts: [2222, 22] }, [spec(30001, "udp"), spec(25570), spec(30001, "tcp")]);
    expect(list).toEqual({
      opened: [spec(25570), spec(30001, "tcp"), spec(30001, "udp")],
      fixed: [
        { port: 22, proto: "tcp", reason: "ssh" },
        { port: 2222, proto: "tcp", reason: "ssh" },
        { port: 25565, proto: "tcp", reason: "proxy" },
      ],
    });
    expect(parsePortList(list)).toEqual(list);
  });

  it("does not change the list it was given", () => {
    const opened = [spec(30001), spec(25570)];
    portList(CONFIG, opened);
    expect(opened).toEqual([spec(30001), spec(25570)]);
  });
});
