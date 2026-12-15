import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import path from "node:path";
import { FIREWALL_DIR, PORTS_FILE, STATUS_FILE } from "@/host/rules/firewall";
import type { ContainerSpec, Host, ServerRef } from "@/host/types";
import {
  CA_FILE,
  DEBIAN_IMAGE,
  NODE1,
  PANEL_PORT,
  UBUNTU_IMAGE,
  docker,
  exec,
  execAsync,
  machine,
  removeMachine,
  up,
  type Harness,
  type Run,
} from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";
import { nodeMaker } from "./maker";

// Aethera's firewall on Debian 12 and Ubuntu 24.04 stand-ins that boot
// systemd, with Docker on them: turned on by hand on an installed node,
// confirmed only from a new SSH session, scanned from node1, following the
// list of ports (no connection let in while it changes), off again, rolled back, on and off over an owner's ufw that
// was on before, and removed with the runner. In those cases the list of
// ports is the test's own, with the runner stopped. Then a node installed
// with --firewall in one command, whose runner writes the list: a routed
// stand-in server with RCON and a UDP port published, the router on 25565,
// and a scan that finds only SSH, 25565 and the server's UDP port; the node
// page's view of it; over IPv6, a server's port reached through Docker's
// proxy only while the server runs; and --uninstall. Opt in: it takes minutes, downloads
// Docker, the router and node's image, and needs at least 2 GB of free
// memory (one machine at a time, each removed after its cases). The IPv6
// case needs an outer Docker that can make a network with --ipv6: without
// one it fails, it does not skip, as it is the only probe over IPv6.
//
//   npx tsx src/__tests__/nodes/harness/cli.ts image   (the runner from this checkout)
//   NODES_TEST_FIREWALL=1 npx vitest run src/__tests__/nodes/firewall.docker.test.ts
//   npx tsx src/__tests__/nodes/harness/cli.ts down

const ENABLED = process.env.NODES_TEST_FIREWALL === "1";

const FW_DEBIAN = { name: "nodes-test-fw-debian", image: DEBIAN_IMAGE, ip: "172.31.250.24", volume: "nodes-test-fw-debian-docker" };
const FW_UBUNTU = { name: "nodes-test-fw-ubuntu", image: UBUNTU_IMAGE, ip: "172.31.250.25", volume: "nodes-test-fw-ubuntu-docker" };

/** The runner's folder for the firewall, in the default data directory. */
const SHARED = `/home/.aethera/run/${FIREWALL_DIR}`;
const LIST = [{ port: 8080, proto: "tcp" }, { port: 19132, proto: "udp" }];
/** node1's key, which each machine lets in as root. */
const KEY = "/harness/fw/id";
const ROLLBACK_REASON = "Not confirmed within 2 minutes: turned off again.";
const RESTARTED_REASON = "The machine restarted before the firewall was confirmed.";
const JUMP = "-A DOCKER-USER -j aethera-forward";
/** A rule of the owner's, put in DOCKER-USER after --firewall. */
const OWNERS = "-A DOCKER-USER -s 203.0.113.0/24 -j DROP";
const STAND_IN_DIR = path.resolve(__dirname, "../host/fixtures/stand-in-server");
/** The players' domain of the node the runner writes the list on, and its server. */
const DOMAIN = "fw.test";
const alpha: ServerRef = { id: new mongoose.Types.ObjectId().toString(), projectKey: "p1", identifier: "alpha" };
/**
 * An IPv6 network of node1's and the machine's own, for a scan over IPv6:
 * the machines' network has none. The machine's address on it is its IPv4
 * address's last number.
 */
const V6_NET = { name: "nodes-test-fw-v6", subnet: "fd00:a7e:f0::/64", node1: "fd00:a7e:f0::10" };
const v6Of = (ip: string) => `fd00:a7e:f0::${ip.split(".").at(-1)}`;
/** A second server, beta, published straight on a port of its own, for the IPv6 case. */
const beta: ServerRef = { id: new mongoose.Types.ObjectId().toString(), projectKey: "p1", identifier: "beta" };
const BETA_PORT = 25570;
/** The server's RCON, published: never on the list. Its UDP port, published: on it. */
const RCON = { container: 25575, host: 25575 };
const UDP = { container: 19132, host: 19132, protocol: "udp" as const };

/**
 * A stand-in server (alpha unless named), publishing the ports given; routed
 * unless said otherwise. A routed server does not publish its game port.
 */
const standIn = (ports: ContainerSpec["ports"], name = "alpha", routed = true): ContainerSpec => ({
  preset: "minecraft",
  image: "nodes-test-mc",
  tag: "stable",
  env: { SERVER_PORT: "25565", RCON_PORT: "25575", STAND_IN_NAME: name },
  ports,
  restartPolicy: "unless-stopped",
  ...(routed ? { routing: { proxy: "none" as const } } : {}),
});

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let hosts: typeof import("@/lib/hosts");
let firewall: typeof import("@/lib/nodes/firewall.service");
const admin = new mongoose.Types.ObjectId().toString();

const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function ok(run: Run, what: string): string {
  if (run.status !== 0) throw new Error(`${what} failed:\n${run.out}`);
  return run.out;
}

/** Whether check() holds within ms, asked again and again. */
async function within(ms: number, check: () => boolean | Promise<boolean>): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await sleep(500);
  }
}

// ── The scanner: node1, from its own address on the machines' network ───────

function portList(spec: string): number[] {
  if (spec === "-") return Array.from({ length: 65535 }, (_, i) => i + 1);
  return spec.split(",").flatMap((part) => {
    const [from, to = from] = part.split("-").map(Number);
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  });
}

const nmap = (kind: "-sT" | "-sU", ip: string, ports: string) => `nmap ${ip.includes(":") ? "-6 " : ""}-Pn -n -T4 --max-retries 1 ${kind} -p${ports} ${ip} -oG -`;

/** nmap's state of each port asked about; one it does not list is in its "Ignored State". */
function scan(kind: "-sT" | "-sU", ip: string, ports: string): Map<number, string> {
  return portStates(ok(exec(NODE1.name, nmap(kind, ip, ports), { timeoutMs: 900_000 }), "nmap"), ports);
}

/** scan() without blocking: while a runner talks to the test panel, which answers from this process. */
async function scanAsync(kind: "-sT" | "-sU", ip: string, ports: string): Promise<Map<number, string>> {
  return portStates(ok(await execAsync(NODE1.name, nmap(kind, ip, ports), { timeoutMs: 900_000 }), "nmap"), ports);
}

