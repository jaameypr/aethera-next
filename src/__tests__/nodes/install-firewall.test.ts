import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { installScript } from "@/lib/nodes/install-script";

// The install script's firewall part (--firewall, --firewall-off), run by `sh`
// with its system paths rewritten under a temp folder and every tool it calls
// on PATH as a stub or a link: what it checks before anything changes, and in
// which order. The real ufw, sshd and Docker: the firewall's Docker test on
// the node harness.

const IMAGE = `ghcr.io/jaameypr/aethera-runner:1.2.3@sha256:${"b".repeat(64)}`;
const TOKEN = "A".repeat(43);

/** The system paths of the firewall, each in one constant of the script; a run has them under its temp folder. */
const SYSTEM_PATHS = [
  "/etc/ufw",
  "/etc/default/ufw",
  "/etc/systemd/system",
  "/usr/local/lib/aethera",
  "/usr/local/sbin",
  "/var/lib/aethera/firewall",
  "/run/sshd",
  "/usr/sbin/sshd",
];

/** The machine's own tools on PATH; every other name there is a stub. */
const LINKS = [
  "sh", "grep", "sed", "awk", "cat", "cp", "mv", "rm", "mkdir", "chmod", "sort", "tr", "cut", "head", "tail", "wc",
  "dirname", "basename", "tee", "getconf", "python3",
];

/**
 * The stubs, by name. Each logs its call to calls.log (the name and its
 * arguments, a line) and answers from STUB_* settings or from its state under
 * the test's folder ($STUB_DIR).
 */
