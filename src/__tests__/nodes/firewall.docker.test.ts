import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { FIREWALL_DIR, PORTS_FILE, STATUS_FILE } from "@/host/rules/firewall";
import { CA_FILE, NODE1, PANEL_PORT, exec, execAsync, machine, removeMachine, up, type Harness, type Run } from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";

// Aethera's firewall on Debian 12 and Ubuntu 24.04 stand-ins that boot
// systemd, with Docker on them: turned on by hand on an installed node,
// confirmed only from a new SSH session, scanned from node1, following the
// list of ports, off again, rolled back, and removed with the runner. The list
// of ports is the test's own: the runner of this branch writes none. Opt in:
// it takes minutes, downloads Docker, and needs at least 2 GB of free memory
// (one machine at a time, each removed after its cases).
//
//   npx tsx src/__tests__/nodes/harness/cli.ts image
//   NODES_TEST_FIREWALL=1 npx vitest run src/__tests__/nodes/firewall.docker.test.ts
//   npx tsx src/__tests__/nodes/harness/cli.ts down

const ENABLED = process.env.NODES_TEST_FIREWALL === "1";

const FW_DEBIAN = { name: "nodes-test-fw-debian", image: "debian:bookworm-slim", ip: "172.31.250.24", volume: "nodes-test-fw-debian-docker" };
const FW_UBUNTU = { name: "nodes-test-fw-ubuntu", image: "ubuntu:24.04", ip: "172.31.250.25", volume: "nodes-test-fw-ubuntu-docker" };

/** The runner's folder for the firewall, in the default data directory. */
const SHARED = `/home/.aethera/run/${FIREWALL_DIR}`;
const LIST = [{ port: 8080, proto: "tcp" }, { port: 19132, proto: "udp" }];
/** node1's key, which each machine lets in as root. */
const KEY = "/harness/fw/id";
const ROLLBACK_REASON = "Not confirmed within 2 minutes: turned off again.";

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
const admin = new mongoose.Types.ObjectId().toString();

const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function ok(run: Run, what: string): string {
  if (run.status !== 0) throw new Error(`${what} failed:\n${run.out}`);
  return run.out;
}

/** Whether check() holds within ms, asked again and again. */
async function within(ms: number, check: () => boolean): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (check()) return true;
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

/** nmap's state of each port asked about; one it does not list is in its "Ignored State". */
function scan(kind: "-sT" | "-sU", ip: string, ports: string): Map<number, string> {
  const out = ok(exec(NODE1.name, `nmap -Pn -n -T4 --max-retries 1 ${kind} -p${ports} ${ip} -oG -`, { timeoutMs: 900_000 }), "nmap");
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
const opened = (states: Map<number, string>) =>
  [...states].filter(([, state]) => state === "open").map(([port]) => port).sort((a, b) => a - b);

/** A new SSH session from node1, as root. */
function overSsh(ip: string, command: string): Run {
  return exec(NODE1.name, `ssh -i ${KEY} -o StrictHostKeyChecking=no -o ConnectTimeout=5 root@${ip} ${quote(command)}`);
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
          `${tool} -A nodes-test-probe -p tcp -m conntrack --ctstate NEW --ctorigdstport 8080 --ctdir ORIGINAL -j RETURN`,
          "added=$?",
          `${tool} -F nodes-test-probe; ${tool} -X nodes-test-probe`,
          'exit "$added"',
        ].join("\n"),
      );
      if (rule.status !== 0) return `the kernel lacks xt_conntrack's --ctorigdstport for ${tool} (${rule.out.trim()})`;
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
  /usr/local/lib/aethera/firewall-sync /usr/local/sbin/aethera-firewall /var/lib/aethera/firewall; do
  [ ! -e "$f" ] || echo "file: $f"