/** The state of each port in nmap's grepable output. */
function portStates(out: string, ports: string): Map<number, string> {
  const states = new Map<number, string>();
  for (const [, port, state] of out.matchAll(/(\d+)\/([a-z|]+)\/(?:tcp|udp)\//g)) states.set(Number(port), state);
  const ignored = /Ignored State: ([a-z|]+) \(\d+\)/.exec(out)?.[1];
  for (const port of portList(ports)) {
    if (states.has(port)) continue;
    if (!ignored) throw new Error(`nmap said nothing of port ${port}:\n${out}`);
    states.set(port, ignored);
  }
  return states;
}

const tcpScan = (ip: string, ports = "-") => scan("-sT", ip, ports);
const udpScan = (ip: string, ports: string) => scan("-sU", ip, ports);
const tcpScanAsync = (ip: string, ports = "-") => scanAsync("-sT", ip, ports);
const udpScanAsync = (ip: string, ports: string) => scanAsync("-sU", ip, ports);
const opened = (states: Map<number, string>) =>
  [...states].filter(([, state]) => state === "open").map(([port]) => port).sort((a, b) => a - b);

/** A new SSH session from node1, as root. */
const sshFromNode1 = (ip: string, command: string) => `ssh -i ${KEY} -o StrictHostKeyChecking=no -o ConnectTimeout=5 root@${ip} ${quote(command)}`;
function overSsh(ip: string, command: string): Run {
  return exec(NODE1.name, sshFromNode1(ip, command));
}
/** overSsh() for a command that asks the test's panel, which answers only while this process does not wait. */
function overSshAsync(ip: string, command: string, timeoutMs: number): Promise<Run> {
  return execAsync(NODE1.name, sshFromNode1(ip, command), { timeoutMs });
}

// ── The machine ─────────────────────────────────────────────────────────────

/**
 * What the firewall needs of the machine and its kernel, with iptables and
 * ufw installed for the question and purged again: null, or why the
 * machine's cases are skipped.
 */
function probe(name: string): string | null {
  ok(exec(name, "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq iptables ufw >/dev/null", { timeoutMs: 600_000 }), `${name}: apt-get install iptables ufw`);
  try {
    // ufw keeps IPv6 rules too (IPV6=yes), and the sync tests its block with both.
    for (const tool of ["iptables", "ip6tables"]) {
      const listed = exec(name, `${tool} -S`);
      if (listed.status !== 0) return `the kernel has no netfilter that ${tool} can use (${tool} -S: ${listed.out.trim()})`;
      const rule = exec(
        name,
        [
          `${tool} -N nodes-test-probe`,
          `${tool} -A nodes-test-probe -p tcp -m conntrack --ctstate NEW --ctorigdstport 8080 --ctdir ORIGINAL -m conntrack --ctstate DNAT -j RETURN`,
          "added=$?",
          `${tool} -F nodes-test-probe; ${tool} -X nodes-test-probe`,
          'exit "$added"',
        ].join("\n"),
      );
      if (rule.status !== 0) return `the kernel lacks xt_conntrack's --ctorigdstport or --ctstate DNAT for ${tool} (${rule.out.trim()})`;
    }
    const ufw = exec(name, "ufw --version");
    if (ufw.status !== 0) return `ufw does not run (${ufw.out.trim()})`;
    return null;
  } finally {
    ok(
      exec(name, "export DEBIAN_FRONTEND=noninteractive; apt-get purge -y -qq ufw iptables >/dev/null && apt-get autoremove -y -qq --purge >/dev/null", {
        timeoutMs: 600_000,
      }),
      `${name}: apt-get purge ufw iptables`,
    );
  }
}

/**
 * The machine's firewall as far as Aethera's touches it: ufw, Aethera's
 * lines in ufw's files and in iptables, the chains' policies, rules of the
 * owner's in DOCKER-USER, the firewall's units and files. After off, the same
 * as before --firewall.
 */
const STATE = `export LC_ALL=C
if command -v ufw >/dev/null 2>&1; then echo "ufw: $(ufw status | head -n 1)"; else echo "ufw: not installed"; fi
# The SSH rule's comment, aethera-ssh, is kept in hex in user.rules.
for f in /etc/ufw/after.rules /etc/ufw/after6.rules /etc/ufw/user.rules /etc/ufw/user6.rules; do
  [ ! -f "$f" ] || grep -n -e aethera -e 616574686572612d737368 "$f" | sed "s|^|$f: |"
done
for t in iptables ip6tables; do
  command -v "$t" >/dev/null 2>&1 || continue
  "$t" -S | grep -E '^-P |aethera' | sed "s/^/$t: /"
  "$t" -S DOCKER-USER 2>/dev/null | grep -vx -e '-N DOCKER-USER' -e '-A DOCKER-USER -j RETURN' -e '-A DOCKER-USER -j aethera-forward' | sed "s/^/$t DOCKER-USER: /"
done
systemctl list-units --all --no-legend --plain 'aethera-firewall*' | sed 's/^/unit: /'
for f in /etc/systemd/system/aethera-firewall.path /etc/systemd/system/aethera-firewall.service \\
  /etc/systemd/system/aethera-firewall-early.service /etc/systemd/system/aethera-firewall-pending.service \\
  /etc/systemd/system/aethera-firewall-status.service /etc/systemd/system/aethera-firewall-status.timer \\
  /usr/local/lib/aethera/firewall-sync /usr/local/sbin/aethera-firewall /var/lib/aethera/firewall; do
  [ ! -e "$f" ] || echo "file: $f"
done
true`;

const firewallState = (name: string) => exec(name, STATE).out.trim();

/** ports.json's text for a list whose containers all run. */
const listText = (list: { port: number; proto: string }[]) => JSON.stringify({ ports: list, running: list });

/** The list of ports, written as the runner writes it: a temp file renamed over it. */
function writeList(name: string, list: { port: number; proto: string }[]): void {
  const file = `${SHARED}/${PORTS_FILE}`;
  ok(exec(name, `mkdir -p ${SHARED} && cat > ${file}.test.tmp && mv -f ${file}.test.tmp ${file}`, { input: listText(list) }), "write the list");
}

/** The sync's status.json on the machine. */
const statusOf = (name: string) => JSON.parse(ok(exec(name, `cat ${SHARED}/${STATUS_FILE}`), "status.json")) as Record<string, unknown>;

/**
 * Listeners in the machine's Docker, from the runner image: published TCP and
 * UDP, and one on the host's network. nmap resets each connection it made: a
 * socket's error is no reason to stop. They start again with Docker.
 */
function listeners(name: string): void {
  const node = (args: string, script: string) =>
    ok(exec(name, `docker run -d --restart unless-stopped ${args} --entrypoint node ${harness.runnerImage} -e ${quote(script)}`), `listener ${args}`);
  const tcp = 'const listen = (port) => require("net").createServer((s) => { s.on("error", () => {}); s.end(); }).listen(port);';
  node("--name fw-tcp -p 8080:8080 -p 8081:8081", `${tcp} listen(8080); listen(8081);`);
  node(
    "--name fw-udp -p 19132:19132/udp",
    'const s = require("dgram").createSocket("udp4"); s.on("error", () => {}); s.on("message", (m, r) => s.send(m.length ? m : Buffer.from("x"), r.port, r.address)); s.bind(19132);',
  );
  node("--name fw-host --network host", `${tcp} listen(9000);`);
}

/** The test's listeners that still run. */
const listening = (name: string) => exec(name, "docker ps --format '{{.Names}}' --filter name=^fw-").out.trim().split("\n").sort();
const LISTENERS = ["fw-host", "fw-tcp", "fw-udp"];

/** The rules (-A lines) of DOCKER-USER in iptables or ip6tables; null without the chain. */
function dockerUser(name: string, tool: "iptables" | "ip6tables"): string[] | null {
  const listed = exec(name, `${tool} -S DOCKER-USER`);
  return listed.status === 0 ? listed.out.split("\n").filter((line) => line.startsWith("-A ")) : null;
}
/** The tools whose DOCKER-USER Docker's published ports pass: ip6tables too where Docker keeps IPv6 rules. */
const dockerTools = (name: string): ("iptables" | "ip6tables")[] =>
  exec(name, "ip6tables -S DOCKER >/dev/null 2>&1").status === 0 ? ["iptables", "ip6tables"] : ["iptables"];
/** Whether the jump to Aethera's block is DOCKER-USER's first rule, once, wherever Docker's ports pass. */
const jumpFirst = (name: string) =>
  dockerTools(name).every((tool) => {
    const rules = dockerUser(name, tool);
    return rules !== null && rules[0] === JUMP && rules.filter((rule) => rule === JUMP).length === 1;
  });

describe.skipIf(!ENABLED)("Aethera's firewall on systemd stand-ins", () => {
  let publicKey = "";

  beforeAll(async () => {
    harness = up();
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    hosts = await import("@/lib/hosts");
    firewall = await import("@/lib/nodes/firewall.service");
    panel = new TestPanel({ host: harness.listenHost, port: PANEL_PORT, cert: harness.cert, key: harness.key, routes: await runnerRoutes() });
    await panel.start();
    ok(exec(NODE1.name, "apk add --no-cache nmap openssh-client >/dev/null", { timeoutMs: 300_000 }), "apk add nmap openssh-client");
    ok(exec(NODE1.name, `test -f ${KEY} || { mkdir -p /harness/fw && ssh-keygen -q -t ed25519 -N '' -f ${KEY}; }`), "ssh-keygen");
    publicKey = ok(exec(NODE1.name, `cat ${KEY}.pub`), "the public key");
  }, 30 * 60_000);

  afterAll(async () => {
    await panel?.stop();
    (await import("@/lib/nodes/presence")).forgetAll();
    (await import("@/lib/nodes/outbox")).dropAll();
    await mongoose.disconnect();
    await mongo?.stop();
  }, 120_000);

  describe.each([FW_DEBIAN, FW_UBUNTU])("$name", (m) => {
    /** Why the machine cannot carry the firewall, if it cannot. */
    let missing: string | null = null;
    /** firewallState() before the first --firewall. */
    let before = "";

    beforeAll(() => {
      machine(m.name, m.image, m.ip, { systemd: true, dockerVolume: m.volume, packages: ["openssh-server"] });
      // node1's key, and the machine's own, for a session from the machine itself.
      ok(
        exec(
          m.name,
          [
            "set -e",
            "mkdir -p -m 0700 /root/.ssh",
            "cat >> /root/.ssh/authorized_keys",
            "ssh-keygen -q -t ed25519 -N '' -f /root/.ssh/self",
            "cat /root/.ssh/self.pub >> /root/.ssh/authorized_keys",
            "chmod 0600 /root/.ssh/authorized_keys",
            // The image's policy-rc.d kept apt from starting SSH: started as a boot starts it.
            "for unit in ssh.socket ssh.service; do if systemctl is-enabled --quiet $unit; then systemctl start $unit; fi; done",
            // No forwarding, as on a fresh VM: Docker turns it on, and then sets FORWARD's policy to DROP.
            "echo 0 > /proc/sys/net/ipv4/ip_forward",
          ].join("\n"),
          { input: publicKey },
        ),
        `${m.name}: the SSH keys`,
      );
      // A machine made again under the same address has a new host key.
      exec(NODE1.name, `ssh-keygen -R ${m.ip} >/dev/null 2>&1; true`);
      ok(overSsh(m.ip, "true"), `SSH from node1 to ${m.name}`);
      missing = probe(m.name);
      if (missing) console.warn(`${m.name}: the firewall's cases are skipped: ${missing}`);
    }, 30 * 60_000);

    afterAll(() => removeMachine(m.name, m.volume), 120_000);

    it("installs a node, turns the firewall on by hand, and refuses a confirmation from the old session", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const { token } = await nodes.addNode(m.name.replace("nodes-test-", ""), await nodeMaker(admin));
      const install = await execAsync(m.name, `${setup.installCommand(harness.panelUrl, token)} --ca-cert ${CA_FILE} --yes`, { timeoutMs: 900_000 });
      expect(install.out).toMatch(/The runner runs/);
      expect(install.status).toBe(0);

      // The list is the test's own: no runner rewrites it.
      ok(exec(m.name, "docker stop aethera-runner"), "docker stop aethera-runner");
      listeners(m.name);
      writeList(m.name, LIST);
      // Without the firewall, everything that listens answers.
      expect(await within(30_000, () => opened(tcpScan(m.ip, "22,8080,8081,9000")).join() === "22,8080,8081,9000")).toBe(true);
      expect(udpScan(m.ip, "19132,19133")).toEqual(new Map([[19132, "open"], [19133, "closed"]]));
      before = firewallState(m.name);
      expect(before).toMatch(/^ufw: not installed$/m);
      // Docker's, which ufw's disable would leave at ACCEPT.
      expect(before).toMatch(/^iptables: -P FORWARD DROP$/m);
      expect(before).not.toMatch(/aethera|^(unit|file):/m);

      const on = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall"), { timeoutMs: 600_000 });
      expect(on.out).toContain("The firewall is on. Open: SSH and the ports of Aethera's servers.");
      expect(on.status).toBe(0);

      const old = exec(m.name, "aethera-firewall confirm");
      expect(old.out).toContain("Run this from a NEW SSH session, opened after the firewall went on");
      expect(old.status).toBe(1);
      // A new session from the machine itself goes over lo, which ufw lets in: no proof either.
      for (const address of [m.ip, "127.0.0.1"]) {
        const self = exec(m.name, `ssh -i /root/.ssh/self -o StrictHostKeyChecking=no -o ConnectTimeout=5 root@${address} aethera-firewall confirm`);
        expect(self.out, address).toContain("Run this from a NEW SSH session that comes from outside this machine");
        expect(self.status, address).toBe(1);
      }
      const status = exec(m.name, "aethera-firewall status").out;
      expect(status).toContain("Aethera's firewall: on");
      expect(status).toContain("Open for Aethera's servers: 8080/tcp, 19132/udp");
      expect(status).toContain("SSH: 22/tcp");
      expect(status).toContain("Docker's published ports: filtered");
      expect(status).toMatch(/Waiting for your confirmation: .*\nWithout it, the firewall is turned off again in about \d+ s\./);
      expect(jumpFirst(m.name)).toBe(true);
      // The node page's status says on: the sync's first apply ran while ufw was not on yet.
      expect(statusOf(m.name)).toMatchObject({ on: true, ports: LIST, error: null });
      expect(exec(m.name, "systemctl is-active aethera-firewall-status.timer").out.trim()).toBe("active");
      // Pending until confirmed: a restart before then turns the firewall off again.
      expect(exec(m.name, "test -f /var/lib/aethera/firewall/pending").status).toBe(0);
    }, 1_200_000);

    it("confirms from a new SSH session; a scan finds only SSH and the listed ports open", ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const confirm = overSsh(m.ip, "aethera-firewall confirm");
      expect(confirm.out).toContain("Confirmed: the firewall stays on.");
      expect(confirm.status).toBe(0);
      expect(exec(m.name, "systemctl is-active aethera-firewall-rollback.timer").out.trim()).toBe("inactive");
      expect(exec(m.name, "test -e /var/lib/aethera/firewall/pending").status).not.toBe(0);
      // The rule as ufw itself writes it back, which off looks for to delete it.
      expect(exec(m.name, "LC_ALL=C ufw show added").out.split("\n")).toContain("ufw allow 22/tcp comment 'aethera-ssh'");

      const tcp = tcpScan(m.ip);
      expect(opened(tcp)).toEqual([22, 8080]);
      expect([...tcp.values()]).not.toContain("closed");
      expect(tcp.get(8081)).toBe("filtered");
      expect(tcp.get(9000)).toBe("filtered");
      expect(udpScan(m.ip, "19132,19133")).toEqual(new Map([[19132, "open"], [19133, "open|filtered"]]));
    }, 1_200_000);

    it("tells the node page the firewall is off at the status's next run after ufw disable, and on again", ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // The timer runs the status's service every 2 minutes: here by hand,
      // the timer stopped meanwhile.
      ok(exec(m.name, "systemctl stop aethera-firewall-status.timer"), "the status's timer stopped");
      const recheck = () => ok(exec(m.name, "systemctl start aethera-firewall-status.service", { timeoutMs: 60_000 }), "the status's service");
      const appliedAt = statusOf(m.name).appliedAt;
      ok(exec(m.name, "ufw disable"), "ufw disable");
      // No list changed: until the status's service runs, nothing says so.
      expect(statusOf(m.name)).toMatchObject({ on: true });
      recheck();
      expect(statusOf(m.name)).toMatchObject({ on: false, ports: LIST, appliedAt, error: null });
      expect(exec(m.name, "aethera-firewall status").out).toContain("Aethera's firewall: off (ufw is inactive)");

      ok(exec(m.name, "ufw --force enable"), "ufw enable");
      recheck();
      expect(statusOf(m.name)).toMatchObject({ on: true, ports: LIST, appliedAt, error: null });
      expect(jumpFirst(m.name)).toBe(true);
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080]);
      ok(exec(m.name, "systemctl start aethera-firewall-status.timer"), "the status's timer again");
    }, 300_000);

    it("follows the list: a port added opens, a port taken out closes, within 15 s", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      expect(listening(m.name)).toEqual(["fw-host", "fw-tcp", "fw-udp"]);
      writeList(m.name, [...LIST, { port: 8081, proto: "tcp" }]);
      expect(await within(15_000, () => tcpScan(m.ip, "8081").get(8081) === "open"), "8081 open").toBe(true);
      writeList(m.name, [{ port: 8081, proto: "tcp" }, { port: 19132, proto: "udp" }]);
      expect(await within(15_000, () => tcpScan(m.ip, "8080").get(8080) === "filtered"), "8080 shut").toBe(true);
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8081]);
      expect(exec(m.name, "aethera-firewall status").out).toContain("Open for Aethera's servers: 8081/tcp, 19132/udp");
    }, 300_000);

    it("follows a burst of 10 changes in 5 s to the last list, and goes on following", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const file = `${SHARED}/${PORTS_FILE}`;
      const lists = Array.from({ length: 10 }, (_, i) => listText(i % 2 ? [...LIST, { port: 8081, proto: "tcp" }] : LIST));
      ok(
        exec(m.name, lists.map((list) => `printf '%s' ${quote(list)} > ${file}.test.tmp && mv -f ${file}.test.tmp ${file} && sleep 0.5`).join("\n"), {
          timeoutMs: 60_000,
        }),
        "the burst",
      );
      // The last had 8081.
      expect(await within(15_000, () => opened(tcpScan(m.ip, "8080,8081")).join() === "8080,8081"), "the last list").toBe(true);
      // No start limit stopped the path unit.
      expect(exec(m.name, "systemctl is-active aethera-firewall.path").out.trim()).toBe("active");
      expect(exec(m.name, "systemctl is-failed --quiet aethera-firewall.service").status).not.toBe(0);
      writeList(m.name, LIST);
      expect(await within(15_000, () => tcpScan(m.ip, "8081").get(8081) === "filtered"), "8081 shut").toBe(true);
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080]);
      expect(exec(m.name, "aethera-firewall status").out).toContain("Open for Aethera's servers: 8080/tcp, 19132/udp");
    }, 300_000);

    it("never lets a connection in while the list changes: servers start and stop again and again, a connect loop runs, and none gets through", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      expect(listening(m.name)).toEqual(LISTENERS);
      const file = `${SHARED}/${PORTS_FILE}`;
      const stopped = JSON.stringify({ ports: LIST, running: [] });
      /** Connections that went through to port from node1: loops at once, each connecting again and again for seconds. */
      const connects = (port: number, seconds: number, loops: number) =>
        execAsync(
          NODE1.name,
          [
            `end=$(($(date +%s) + ${seconds}))`,
            `for i in $(seq ${loops}); do`,
            `  ( while [ "$(date +%s)" -lt "$end" ]; do nc -w 1 ${m.ip} ${port} </dev/null >/dev/null 2>&1 && echo hit; done ) &`,
            "done",
            "wait",
          ].join("\n"),
          { timeoutMs: (seconds + 60) * 1000 },
        );
      const hits = (out: string) => out.split("\n").filter((line) => line === "hit").length;

      // The loop finds a port that is open: 8080, on the list.
      expect(hits(ok(await connects(8080, 3, 2), "connect to 8080"))).toBeGreaterThan(0);

      // 9000, on the host and let in by nothing, while the list goes from
      // running to stopped and back 16 times. A ufw reload would let
      // everything in while it runs: its stop sets INPUT's policy to ACCEPT.
      const loop = connects(9000, 45, 16);
      await sleep(2000);
      const toggles = Array.from({ length: 16 }, (_, i) => (i % 2 ? listText(LIST) : stopped));
      ok(
        exec(m.name, toggles.map((list) => `printf '%s' ${quote(list)} > ${file}.test.tmp && mv -f ${file}.test.tmp ${file} && sleep 2.5`).join("\n"), {
          timeoutMs: 120_000,
        }),
        "the toggles",
      );
      expect(hits(ok(await loop, "connect to 9000")), "connections to 9000 that went through").toBe(0);

      // The list is loaded live: aethera-input6 follows it, ufw's chain jumps to it once, and ufw stays on.
      const input6 = () => exec(m.name, "ip6tables -S aethera-input6").out;
      writeList(m.name, LIST);
      expect(await within(15_000, () => /--dport 8080 /.test(input6()) && /--dport 19132 /.test(input6())), "running: let in").toBe(true);
      ok(exec(m.name, `printf '%s' ${quote(stopped)} > ${file}.test.tmp && mv -f ${file}.test.tmp ${file}`), "stopped");
      expect(await within(15_000, () => !/--dport/.test(input6())), "stopped: shut").toBe(true);
      expect(exec(m.name, "ip6tables -S ufw6-after-input").out.split("\n").filter((line) => line.endsWith("-j aethera-input6"))).toEqual([
        "-A ufw6-after-input -j aethera-input6",
      ]);
      expect(exec(m.name, "LC_ALL=C ufw status").out).toMatch(/^Status: active$/m);
      writeList(m.name, LIST);
      expect(await within(15_000, () => /--dport 8080 /.test(input6())), "running again").toBe(true);
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080]);
    }, 300_000);

    it("keeps an owner's rule in DOCKER-USER through ufw reload and a sync, the jump first", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      ok(exec(m.name, `iptables ${OWNERS}`), "the owner's rule");
      ok(exec(m.name, "ufw reload"), "ufw reload");
      expect(dockerUser(m.name, "iptables")).toContain(OWNERS);
      expect(jumpFirst(m.name)).toBe(true);
      // A sync, which loads the list live.
      writeList(m.name, [...LIST, { port: 8081, proto: "tcp" }]);
      expect(await within(15_000, () => tcpScan(m.ip, "8081").get(8081) === "open"), "8081 open").toBe(true);
      expect(dockerUser(m.name, "iptables")).toContain(OWNERS);
      expect(jumpFirst(m.name)).toBe(true);
      writeList(m.name, LIST);
      expect(await within(15_000, () => tcpScan(m.ip, "8081").get(8081) === "filtered"), "8081 shut").toBe(true);
      ok(exec(m.name, `iptables ${OWNERS.replace("-A", "-D")}`), "the owner's rule out again");
    }, 300_000);

    it("keeps the jump first when Docker restarts: the scan is the same", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      ok(exec(m.name, "systemctl restart docker", { timeoutMs: 180_000 }), "systemctl restart docker");
      expect(await within(60_000, () => listening(m.name).join() === LISTENERS.join()), "the listeners again").toBe(true);
      expect(jumpFirst(m.name)).toBe(true);
      expect(exec(m.name, "aethera-firewall status").out).toContain("Docker's published ports: filtered");
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080]);
      expect(udpScan(m.ip, "19132,19133")).toEqual(new Map([[19132, "open"], [19133, "open|filtered"]]));
    }, 300_000);

    it("puts the jump first again after a restart: ufw, then the early unit, then Docker", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // As at boot: Docker down, its chains and Aethera's jump gone; ufw loads
      // its rules, the early unit runs before Docker, then Docker starts.
      ok(
        exec(
          m.name,
          [
            "systemctl stop docker.socket docker.service",
            "for t in iptables ip6tables; do",
            "  while $t -D FORWARD -j DOCKER-USER 2>/dev/null; do :; done",
            "  $t -F DOCKER-USER 2>/dev/null; $t -X DOCKER-USER 2>/dev/null",
            "done",
            "ufw reload",
            "systemctl start aethera-firewall-early.service",
            "systemctl start docker.socket docker.service",
          ].join("\n"),
          { timeoutMs: 180_000 },
        ),
        "the restart",
      );
      expect(await within(60_000, () => listening(m.name).join() === LISTENERS.join()), "the listeners again").toBe(true);
      expect(jumpFirst(m.name)).toBe(true);
      expect(exec(m.name, "aethera-firewall status").out).toContain("Docker's published ports: filtered");
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080]);
      expect(udpScan(m.ip, "19132,19133")).toEqual(new Map([[19132, "open"], [19133, "open|filtered"]]));
    }, 300_000);

    it("--firewall-off leaves the machine as before", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // The status's runs since --firewall, by the timer and by hand, all went through.
      const journal = () => exec(m.name, "journalctl -u aethera-firewall-status.service --no-pager -n 40").out;
      expect(exec(m.name, "systemctl is-failed --quiet aethera-firewall-status.service").status, journal()).not.toBe(0);
      const off = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall-off"), { timeoutMs: 300_000 });
      expect(off.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
      expect(off.status).toBe(0);
      expect(firewallState(m.name)).toBe(before);
      expect(exec(m.name, `test -e ${SHARED}/${STATUS_FILE}`).status).not.toBe(0);
      expect(listening(m.name)).toEqual(LISTENERS);
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080, 8081, 9000]);
    }, 600_000);

    it("turns off again when the machine restarts before the confirmation", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const on = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall"), { timeoutMs: 600_000 });
      expect(on.out).toContain("The firewall is on.");
      expect(on.status).toBe(0);
      // A restart loses the rollback's timer; at boot, the pending unit runs before anyone confirms.
      ok(exec(m.name, "systemctl stop aethera-firewall-rollback.timer"), "the timer, lost");
      const boot = exec(m.name, "systemctl start aethera-firewall-pending.service", { timeoutMs: 180_000 });
      expect(boot.status, boot.out).toBe(0);
      expect(await within(30_000, () => firewallState(m.name) === before), firewallState(m.name)).toBe(true);
      const status = JSON.parse(ok(exec(m.name, `cat ${SHARED}/${STATUS_FILE}`), "status.json")) as Record<string, unknown>;
      expect(status).toMatchObject({ on: false, ports: [], error: RESTARTED_REASON });
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080, 8081, 9000]);
    }, 600_000);

    it("rolls back unless confirmed within 2 minutes", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const on = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall"), { timeoutMs: 600_000 });
      expect(on.out).toContain("The firewall is on.");
      expect(on.status).toBe(0);
      const since = Date.now();
      // Nobody confirms. Gone: the timer, the rollback that ran, and the command it ran.
      const gone = () =>
        exec(
          m.name,
          "systemctl is-active --quiet aethera-firewall-rollback.timer || systemctl is-active --quiet aethera-firewall-rollback.service || test -e /usr/local/sbin/aethera-firewall",
        ).status !== 0;
      // Each bound the poll's own deadline, counted from when --firewall was done.
      expect(await within(since + 100_000 - Date.now(), gone), "rolled back before 100 s").toBe(false);
      expect(await within(since + 150_000 - Date.now(), gone), "rolled back within 150 s").toBe(true);
      expect(firewallState(m.name)).toBe(before);
      const status = JSON.parse(ok(exec(m.name, `cat ${SHARED}/${STATUS_FILE}`), "status.json")) as Record<string, unknown>;
      expect(status).toMatchObject({ on: false, ports: [], error: ROLLBACK_REASON });
    }, 600_000);

    it("keeps the owner's ufw, on before --firewall with rules of the owner's: after off it is on again with them", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // The owner's ufw: SSH, and a port of the machine's own, let in.
      ok(exec(m.name, "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ufw >/dev/null", { timeoutMs: 600_000 }), "apt-get install ufw");
      ok(exec(m.name, "ufw allow 22/tcp && ufw allow 9000/tcp comment 'the owner' && ufw --force enable"), "the owner's ufw");
      const owners = ok(exec(m.name, "LC_ALL=C ufw show added"), "ufw show added");
      expect(owners).toContain("ufw allow 9000/tcp comment 'the owner'");
      const owned = firewallState(m.name);
      expect(owned).toMatch(/^ufw: Status: active$/m);
      // ufw does not shut Docker's published ports.
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080, 8081, 9000]);

      const on = await overSshAsync(m.ip, setup.scriptCommand(harness.panelUrl, "--firewall"), 600_000);
      expect(on.out).toContain("SSH 22: your rule stays: ufw allow 22/tcp");
      // 8080 is on the list, 9000 the owner's rule lets in.
      expect(on.out).toContain("[aethera]   published by containers other than Aethera's: 8081/tcp (fw-tcp)\n");
      expect(on.out).not.toMatch(/on this machine: .*\b(22|9000)\/tcp/);
      expect(on.out).toContain("ufw was on already: its rules stay.");
      expect(on.status).toBe(0);
      expect(overSsh(m.ip, "aethera-firewall confirm").out).toContain("Confirmed: the firewall stays on.");
      expect(jumpFirst(m.name)).toBe(true);
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080, 9000]);
      expect(udpScan(m.ip, "19132,19133")).toEqual(new Map([[19132, "open"], [19133, "open|filtered"]]));

      const off = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall-off"), { timeoutMs: 300_000 });
      expect(off.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
      expect(off.status).toBe(0);
      expect(firewallState(m.name)).toBe(owned);
      expect(exec(m.name, "LC_ALL=C ufw show added").out).toBe(owners);
      expect(opened(tcpScan(m.ip, "22,8080,8081,9000"))).toEqual([22, 8080, 8081, 9000]);
    }, 1_200_000);

    it("keeps an owner's ufw with IPV6=no: after off, ip6tables is as before, Docker's IPv6 chains in it", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // The owner's ufw lets everything in, with IPV6=no: it drops all of
      // IPv6. No SSH rule of the owner's, which --firewall would refuse to
      // keep for IPv4 alone.
      ok(
        exec(
          m.name,
          [
            "set -e",
            "ufw --force delete allow 22/tcp",
            "ufw default allow incoming",
            "sed -i 's/^IPV6=.*/IPV6=no/' /etc/default/ufw",
            "ufw reload",
            // As at boot: ufw first, then Docker, which makes its IPv6 chains again.
            "systemctl restart docker",
          ].join("\n"),
          { timeoutMs: 180_000 },
        ),
        "the owner's ufw with IPV6=no",
      );
      expect(await within(60_000, () => listening(m.name).join() === LISTENERS.join()), "the listeners again").toBe(true);
      const v6Before = ok(exec(m.name, "ip6tables -S"), "ip6tables -S");
      expect(v6Before).toMatch(/^-P INPUT DROP$/m);
      // Docker's IPv6 chains, which ufw's reload with IPV6=no empties, are what off must put back.
      if (!/^-N DOCKER/m.test(v6Before)) console.warn(`${m.name}: Docker keeps no IPv6 chains here: only ufw's and Aethera's are compared`);
      const owned = firewallState(m.name);

      try {
        const on = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall"), { timeoutMs: 600_000 });
        expect(on.out).toContain("The firewall is on.");
        expect(on.status, on.out).toBe(0);
        expect(overSsh(m.ip, "aethera-firewall confirm").out).toContain("Confirmed: the firewall stays on.");
        expect(exec(m.name, "ip6tables -S").out).toMatch(/^-N ufw6-user-input$/m);
        expect(jumpFirst(m.name)).toBe(true);

        const off = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall-off"), { timeoutMs: 300_000 });
        expect(off.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
        expect(off.status, off.out).toBe(0);
        expect(exec(m.name, "ip6tables -S").out).toBe(v6Before);
        expect(firewallState(m.name)).toBe(owned);
      } finally {
        // The owner's ufw of the cases before, again; after a failure, Aethera's firewall off first.
        exec(m.name, "test ! -x /usr/local/sbin/aethera-firewall || aethera-firewall off", { timeoutMs: 300_000 });
        ok(
          exec(
            m.name,
            ["set -e", "sed -i 's/^IPV6=.*/IPV6=yes/' /etc/default/ufw", "ufw reload", "ufw allow 22/tcp", "ufw default deny incoming"].join("\n"),
          ),
          "the owner's ufw as before",
        );
      }
    }, 1_200_000);

    it("--uninstall removes the firewall with the runner", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // The owner's ufw stays, on, with the owner's rules.
      const start = firewallState(m.name);
      expect(start).toMatch(/^ufw: Status: active$/m);
      // On once more, after a rollback that ran: its units' name is free again.
      // From an SSH session this time, which came in on SSH's port.
      const on = await overSshAsync(m.ip, setup.scriptCommand(harness.panelUrl, "--firewall"), 600_000);
      expect(on.out).toContain("The firewall is on.");
      expect(on.status).toBe(0);
      expect(overSsh(m.ip, "aethera-firewall confirm").out).toContain("Confirmed: the firewall stays on.");

      const gone = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--uninstall --yes"), { timeoutMs: 300_000 });
      expect(gone.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
      expect(gone.out).toContain("The runner and its key are removed from this machine.");
      expect(gone.status).toBe(0);
      expect(exec(m.name, "docker ps -aq --filter name=^aethera-runner$; docker volume ls -q --filter name=^aethera-runner$").out.trim()).toBe("");
      expect(exec(m.name, `test -e ${SHARED}`).status).not.toBe(0);
      expect(firewallState(m.name)).toBe(start);
      // The machine is left as a fresh one with Docker: without the test's listeners.
      ok(exec(m.name, "docker rm -f -v fw-tcp fw-udp fw-host"), "remove the listeners");
    }, 900_000);

    // ── A node installed with --firewall, whose runner writes the list ───────

    /** The node of the cases below, and its server's container. */
    let nodeId = "";
    let alphaId = "";
    /** firewallState() before the install with --firewall. */
    let beforeNode = "";
    const host = (): Host => hosts.hostFor({ host: nodeId });

    it("installs a node with --firewall in one command, confirmed from a new SSH session", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // The owner's ufw stays on, with SSH: the rule for 9000 above would show
      // a port that nothing listens on as closed.
      ok(exec(m.name, "ufw --force delete allow 9000/tcp"), "the owner's rule for 9000 out");
      expect(exec(m.name, "LC_ALL=C ufw show added").out).not.toContain("9000");
      // The stand-in server's image, built on the machine.
      exec(m.name, "rm -rf /root/stand-in");
      const copied = docker(["cp", STAND_IN_DIR, `${m.name}:/root/stand-in`]);
      expect(copied.status, copied.out).toBe(0);
      const built = exec(m.name, "docker build -q -t nodes-test-mc:stable /root/stand-in >/dev/null && echo built", { timeoutMs: 600_000 });
      expect(built.out, built.out).toContain("built");
      beforeNode = firewallState(m.name);

      const added = await nodes.addNode(`${m.name.replace("nodes-test-", "")}-node`, admin);
      nodeId = added.nodeId;
      const install = await execAsync(
        m.name,
        setup.installCommand(harness.panelUrl, added.token) + " --firewall --allowed-images nodes-test-mc --ca-cert " + CA_FILE,
        { timeoutMs: 900_000 },
      );
      expect(install.out).toMatch(/The runner runs/);
      expect(install.out).toContain("The firewall is on.");
      expect(install.status, install.out).toBe(0);
      expect(exec(m.name, "test -f /var/lib/aethera/firewall/pending").status).toBe(0);

      const confirm = overSsh(m.ip, "aethera-firewall confirm");
      expect(confirm.out).toContain("Confirmed: the firewall stays on.");
      expect(confirm.status).toBe(0);
      expect(await within(90_000, async () => (await nodes.nodeState(nodeId))?.online === true), "the node online").toBe(true);
      // The runner wrote the list: nothing of Aethera's publishes a port yet.
      expect(JSON.parse(ok(exec(m.name, `cat ${SHARED}/${PORTS_FILE}`), "ports.json"))).toEqual({ ports: [], running: [] });
      expect(opened(await tcpScanAsync(m.ip, "22,25565,25575"))).toEqual([22]);
    }, 1_200_000);

    it("shows a scan only SSH, 25565 and the server's UDP port; RCON stays shut", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // The domain and the router first (pulled from Docker Hub): the host deploys
      // a routed server only then. Its route waits for it, and is live once
      // applied again after the deploy, as routing-node1.docker.test.ts does.
      const wish = { domain: DOMAIN, routes: [{ name: "alpha", server: alpha }] };
      const waiting = await host().routing.apply(wish);
      expect(waiting).toMatchObject({ router: "running", routes: [{ name: "alpha", live: false, reason: "no-container" }] });
      alphaId = (await host().containers.deploy(alpha, standIn([RCON, UDP]))).containerId;
      expect(await host().routing.apply(wish)).toMatchObject({ router: "running", routes: [{ name: "alpha", live: true }] });
      const list = [{ port: 25565, proto: "tcp" }, { port: 19132, proto: "udp" }];
      expect(
        await within(15_000, () => exec(m.name, `cat ${SHARED}/${PORTS_FILE}`).out === listText(list)),
        "the runner's list",
      ).toBe(true);
      // Applied by the sync before the scan: a ufw reload in the middle of it
      // looks like lost packets to nmap, which then slows down past its limit.
      const applied = () => {
        const status = exec(m.name, `cat ${SHARED}/${STATUS_FILE}`);
        return status.status === 0 && JSON.stringify((JSON.parse(status.out) as { ports: unknown }).ports) === JSON.stringify(list);
      };
      expect(await within(30_000, applied), "the sync applied the list").toBe(true);
      expect(await within(30_000, async () => (await tcpScanAsync(m.ip, "25565")).get(25565) === "open"), "25565 open").toBe(true);

      const tcp = await tcpScanAsync(m.ip);
      expect(opened(tcp)).toEqual([22, 25565]);
      // Published, but RCON: the firewall drops it before the container could say no.
      expect([...tcp.values()]).not.toContain("closed");
      expect(tcp.get(25575)).toBe("filtered");
      const udp = await udpScanAsync(m.ip, "19132,19133");
      // Nothing listens there in the stand-in: "closed" is its answer, so it got there.
      expect(["open", "closed"]).toContain(udp.get(19132));
      expect(udp.get(19133)).toBe("open|filtered");
    }, 1_200_000);

    it("shows the firewall in the node page's view: on, ports [25565/tcp, 19132/udp], sshPorts [22]", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      expect(await firewall.firewallView(nodeId)).toEqual({
        state: {
          on: true,
          ports: [
            { port: 25565, proto: "tcp" },
            { port: 19132, proto: "udp" },
          ],
          sshPorts: [22],
          appliedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
          error: null,
        },
      });
    }, 120_000);

    it("shuts the UDP port within 15 s when the server loses its exception", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      await host().containers.remove(alphaId, { mode: "force" });
      alphaId = (await host().containers.deploy(alpha, standIn([RCON]))).containerId;
      expect(await within(15_000, async () => (await udpScanAsync(m.ip, "19132")).get(19132) === "open|filtered"), "19132 shut").toBe(true);
      const list = [{ port: 25565, proto: "tcp" }];
      expect(JSON.parse(ok(exec(m.name, `cat ${SHARED}/${PORTS_FILE}`), "ports.json"))).toEqual({ ports: list, running: list });
      // With the container gone, nothing of Docker's is behind 19132 any more:
      // the scan can say shut before the sync has applied the list.
      const applied = async () => JSON.stringify((await firewall.firewallView(nodeId)).state?.ports) === JSON.stringify(list);
      expect(await within(15_000, applied), "the sync applied the list").toBe(true);
      expect((await firewall.firewallView(nodeId)).state).toMatchObject({ on: true, ports: list, error: null });
      expect(opened(await tcpScanAsync(m.ip, "22,25565,25575"))).toEqual([22, 25565]);
    }, 300_000);

    it("lets an IPv6 client reach a server's port through Docker's proxy while the server runs, and not once it stops", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const v6 = v6Of(m.ip);
      const list = () => JSON.parse(ok(exec(m.name, `cat ${SHARED}/${PORTS_FILE}`), "ports.json")) as { ports: unknown[]; running: unknown[] };
      const betaPort = { port: BETA_PORT, proto: "tcp" };
      const has = (ports: unknown[]) => ports.some((entry) => JSON.stringify(entry) === JSON.stringify(betaPort));
      if (docker(["network", "inspect", V6_NET.name]).status !== 0) {
        const made = docker(["network", "create", "--ipv6", "--subnet", V6_NET.subnet, V6_NET.name]);
        expect(made.status, made.out).toBe(0);
      }
      let betaId = "";
      try {
        for (const [container, ip] of [[NODE1.name, V6_NET.node1], [m.name, v6]]) {
          const joined = docker(["network", "connect", "--ip6", ip, V6_NET.name, container]);
          expect(joined.status, joined.out).toBe(0);
        }
        expect(await within(30_000, () => exec(NODE1.name, `ping -6 -c 1 -W 2 ${v6}`).status === 0), "node1 reaches the machine over IPv6").toBe(true);

        betaId = (await host().containers.deploy(beta, standIn([{ container: 25565, host: BETA_PORT }], "beta", false))).containerId;
        expect(await within(15_000, () => has(list().running)), "beta's port in the list's running").toBe(true);
        // Over IPv6, Docker's proxy holds it on [::]: through INPUT, which lets it in.
        expect(await within(30_000, async () => (await tcpScanAsync(v6, String(BETA_PORT))).get(BETA_PORT) === "open"), "open over IPv6").toBe(true);
        expect((await tcpScanAsync(m.ip, String(BETA_PORT))).get(BETA_PORT)).toBe("open");

        await host().containers.stop(betaId, 10);
        expect(await within(15_000, () => !has(list().running) && has(list().ports)), "beta's port out of running, still on the list").toBe(true);
        // Not reached: dropped, as ufw drops what nothing lets in. "closed"
        // would be the kernel's answer through a line that stayed.
        expect(await within(30_000, async () => (await tcpScanAsync(v6, String(BETA_PORT))).get(BETA_PORT) === "filtered"), "shut over IPv6").toBe(true);
        expect((await tcpScanAsync(m.ip, String(BETA_PORT))).get(BETA_PORT)).toBe("filtered");
        // The rest stays as it was.
        expect(opened(await tcpScanAsync(m.ip, "22,25565,25575"))).toEqual([22, 25565]);
      } finally {
        if (betaId) await host().containers.remove(betaId, { mode: "force" });
        for (const container of [NODE1.name, m.name]) docker(["network", "disconnect", "--force", V6_NET.name, container]);
        docker(["network", "rm", V6_NET.name]);
      }
    }, 600_000);

    it("--uninstall removes everything", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const removed = await nodes.removeNode(nodeId, admin, { leaveData: false });
      const gone = await execAsync(m.name, `${removed.uninstall} --yes`, { timeoutMs: 300_000 });
      expect(gone.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
      expect(gone.out).toContain("The runner and its key are removed from this machine.");
      expect(gone.status, gone.out).toBe(0);
      // No runner, router or server, no routing network, no runner's key.
      expect(exec(m.name, "docker ps -aq").out.trim()).toBe("");
      expect(exec(m.name, "docker network ls -q --filter label=aethera.type=route-net; docker network ls -q --filter label=aethera.type=router-net").out.trim()).toBe("");
      expect(exec(m.name, "docker volume ls -q --filter name=^aethera-runner$").out.trim()).toBe("");
      expect(exec(m.name, `test -e ${SHARED}`).status).not.toBe(0);
      expect(firewallState(m.name)).toBe(beforeNode);
    }, 600_000);
  });
});