const STUBS: Record<string, string[]> = {
  uname: ['case "$1" in -s) echo "${STUB_UNAME_S:-Linux}" ;; -m) echo "${STUB_UNAME_M:-x86_64}" ;; -n) echo "${STUB_UNAME_N-node-one.example}" ;; esac'],
  id: ['echo "${STUB_UID:-0}"'],
  sleep: ["true"],
  // get.docker.com, which a test may let the script ask for: it gives nothing.
  curl: ["exit 1"],
  // As in install-script.test.ts; info --format answers STUB_FW_BACKEND, or
  // fails as an old Docker does when STUB_FW_ERROR is set.
  docker: [
    'case "$1" in',
    "  info) case \"$*\" in *--format*)",
    '    if [ -n "${STUB_FW_ERROR:-}" ]; then echo "template: :1:8: executing \\"\\" at <.FirewallBackend>: can\'t evaluate field FirewallBackend" >&2; exit 1; fi',
    '    printf "%s\\n" "${STUB_FW_BACKEND:-}" ;;',
    "  esac ;;",
    '  ps) case "$*" in *--filter*) printf "%b" "${STUB_SERVERS:-}" ;; *) printf "%b" "${STUB_PS:-}" ;; esac ;;',
    '  volume) [ -n "${STUB_VOLUME:-}" ] ;;',
    '  inspect) case "$*" in',
    '    *Config.Labels*) [ -n "${STUB_ROUTER+x}" ] && echo "found ${STUB_ROUTER}" ;;',
    '    *State.Running*) [ -n "${STUB_HELPER:-}" ] && echo true ;;',
    '    *Config.Image*) [ -n "${STUB_RUNNER:-}" ] && echo "${STUB_RUNNER_IMAGE:-ghcr.io/jaameypr/aethera-runner@sha256:0000}" ;;',
    '    *Config.Env*) [ -n "${STUB_RUNNER:-}" ] && printf "PATH=/bin\\nAETHERA_DATA_DIR=%s\\nAETHERA_BACKUP_DIR=%s\\n" "${STUB_DATA:-}" "${STUB_BACKUP:-}" ;;',
    '    *-f*) echo "running 0" ;;',
    // Without --type, the runner's key (a volume of the runner's name) answers too, as with Docker.
    '    *--type*) [ -n "${STUB_RUNNER:-}" ] ;;',
    '    *) [ -n "${STUB_RUNNER:-}" ] || [ -n "${STUB_VOLUME:-}" ] ;;',
    "  esac ;;",
    '  run) case "$*" in *" enroll "*) echo "[aethera] Enrolled as node x."; echo "[aethera] Key fingerprint: SHA256:${STUB_FP:-AbC_d-9}" ;; *" update-helper "*) exit "${STUB_HELPER_EXIT:-0}" ;; esac ;;',
    '  network) case "$*" in',
    '    "network ls "*) want=$(printf "%s" "$*" | sed -n "s/.*label=aethera\\.type=\\([a-z-]*\\).*/\\1/p")',
    '      printf "%b" "${STUB_NETS:-}" | while read -r name type; do',
    '        if [ -z "$want" ] || [ "$type" = "$want" ]; then echo "$name"; fi',
    "      done ;;",
    "  esac ;;",
    "  *) exit 0 ;;",
    "esac",
  ],
  // ufw, its state in $STUB_DIR/ufw-stub: active (there or not), rules (as
  // show added prints them) and default (the incoming policy).
  ufw: [
    's="$STUB_DIR/ufw-stub"',
    'mkdir -p "$s"',
    '[ -f "$s/rules" ] || : > "$s/rules"',
    'case "$*" in',
    '  status*) if [ -f "$s/active" ]; then echo "Status: active"; else echo "Status: inactive"; fi ;;',
    '  "show added")',
    "    echo \"Added user rules (see 'ufw status' for running firewall):\"",
    '    if [ -s "$s/rules" ]; then cat "$s/rules"; else echo "(None)"; fi ;;',
    '  "allow "*)',
    '    if grep -Eq "^ufw allow $2( |\\$)" "$s/rules"; then echo "Skipping adding existing rule"',
    '    elif [ "${3:-}" = comment ]; then echo "ufw allow $2 comment \'$4\'" >> "$s/rules"; echo "Rule added"',
    '    else echo "ufw allow $2" >> "$s/rules"; echo "Rule added"; fi ;;',
    '  "delete allow "*)',
    '    if grep -Eq "^ufw allow $3( |\\$)" "$s/rules"; then',
    '      grep -Ev "^ufw allow $3( |\\$)" "$s/rules" > "$s/rules.new" || true',
    '      mv "$s/rules.new" "$s/rules"; echo "Rule deleted"',
    '    else echo "Could not delete non-existent rule"; fi ;;',
    '  "default "*) echo "$2" > "$s/default"; echo "Default incoming policy changed to \'$2\'" ;;',
    '  "--force enable") : > "$s/active"; echo "Firewall is active and enabled on system startup" ;;',
    '  "--force disable") rm -f "$s/active"; echo "Firewall stopped and disabled on system startup" ;;',
    '  reload) if [ -f "$s/active" ]; then echo "Firewall reloaded"; else echo "Firewall not enabled (skipping reload)"; fi ;;',
    '  *) echo "ERROR: Invalid syntax" >&2; exit 1 ;;',
    "esac",
  ],
  // Installing ufw puts its stub on PATH; removing it takes it off.
  "apt-get": [
    'case "$*" in',
    '  *install*ufw*) cp "$STUB_DIR/kit/ufw" "$STUB_DIR/bin/ufw" ;;',
    '  *remove*ufw* | *purge*ufw*) rm -f "$STUB_DIR/bin/ufw" ;;',
    "esac",
  ],
  systemctl: [
    'case "$*" in',
    '  "show -p Version"*)',
    '    if [ -n "${STUB_NO_SYSTEMD:-}" ]; then echo "System has not been booted with systemd as init system (PID 1). Can\'t operate." >&2; exit 1; fi',
    "    echo 252 ;;",
    '  *is-active*firewalld*) [ -n "${STUB_FIREWALLD:-}" ] || exit 3 ;;',
    '  *is-active*aethera-firewall-rollback.timer*) [ -f "$STUB_DIR/armed" ] || exit 3 ;;',
    '  stop*aethera-firewall-rollback.timer*) rm -f "$STUB_DIR/armed" ;;',
    "esac",
  ],
  "systemd-run": [': > "$STUB_DIR/armed"'],
  // sshd -T: a port line for each of STUB_SSH_PORTS (22 when unset), among
  // lines that are no port; it fails, as Ubuntu's socket-activated SSH does,
  // while the (rewritten) privilege separation folder is missing.
  sshd: [
    '[ "${1:-}" = -T ] || exit 1',
    'if [ -n "${STUB_SSHD_FAIL:-}" ]; then echo "sshd_config line 3: Bad configuration option: Prot" >&2; exit 255; fi',
    'if [ ! -d "$STUB_DIR/root/run/sshd" ]; then echo "Missing privilege separation directory: /run/sshd" >&2; exit 255; fi',
    'echo "gatewayports no"',
    'for port in ${STUB_SSH_PORTS-22}; do echo "port $port"; done',
    'echo "addressfamily any"',
    'echo "listenaddress [::]:22"',
    'echo "permitrootlogin without-password"',
  ],
  iptables: [
    'if [ "$*" = "-S DOCKER-USER" ]; then',
    '  if [ -z "${STUB_DOCKER_USER+x}" ]; then echo "iptables: No chain/target/match by that name." >&2; exit 1; fi',
    '  printf "%b\\n" "$STUB_DOCKER_USER"',
    "fi",
  ],
  "iptables-restore": ['cat > "$STUB_DIR/iptables-restore.in"'],
  "ip6tables-restore": ['cat > "$STUB_DIR/ip6tables-restore.in"'],
  ip: ['if [ "$*" = "route show default" ]; then echo "default via 10.0.0.1 dev ${STUB_ROUTE_DEV:-eth0}"; fi'],
  wall: ['[ $# -gt 0 ] || cat >> "$STUB_DIR/calls.log"'],
};
STUBS.ip6tables = STUBS.iptables.map((line) => line.replace("iptables:", "ip6tables:"));