done
true`;

const firewallState = (name: string) => exec(name, STATE).out.trim();

/** The list of ports, written as the runner writes it: a temp file renamed over it. */
function writeList(name: string, list: { port: number; proto: string }[]): void {
  const file = `${SHARED}/${PORTS_FILE}`;
  ok(exec(name, `mkdir -p ${SHARED} && cat > ${file}.test.tmp && mv -f ${file}.test.tmp ${file}`, { input: JSON.stringify(list) }), "write the list");
}

/**
 * Listeners in the machine's Docker, from the runner image: published TCP and
 * UDP, and one on the host's network. nmap resets each connection it made: a
 * socket's error is no reason to stop.
 */
function listeners(name: string): void {
  const node = (args: string, script: string) =>
    ok(exec(name, `docker run -d ${args} --entrypoint node ${harness.runnerImage} -e ${quote(script)}`), `listener ${args}`);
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
    panel = new TestPanel({ host: harness.listenHost, port: PANEL_PORT, cert: harness.cert, key: harness.key, routes: await runnerRoutes() });
    await panel.start();
    ok(exec(NODE1.name, "apk add --no-cache nmap openssh-client >/dev/null", { timeoutMs: 300_000 }), "apk add nmap openssh-client");
    ok(exec(NODE1.name, `test -f ${KEY} || { mkdir -p /harness/fw && ssh-keygen -q -t ed25519 -N '' -f ${KEY}; }`), "ssh-keygen");
    publicKey = ok(exec(NODE1.name, `cat ${KEY}.pub`), "the public key");
  }, 30 * 60_000);

  afterAll(async () => {
    await panel?.stop();
    (await import("@/lib/nodes/presence")).forgetAll();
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
      const { token } = await nodes.addNode(m.name.replace("nodes-test-", ""), admin);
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
      expect(status).toMatch(/Waiting for your confirmation: .*\nWithout it, the firewall is turned off again in about \d+ s\./);
    }, 1_200_000);

    it("confirms from a new SSH session; a scan finds only SSH and the listed ports open", ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const confirm = overSsh(m.ip, "aethera-firewall confirm");
      expect(confirm.out).toContain("Confirmed: the firewall stays on.");
      expect(confirm.status).toBe(0);
      expect(exec(m.name, "systemctl is-active aethera-firewall-rollback.timer").out.trim()).toBe("inactive");
      // The rule as ufw itself writes it back, which off looks for to delete it.
      expect(exec(m.name, "LC_ALL=C ufw show added").out.split("\n")).toContain("ufw allow 22/tcp comment 'aethera-ssh'");

      const tcp = tcpScan(m.ip);
      expect(opened(tcp)).toEqual([22, 8080]);
      expect([...tcp.values()]).not.toContain("closed");
      expect(tcp.get(8081)).toBe("filtered");
      expect(tcp.get(9000)).toBe("filtered");
      expect(udpScan(m.ip, "19132,19133")).toEqual(new Map([[19132, "open"], [19133, "open|filtered"]]));
    }, 1_200_000);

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

    it("--firewall-off leaves the machine as before", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      const off = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall-off"), { timeoutMs: 300_000 });
      expect(off.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
      expect(off.status).toBe(0);
      expect(firewallState(m.name)).toBe(before);
      expect(exec(m.name, `test -e ${SHARED}/${STATUS_FILE}`).status).not.toBe(0);
      expect(listening(m.name)).toEqual(["fw-host", "fw-tcp", "fw-udp"]);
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
      expect(await within(100_000, gone), "rolled back before 100 s").toBe(false);
      expect(await within(50_000, gone), "rolled back within 150 s").toBe(true);
      expect(Date.now() - since).toBeLessThanOrEqual(150_000);
      expect(firewallState(m.name)).toBe(before);
      const status = JSON.parse(ok(exec(m.name, `cat ${SHARED}/${STATUS_FILE}`), "status.json")) as Record<string, unknown>;
      expect(status).toMatchObject({ on: false, ports: [], error: ROLLBACK_REASON });
    }, 600_000);

    it("--uninstall removes the firewall with the runner", async ({ skip }) => {
      skip(missing !== null, `${m.name}: ${missing}`);
      // On once more, after a rollback that ran: its units' name is free again.
      const on = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--firewall"), { timeoutMs: 600_000 });
      expect(on.status).toBe(0);
      expect(overSsh(m.ip, "aethera-firewall confirm").out).toContain("Confirmed: the firewall stays on.");

      const gone = await execAsync(m.name, setup.scriptCommand(harness.panelUrl, "--uninstall --yes"), { timeoutMs: 300_000 });
      expect(gone.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
      expect(gone.out).toContain("The runner and its key are removed from this machine.");
      expect(gone.status).toBe(0);
      expect(exec(m.name, "docker ps -aq --filter name=^aethera-runner$; docker volume ls -q --filter name=^aethera-runner$").out.trim()).toBe("");
      expect(exec(m.name, `test -e ${SHARED}`).status).not.toBe(0);
      expect(firewallState(m.name)).toBe(before);
      // The machine is left as a fresh one with Docker: without the test's listeners.
      ok(exec(m.name, "docker rm -f -v fw-tcp fw-udp fw-host"), "remove the listeners");
    }, 900_000);
  });
});
