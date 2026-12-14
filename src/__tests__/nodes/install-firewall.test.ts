import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FIREWALL_SYNC } from "@/lib/nodes/firewall-sync";
import { FIREWALL_COMMAND } from "@/lib/nodes/install-firewall-command";
import { CHANGES, FILES, FIREWALL_CHANGES, OFF_STARTED, PENDING, TOKEN, TRY_AGAIN, firewallKit, shell, terminal } from "./fixtures/firewall-kit";

// The install script's firewall part (--firewall, --firewall-off) and the
// aethera-firewall command it writes, run by `sh` with their system paths
// rewritten under a temp folder and every tool they call on PATH as a stub or
// a link (the kit: fixtures/firewall-kit.ts): what they check before anything
// changes, what they change, and in which order. The real ufw, sshd and
// Docker: the firewall's Docker test on the node harness. The command's
// status and confirm: install-firewall-confirm.test.ts.

describe.skipIf(!shell)("the install script's firewall, run", () => {
  const fw = firewallKit();
  const { dataDir, good, node, fwDir, sys, rewrite, mode, value, ready, ufwStub, ufwState, index, inOrder, had, run, firewallCommand, onTerminal, files } = fw;

  const FIREWALLD_ENABLED = "firewalld is enabled: it would start at the next boot. --firewall uses ufw and does not run beside another firewall.";
  const NFTABLES =
    "nftables.service is enabled: at boot it loads rules of its own, which may flush ufw's and Docker's. --firewall does not run beside it: disable it (systemctl disable nftables), or do not use --firewall.";
  const PERSISTENT = (name: string) =>
    `${name} is installed, which ufw's package breaks: installing ufw would remove it, and the rules it loads at boot. --firewall does not run beside it: remove it (apt-get remove ${name}), or do not use --firewall.`;
  const NOT_DOCKERS = (name: string) =>
    `${name} is not the bridge of a Docker network, but --firewall takes every br-* interface for Docker's: rename it, or do not use --firewall.`;
  /** The kit's interfaces, as ip -o link show prints them when STUB_LINKS is unset. */
  const LINKS = [
    "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536",
    "2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500",
    "3: docker0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500",
    "4: br-0123456789ab: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500",
    "5: veth1a2b3c4@if2: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500",
  ].join("\n");

  const OWN_RULES = "DOCKER-USER holds rules of your own, which --firewall does not run beside: remove them, or do not use --firewall.";
  const LEGACY = "This machine has rules in both iptables-legacy and iptables-nft: --firewall needs Docker and ufw in the same one.";
  const NO_DOCKER_USER =
    "Docker keeps no DOCKER-USER chain in iptables: --firewall needs Docker's iptables rules (is iptables off in Docker's daemon.json?).";

  const SIXTEEN = Array.from({ length: 16 }, (_, i) => String(2200 + i)).join(" ");
  const SEVENTEEN = `${SIXTEEN} 2216`;

  it.each([
    ["--firewall with --update", ["--update", "--firewall"], {}, [], "--firewall goes with an install, or alone."],
    ["--firewall with --uninstall", ["--firewall", "--uninstall", "--yes"], {}, [], "--firewall goes with an install, or alone."],
    ["--firewall with --firewall-off", ["--firewall", "--firewall-off"], {}, [], "--firewall goes with an install, or alone."],
    ["--firewall-off with --token", ["--firewall-off", "--token", TOKEN], {}, [], "--token is for installing a runner, not with --firewall-off."],
    ["--update with --uninstall", ["--update", "--uninstall", "--yes"], {}, [], "Give one of --update, --uninstall and --firewall-off"],
    ["--uninstall with --firewall-off", ["--uninstall", "--firewall-off", "--yes"], {}, [], "Give one of --update, --uninstall and --firewall-off"],
    // Its key may be left: a volume is no runner.
    [
      "--firewall without a runner",
      ["--firewall"],
      { STUB_RUNNER: "" },
      [],
      "There is no runner on this machine. Install it with the command the panel shows, adding --firewall.",
    ],
    [
      "a runner whose data directory is a system folder",
      ["--firewall"],
      { STUB_DATA: "/var/lib/docker" },
      [],
      "The data directory cannot be in /var/lib/docker: /var/lib/docker",
    ],
    ["no systemd", ["--firewall"], { STUB_NO_SYSTEMD: "1" }, [], "--firewall needs systemd."],
    ["no apt-get", ["--firewall"], {}, ["apt-get"], "--firewall needs a system with apt (Debian, Ubuntu)."],
    [
      "an active firewalld",
      ["--firewall"],
      { STUB_FIREWALLD: "1" },
      [],
      "firewalld is active. --firewall uses ufw and does not run beside another firewall.",
    ],
    // Each would load rules of its own at boot, beside ufw's.
    ["an enabled firewalld that is not running", ["--firewall"], { STUB_FIREWALLD_ENABLED: "1" }, [], FIREWALLD_ENABLED],
    ["an enabled nftables.service", ["--firewall"], { STUB_NFTABLES_ENABLED: "1" }, [], NFTABLES],
    ["netfilter-persistent", ["--firewall"], { STUB_DPKG_INSTALLED: "netfilter-persistent" }, [], PERSISTENT("netfilter-persistent")],
    ["iptables-persistent", ["--firewall"], { STUB_DPKG_INSTALLED: "iptables-persistent" }, [], PERSISTENT("iptables-persistent")],
    [
      "an IPv6 default route through br-1a2b3c",
      ["--firewall"],
      { STUB_ROUTE6_DEV: "br-1a2b3c" },
      [],
      "This machine's IPv6 default route leaves through br-1a2b3c, a Docker bridge: --firewall cannot tell outside from inside.",
    ],
    [
      "an IPv6 default route through docker0",
      ["--firewall"],
      { STUB_ROUTE6_DEV: "docker0" },
      [],
      "This machine's IPv6 default route leaves through docker0, a Docker bridge: --firewall cannot tell outside from inside.",
    ],
    // The block takes what comes in on br-* as Docker's.
    ["a bridge of the owner's named br-lan", ["--firewall"], { STUB_LINKS: `${LINKS}\n7: br-lan: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500` }, [], NOT_DOCKERS("br-lan")],
    [
      "a bridge named as a Docker network's that is gone",
      ["--firewall"],
      { STUB_LINKS: `${LINKS}\n7: br-fedcba987654: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500` },
      [],
      NOT_DOCKERS("br-fedcba987654"),
    ],
    [
      "a default route through br-1a2b3c",
      ["--firewall"],
      { STUB_ROUTE_DEV: "br-1a2b3c" },
      [],
      "This machine's default route leaves through br-1a2b3c, a Docker bridge: --firewall cannot tell outside from inside.",
    ],
    [
      "a default route through docker0",
      ["--firewall"],
      { STUB_ROUTE_DEV: "docker0" },
      [],
      "This machine's default route leaves through docker0, a Docker bridge: --firewall cannot tell outside from inside.",
    ],
    ["Docker's nftables backend", ["--firewall"], { STUB_FW_BACKEND: '{"Driver":"nftables"}' }, [], "Docker's firewall backend is nftables. --firewall needs iptables."],
    [
      "an owner's rule in DOCKER-USER",
      ["--firewall"],
      { STUB_DOCKER_USER: "-N DOCKER-USER\n-A DOCKER-USER -s 192.168.1.0/24 -j DROP\n-A DOCKER-USER -j RETURN" },
      [],
      OWN_RULES,
    ],
    ["an owner's rule in IPv6's DOCKER-USER", ["--firewall"], { STUB_ip6tables_OWN: "-A DOCKER-USER -i eth0 -j DROP" }, [], OWN_RULES],
    // Docker's rules may be in the other one, where the block cannot reach them.
    ["iptables-legacy tables beside iptables-nft's", ["--firewall"], { STUB_LEGACY: "1" }, [], LEGACY],
    ["no DOCKER-USER, while Docker says it uses iptables", ["--firewall"], { STUB_NO_DOCKER_USER: "1" }, [], NO_DOCKER_USER],
    ["no iptables at all", ["--firewall"], {}, ["iptables"], NO_DOCKER_USER],
    ["no sshd", ["--firewall"], {}, ["sshd"], "No SSH server found. --firewall keeps SSH open and must know its port."],
    ["sshd -T failing", ["--firewall"], { STUB_SSHD_FAIL: "1" }, [], "sshd -T does not say SSH's port: --firewall turns nothing on."],
    ["sshd -T without a port", ["--firewall"], { STUB_SSH_PORTS: "" }, [], "sshd -T does not say SSH's port: --firewall turns nothing on."],
    ["sshd -T with no port in range", ["--firewall"], { STUB_SSH_PORTS: "0 65536 x22" }, [], "sshd -T does not say SSH's port: --firewall turns nothing on."],
    ["more than 16 SSH ports", ["--firewall"], { STUB_SSH_PORTS: SEVENTEEN }, [], "SSH listens on more than 16 ports. --firewall keeps at most 16 SSH ports open."],
    [
      "more than 16 SSH ports with the port of a ListenAddress",
      ["--firewall"],
      { STUB_SSH_PORTS: SIXTEEN, STUB_SSH_LISTEN: "0.0.0.0:2299" },
      [],
      "SSH listens on more than 16 ports. --firewall keeps at most 16 SSH ports open.",
    ],
  ] as [string, string[], Record<string, string>, string[], string][])(
    "refuses %s before it changes anything",
    (_what, args, env, without, text) => {
      const before = files();
      const { status, out, calls } = run(args, { ...node(), ...env }, { without });
      expect(status, out).not.toBe(0);
      expect(out).toContain(text.replace("<root>", fw.root));
      expect(calls).not.toMatch(CHANGES);
      expect(files()).toEqual(before);
    },
  );

  it("refuses, before it changes anything, while one of ufw's rule files declares DOCKER-USER, which empties it at each load", () => {
    for (const file of ["after.rules", "after6.rules", "before.rules", "before6.rules"]) {
      ready();
      const at = sys(`/etc/ufw/${file}`);
      writeFileSync(at, `# The owner's ${file}\n*filter\n:DOCKER-USER - [0:0]\n-A DOCKER-USER -s 10.0.0.0/8 -j RETURN\nCOMMIT\n`);
      const before = files();
      const { status, out, calls } = run(["--firewall"], node());
      expect(status, file).not.toBe(0);
      expect(out).toContain(
        `${at} declares DOCKER-USER: each time ufw loads its rules, that empties the chain, and Aethera's jump to its block with it. Take it out of ${at}, or do not use --firewall.`,
      );
      expect(calls).not.toMatch(CHANGES);
      expect(files()).toEqual(before);
      rmSync(at);
    }
    // A comment, or a rule that names the chain without declaring it, empties nothing.
    ready();
    writeFileSync(sys("/etc/ufw/after.rules"), "# :DOCKER-USER - [0:0]\n*filter\n-A DOCKER-USER -j RETURN\nCOMMIT\n");
    const { status, out } = run(["--firewall"], node());
    expect(status, out).toBe(0);
  });

  it("refuses --firewall on the panel's machine", () => {
    const panel = { STUB_PS: "aethera-app ghcr.io/jaameypr/aethera-next:1.3.0\\n" };
    const alone = run(["--firewall"], { ...node(), ...panel });
    expect(alone.status).not.toBe(0);
    expect(alone.out).toContain("This machine runs the Aethera panel. The firewall is for nodes only.");
    expect(alone.calls).not.toMatch(CHANGES);
    // It asks the panel's machine nothing about its firewall or SSH.
    expect(alone.calls).not.toMatch(/^(systemctl|sshd|ip|iptables|ip6tables) /m);

    const install = run([...good(), "--firewall"], panel);
    expect(install.status).not.toBe(0);
    expect(install.out).toContain("This machine runs the Aethera panel. A node is a machine of its own");
    expect(install.calls).not.toMatch(CHANGES);
    expect(files()).toEqual({});
  });

  it("takes an empty, absent or iptables backend, and DOCKER-USER with only Docker's RETURN or its own jump", () => {
    ready();
    for (const env of [
      { STUB_FW_BACKEND: "" },
      { STUB_FW_BACKEND: "null" },
      { STUB_FW_ERROR: "1" },
      { STUB_FW_BACKEND: '{"Driver":"iptables"}' },
      { STUB_DOCKER_USER: "-N DOCKER-USER" },
      { STUB_DOCKER_USER: "-N DOCKER-USER\n-A DOCKER-USER -j RETURN" },
      { STUB_DOCKER_USER: "-N DOCKER-USER\n-A DOCKER-USER -j aethera-forward\n-A DOCKER-USER -j RETURN" },
      // Docker networks whose bridges have names of their own, br-* too.
      {
        STUB_BRIDGES: `${"a".repeat(64)} docker0\n${"b".repeat(64)} br-lan\n${"c".repeat(64)} mybridge`,
        STUB_LINKS: `${LINKS.replace("br-0123456789ab", "br-lan")}\n7: mybridge: <BROADCAST> mtu 1500`,
      },
      // netfilter-persistent removed, its files kept.
      { STUB_DPKG_CONFIG_FILES: "netfilter-persistent" },
    ] as Record<string, string>[]) {
      const { status, out, calls } = run(["--firewall"], { ...node(), ...env });
      expect(status, `${JSON.stringify(env)}\n${out}`).toBe(0);
      expect(out).toContain("SSH listens on port(s) 22: they stay open.");
      expect(calls).toContain("docker info --format {{json .FirewallBackend}}\n");
      expect(calls).toContain("iptables -S DOCKER-USER\n");
      expect(calls).toContain("ip6tables -S DOCKER-USER\n");
      // firewalld and nftables.service there, but disabled.
      expect(calls).toContain("systemctl is-enabled --quiet firewalld\n");
      expect(calls).toContain("systemctl is-enabled --quiet nftables.service\n");
      expect(calls).toContain("ip -6 route show default\n");
      expect(calls).toContain("ip -o link show\n");
    }
    // Without ip6tables, iptables' chain alone is looked at. On a machine
    // of its own, whose ufw is not on yet: ufw's package brings ip6tables,
    // and with ufw on, the sync, which cannot tell without it whether its
    // block is live there, refuses (firewall-sync.test.ts).
    rmSync(path.join(fw.dir, "ufw-stub"), { recursive: true, force: true });
    ready();
    const { status, calls } = run(["--firewall"], { ...node(), STUB_DOCKER_USER: "-N DOCKER-USER" }, { without: ["ip6tables"] });
    expect(status).toBe(0);
    expect(calls).toContain("iptables -S DOCKER-USER\n");
  });

  it("makes /run/sshd before sshd -T, as Ubuntu's socket-activated SSH needs", () => {
    ready();
    const runDir = path.join(fw.root, "run", "sshd");
    expect(existsSync(runDir)).toBe(false);
    const { status, out, calls } = run(["--firewall"], node());
    expect(status, out).toBe(0);
    expect(calls).toMatch(/^sshd -T$/m);
    expect(statSync(runDir).isDirectory()).toBe(true);
    // Under umask 077: the mode is the script's own.
    expect(statSync(runDir).mode & 0o777).toBe(0o755);
  });

  it("names every port sshd -T reports, once", () => {
    ready();
    const twice = run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2222 22" });
    expect(twice.status, twice.out).toBe(0);
    expect(twice.out).toContain("SSH listens on port(s) 22 2222: they stay open.");

    // A line that is no port 1-65535 is not one; 16 ports are as many as it keeps.
    expect(run(["--firewall"], { ...node(), STUB_SSH_PORTS: "0 22 65536" }).out).toContain("SSH listens on port(s) 22: they stay open.");
    const most = run(["--firewall"], { ...node(), STUB_SSH_PORTS: `${SIXTEEN} 2200` });
    expect(most.status, most.out).toBe(0);
    expect(most.out).toContain(`SSH listens on port(s) ${SIXTEEN}: they stay open.`);
  });

  it("allows the port of each ListenAddress too, each port once", () => {
    ready();
    // sshd -T prints each ListenAddress with its port: Port 22 does not apply
    // to ListenAddress 0.0.0.0:2222, which listens on 2222 alone. Only
    // [IPv6]:port and IPv4:port name a port: a bare IPv6 address ends in a
    // group, not a port.
    const { status, out, calls } = run(["--firewall"], {
      ...node(),
      STUB_SSH_PORTS: "22",
      STUB_SSH_LISTEN:
        "0.0.0.0:2222\n[::1]:2200 rdomain blue\n[::]:22\n[fe80::1%eth0]:0\n10.0.0.5:65536\nfe80::1\n2001:db8::2223\nssh.example:2224\n10.0.0:2225",
    });
    expect(status, out).toBe(0);
    expect(out).toContain("SSH listens on port(s) 22 2222 2200: they stay open.");
    expect(calls.match(/^ufw allow .*$/gm)).toEqual([
      "ufw allow 22/tcp comment aethera-ssh",
      "ufw allow 2222/tcp comment aethera-ssh",
      "ufw allow 2200/tcp comment aethera-ssh",
    ]);
    expect(value(FILES.state, "ssh_ports")).toBe("22 2222 2200");
  });

  it("finds sshd in /usr/sbin when it is not on PATH", () => {
    ready();
    symlinkSync(path.join(fw.kit, "sshd"), path.join(fw.root, "usr", "sbin", "sshd"));
    const { status, out, calls } = run(["--firewall"], { ...node(), STUB_SSH_PORTS: "2222" }, { without: ["sshd"] });
    expect(status, out).toBe(0);
    expect(out).toContain("SSH listens on port(s) 2222: they stay open.");
    expect(calls).toMatch(/^sshd -T$/m);
  });

  it("checks the machine before Docker is installed, and Docker's rules before the runner is pulled", () => {
    const install = [...good(), "--firewall", "--yes"];
    // No Docker yet: firewalld refuses before get.docker.com is asked for...
    const early = run(install, { STUB_FIREWALLD: "1" }, { without: ["docker"] });
    expect(early.status).not.toBe(0);
    expect(early.out).toContain("firewalld is active.");
    expect(early.calls).not.toMatch(CHANGES);
    // ...which it asks for when nothing refuses.
    expect(run(install, {}, { without: ["docker"] }).calls).toContain("curl -fsSL https://get.docker.com\n");

    // Docker answers: its firewall backend refuses after the panel's machine
    // was looked for and before the runner is pulled or its folders made.
    const late = run([...good(), "--firewall"], { STUB_FW_BACKEND: '{"Driver":"nftables"}' });
    expect(late.status).not.toBe(0);
    expect(late.out).toContain("Docker's firewall backend is nftables. --firewall needs iptables.");
    expect(late.calls).toContain("docker ps -a --format {{.Names}} {{.Image}}\n");
    expect(late.calls).not.toMatch(CHANGES);
    expect(existsSync(dataDir())).toBe(false);

    ready();
    const { status, out, calls } = run([...good(), "--firewall"]);
    expect(status, out).toBe(0);
    expect(out).toMatch(/The runner runs/);
    const lines = calls.split("\n");
    const at = (call: string) => {
      const found = lines.findIndex((line) => line.startsWith(call));
      expect(found, call).toBeGreaterThanOrEqual(0);
      return found;
    };
    expect(at("systemctl show -p Version")).toBeLessThan(at("docker info"));
    expect(at("sshd -T")).toBeLessThan(at("docker info"));
    expect(at("docker info --format")).toBeGreaterThan(at("docker ps -a --format {{.Names}} {{.Image}}"));
    expect(at("ip6tables -S DOCKER-USER")).toBeLessThan(at("docker pull"));
  });

  // ── Turning it on ─────────────────────────────────────────────────────────

  const WAITED =
    "The runner has not written its list of ports in 30 s: it is older than this installer. Update it (--update), then run --firewall again.";
  const WAITED_INSTALL =
    "The runner runs, but the firewall was not turned on: the runner has not written its list of ports in 30 s. It is older than this installer: update it (--update), then run --firewall again.";

  it("waits 30 s for ports.json, then refuses with the update text and changes nothing", () => {
    ready({ ports: false });
    const before = files();
    const alone = run(["--firewall"], node());
    expect(alone.status).not.toBe(0);
    expect(alone.out).toContain(`[aethera] ${WAITED}\n`);
    expect(alone.calls.match(/^sleep .*$/gm)).toEqual(Array(30).fill("sleep 1"));
    expect(alone.calls).not.toMatch(CHANGES);
    // ufw was only asked whether it is on and for the owner's rules, by the checks before.
    expect(alone.calls.match(/^ufw .*$/gm)).toEqual(["ufw status", "ufw show added"]);
    expect(files()).toEqual(before);

    // In one command with --token, the runner was installed first: it runs,
    // and nothing of the firewall is on.
    const install = run([...good(), "--firewall"]);
    expect(install.status).not.toBe(0);
    expect(install.out).toContain("The runner runs. The panel shows this node as online");
    expect(install.out).toContain(`[aethera] ${WAITED_INSTALL}\n`);
    expect(install.calls).toMatch(/^docker run -d /m);
    expect(install.calls).not.toMatch(FIREWALL_CHANGES);
    expect(files()).toEqual(before);
  });

  it("turns on in order: ufw installed, snapshot, files and units, SSH allowed, sync, rollback armed, deny incoming, enable", () => {
    ready({ ufw: false });
    const { status, out, calls } = run(["--firewall"], node(), { without: ["ufw"] });
    expect(status, out).toBe(0);
    inOrder(calls, [
      "apt-get update -qq",
      "apt-get install -y -qq ufw",
      "systemctl daemon-reload",
      "systemctl enable aethera-firewall.service",
      "systemctl enable aethera-firewall-early.service",
      "systemctl enable aethera-firewall-pending.service",
      "systemctl enable aethera-firewall-status.service",
      "systemctl enable --now aethera-firewall.path",
      "systemctl enable --now aethera-firewall-status.timer",
      "ufw show added",
      "ufw allow 22/tcp comment aethera-ssh",
      "iptables-restore --test --noflush",
      "ip6tables-restore --test --noflush",
      "systemctl stop aethera-firewall-rollback.timer",
      // On the second: systemd's default AccuracySec of 1 min would let it come up to a minute late.
      `systemd-run --on-active=120 --timer-property=AccuracySec=1s --unit=aethera-firewall-rollback ${sys(FILES.command)} off --rollback`,
      "ufw default deny incoming",
      "ufw --force enable",
      // ufw loaded the block: the jump to it, first in DOCKER-USER, where Docker's traffic passes.
      "iptables -C DOCKER-USER -j aethera-forward",
      "iptables -I DOCKER-USER 1 -j aethera-forward",
      "ip6tables -I DOCKER-USER 1 -j aethera-forward",
      "iptables -S FORWARD",
      "ip6tables -S FORWARD",
    ]);
    // Nothing of its own was there when ufw was installed; everything when the units were loaded.
    expect(had(calls, "apt-get install")).toEqual([]);
    expect(had(calls, "systemctl daemon-reload")).toEqual(Object.values(FILES));
    // A restart before confirm turns it off again: pending was there before the rollback was armed.
    expect(had(calls, "systemd-run")).toContain(PENDING);
    expect(calls.split("\n").filter((line) => FIREWALL_CHANGES.test(line)).at(-1)).toBe("ip6tables -I DOCKER-USER 1 -j aethera-forward");
    // Once each: the sync before ufw was on put none, with nothing to jump to.
    expect(calls.match(/^ip6?tables -I .*$/gm)).toHaveLength(2);

    expect(readFileSync(sys(FILES.before), "utf-8")).toBe("ufw_active=no\ndefault_incoming=deny\nufw_installed=yes\niptables_policies=INPUT:ACCEPT FORWARD:DROP OUTPUT:ACCEPT\nip6tables_policies=INPUT:ACCEPT FORWARD:DROP OUTPUT:ACCEPT\nip6tables_docker_user=yes\n");
    const state = readFileSync(sys(FILES.state), "utf-8");
    expect(state).toMatch(
      new RegExp(`^data_dir=${dataDir()}\npanel_url=https://panel\\.example\\.com\nssh_ports=22\nssh_rules_added=22\nenabled_at=[0-9]+\n$`),
    );
    // In hundredths of a second since boot, as /proc/uptime counts them.
    const [seconds, hundredths] = readFileSync("/proc/uptime", "utf-8").split(" ")[0].split(".");
    expect(Number(value(FILES.state, "enabled_at"))).toBeLessThanOrEqual(Number(seconds) * 100 + Number(hundredths));
    expect(Number(value(FILES.state, "enabled_at"))).toBeGreaterThan(Number(seconds) * 100 - 30 * 100);
    // The rollback's time, in the same unit, written as it was armed.
    expect(readFileSync(sys(PENDING), "utf-8")).toMatch(/^deadline=[0-9]+\n$/);
    const ahead = Number(value(PENDING, "deadline")) - Number(value(FILES.state, "enabled_at"));
    expect(ahead).toBeGreaterThan(110 * 100);
    expect(ahead).toBeLessThanOrEqual(120 * 100);
    expect(ufwState()).toEqual({ active: true, rules: "ufw allow 22/tcp comment 'aethera-ssh'\n", incoming: "deny" });
    expect(existsSync(path.join(fw.dir, "armed"))).toBe(true);
    // The sync ran: the block is in both after-files.
    expect(readFileSync(sys("/etc/ufw/after.rules"), "utf-8")).toContain("# BEGIN aethera\n");
    expect(readFileSync(sys("/etc/ufw/after6.rules"), "utf-8")).toContain("# BEGIN aethera\n");
    // Its first apply ran while ufw was off; the status says on now, as it is.
    expect(JSON.parse(readFileSync(path.join(fwDir(), "status.json"), "utf-8"))).toMatchObject({
      on: true,
      ports: [{ port: 25565, proto: "tcp" }],
      sshPorts: [22],
      error: null,
    });
    expect(existsSync(path.join(fw.dir, "status-timer"))).toBe(true);
  });

  it("writes the units as above, the sync and the command 0755, the units 0644, the state folder 0700 and its files 0600", () => {
    ready();
    const pathUnit = [
      "[Unit]",
      "Description=Aethera firewall: follow the ports of Aethera's servers",
      "",
      "[Path]",
      `PathChanged=${dataDir()}/.aethera-firewall/ports.json`,
      "Unit=aethera-firewall.service",
      // A burst of changes never stops it following (systemd 250 and later; older ones ignore the key).
      "TriggerLimitIntervalSec=0",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");
    const serviceUnit = [
      "[Unit]",
      "Description=Aethera firewall: apply the ports of Aethera's servers",
      // Once per boot, after ufw and Docker; and as often as the list changes, without a start limit.
      "After=ufw.service docker.service",
      "StartLimitIntervalSec=0",
      "",
      "[Service]",
      "Type=oneshot",
      `ExecStart=${sys(FILES.sync)} --data ${dataDir()}`,
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");
    // At boot, while pending is there: the machine restarted before confirm.
    const pendingUnit = [
      "[Unit]",
      "Description=Aethera firewall: off again after a restart before it was confirmed",
      // After the early unit, which would put a jump back that off takes out.
      "After=ufw.service aethera-firewall-early.service",
      `ConditionPathExists=${sys(PENDING)}`,
      "",
      "[Service]",
      "Type=oneshot",
      `ExecStart=${sys(FILES.command)} off --rollback --restarted`,
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");
    // At boot, between ufw loading the block and Docker starting its containers.
    const earlyUnit = [
      "[Unit]",
      "Description=Aethera firewall: in Docker's path before Docker starts",
      "After=ufw.service",
      "Before=docker.service",
      "",
      "[Service]",
      "Type=oneshot",
      `ExecStart=${sys(FILES.sync)} --data ${dataDir()} --jump --boot`,
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");
    // Whether it is on, for the node page: once at boot, after the list is applied, and every 2 minutes.
    const statusUnit = [
      "[Unit]",
      "Description=Aethera firewall: tell the node page whether it is on",
      "After=ufw.service docker.service aethera-firewall.service",
      "",
      "[Service]",
      "Type=oneshot",
      `ExecStart=${sys(FILES.sync)} --data ${dataDir()} --recheck`,
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");
    const statusTimer = [
      "[Unit]",
      "Description=Aethera firewall: tell the node page every 2 minutes whether it is on",
      "",
      "[Timer]",
      "OnBootSec=2min",
      "OnUnitActiveSec=2min",
      "AccuracySec=10s",
      // A run missed while the machine was off is not made up for.
      "Persistent=false",
      "",
      "[Install]",
      "WantedBy=timers.target",
      "",
    ].join("\n");
    // A state folder from before is closed again.
    mkdirSync(sys("/var/lib/aethera/firewall"), { recursive: true, mode: 0o755 });
    chmodSync(sys("/var/lib/aethera/firewall"), 0o755);
    // Whatever root's umask: the modes are the script's own. (Under 000 first:
    // that run makes the folders.)
    for (const umask of ["000", "022", "077"]) {
      const { status, out } = run(["--firewall"], node(), { umask });
      expect(status, `${umask}\n${out}`).toBe(0);
      expect(readFileSync(sys(FILES.path), "utf-8")).toBe(pathUnit);
      expect(readFileSync(sys(FILES.service), "utf-8")).toBe(serviceUnit);
      expect(readFileSync(sys(FILES.pendingUnit), "utf-8")).toBe(pendingUnit);
      expect(readFileSync(sys(FILES.earlyUnit), "utf-8")).toBe(earlyUnit);
      expect(readFileSync(sys(FILES.statusUnit), "utf-8")).toBe(statusUnit);
      expect(readFileSync(sys(FILES.statusTimer), "utf-8")).toBe(statusTimer);
      expect(readFileSync(sys(FILES.sync), "utf-8")).toBe(rewrite(FIREWALL_SYNC));
      expect(readFileSync(sys(FILES.command), "utf-8")).toBe(rewrite(FIREWALL_COMMAND));
      expect(
        [
          FILES.sync,
          FILES.command,
          FILES.path,
          FILES.service,
          FILES.pendingUnit,
          FILES.earlyUnit,
          FILES.statusUnit,
          FILES.statusTimer,
          FILES.before,
          FILES.state,
          PENDING,
        ].map((at) => mode(sys(at))),
        umask,
      ).toEqual([0o755, 0o755, 0o644, 0o644, 0o644, 0o644, 0o644, 0o644, 0o600, 0o600, 0o600]);
      expect(mode(sys("/var/lib/aethera/firewall")), umask).toBe(0o700);
      // The folder it makes for the sync, which root runs, is no one else's to write in.
      expect(mode(sys("/usr/local/lib/aethera")) & 0o022, umask).toBe(0);
      // Nothing is left beside them.
      expect(Object.keys(files()).filter((at) => /\.new$/.test(at))).toEqual([]);
      expect(run(["--firewall-off"]).status).toBe(0);
    }
  });

  it("asks for the confirmation from a new SSH session with --yes too", () => {
    ready();
    for (const args of [["--firewall"], ["--firewall", "--yes"]]) {
      const { status, out, stdout } = run(args, node());
      expect(status, out).toBe(0);
      expect(stdout.trim().split("\n").slice(-3)).toEqual([
        "[aethera] The firewall is on. Open: SSH and the ports of Aethera's servers.",
        "[aethera] Open a NEW SSH session to this machine within 2 minutes and run: sudo aethera-firewall confirm",
        "[aethera] Without it, the firewall is turned off again.",
      ]);
    }
  });

  it("says, before it goes on, what listens now that it keeps shut: this machine's TCP ports and other containers' published ports", () => {
    ready();
    // The owner lets 8443 in already.
    ufwStub({ rules: "ufw allow 8443/tcp\n" });
    const SHUT = "[aethera] These listen now, but are neither SSH nor a port of Aethera's servers: the firewall keeps them shut.";
    const listening = [
      "LISTEN 0      128          0.0.0.0:22        0.0.0.0:*",
      "LISTEN 0      128             [::]:22           [::]:*",
      "LISTEN 0      511          0.0.0.0:80        0.0.0.0:*",
      "LISTEN 0      511             [::]:80           [::]:*",
      "LISTEN 0      511             [::]:443          [::]:*",
      // Loopback alone: nothing from outside reaches them anyway.
      "LISTEN 0      4096   127.0.0.53%lo:53        0.0.0.0:*",
      "LISTEN 0      128        127.0.0.1:5432      0.0.0.0:*",
      "LISTEN 0      128            [::1]:6379         [::]:*",
      // docker-proxy, for published ports: said with their container.
      "LISTEN 0      4096         0.0.0.0:25565     0.0.0.0:*",
      "LISTEN 0      4096         0.0.0.0:8081      0.0.0.0:*",
      "LISTEN 0      4096               *:8443            *:*",
    ].join("\n");
    const published = [
      "/aethera-mc-1|minecraft|25565/tcp@0.0.0.0@25565 25565/tcp@::@25565",
      "/aethera-router|router|25565/tcp@@25565",
      "/web||80/tcp@0.0.0.0@8081 80/tcp@::@8081",
      "/dns|<no value>|53/udp@0.0.0.0@5353",
      // On loopback alone, or on a port of the list.
      "/db||5432/tcp@127.0.0.1@5432",
      "/mirror||25565/tcp@0.0.0.0@25565",
    ].join("\n");
    const { status, out, stdout, calls } = run(["--firewall"], { ...node(), STUB_SS: listening, STUB_PUBLISHED: published });
    expect(status, out).toBe(0);
    expect(stdout).toContain(
      `${SHUT}\n[aethera]   on this machine: 80/tcp, 443/tcp\n[aethera]   published by containers other than Aethera's: 5353/udp (dns), 8081/tcp (web)\n`,
    );
    // Before anything is denied.
    inOrder(calls, ["docker ps -q", "ss -Hltn", "systemd-run", "ufw default deny incoming"]);

    // Nothing else listens: nothing to say.
    const quiet = run(["--firewall"], node());
    expect(quiet.status, quiet.out).toBe(0);
    expect(quiet.stdout).not.toContain("These listen now");
    // Without ss, or Docker's answer, it says what it can.
    const without = run(["--firewall"], { ...node(), STUB_PUBLISHED: published }, { without: ["ss"] });
    expect(without.status, without.out).toBe(0);
    expect(without.stdout).toContain(`${SHUT}\n[aethera]   published by containers other than Aethera's: 5353/udp (dns), 8081/tcp (web)\n[aethera] `);
  });

  it("keeps an active ufw's rules, says that incoming is now denied, and reloads instead of enabling", () => {
    ready({ defaults: 'IPV6=yes\nDEFAULT_INPUT_POLICY="ACCEPT"\n' });
    const owners = "ufw allow 80/tcp\nufw allow 8080 comment 'web'\n";
    ufwStub({ active: true, rules: owners });
    const { status, out, calls } = run(["--firewall"], node());
    expect(status, out).toBe(0);
    expect(out).toContain("[aethera] ufw was on already: its rules stay. Incoming connections are now denied unless a rule allows them.\n");
    expect(readFileSync(sys(FILES.before), "utf-8")).toBe("ufw_active=yes\ndefault_incoming=allow\nufw_installed=no\niptables_policies=INPUT:ACCEPT FORWARD:DROP OUTPUT:ACCEPT\nip6tables_policies=INPUT:ACCEPT FORWARD:DROP OUTPUT:ACCEPT\nip6tables_docker_user=yes\n");
    inOrder(calls, ["ufw allow 22/tcp", "systemd-run", "ufw default deny incoming"]);
    // Its own reload comes after the rollback is armed and incoming is denied.
    expect(calls.lastIndexOf("\nufw reload\n")).toBeGreaterThan(calls.indexOf("\nufw default deny incoming\n"));
    expect(calls).not.toMatch(/^ufw --force/m);
    expect(calls).not.toMatch(/^ufw delete/m);
    expect(calls).not.toMatch(/^apt-get /m);
    expect(ufwState()).toEqual({ active: true, rules: `${owners}ufw allow 22/tcp comment 'aethera-ssh'\n`, incoming: "deny" });
  });

  it("turns ufw on again where a reload left it off, as one cut short does: the sync's, --firewall's own and off's; where it stays off, each says so and fails", () => {
    ready({ defaults: 'IPV6=yes\nDEFAULT_INPUT_POLICY="ACCEPT"\n' });
    ufwStub({ active: true });
    const OFF = { STUB_UFW_RELOAD_OFF: "1" };
    const reloads = (calls: string) => calls.match(/^ufw (reload|--force enable)$/gm);

    const on = run(["--firewall"], { ...node(), ...OFF });
    expect(on.status, on.out).toBe(0);
    // The sync's, where ufw has not loaded the block yet, and --firewall's own after incoming is denied.
    expect(reloads(on.calls)).toEqual(["ufw reload", "ufw --force enable", "ufw reload", "ufw --force enable"]);
    expect(on.out).toContain("ufw was off after its reload: turning it on again\n");
    expect(on.out).toContain("[aethera] ufw was off after its reload: turning it on again.\n");
    expect(ufwState().active).toBe(true);

    const off = firewallCommand(["off"], OFF);
    expect(off.status, off.out).toBe(0);
    expect(reloads(off.calls)).toEqual(["ufw reload", "ufw --force enable"]);
    expect(off.out).toContain("ufw was off after its reload: turning it on again.\n");
    expect(ufwState().active).toBe(true);

    // ufw stays off: --firewall fails, and the off it runs to undo itself says what to do.
    const STAYS = "ufw is off after its reload, and ufw --force enable did not turn it on: run sudo ufw enable.";
    ready({ defaults: 'IPV6=yes\nDEFAULT_INPUT_POLICY="ACCEPT"\n' });
    ufwStub({ active: true });
    const failed = run(["--firewall"], { ...node(), ...OFF, STUB_UFW_ENABLE_FAIL: "1" });
    expect(failed.status).not.toBe(0);
    expect(failed.out).toContain("ufw did not reload the new rules (ufw was off after its reload, and ufw --force enable did not turn it on (ERROR: problem running ufw-init))");
    expect(failed.out).toContain(STAYS);
    expect(failed.out).toContain("The firewall was not turned on (see above).");

    // off alone, too.
    ready({ defaults: 'IPV6=yes\nDEFAULT_INPUT_POLICY="ACCEPT"\n' });
    ufwStub({ active: true });
    expect(run(["--firewall"], node()).status).toBe(0);
    const stays = firewallCommand(["off"], { ...OFF, STUB_UFW_ENABLE_FAIL: "1" });
    expect(stays.status).toBe(1);
    expect(stays.out).toContain(STAYS);
    expect(ufwState().active).toBe(false);
  });

  it("asks ufw in English on a German machine: an active ufw is noted as on, kept on by off, and an owner's app rule for SSH is seen", () => {
    // ufw's frontend asks python's gettext, which takes LANGUAGE before LC_ALL.
    const GERMAN = { LANG: "de_DE.UTF-8", LANGUAGE: "de_DE:de" };
    ready();
    const owners = "ufw allow 80/tcp\nufw allow from 10.0.0.0/8 to any app 'Open SSH'\n";
    ufwStub({ active: true, rules: owners });
    const on = run(["--firewall"], { ...node(), ...GERMAN, STUB_SSH_PORTS: "22 2222", STUB_UFW_APPS: "Open SSH|2222/tcp" });
    expect(on.status, on.out).toBe(0);
    expect(value(FILES.before, "ufw_active")).toBe("yes");
    expect(on.out).toContain("[aethera] ufw was on already: its rules stay.");
    expect(on.out).toContain("[aethera] SSH 2222: your rule stays: ufw allow from 10.0.0.0/8 to any app 'Open SSH'\n");
    expect(on.calls).not.toMatch(/^ufw --force enable/m);

    const status = firewallCommand(["status"], GERMAN);
    expect(status.status, status.out).toBe(0);
    expect(status.out).toMatch(/^Aethera's firewall: on$/m);

    const off = firewallCommand(["off"], GERMAN);
    expect(off.status, off.out).toBe(0);
    expect(off.calls).toMatch(/^ufw delete allow 22\/tcp$/m);
    expect(off.calls).not.toMatch(/^ufw --force disable/m);
    expect(ufwState()).toEqual({ active: true, rules: owners, incoming: "deny" });
    // Each answer of ufw's that was read came in English.
    for (const calls of [on.calls, status.calls, off.calls]) expect(calls).not.toMatch(/^ {2}in German$/m);
  });

  it("adds no SSH rule where the owner lets the port in over TCP already, in any form, says so, and notes only its own", () => {
    ready();
    // The owner's rules: each lets one SSH port in, but only some of it
    // perhaps, which an allow for everyone would widen.
    const owners: [number, string][] = [
      [22, "ufw allow 22/tcp"],
      [2201, "ufw limit 2201/tcp comment 'ssh, slowly'"],
      [2202, "ufw allow 2202"],
      [2203, "ufw allow log 2203:2205/tcp"],
      [2206, "ufw allow 80,2206/tcp"],
      [2207, "ufw allow from 10.0.0.0/8 to any port 2207 proto tcp"],
      [2208, "ufw limit in on eth1 log-all to any port 2208"],
      [2209, "ufw allow from 192.168.2.7 port 5555 to 10.1.2.3 port 2209"],
      [2210, "ufw allow from 10.9.0.0/16 to any app 'Open SSH'"],
      [2211, "ufw allow Custom"],
    ];
    // None of these lets one in over TCP: Aethera's allow goes in for each.
    const others = [
      "ufw allow 2230/udp",
      "ufw allow out 2231/tcp",
      "ufw route allow 2232/tcp",
      "ufw deny from 10.0.0.0/8 to any port 2233",
      "ufw allow from 10.0.0.0/8 to any port 2234 proto udp",
      "ufw allow Other",
    ];
    // Aethera's for 2200, from a run before.
    const rules = [...owners.map(([, rule]) => rule), "ufw allow 2200/tcp comment 'aethera-ssh'", ...others].join("\n") + "\n";
    ufwStub({ rules });
    const ports = "22 2200 2201 2202 2203 2206 2207 2208 2209 2210 2211 2230 2231 2232 2233 2234";
    const { status, out, calls } = run(["--firewall"], {
      ...node(),
      STUB_SSH_PORTS: ports,
      STUB_UFW_APPS: "Open SSH|2210/tcp\nCustom|2211,2212/tcp\nOther|2231/udp",
    });
    expect(status, out).toBe(0);
    for (const [port, rule] of owners) expect(out).toContain(`SSH ${port}: your rule stays: ${rule}\n`);
    expect(out.match(/your rule stays/g)).toHaveLength(owners.length);
    expect(calls.match(/^ufw allow .*$/gm)).toEqual([2230, 2231, 2232, 2233, 2234].map((port) => `ufw allow ${port}/tcp comment aethera-ssh`));
    expect(value(FILES.state, "ssh_rules_added")).toBe("2200 2230 2231 2232 2233 2234");

    // A rule for every port, for some addresses: every SSH port's own.
    expect(firewallCommand(["off"]).status).toBe(0);
    ready();
    ufwStub({ rules: "ufw allow out 22/tcp\nufw allow to 10.0.0.5\nufw allow in on eth1\n" });
    const all = run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2222" });
    expect(all.status, all.out).toBe(0);
    expect(all.out).toContain("[aethera] SSH 22: your rule stays: ufw allow to 10.0.0.5\n[aethera] SSH 2222: your rule stays: ufw allow to 10.0.0.5\n");
    expect(all.calls).not.toMatch(/^ufw allow /m);
    expect(value(FILES.state, "ssh_rules_added")).toBe("");
  });

  it("keeps the first snapshot when run again, and arms the rollback again", () => {
    ready();
    expect(run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2222" }).status).toBe(0);
    const snapshot = readFileSync(sys(FILES.before), "utf-8");
    expect(snapshot).toBe("ufw_active=no\ndefault_incoming=deny\nufw_installed=no\niptables_policies=INPUT:ACCEPT FORWARD:DROP OUTPUT:ACCEPT\nip6tables_policies=INPUT:ACCEPT FORWARD:DROP OUTPUT:ACCEPT\nip6tables_docker_user=yes\n");
    rmSync(path.join(fw.dir, "armed"));

    // ufw is on now, by the first run: the snapshot still says it was off.
    // SSH left 2222 since; its rule for 2222 stays noted, for off.
    const again = run(["--firewall"], node());
    expect(again.status, again.out).toBe(0);
    expect(readFileSync(sys(FILES.before), "utf-8")).toBe(snapshot);
    expect(again.out).not.toContain("ufw was on already");
    inOrder(again.calls, ["systemctl stop aethera-firewall-rollback.timer", "systemd-run --on-active=120 --timer-property=AccuracySec=1s --unit=aethera-firewall-rollback"]);
    expect(existsSync(path.join(fw.dir, "armed"))).toBe(true);
    expect(again.calls).not.toMatch(/^ufw --force enable/m);
    expect(again.calls).toMatch(/^ufw reload$/m);
    // Its SSH rules from the first run stay its own.
    expect(again.calls).not.toMatch(/^ufw allow/m);
    expect(value(FILES.state, "ssh_ports")).toBe("22");
    expect(value(FILES.state, "ssh_rules_added")).toBe("22 2222");

    // And off deletes both and puts ufw back off.
    const off = firewallCommand(["off"]);
    expect(off.status, off.out).toBe(0);
    expect(off.calls.match(/^ufw delete .*$/gm)).toEqual(["ufw delete allow 22/tcp", "ufw delete allow 2222/tcp"]);
    expect(ufwState()).toEqual({ active: false, rules: "", incoming: "deny" });
  });

  it("in one command with --token, starts the runner before the firewall goes on", () => {
    ready();
    const { status, out, calls } = run([...good(), "--firewall"]);
    expect(status, out).toBe(0);
    expect(out.indexOf("The runner runs.")).toBeLessThan(out.indexOf("The firewall is on."));
    expect(index(calls, "docker run -d")).toBeLessThan(calls.split("\n").findIndex((line) => FIREWALL_CHANGES.test(line)));
    expect(value(FILES.state, "data_dir")).toBe(dataDir());
    expect(ufwState().active).toBe(true);
  });

  it("turns everything off again when the first sync fails, and says why", () => {
    ready();
    ufwStub({});
    const before = files();
    const { status, out, calls } = run(["--firewall"], { ...node(), STUB_RESTORE_EXIT: "1" });
    expect(status).not.toBe(0);
    expect(out).toContain("iptables-restore --test rejects the block: iptables-restore: line 9 failed");
    expect(out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
    expect(out).toMatch(/\[aethera\] The firewall was not turned on \(see above\)\.\n$/);
    expect(calls).not.toMatch(/^(systemd-run|ufw --force enable)/m);
    inOrder(calls, ["ufw allow 22/tcp", "iptables-restore --test", "ufw delete allow 22/tcp"]);
    expect(files()).toEqual(before);
    expect(ufwState()).toMatchObject({ active: false, rules: "" });
  });

  // ── IPv6 ──────────────────────────────────────────────────────────────────

  it("sets ufw's IPV6=yes where the kernel has IPv6, before it allows SSH; off puts the line before back", () => {
    for (const [defaults, line, set] of [
      ['# ufw\nIPV6=no\nDEFAULT_INPUT_POLICY="DROP"\n', "IPV6=no", '# ufw\nIPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n'],
      // ufw-init sources the file: its last line counts.
      ['IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\nIPV6=no\n', "IPV6=no", 'IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\nIPV6=yes\n'],
      // ufw-init reads yes, but ufw's frontend, which adds the rules, reads "yes # ..." and "Yes" otherwise.
      ['IPV6=yes # the owner\'s note\nDEFAULT_INPUT_POLICY="DROP"\n', "IPV6=yes # the owner's note", 'IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n'],
      ['IPV6=Yes\nDEFAULT_INPUT_POLICY="DROP"\n', "IPV6=Yes", 'IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n'],
      ['DEFAULT_INPUT_POLICY="DROP"\n', "none", 'DEFAULT_INPUT_POLICY="DROP"\nIPV6=yes\n'],
    ]) {
      ready({ defaults });
      const on = run(["--firewall"], node());
      expect(on.status, on.out).toBe(0);
      expect(readFileSync(sys("/etc/default/ufw"), "utf-8"), defaults).toBe(set);
      expect(mode(sys("/etc/default/ufw"))).toBe(0o644);
      expect(value(FILES.before, "ipv6_line")).toBe(line);
      // ufw's frontend added SSH's rule for IPv6 too.
      expect(had(on.calls, "ufw allow 22/tcp")).toEqual(["IPV6=yes"]);

      // Another --firewall keeps the line from before the first.
      expect(run(["--firewall"], node()).status).toBe(0);
      expect(value(FILES.before, "ipv6_line")).toBe(line);

      const off = firewallCommand(["off"]);
      expect(off.status, off.out).toBe(0);
      inOrder(off.calls, ["ufw delete allow 22/tcp", "ufw default deny incoming"]);
      expect(readFileSync(sys("/etc/default/ufw"), "utf-8"), defaults).toBe(defaults);
      expect(mode(sys("/etc/default/ufw"))).toBe(0o644);
    }
  });

  it("refuses, before it changes anything, to set IPV6=yes while an owner's rule lets SSH in, which ufw then keeps for IPv4 alone", () => {
    const NO = 'IPV6=no\nDEFAULT_INPUT_POLICY="DROP"\n';
    const V4_ONLY = (rule: string) =>
      `ufw's IPV6 is off, so your SSH rule covers IPv4 only: ${rule}. Set IPV6=yes in ${sys("/etc/default/ufw")}, run ufw reload, add your SSH rule again, then run --firewall again.`;
    // ufw wrote no IPv6 twin of a rule added while IPV6 was not yes.
    for (const [defaults, rule] of [
      [NO, "ufw allow 22/tcp"],
      [NO, "ufw limit from 10.0.0.0/8 to any port 22 proto tcp"],
      // ufw-init reads yes, but ufw's frontend, which wrote the rules, no.
      ['IPV6=yes # the owner\'s note\nDEFAULT_INPUT_POLICY="DROP"\n', "ufw allow 22/tcp"],
    ]) {
      ready({ defaults });
      ufwStub({ rules: `${rule}\n` });
      const before = files();
      const { status, out, calls } = run(["--firewall"], node());
      expect(status, rule).not.toBe(0);
      expect(out).toContain(V4_ONLY(rule));
      expect(calls).not.toMatch(CHANGES);
      expect(files()).toEqual(before);
      expect(ufwState()).toEqual({ active: false, rules: `${rule}\n`, incoming: null });
    }

    // IPV6=yes already: the owner's rule covers IPv6 too, and stays.
    ready();
    ufwStub({ rules: "ufw allow 22/tcp\n" });
    const yes = run(["--firewall"], node());
    expect(yes.status, yes.out).toBe(0);
    expect(yes.out).toContain("[aethera] SSH 22: your rule stays: ufw allow 22/tcp\n");
    expect(firewallCommand(["off"]).status).toBe(0);
    // No rule of the owner's: Aethera's own goes in after IPV6 is set, for IPv6 too.
    ready({ defaults: NO });
    ufwStub({});
    const own = run(["--firewall"], node());
    expect(own.status, own.out).toBe(0);
    expect(had(own.calls, "ufw allow 22/tcp")).toEqual(["IPV6=yes"]);
    expect(firewallCommand(["off"]).status).toBe(0);
    // A kernel without IPv6: IPV6 stays as it is, and so does the rule.
    ready({ defaults: NO, ipv6: false });
    ufwStub({ rules: "ufw allow 22/tcp\n" });
    const v4 = run(["--firewall"], node());
    expect(v4.status, v4.out).toBe(0);
    expect(readFileSync(sys("/etc/default/ufw"), "utf-8")).toBe(NO);
  });

  it("waits for an off that holds the firewall's lock, and goes on whole when that off took the state folder away", async () => {
    ready();
    const stateDir = sys("/var/lib/aethera/firewall");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const lock = await fw.holdLock();
    const on = fw.start(["--firewall"], node());
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(on.ended()).toBe(false);
    expect(existsSync(sys(FILES.before))).toBe(false);
    // The off that held the lock ends: its state, the lock's file with it, is gone.
    rmSync(stateDir, { recursive: true, force: true });
    await lock.release();
    const res = await on.done;
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain("The firewall is on.");
    expect(mode(stateDir)).toBe(0o700);
    expect(existsSync(sys(FILES.before))).toBe(true);
  });

  it("refuses, before it changes anything, where ufw keeps the owner's SSH rule for IPv4 alone though IPV6 is yes, or for IPv6 alone", () => {
    const V4 = "### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in\n";
    const V6 = "### tuple ### allow tcp 22 ::/0 any ::/0 in\n";
    const refused = (tuples: string, tuples6: string, rule = "ufw allow 22/tcp") => {
      ready();
      ufwStub({ rules: `${rule}\n`, tuples, tuples6 });
      const before = files();
      const { status, out, calls } = run(["--firewall"], node());
      expect(status, out).not.toBe(0);
      expect(calls).not.toMatch(CHANGES);
      expect(files()).toEqual(before);
      return out;
    };
    const goesOn = (tuples: string, tuples6: string, options: { ipv6?: boolean } = {}) => {
      ready(options);
      ufwStub({ rules: "ufw allow 22/tcp\n", tuples, tuples6 });
      const { status, out } = run(["--firewall"], node());
      expect(status, `${tuples}${tuples6}${out}`).toBe(0);
      expect(out).toContain("[aethera] SSH 22: your rule stays: ufw allow 22/tcp\n");
      expect(firewallCommand(["off"]).status).toBe(0);
    };

    // IPV6=yes already, but ufw has no IPv6 twin of the rule: added while
    // IPV6 was not yes, or for IPv4 sources alone.
    expect(refused(V4, "")).toContain(
      "ufw keeps your SSH rule for IPv4 only: ufw allow 22/tcp. Add one that lets SSH in over IPv6 too (with IPV6=yes, adding your rule again adds its IPv6 twin, unless it names IPv4 sources), then run --firewall again.",
    );
    expect(refused("### tuple ### allow tcp 22 0.0.0.0/0 any 10.0.0.0/8 in\n", "", "ufw allow from 10.0.0.0/8 to any port 22 proto tcp")).toContain(
      "ufw keeps your SSH rule for IPv4 only: ufw allow from 10.0.0.0/8 to any port 22 proto tcp.",
    );
    // For IPv6 sources alone: SSH over IPv4 would be shut.
    expect(refused("", "### tuple ### allow tcp 22 ::/0 any 2001:db8::/32 in\n", "ufw allow from 2001:db8::/32 to any port 22 proto tcp")).toContain(
      "ufw keeps your SSH rule for IPv6 only: ufw allow from 2001:db8::/32 to any port 22 proto tcp. Add one that lets SSH in over IPv4 too, then run --firewall again.",
    );
    // Tuples that do not let SSH's port in over TCP.
    for (const tuple6 of [
      "### tuple ### deny tcp 22 ::/0 any ::/0 in",
      "### tuple ### reject tcp 22 ::/0 any ::/0 in",
      "### tuple ### allow tcp 22 ::/0 any ::/0 out",
      "### tuple ### allow udp 22 ::/0 any ::/0 in",
      "### tuple ### allow tcp 2222 ::/0 any ::/0 in",
      "### tuple ### allow tcp 2000:2021 ::/0 any ::/0 in",
      "### tuple ### route:allow tcp 22 ::/0 any ::/0 in",
      "# ### tuple ### allow tcp 22 ::/0 any ::/0 in",
    ]) {
      expect(refused(V4, `${tuple6}\n`), tuple6).toContain("ufw keeps your SSH rule for IPv4 only");
    }

    // Both, in the forms ufw writes them: it goes on, and the owner's rule stays.
    goesOn(V4, V6);
    goesOn(
      "### tuple ### limit_log any 22 0.0.0.0/0 any 0.0.0.0/0 in_eth0 comment=7373682c20736c6f776c79\n",
      "### tuple ### allow_log-all tcp 20:30 ::/0 any ::/0 in\n",
    );
    // An app's tuple, with its ports and its name; ports in a list.
    goesOn("### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 OpenSSH - in\n", "### tuple ### allow tcp 80,22 ::/0 any ::/0 in\n");
    // A kernel without IPv6: IPv4's is enough.
    goesOn(V4, "", { ipv6: false });
  });

  it("holds the firewall's lock from its first state write to its end: an earlier run's rollback that fires meanwhile waits, then turns this run off whole", async () => {
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    const calls = () => readFileSync(path.join(fw.dir, "calls.log"), "utf-8");

    // Run again, and held where it arms its own rollback.
    const pause = path.join(fw.dir, "pause");
    expect(spawnSync("mkfifo", [pause]).status).toBe(0);
    const again = fw.start(["--firewall"], { ...node(), STUB_SYSTEMD_RUN_PAUSE: pause });
    await vi.waitFor(() => expect(calls()).toMatch(/^systemd-run /m), { timeout: 15_000, interval: 50 });

    // The first run's rollback fires now: it waits for the lock. (Not stood
    // in for: real systemd refuses this run's systemd-run while the first
    // run's rollback unit runs under the same name. This run then undoes
    // itself through firewall_undo instead, after the rollback's off: two
    // offs one after the other, and the same end, off whole.)
    const rollback = fw.start(["off", "--rollback"], {}, { command: true, beside: true });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(rollback.ended()).toBe(false);
    expect(calls()).not.toMatch(/^systemctl disable/m);
    expect(existsSync(sys(FILES.path))).toBe(true);

    writeFileSync(pause, "go\n");
    const on = await again.done;
    expect(on.status, on.out).toBe(0);
    expect(on.out).toContain("The firewall is on.");
    const off = await rollback.done;
    expect(off.status, off.out).toBe(0);
    expect(off.out).toContain(`Aethera's firewall was turned off again: it was not confirmed from a new SSH session within 2 minutes. To try again: ${TRY_AGAIN}`);

    // No interleaving: after the rollback was armed, the run's last changes
    // (deny incoming, ufw's reload, the sync's -N of DOCKER-USER for the
    // jump, which iptables refuses, as it is there), then off's, from its
    // first on.
    const lines = calls().split("\n");
    const changes = lines.slice(lines.findIndex((line) => line.startsWith("systemd-run ")) + 1).filter((line) => FIREWALL_CHANGES.test(line));
    expect(changes.slice(0, 5)).toEqual([
      "ufw default deny incoming",
      "ufw reload",
      "iptables -N DOCKER-USER",
      "systemctl stop aethera-firewall-rollback.timer",
      "systemctl disable --now aethera-firewall.path",
    ]);
    // And off went through whole: nothing of the firewall is left.
    for (const at of [...Object.values(FILES), PENDING]) expect(existsSync(sys(at)), at).toBe(false);
    expect(existsSync(sys("/var/lib/aethera/firewall"))).toBe(false);
    expect(ufwState().active).toBe(false);
  });

  it("refuses while ufw's status fails; turns on over an owner's active ufw with IPV6=no, its IPv6 loaded before SSH's rule; off keeps Docker's IPv6 chains through ufw's reload", () => {
    const NO = 'IPV6=no\nDEFAULT_INPUT_POLICY="ACCEPT"\n';
    // ip6tables' filter table before off's reload: ufw's, Aethera's and Docker's.
    const DUMP = [
      "# Generated by ip6tables-save v1.8.9 (nf_tables) on Mon Dec 14 00:00:00 2026",
      "*filter",
      ":INPUT DROP [0:0]",
      ":FORWARD DROP [0:0]",
      ":OUTPUT ACCEPT [0:0]",
      ":DOCKER - [0:0]",
      ":DOCKER-USER - [0:0]",
      ":aethera-forward - [0:0]",
      ":ufw6-before-input - [0:0]",
      ":ufw6-user-input - [0:0]",
      // ufw's for loopback, from when it ran with IPV6=no.
      "-A INPUT -i lo -j ACCEPT",
      "-A INPUT -j ufw6-before-input",
      "-A FORWARD -j DOCKER-USER",
      "-A FORWARD -o docker0 -j DOCKER",
      "-A OUTPUT -o lo -j ACCEPT",
      "-A OUTPUT -j ufw6-before-output",
      "-A DOCKER-USER -j aethera-forward",
      "-A DOCKER-USER -s 2001:db8::/32 -j DROP",
      "-A aethera-forward -o docker0 -m conntrack --ctstate NEW -j DROP",
      "-A ufw6-before-input -g ufw6-user-input",
      "-A ufw6-user-input -p tcp -m tcp --dport 22 -j ACCEPT",
      "COMMIT",
      "# Completed on Mon Dec 14 00:00:00 2026",
    ].join("\n");
    const DOCKERS = ["*filter", ":DOCKER - [0:0]", ":DOCKER-USER - [0:0]", "-A FORWARD -j DOCKER-USER", "-A FORWARD -o docker0 -j DOCKER", "-A DOCKER-USER -s 2001:db8::/32 -j DROP", "COMMIT", ""].join("\n");
    const restored = path.join(fw.dir, "ip6tables-restore.in");

    // ufw's defaults say IPV6=yes, but ufw still runs without IPv6: its
    // status fails, and --firewall, which could not tell whether ufw is on,
    // refuses before it changes anything.
    ready();
    ufwStub({ active: true });
    writeFileSync(path.join(fw.dir, "ufw-stub", "loaded6"), "IPV6=no\n");
    const unchanged = files();
    const unsure = run(["--firewall"], node());
    expect(unsure.status).not.toBe(0);
    expect(unsure.out).toContain(
      "ufw status fails (ERROR: problem running), so --firewall cannot tell whether ufw is on: run ufw reload, then run --firewall again.",
    );
    expect(unsure.calls).not.toMatch(CHANGES);
    expect(files()).toEqual(unchanged);

    ready({ defaults: NO });
    ufwStub({ active: true });
    const on = run(["--firewall"], node());
    expect(on.status, on.out).toBe(0);
    // ufw runs with IPv6 before SSH's rule goes in: an allow fails while it runs without.
    inOrder(on.calls, ["ufw reload", "ufw allow 22/tcp comment aethera-ssh"]);
    expect(had(on.calls, "ufw allow 22/tcp")).toEqual(["IPV6=yes"]);

    // ufw with IPV6=no empties ip6tables' filter table: Docker's chains and rules
    // are loaded again on top, without ufw's and Aethera's, and without policies.
    writeFileSync(path.join(fw.dir, "ip6tables-save.out"), `${DUMP}\n`);
    rmSync(restored, { force: true });
    const off = firewallCommand(["off"], { STUB_ip6tables_EMPTY: "1" });
    expect(off.status, off.out).toBe(0);
    inOrder(off.calls, ["ip6tables-save -t filter", "ufw delete allow 22/tcp", "ufw reload", "ip6tables-restore -n"]);
    expect(readFileSync(restored, "utf-8")).toBe(DOCKERS);
    expect(readFileSync(sys("/etc/default/ufw"), "utf-8")).toBe(NO);

    // Where ufw did not empty the table, nothing is loaded on top of it.
    ready({ defaults: NO });
    ufwStub({ active: true });
    expect(run(["--firewall"], node()).status).toBe(0);
    const kept = firewallCommand(["off"]);
    expect(kept.status, kept.out).toBe(0);
    expect(kept.calls).toMatch(/^ip6tables-save -t filter$/m);
    expect(kept.calls).not.toMatch(/^ip6tables-restore -n/m);
    // Nor where off sets no IPV6 line back: ufw keeps IPv6, and Docker's chains.
    ready();
    ufwStub({ active: true });
    expect(run(["--firewall"], node()).status).toBe(0);
    const yes = firewallCommand(["off"], { STUB_ip6tables_EMPTY: "1" });
    expect(yes.status, yes.out).toBe(0);
    expect(yes.calls).not.toMatch(/^ip6tables-(save|restore -n)/m);
  });

  it("makes no DOCKER-USER in ip6tables where Docker keeps no IPv6 rules, but at boot before Docker; off takes that one away again", () => {
    // Docker's ip6tables is off: no DOCKER chain there, and no DOCKER-USER.
    const noV6 = { ...node(), STUB_ip6tables_NO_DOCKER: "1" };
    /** The environment of a run's stubs, as the kit gives it. */
    const env = { PATH: fw.bin, STUB_DIR: fw.dir, ...noV6 } as unknown as NodeJS.ProcessEnv;
    /** Whether ip6tables has a DOCKER-USER chain, as the stub keeps it. */
    const chain6 = () => spawnSync(path.join(fw.bin, "ip6tables"), ["-S", "DOCKER-USER"], { env }).status === 0;
    ready();
    const on = run(["--firewall"], noV6);
    expect(on.status, on.out).toBe(0);
    const off = firewallCommand(["off"], noV6);
    expect(off.status, off.out).toBe(0);
    expect(chain6()).toBe(false);
    expect(on.calls).not.toMatch(/^ip6tables -[NI] /m);
    expect(off.calls).not.toMatch(/^ip6tables -X DOCKER-USER/m);

    // At boot the early unit makes it, before Docker would: where Docker keeps
    // IPv6 rules, the jump is first before its containers start. off takes it
    // away again, empty, where ip6tables had none before --firewall.
    ready();
    expect(run(["--firewall"], noV6).status).toBe(0);
    expect(value(FILES.before, "ip6tables_docker_user")).toBe("no");
    const boot = spawnSync(sys(FILES.sync), ["--data", dataDir(), "--jump", "--boot"], { env, encoding: "utf-8" });
    expect(boot.status, boot.stderr).toBe(0);
    expect(chain6()).toBe(true);
    const offAgain = firewallCommand(["off"], noV6);
    expect(offAgain.status, offAgain.out).toBe(0);
    inOrder(offAgain.calls, ["ip6tables -D DOCKER-USER -j aethera-forward", "ip6tables -X DOCKER-USER"]);
    expect(chain6()).toBe(false);

    // Docker's own, there before --firewall: off leaves it.
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    expect(value(FILES.before, "ip6tables_docker_user")).toBe("yes");
    const kept = firewallCommand(["off"]);
    expect(kept.status, kept.out).toBe(0);
    expect(kept.calls).not.toMatch(/^ip6tables -X DOCKER-USER/m);
  });

  it("leaves ufw's IPV6 as it is where both of ufw's readers say yes, and where the kernel has no IPv6", () => {
    for (const [defaults, ipv6] of [
      ['IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n', true],
      ['IPV6="yes"\nDEFAULT_INPUT_POLICY="DROP"\n', true],
      ['IPV6=YES\nDEFAULT_INPUT_POLICY="DROP"\n', true],
      ['IPV6=no\nDEFAULT_INPUT_POLICY="DROP"\n', false],
    ] as const) {
      ready({ defaults, ipv6 });
      const on = run(["--firewall"], node());
      expect(on.status, on.out).toBe(0);
      expect(readFileSync(sys("/etc/default/ufw"), "utf-8")).toBe(defaults);
      expect(value(FILES.before, "ipv6_line")).toBeUndefined();
      expect(firewallCommand(["off"]).status).toBe(0);
      expect(readFileSync(sys("/etc/default/ufw"), "utf-8")).toBe(defaults);
    }
  });

  it("turns everything off again when ufw still does not read IPV6=yes, and says why", () => {
    // A later line the installer does not look at sets it again.
    const defaults = 'IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n[ -z "$IPV6" ] || IPV6=no\n';
    ready({ defaults });
    ufwStub({});
    const before = files();
    const { status, out } = run(["--firewall"], node());
    expect(status).not.toBe(0);
    expect(out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
    expect(out.endsWith(
      `[aethera] ufw does not read IPV6=yes from ${sys("/etc/default/ufw")}, and without it Docker's containers stay open over IPv6: the firewall was not turned on.\n`,
    ), out).toBe(true);
    expect(files()).toEqual(before);
    expect(readFileSync(sys("/etc/default/ufw"), "utf-8")).toBe(defaults);
  });

  it("turns everything off again when Docker's published ports would not pass through the block, and says why", () => {
    ready();
    ufwStub({});
    const before = files();
    // Docker's rules in another iptables than ufw's: FORWARD never reaches DOCKER-USER.
    const { status, out, calls } = run(["--firewall"], { ...node(), STUB_iptables_NO_FORWARD: "1" });
    expect(status).not.toBe(0);
    expect(out).toContain("Docker's published ports do not pass through the firewall: iptables: FORWARD does not pass through DOCKER-USER\n");
    expect(out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
    expect(out).toMatch(/\[aethera\] The firewall was not turned on: Docker's published ports would not pass through it \(see above\)\.\n$/);
    inOrder(calls, ["ufw --force enable", "iptables -I DOCKER-USER 1 -j aethera-forward", "iptables -S FORWARD", "ufw --force disable", "iptables -D DOCKER-USER -j aethera-forward"]);
    expect(files()).toEqual(before);
    expect(ufwState()).toMatchObject({ active: false, rules: "" });
  });

  // ── Turning it off ────────────────────────────────────────────────────────

  it("turns off what it turned on, in order", () => {
    ready({ ufw: false });
    writeFileSync(path.join(fw.dir, "iptables-jumps"), "2");
    writeFileSync(path.join(fw.dir, "ip6tables-jumps"), "1");
    expect(run(["--firewall"], node(), { without: ["ufw"] }).status).toBe(0);
    const installed = { after: readFileSync(sys("/etc/ufw/after.rules"), "utf-8"), defaults: readFileSync(sys("/etc/default/ufw"), "utf-8") };

    const { status, out, calls } = firewallCommand(["off"]);
    expect(status, out).toBe(0);
    expect(out).toBe("Aethera's firewall is off. The machine's firewall is as it was before.\n");
    inOrder(calls, [
      "systemctl stop aethera-firewall-rollback.timer",
      "systemctl disable --now aethera-firewall.path",
      // The status's timer too, before --remove: a run of it would say on.
      "systemctl disable --now aethera-firewall-status.timer",
      "systemctl stop aethera-firewall-status.service",
      "systemctl disable aethera-firewall-status.service",
      // A run in progress ends first: it could put the block back.
      "systemctl stop aethera-firewall.service",
      "systemctl disable aethera-firewall.service",
      "systemctl disable aethera-firewall-early.service",
      "systemctl disable aethera-firewall-pending.service",
      "systemctl daemon-reload",
      // A unit whose last run failed is listed no more.
      "systemctl reset-failed aethera-firewall.path aethera-firewall.service aethera-firewall-early.service aethera-firewall-status.service aethera-firewall-status.timer",
      // ufw was off before: off first, so that deleting its SSH rule shuts nothing.
      "ufw --force disable",
      "ufw delete allow 22/tcp",
      "ufw default deny incoming",
      "iptables -D DOCKER-USER -j aethera-forward",
      "iptables -F aethera-forward",
      "iptables -X aethera-forward",
      "ip6tables -D DOCKER-USER -j aethera-forward",
      "ip6tables -F aethera-forward",
      "ip6tables -X aethera-forward",
      // aethera-input6 too, which ufw's ufw6-after-input jumped to.
      "ip6tables -F aethera-input6",
      "ip6tables -X aethera-input6",
      "apt-get remove -y -qq ufw",
      // ufw's disable set them to ACCEPT: Docker's DROP for FORWARD is back.
      "iptables -P INPUT ACCEPT",
      "iptables -P FORWARD DROP",
      "iptables -P OUTPUT ACCEPT",
      "ip6tables -P INPUT ACCEPT",
      "ip6tables -P FORWARD DROP",
      "ip6tables -P OUTPUT ACCEPT",
    ]);
    // Off's mark was there before its first change: a confirm from then on is too late.
    expect(had(calls, "systemctl stop aethera-firewall-rollback.timer")).toEqual([...Object.values(FILES), PENDING, OFF_STARTED]);
    // The block was still in after.rules while that run ended: --remove came after.
    expect(had(calls, "systemctl stop aethera-firewall.service")).toContain("block in after.rules");
    // The jump is deleted until there is none left.
    expect(calls.match(/^iptables -D .*$/gm)).toHaveLength(3);
    expect(calls.match(/^ip6tables -D .*$/gm)).toHaveLength(2);
    // The units were gone when systemd loaded the rest again.
    expect(had(calls, "systemctl daemon-reload")).toEqual([FILES.before, FILES.state, FILES.command, FILES.sync, PENDING, OFF_STARTED]);
    expect(calls).not.toMatch(/^ufw reload/m);

    for (const at of [...Object.values(FILES), PENDING]) expect(existsSync(sys(at)), at).toBe(false);
    expect(existsSync(sys("/var/lib/aethera/firewall"))).toBe(false);
    expect(existsSync(path.join(fw.dir, "status-timer"))).toBe(false);
    expect(existsSync(path.join(fw.bin, "ufw"))).toBe(false);
    expect(ufwState()).toEqual({ active: false, rules: "", incoming: "deny" });
    // The block is out: ufw's files are as its package put them.
    expect(readFileSync(sys("/etc/ufw/after.rules"), "utf-8")).not.toContain("aethera");
    expect(readFileSync(sys("/etc/ufw/after6.rules"), "utf-8")).not.toContain("aethera");
    expect(readFileSync(sys("/etc/default/ufw"), "utf-8")).toBe(installed.defaults);
    expect(installed.after).toContain("# BEGIN aethera");
    expect(existsSync(path.join(fwDir(), "status.json"))).toBe(false);
  });

  it("turns off an ufw that was active before by reloading it, and the owner's own allow 22/tcp stays", () => {
    ready({ defaults: 'IPV6=yes\nDEFAULT_INPUT_POLICY="REJECT"\n' });
    ufwStub({ active: true, rules: "ufw allow 22/tcp\n" });
    const before = files();
    expect(run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2222" }).status).toBe(0);
    expect(value(FILES.state, "ssh_rules_added")).toBe("2222");

    const off = firewallCommand(["off"]);
    expect(off.status, off.out).toBe(0);
    expect(off.calls.match(/^ufw delete .*$/gm)).toEqual(["ufw delete allow 2222/tcp"]);
    inOrder(off.calls, ["ufw delete allow 2222/tcp", "ufw default reject incoming", "ufw reload"]);
    expect(off.calls).not.toMatch(/^ufw --force/m);
    expect(off.calls).not.toMatch(/^apt-get /m);
    // ufw's own policies stay: its reload set them.
    expect(off.calls).not.toMatch(/^ip6?tables -P/m);
    expect(ufwState()).toEqual({ active: true, rules: "ufw allow 22/tcp\n", incoming: "reject" });
    expect(files()).toEqual(before);

    // An owner who took its rule over (ufw keeps one rule for 2222/tcp, now
    // without Aethera's comment): off leaves it too.
    expect(run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2222" }).status).toBe(0);
    ufwStub({ active: true, rules: "ufw allow 22/tcp\nufw allow 2222/tcp\n" });
    const taken = firewallCommand(["off"]);
    expect(taken.status, taken.out).toBe(0);
    expect(taken.calls).not.toMatch(/^ufw delete/m);
    expect(ufwState().rules).toBe("ufw allow 22/tcp\nufw allow 2222/tcp\n");
  });

  it("off puts back the built-in chains' policies as they were before, which ufw's disable sets to ACCEPT", () => {
    ready();
    // The owner's own INPUT policy, and no ip6tables policy that can be read.
    const policies = "-P INPUT DROP\n-P FORWARD DROP\n-P OUTPUT ACCEPT";
    expect(run(["--firewall"], { ...node(), STUB_POLICIES: policies }).status).toBe(0);
    expect(value(FILES.before, "iptables_policies")).toBe("INPUT:DROP FORWARD:DROP OUTPUT:ACCEPT");
    expect(value(FILES.before, "ip6tables_policies")).toBe("INPUT:DROP FORWARD:DROP OUTPUT:ACCEPT");
    writeFileSync(sys(FILES.before), readFileSync(sys(FILES.before), "utf-8").replace(/^ip6tables_policies=.*$/m, "ip6tables_policies=FORWARD:REJECT x:DROP"));

    const off = firewallCommand(["off"], { STUB_POLICIES: "-P INPUT ACCEPT\n-P FORWARD ACCEPT\n-P OUTPUT ACCEPT" });
    expect(off.status, off.out).toBe(0);
    expect(off.calls.match(/^ip6?tables -P .*$/gm)).toEqual(["iptables -P INPUT DROP", "iptables -P FORWARD DROP", "iptables -P OUTPUT ACCEPT"]);
    inOrder(off.calls, ["ufw --force disable", "iptables -P INPUT DROP"]);

    // A disable that failed may have left ufw on: its DROP stays.
    expect(run(["--firewall"], node()).status).toBe(0);
    const failed = firewallCommand(["off"], { STUB_UFW_DISABLE_FAIL: "1" });
    expect(failed.status).toBe(1);
    expect(failed.out).toContain(AGAIN);
    expect(failed.calls).not.toMatch(/^ip6?tables -P/m);
  });

  const AGAIN = "Not every step of turning Aethera's firewall off went through (see above): once that is fixed, run sudo aethera-firewall off again.";

  it("off after a step that failed keeps its command, the sync and the state, leaves SSH's rule while ufw may be on, and goes through when run again", () => {
    // ufw installed by --firewall, so off before: a disable that fails leaves it on.
    ready({ ufw: false });
    expect(run(["--firewall"], node(), { without: ["ufw"] }).status).toBe(0);
    const failed = firewallCommand(["off"], { STUB_UFW_DISABLE_FAIL: "1" });
    expect(failed.status).toBe(1);
    expect(failed.out.endsWith(`${AGAIN}\n`), failed.out).toBe(true);
    expect(failed.out).not.toContain("Aethera's firewall is off.");
    // SSH's rule stays while ufw may still deny the rest; ufw stays, to be turned off.
    expect(failed.calls).not.toMatch(/^(ufw (delete|default)|apt-get remove)/m);
    expect(ufwState()).toEqual({ active: true, rules: "ufw allow 22/tcp comment 'aethera-ssh'\n", incoming: "deny" });
    // Off's mark stays with them: a confirm meanwhile is too late.
    for (const at of [FILES.command, FILES.sync, FILES.state, FILES.before, OFF_STARTED]) expect(existsSync(sys(at)), at).toBe(true);
    // The units are gone, the block too.
    for (const at of [FILES.path, FILES.service, FILES.earlyUnit, FILES.pendingUnit]) expect(existsSync(sys(at)), at).toBe(false);
    expect(readFileSync(sys("/etc/ufw/after.rules"), "utf-8")).not.toContain("aethera");

    // --firewall-off finds it on still; this time it goes through.
    const again = run(["--firewall-off"]);
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
    inOrder(again.calls, ["ufw --force disable", "ufw delete allow 22/tcp", "ufw default deny incoming", "apt-get remove -y -qq ufw", "iptables -P FORWARD DROP"]);
    expect(ufwState()).toEqual({ active: false, rules: "", incoming: "deny" });
    for (const at of [...Object.values(FILES), PENDING]) expect(existsSync(sys(at)), at).toBe(false);
    expect(existsSync(sys("/var/lib/aethera/firewall"))).toBe(false);
  });

  it("off takes a snapshot it cannot read for one of an ufw that was off: it disables ufw, then deletes its SSH rule", () => {
    for (const spoil of [() => rmSync(sys(FILES.before)), () => writeFileSync(sys(FILES.before), "ufw_active=maybe\n")]) {
      ready();
      ufwStub({});
      expect(run(["--firewall"], node()).status).toBe(0);
      spoil();
      const off = firewallCommand(["off"]);
      expect(off.status, off.out).toBe(0);
      inOrder(off.calls, ["ufw --force disable", "ufw delete allow 22/tcp"]);
      expect(off.calls).not.toMatch(/^ufw reload/m);
      expect(ufwState()).toMatchObject({ active: false, rules: "" });
    }
  });

  it("takes the state away again when it fails before its command is written, so the next --firewall takes a new snapshot", () => {
    ready();
    ufwStub({});
    // The command cannot be written: its temp file's name is a folder.
    mkdirSync(sys(`${FILES.command}.new`), { recursive: true });
    const before = files();
    const failed = run(["--firewall"], node());
    expect(failed.status).not.toBe(0);
    expect(failed.out).toMatch(/\[aethera\] The firewall was not turned on \(see above\)\.\n$/);
    expect(failed.calls).not.toMatch(FIREWALL_CHANGES);
    expect(existsSync(sys("/var/lib/aethera/firewall"))).toBe(false);
    expect(files()).toEqual(before);

    // The owner turns ufw on meanwhile: the next --firewall notes that, and off keeps it on.
    rmSync(sys(`${FILES.command}.new`), { recursive: true });
    ufwStub({ active: true });
    expect(run(["--firewall"], node()).status).toBe(0);
    expect(value(FILES.before, "ufw_active")).toBe("yes");
    expect(firewallCommand(["off"]).status).toBe(0);
    expect(ufwState().active).toBe(true);
  });

  it("off --rollback writes the reason to status.json and tells how to try again", () => {
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    const { status, out, calls } = firewallCommand(["off", "--rollback"]);
    expect(status, out).toBe(0);
    const told = `Aethera's firewall was turned off again: it was not confirmed from a new SSH session within 2 minutes. To try again: ${TRY_AGAIN}`;
    expect(out).toBe(`${told}\n`);
    expect(calls).toContain(`\nwall \n${told}\n`);
    const written = JSON.parse(readFileSync(path.join(fwDir(), "status.json"), "utf-8"));
    expect(written).toEqual({
      on: false,
      ports: [],
      sshPorts: [],
      appliedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
      error: "Not confirmed within 2 minutes: turned off again.",
    });
    expect(existsSync(sys(FILES.command))).toBe(false);
    expect(ufwState()).toEqual({ active: false, rules: "", incoming: "deny" });
  });

  it("off --rollback --restarted, as aethera-firewall-pending runs it at boot, says the machine restarted before confirm", () => {
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    const { status, out, calls } = firewallCommand(["off", "--rollback", "--restarted"]);
    expect(status, out).toBe(0);
    const told = `Aethera's firewall was turned off again: the machine restarted before it was confirmed from a new SSH session. To try again: ${TRY_AGAIN}`;
    expect(out).toBe(`${told}\n`);
    expect(calls).toContain(`\nwall \n${told}\n`);
    expect(JSON.parse(readFileSync(path.join(fwDir(), "status.json"), "utf-8"))).toMatchObject({
      on: false,
      error: "The machine restarted before the firewall was confirmed.",
    });
    expect(ufwState()).toEqual({ active: false, rules: "", incoming: "deny" });
    for (const at of [...Object.values(FILES), PENDING]) expect(existsSync(sys(at)), at).toBe(false);
  });

  it("off --rollback changes nothing once confirm took pending away: the firewall was confirmed in time", () => {
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    rmSync(sys(PENDING));
    const ufw = ufwState();
    // The lock, which the first run makes, is no change of the firewall's.
    const kept = () => Object.fromEntries(Object.entries(files()).filter(([at]) => !at.endsWith("/firewall/lock")));
    const before = kept();
    for (const args of [["off", "--rollback"], ["off", "--rollback", "--restarted"]]) {
      const res = firewallCommand(args);
      expect(res.status, res.out).toBe(0);
      expect(res.out).toBe("Confirmed in time: the firewall stays on.\n");
      expect(res.calls).not.toMatch(FIREWALL_CHANGES);
      expect(kept()).toEqual(before);
      expect(ufwState()).toEqual(ufw);
    }
    // The owner's own off turns it off all the same.
    expect(firewallCommand(["off"]).status).toBe(0);
    expect(existsSync(sys(FILES.state))).toBe(false);
  });

  it("--firewall-off turns it off, or says it is not on", () => {
    // Not on here: it says so and changes nothing, Docker or not.
    for (const without of [[], ["docker"]]) {
      const none = run(["--firewall-off"], {}, { without });
      expect(none.status, none.out).toBe(0);
      expect(none.out).toBe("[aethera] Aethera's firewall is not on here.\n");
      expect(none.calls).not.toMatch(FIREWALL_CHANGES);
    }

    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    // The command is root's.
    const user = firewallCommand(["off"], { STUB_UID: "1000" });
    expect(user.status).not.toBe(0);
    expect(user.out).toContain("aethera-firewall must run as root: sudo aethera-firewall off");
    expect(user.calls).not.toMatch(FIREWALL_CHANGES);

    // On: off, also while Docker does not answer.
    const off = run(["--firewall-off"], {}, { without: ["docker"] });
    expect(off.status, off.out).toBe(0);
    expect(off.out).toContain("Aethera's firewall is off. The machine's firewall is as it was before.");
    expect(off.calls).toMatch(/^ufw --force disable$/m);
    for (const at of Object.values(FILES)) expect(existsSync(sys(at)), at).toBe(false);

    // The command without its state and units says it is not on, and goes nowhere.
    expect(run(["--firewall"], node()).status).toBe(0);
    for (const at of [FILES.state, FILES.path, FILES.service, FILES.pendingUnit, FILES.earlyUnit, FILES.statusUnit, FILES.statusTimer]) rmSync(sys(at));
    const gone = firewallCommand(["off"]);
    expect(gone.status, gone.out).toBe(0);
    expect(gone.out).toBe("Aethera's firewall is not on here.\n");
    expect(gone.calls).not.toMatch(FIREWALL_CHANGES);
  });

  it("--uninstall turns the firewall off and removes <data>/.aethera-firewall, also when no runner is left", () => {
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    const un = run(["--uninstall", "--yes"], { ...node(), STUB_NETS: "aethera-route-p1 route-net\n" });
    expect(un.status, un.out).toBe(0);
    inOrder(un.calls, ["docker network rm aethera-route-p1", "systemctl disable --now aethera-firewall.path", "ufw --force disable", "docker volume rm aethera-runner"]);
    expect(un.out).toContain("Aethera's firewall is off.");
    expect(existsSync(fwDir())).toBe(false);
    expect(existsSync(dataDir())).toBe(true);
    for (const at of Object.values(FILES)) expect(existsSync(sys(at)), at).toBe(false);

    // No runner left: the data directory comes from the firewall's state.
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    const alone = run(["--uninstall"], { STUB_RUNNER: "", STUB_VOLUME: "" });
    expect(alone.status, alone.out).toBe(0);
    expect(alone.out).toContain("[aethera] There is no runner on this machine.\n");
    expect(alone.out).toContain("Aethera's firewall is off.");
    expect(existsSync(fwDir())).toBe(false);
    expect(existsSync(sys(FILES.command))).toBe(false);

    // Neither: nothing to say about a firewall.
    const nothing = run(["--uninstall"], { STUB_RUNNER: "", STUB_VOLUME: "" });
    expect(nothing.out).toBe("[aethera] There is no runner on this machine.\n");
    expect(nothing.calls).not.toMatch(FIREWALL_CHANGES);

    // A data directory that is no plain path: its folder is not deleted.
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    mkdirSync(path.join(fw.dir, "srv", "x"));
    const crooked = `${fw.dir}/srv/x/../run`;
    writeFileSync(sys(FILES.state), readFileSync(sys(FILES.state), "utf-8").replace(/^data_dir=.*$/m, `data_dir=${crooked}`));
    const refused = run(["--uninstall"], { STUB_RUNNER: "", STUB_VOLUME: "" });
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain(`The data directory is not a plain path: ${crooked}`);
    expect(existsSync(path.join(fwDir(), "ports.json"))).toBe(true);
  });

  it.skipIf(!terminal)("--uninstall names Aethera's firewall in its question while it is on", () => {
    const question = (env: Record<string, string>) => {
      const { status, out, calls } = onTerminal(["--uninstall"], env, "n\n");
      expect(status).not.toBe(0);
      expect(out).toContain("Nothing was removed.");
      expect(calls).not.toMatch(CHANGES);
      return out;
    };
    expect(question(node())).toContain("hostname router with its networks? The servers' files");
    ready();
    expect(run(["--firewall"], node()).status).toBe(0);
    expect(question(node())).toContain("hostname router with its networks, Aethera's firewall? The servers' files");
    expect(onTerminal(["--uninstall", "--purge"], node(), "n\n").out).toContain(
      "hostname router with its networks, Aethera's firewall, and DELETE",
    );
  });
});