/** What a refused run must not have done: any of these in calls.log is a change to the machine. */
const CHANGES =
  /^(ufw (allow|delete|default|--force|reload)|apt-get (install|remove)|systemctl (enable|start|daemon-reload)|systemd-run|docker (pull|run|rm|volume rm)|curl|iptables -[ADFX]|ip6tables -[ADFX])/m;

const shell = process.platform === "linux" && spawnSync("sh", ["-c", "true"]).status === 0;
const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout.toString().trim();

describe.skipIf(!shell)("the install script's firewall, run", () => {
  let sh: string;
  let setsid: string;
  let linked: string[][];
  beforeAll(() => {
    sh = where("sh");
    setsid = where("setsid");
    linked = LINKS.map((tool) => [tool, where(tool)]).filter(([, found]) => found);
  });

  let dir: string;
  let root: string;
  let kit: string;
  let bin: string;
  let script: string;

  const dataDir = () => path.join(dir, "srv", "run");
  const backupDir = () => path.join(dir, "srv", "backup");
  const good = () => ["--token", TOKEN, "--data-dir", dataDir(), "--backup-dir", backupDir()];
  /** A node installed before: its runner, its key and its folders. */
  const node = (): Record<string, string> => ({ STUB_RUNNER: "1", STUB_VOLUME: "1", STUB_DATA: dataDir(), STUB_BACKUP: backupDir() });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "aethera-fw-install-"));
    root = path.join(dir, "root");
    kit = path.join(dir, "kit");
    bin = path.join(dir, "bin");
    // What every machine has: /run, systemd's folder and the sbin folders.
    for (const d of ["run", "etc/systemd/system", "usr/local/sbin", "usr/sbin", "var/lib"]) mkdirSync(path.join(root, d), { recursive: true });
    mkdirSync(kit);
    for (const [name, lines] of Object.entries(STUBS)) {
      writeFileSync(path.join(kit, name), ["#!/bin/sh", `echo "${name} $*" >> "$STUB_DIR/calls.log"`, ...lines, ""].join("\n"));
      chmodSync(path.join(kit, name), 0o755);
    }

    script = installScript({ panelUrl: "https://panel.example.com", runnerImage: IMAGE });
    for (const p of SYSTEM_PATHS) script = script.replaceAll(p, root + p);
    // A run must never reach the machine's own firewall, SSH or systemd.
    for (const p of SYSTEM_PATHS) expect(script.split(p).length, p).toBe(script.split(root + p).length);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Runs the script as `curl ... | sudo sh -s -- <args>` does on a machine
   * nobody watches: no terminal, under umask 077 (so a mode the script does
   * not set shows). PATH holds the stubs and the links only, less the names
   * in `without`; each run starts with all the others there again.
   */
  function run(args: string[], env: Record<string, string> = {}, { without = [] as string[] } = {}) {
    rmSync(bin, { recursive: true, force: true });
    mkdirSync(bin);
    for (const [tool, found] of linked) if (!without.includes(tool)) symlinkSync(found, path.join(bin, tool));
    for (const name of Object.keys(STUBS)) if (!without.includes(name)) symlinkSync(path.join(kit, name), path.join(bin, name));
    rmSync(path.join(dir, "calls.log"), { force: true });

    const inner = [sh, "-c", 'umask 077 && exec sh -s -- "$@"', "sh", ...args];
    const res = spawnSync(setsid || sh, setsid ? inner : inner.slice(1), {
      input: script,
      env: { PATH: bin, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    const calls = existsSync(path.join(dir, "calls.log")) ? readFileSync(path.join(dir, "calls.log"), "utf-8") : "";
    return { status: res.status, out: `${res.stdout}${res.stderr}`, calls };
  }

  /** Every file under the rewritten system paths, with its content. */
  function files(at = root): Record<string, string> {
    const found: Record<string, string> = {};
    for (const name of readdirSync(at)) {
      const full = path.join(at, name);
      if (lstatSync(full).isDirectory()) Object.assign(found, files(full));
      else found[path.relative(root, full)] = lstatSync(full).isSymbolicLink() ? "link" : readFileSync(full, "utf-8");
    }
    return found;
  }

  const SEVENTEEN = Array.from({ length: 17 }, (_, i) => String(2200 + i)).join(" ");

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
      "DOCKER-USER holds rules of your own. --firewall would replace them: move them into <root>/etc/ufw/after.rules first.",
    ],
    [
      "an owner's rule in IPv6's DOCKER-USER",
      ["--firewall"],
      { STUB_DOCKER_USER: "-N DOCKER-USER\n-A DOCKER-USER -i eth0 -j DROP" },
      ["iptables"],
      "DOCKER-USER holds rules of your own. --firewall would replace them: move them into <root>/etc/ufw/after.rules first.",
    ],
    ["no sshd", ["--firewall"], {}, ["sshd"], "No SSH server found. --firewall keeps SSH open and must know its port."],
    ["sshd -T failing", ["--firewall"], { STUB_SSHD_FAIL: "1" }, [], "sshd -T does not say SSH's port: --firewall turns nothing on."],
    ["sshd -T without a port", ["--firewall"], { STUB_SSH_PORTS: "" }, [], "sshd -T does not say SSH's port: --firewall turns nothing on."],
    ["sshd -T with no port in range", ["--firewall"], { STUB_SSH_PORTS: "0 65536 x22" }, [], "sshd -T does not say SSH's port: --firewall turns nothing on."],
    ["more than 16 SSH ports", ["--firewall"], { STUB_SSH_PORTS: SEVENTEEN }, [], "SSH listens on more than 16 ports. --firewall keeps at most 16 SSH ports open."],
  ] as [string, string[], Record<string, string>, string[], string][])(
    "refuses %s before it changes anything",
    (_what, args, env, without, text) => {
      const before = files();
      const { status, out, calls } = run(args, { ...node(), ...env }, { without });
      expect(status, out).not.toBe(0);
      expect(out).toContain(text.replace("<root>", root));
      expect(calls).not.toMatch(CHANGES);
      expect(files()).toEqual(before);
    },
  );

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
    for (const env of [
      { STUB_FW_BACKEND: "" },
      { STUB_FW_BACKEND: "null" },
      { STUB_FW_ERROR: "1" },
      { STUB_FW_BACKEND: '{"Driver":"iptables"}' },
      { STUB_DOCKER_USER: "-N DOCKER-USER" },
      { STUB_DOCKER_USER: "-N DOCKER-USER\n-A DOCKER-USER -j RETURN" },
      { STUB_DOCKER_USER: "-N DOCKER-USER\n-A DOCKER-USER -j aethera-forward\n-A DOCKER-USER -j RETURN" },
      // iptables-nft's note about legacy tables is no rule.
      { STUB_DOCKER_USER: "-N DOCKER-USER\n# Warning: iptables-legacy tables present, use iptables-legacy to see them" },
    ] as Record<string, string>[]) {
      const { status, out, calls } = run(["--firewall"], { ...node(), ...env });
      expect(status, `${JSON.stringify(env)}\n${out}`).toBe(0);
      expect(out).toContain("SSH listens on port(s) 22: they stay open.");
      expect(calls).toContain("docker info --format {{json .FirewallBackend}}\n");
      expect(calls).toContain("iptables -S DOCKER-USER\n");
      expect(calls).toContain("ip6tables -S DOCKER-USER\n");
    }
    // Without ip6tables, iptables' chain alone is looked at.
    const { status, calls } = run(["--firewall"], { ...node(), STUB_DOCKER_USER: "-N DOCKER-USER" }, { without: ["ip6tables"] });
    expect(status).toBe(0);
    expect(calls).toContain("iptables -S DOCKER-USER\n");
  });

  it("makes /run/sshd before sshd -T, as Ubuntu's socket-activated SSH needs", () => {
    const runDir = path.join(root, "run", "sshd");
    expect(existsSync(runDir)).toBe(false);
    const { status, out, calls } = run(["--firewall"], node());
    expect(status, out).toBe(0);
    expect(calls).toMatch(/^sshd -T$/m);
    expect(statSync(runDir).isDirectory()).toBe(true);
    // Under umask 077: the mode is the script's own.
    expect(statSync(runDir).mode & 0o777).toBe(0o755);
  });

  it("names every port sshd -T reports, once", () => {
    const twice = run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2222 22" });
    expect(twice.status, twice.out).toBe(0);
    expect(twice.out).toContain("SSH listens on port(s) 22 2222: they stay open.");

    // A line that is no port 1-65535 is not one; 16 ports are as many as it keeps.
    expect(run(["--firewall"], { ...node(), STUB_SSH_PORTS: "0 22 65536" }).out).toContain("SSH listens on port(s) 22: they stay open.");
    const sixteen = Array.from({ length: 16 }, (_, i) => String(2200 + i)).join(" ");
    const most = run(["--firewall"], { ...node(), STUB_SSH_PORTS: `${sixteen} 2200` });
    expect(most.status, most.out).toBe(0);
    expect(most.out).toContain(`SSH listens on port(s) ${sixteen}: they stay open.`);
  });

  it("finds sshd in /usr/sbin when it is not on PATH", () => {
    symlinkSync(path.join(kit, "sshd"), path.join(root, "usr", "sbin", "sshd"));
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
});
