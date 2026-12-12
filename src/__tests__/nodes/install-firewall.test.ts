import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { installScript } from "@/lib/nodes/install-script";
import { FIREWALL_SYNC } from "@/lib/nodes/install-firewall";
import { FIREWALL_COMMAND } from "@/lib/nodes/install-firewall-sh";

// The install script's firewall part (--firewall, --firewall-off) and the
// aethera-firewall command it writes, run by `sh` with their system paths
// rewritten under a temp folder and every tool they call on PATH as a stub or
// a link: what they check before anything changes, what they change, and in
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

/** The firewall's files, by their path on the machine. */
const FILES = {
  before: "/var/lib/aethera/firewall/before",
  state: "/var/lib/aethera/firewall/state",
  command: "/usr/local/sbin/aethera-firewall",
  sync: "/usr/local/lib/aethera/firewall-sync",
  path: "/etc/systemd/system/aethera-firewall.path",
  service: "/etc/systemd/system/aethera-firewall.service",
};

/** Logs, under the call, which of the firewall's files are there at that moment. */
const HAS = `for f in ${Object.values(FILES).join(" ")}; do if [ -f "$STUB_DIR/root$f" ]; then echo "  has $f" >> "$STUB_DIR/calls.log"; fi; done`;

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
  // Installing ufw puts its stub on PATH and, as the package does, its files
  // where they are missing; removing it takes the stub off and keeps the files.
  "apt-get": [
    'case "$*" in',
    "  *install*ufw*)",
    `    ${HAS}`,
    '    cp "$STUB_DIR/kit/ufw" "$STUB_DIR/bin/ufw"',
    '    mkdir -p "$STUB_DIR/root/etc/ufw" "$STUB_DIR/root/etc/default"',
    '    for f in after.rules after6.rules; do [ -f "$STUB_DIR/root/etc/ufw/$f" ] || printf "# ufw\'s %s\\n*filter\\nCOMMIT\\n" "$f" > "$STUB_DIR/root/etc/ufw/$f"; done',
    '    [ -f "$STUB_DIR/root/etc/default/ufw" ] || printf "IPV6=yes\\nDEFAULT_INPUT_POLICY=\\"DROP\\"\\n" > "$STUB_DIR/root/etc/default/ufw" ;;',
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
    `  daemon-reload) ${HAS} ;;`,
    "esac",
  ],
  "systemd-run": [': > "$STUB_DIR/armed"'],
  // sshd -T: a port line for each of STUB_SSH_PORTS (22 when unset), and a
  // listenaddress line, with its port as sshd -T prints it, for each line of
  // STUB_SSH_LISTEN (when unset: [::] and 0.0.0.0 on each port), among lines
  // that are no port; it fails, as Ubuntu's socket-activated SSH does, while
  // the (rewritten) privilege separation folder is missing.
  sshd: [
    '[ "${1:-}" = -T ] || exit 1',
    'if [ -n "${STUB_SSHD_FAIL:-}" ]; then echo "sshd_config line 3: Bad configuration option: Prot" >&2; exit 255; fi',
    'if [ ! -d "$STUB_DIR/root/run/sshd" ]; then echo "Missing privilege separation directory: /run/sshd" >&2; exit 255; fi',
    'echo "gatewayports no"',
    'for port in ${STUB_SSH_PORTS-22}; do echo "port $port"; done',
    'echo "addressfamily any"',
    'if [ -n "${STUB_SSH_LISTEN+x}" ]; then printf "%b\\n" "$STUB_SSH_LISTEN" | while read -r a; do [ -z "$a" ] || echo "listenaddress $a"; done',
    'else for port in ${STUB_SSH_PORTS-22}; do echo "listenaddress [::]:$port"; echo "listenaddress 0.0.0.0:$port"; done; fi',
    'echo "permitrootlogin without-password"',
  ],
  // -S DOCKER-USER prints STUB_DOCKER_USER, or fails as for no chain. Aethera's
  // jump is in DOCKER-USER as often as $STUB_DIR/iptables-jumps says.
  iptables: [
    'case "$*" in',
    '  "-S DOCKER-USER")',
    '    if [ -z "${STUB_DOCKER_USER+x}" ]; then echo "iptables: No chain/target/match by that name." >&2; exit 1; fi',
    '    printf "%b\\n" "$STUB_DOCKER_USER" ;;',
    '  "-D DOCKER-USER -j aethera-forward")',
    '    n=$(cat "$STUB_DIR/iptables-jumps" 2>/dev/null || echo 0)',
    '    if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$STUB_DIR/iptables-jumps"; else echo "iptables: Bad rule (does a matching rule exist in that chain?)." >&2; exit 1; fi ;;',
    "esac",
  ],
  // The block on stdin; it is rejected with STUB_RESTORE_EXIT.
  "iptables-restore": [
    'cat > "$STUB_DIR/iptables-restore.in"',
    'if [ "${STUB_RESTORE_EXIT:-0}" != 0 ]; then echo "iptables-restore: line 9 failed" >&2; exit "$STUB_RESTORE_EXIT"; fi',
  ],
  ip: ['if [ "$*" = "route show default" ]; then echo "default via 10.0.0.1 dev ${STUB_ROUTE_DEV:-eth0}"; fi'],
  wall: ['[ $# -gt 0 ] || cat >> "$STUB_DIR/calls.log"'],
};
STUBS.ip6tables = STUBS.iptables.map((line) => line.replaceAll("iptables", "ip6tables"));
STUBS["ip6tables-restore"] = STUBS["iptables-restore"].map((line) => line.replaceAll("iptables", "ip6tables"));

/** A change to the firewall: any of these in calls.log. */
const FIREWALL_CHANGES =
  /^(ufw (allow|delete|default|--force|reload)|apt-get (update|install|remove)|systemctl (enable|disable|start|stop|reset-failed|daemon-reload)|systemd-run|iptables -[ADFX]|ip6tables -[ADFX])/m;
/** What a refused run must not have done: any of these in calls.log is a change to the machine. */
const CHANGES =
  /^(ufw (allow|delete|default|--force|reload)|apt-get (update|install|remove)|systemctl (enable|disable|start|stop|reset-failed|daemon-reload)|systemd-run|docker (pull|run|rm|volume rm)|curl|iptables -[ADFX]|ip6tables -[ADFX])/m;

/** The panel's command to turn the firewall on, as the rollback tells it. */
const TRY_AGAIN = "curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --firewall";

const shell = process.platform === "linux" && spawnSync("sh", ["-c", "true"]).status === 0;
const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout.toString().trim();
// util-linux's script: a terminal to answer the installer's question on.
const terminal = shell && where("script") !== "";

describe.skipIf(!shell)("the install script's firewall, run", () => {
  let sh: string;
  let setsid: string;
  let pty: string;
  let linked: string[][];
  beforeAll(() => {
    sh = where("sh");
    setsid = where("setsid");
    pty = where("script");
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
  /** The runner's folder for the firewall, in the data directory. */
  const fwDir = () => path.join(dataDir(), ".aethera-firewall");
  /** A system path, as a run has it under its temp folder. */
  const sys = (at: string) => path.join(root, at);
  /** A text with the system paths rewritten as the script has them. */
  const rewrite = (text: string) => SYSTEM_PATHS.reduce((done, p) => done.replaceAll(p, root + p), text);
  const mode = (at: string) => statSync(at).mode & 0o777;
  /** The value of key in one of the firewall's key=value files. */
  const value = (file: string, key: string) => readFileSync(sys(file), "utf-8").match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];

  /**
   * What --firewall finds on a node whose runner writes its list of ports: the
   * list and, unless ufw is not installed, ufw's files.
   */
  function ready({ ufw = true, ports = true, defaults = 'IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n' } = {}) {
    if (ports) {
      mkdirSync(fwDir(), { recursive: true });
      writeFileSync(path.join(fwDir(), "ports.json"), '[{"port":25565,"proto":"tcp"}]');
    }
    if (ufw) {
      mkdirSync(sys("etc/ufw"), { recursive: true });
      mkdirSync(sys("etc/default"), { recursive: true });
      writeFileSync(sys("etc/ufw/after.rules"), "# The owner's after.rules\n*filter\nCOMMIT\n");
      writeFileSync(sys("etc/ufw/after6.rules"), "# The owner's after6.rules\n*filter\nCOMMIT\n");
      writeFileSync(sys("etc/default/ufw"), defaults);
    }
  }

  /** The ufw stub's state: whether it is active, its rules as show added prints them, its incoming policy. */
  const ufwDir = () => path.join(dir, "ufw-stub");
  function ufwStub({ active = false, rules = "" }) {
    mkdirSync(ufwDir(), { recursive: true });
    if (active) writeFileSync(path.join(ufwDir(), "active"), "");
    writeFileSync(path.join(ufwDir(), "rules"), rules);
  }
  function ufwState() {
    const at = (name: string) => path.join(ufwDir(), name);
    return {
      active: existsSync(at("active")),
      rules: existsSync(at("rules")) ? readFileSync(at("rules"), "utf-8") : "",
      incoming: existsSync(at("default")) ? readFileSync(at("default"), "utf-8").trim() : null,
    };
  }

  /** The index of the first line of calls that starts with call, which must be there. */
  function index(calls: string, call: string) {
    const found = calls.split("\n").findIndex((line) => line.startsWith(call));
    expect(found, call).toBeGreaterThanOrEqual(0);
    return found;
  }
  /** Each call is there, and after the one before it. */
  function inOrder(calls: string, order: string[]) {
    const found = order.map((call) => index(calls, call));
    expect(found).toEqual([...found].sort((a, b) => a - b));
  }
  /** The "has" lines right under the first line that starts with call. */
  function had(calls: string, call: string) {
    const lines = calls.split("\n");
    const has: string[] = [];
    for (let i = index(calls, call) + 1; i < lines.length && lines[i].startsWith("  has "); i++) has.push(lines[i].slice(6));
    return has;
  }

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

    script = rewrite(installScript({ panelUrl: "https://panel.example.com", runnerImage: IMAGE }));
    // A run must never reach the machine's own firewall, SSH or systemd.
    for (const p of SYSTEM_PATHS) expect(script.split(p).length, p).toBe(script.split(root + p).length);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** PATH for a run: the stubs and the links, less the names in `without`; calls.log starts empty. */
  function fresh(without: string[]) {
    rmSync(bin, { recursive: true, force: true });
    mkdirSync(bin);
    for (const [tool, found] of linked) if (!without.includes(tool)) symlinkSync(found, path.join(bin, tool));
    for (const name of Object.keys(STUBS)) if (!without.includes(name)) symlinkSync(path.join(kit, name), path.join(bin, name));
    rmSync(path.join(dir, "calls.log"), { force: true });
  }
  const callsLog = () => (existsSync(path.join(dir, "calls.log")) ? readFileSync(path.join(dir, "calls.log"), "utf-8") : "");

  /**
   * Runs the script as `curl ... | sudo sh -s -- <args>` does on a machine
   * nobody watches: no terminal, under umask 077 (so a mode the script does
   * not set shows). PATH holds the stubs and the links only, less the names
   * in `without`; each run starts with all the others there again. With
   * `command`, it runs the aethera-firewall command the script wrote instead,
   * as root runs it.
   */
  function run(args: string[], env: Record<string, string> = {}, { without = [] as string[], umask = "077", command = false } = {}) {
    fresh(without);
    const inner = command
      ? [sh, "-c", `umask ${umask} && exec "$0" "$@"`, sys(FILES.command), ...args]
      : [sh, "-c", `umask ${umask} && exec sh -s -- "$@"`, "sh", ...args];
    const res = spawnSync(setsid || sh, setsid ? inner : inner.slice(1), {
      input: command ? "" : script,
      env: { PATH: bin, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}`, stdout: `${res.stdout}`, calls: callsLog() };
  }
  const firewallCommand = (args: string[], env: Record<string, string> = {}) => run(args, env, { command: true });

  /** Runs the script on a terminal, as an owner does who answers its question with `answer`. */
  function onTerminal(args: string[], env: Record<string, string>, answer: string) {
    fresh([]);
    writeFileSync(path.join(dir, "install.sh"), script);
    const res = spawnSync(pty, ["-qec", `sh ${path.join(dir, "install.sh")} ${args.join(" ")}`, "/dev/null"], {
      input: answer,
      env: { PATH: bin, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}`, calls: callsLog() };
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
    ready();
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
    ready();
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
    // to ListenAddress 0.0.0.0:2222, which listens on 2222 alone.
    const { status, out, calls } = run(["--firewall"], {
      ...node(),
      STUB_SSH_PORTS: "22",
      STUB_SSH_LISTEN: "0.0.0.0:2222\n[::1]:2200 rdomain blue\n[::]:22\n[fe80::1%eth0]:0\n10.0.0.5:65536",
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

  it("waits 30 s for ports.json, then refuses with the update text and changes nothing", () => {
    ready({ ports: false });
    const before = files();
    const alone = run(["--firewall"], node());
    expect(alone.status).not.toBe(0);
    expect(alone.out).toContain(`[aethera] ${WAITED}\n`);
    expect(alone.calls.match(/^sleep .*$/gm)).toEqual(Array(30).fill("sleep 1"));
    expect(alone.calls).not.toMatch(CHANGES);
    expect(alone.calls).not.toMatch(/^ufw /m);
    expect(files()).toEqual(before);

    // In one command with --token, the runner was installed first: it runs,
    // and nothing of the firewall is on.
    const install = run([...good(), "--firewall"]);
    expect(install.status).not.toBe(0);
    expect(install.out).toContain("The runner runs. The panel shows this node as online");
    expect(install.out).toContain(`[aethera] The runner runs, but the firewall was not turned on: ${WAITED}\n`);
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
      "systemctl enable --now aethera-firewall.path",
      "ufw show added",
      "ufw allow 22/tcp comment aethera-ssh",
      "iptables-restore --test --noflush",
      "ip6tables-restore --test --noflush",
      "systemctl stop aethera-firewall-rollback.timer",
      `systemd-run --on-active=120 --unit=aethera-firewall-rollback ${sys(FILES.command)} off --rollback`,
      "ufw default deny incoming",
      "ufw --force enable",
    ]);
    // Nothing of its own was there when ufw was installed; everything when the units were loaded.
    expect(had(calls, "apt-get install")).toEqual([]);
    expect(had(calls, "systemctl daemon-reload")).toEqual(Object.values(FILES));
    expect(calls.split("\n").filter((line) => FIREWALL_CHANGES.test(line)).at(-1)).toBe("ufw --force enable");

    expect(readFileSync(sys(FILES.before), "utf-8")).toBe("ufw_active=no\ndefault_incoming=deny\nufw_installed=yes\n");
    const state = readFileSync(sys(FILES.state), "utf-8");
    expect(state).toMatch(
      new RegExp(`^data_dir=${dataDir()}\npanel_url=https://panel\\.example\\.com\nssh_ports=22\nssh_rules_added=22\nenabled_at=[0-9]+\n$`),
    );
    expect(Number(value(FILES.state, "enabled_at"))).toBeLessThanOrEqual(Number(readFileSync("/proc/uptime", "utf-8").split(".")[0]));
    expect(ufwState()).toEqual({ active: true, rules: "ufw allow 22/tcp comment 'aethera-ssh'\n", incoming: "deny" });
    expect(existsSync(path.join(dir, "armed"))).toBe(true);
    // The sync ran: the block is in both after-files.
    expect(readFileSync(sys("/etc/ufw/after.rules"), "utf-8")).toContain("# BEGIN aethera\n");
    expect(readFileSync(sys("/etc/ufw/after6.rules"), "utf-8")).toContain("# BEGIN aethera\n");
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
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");
    const serviceUnit = [
      "[Unit]",
      "Description=Aethera firewall: apply the ports of Aethera's servers",
      "After=ufw.service",
      "",
      "[Service]",
      "Type=oneshot",
      `ExecStart=${sys(FILES.sync)} --data ${dataDir()}`,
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
      expect(readFileSync(sys(FILES.sync), "utf-8")).toBe(rewrite(FIREWALL_SYNC));
      expect(readFileSync(sys(FILES.command), "utf-8")).toBe(rewrite(FIREWALL_COMMAND));
      expect([FILES.sync, FILES.command, FILES.path, FILES.service, FILES.before, FILES.state].map((at) => mode(sys(at))), umask).toEqual([
        0o755, 0o755, 0o644, 0o644, 0o600, 0o600,
      ]);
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

  it("keeps an active ufw's rules, says that incoming is now denied, and reloads instead of enabling", () => {
    ready({ defaults: 'IPV6=yes\nDEFAULT_INPUT_POLICY="ACCEPT"\n' });
    const owners = "ufw allow 80/tcp\nufw allow 8080 comment 'web'\n";
    ufwStub({ active: true, rules: owners });
    const { status, out, calls } = run(["--firewall"], node());
    expect(status, out).toBe(0);
    expect(out).toContain("[aethera] ufw was on already: its rules stay. Incoming connections are now denied unless a rule allows them.\n");
    expect(readFileSync(sys(FILES.before), "utf-8")).toBe("ufw_active=yes\ndefault_incoming=allow\nufw_installed=no\n");
    inOrder(calls, ["ufw allow 22/tcp", "systemd-run", "ufw default deny incoming"]);
    // Its own reload comes after the rollback is armed and incoming is denied.
    expect(calls.lastIndexOf("\nufw reload\n")).toBeGreaterThan(calls.indexOf("\nufw default deny incoming\n"));
    expect(calls).not.toMatch(/^ufw --force/m);
    expect(calls).not.toMatch(/^ufw delete/m);
    expect(calls).not.toMatch(/^apt-get /m);
    expect(ufwState()).toEqual({ active: true, rules: `${owners}ufw allow 22/tcp comment 'aethera-ssh'\n`, incoming: "deny" });
  });

  it("adds no SSH rule where the owner has the same one, and notes only its own", () => {
    ready();
    // The owner's for 22 and 2201; Aethera's for 2200, from a run before;
    // none for 2222/tcp (one for 2222 of both protocols is another rule).
    const rules = "ufw allow 22/tcp\nufw limit 2201/tcp\nufw allow 2200/tcp comment 'aethera-ssh'\nufw allow 2222\n";
    ufwStub({ rules });
    const { status, out, calls } = run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2200 2201 2222" });
    expect(status, out).toBe(0);
    expect(calls.match(/^ufw allow .*$/gm)).toEqual(["ufw allow 2222/tcp comment aethera-ssh"]);
    expect(value(FILES.state, "ssh_rules_added")).toBe("2200 2222");
    expect(ufwState().rules).toBe(`${rules}ufw allow 2222/tcp comment 'aethera-ssh'\n`);
  });

  it("keeps the first snapshot when run again, and arms the rollback again", () => {
    ready();
    expect(run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2222" }).status).toBe(0);
    const snapshot = readFileSync(sys(FILES.before), "utf-8");
    expect(snapshot).toBe("ufw_active=no\ndefault_incoming=deny\nufw_installed=no\n");
    rmSync(path.join(dir, "armed"));

    // ufw is on now, by the first run: the snapshot still says it was off.
    // SSH left 2222 since; its rule for 2222 stays noted, for off.
    const again = run(["--firewall"], node());
    expect(again.status, again.out).toBe(0);
    expect(readFileSync(sys(FILES.before), "utf-8")).toBe(snapshot);
    expect(again.out).not.toContain("ufw was on already");
    inOrder(again.calls, ["systemctl stop aethera-firewall-rollback.timer", "systemd-run --on-active=120 --unit=aethera-firewall-rollback"]);
    expect(existsSync(path.join(dir, "armed"))).toBe(true);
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

  // ── Turning it off ────────────────────────────────────────────────────────

  it("turns off what it turned on, in order", () => {
    ready({ ufw: false });
    writeFileSync(path.join(dir, "iptables-jumps"), "2");
    writeFileSync(path.join(dir, "ip6tables-jumps"), "1");
    expect(run(["--firewall"], node(), { without: ["ufw"] }).status).toBe(0);
    const installed = { after: readFileSync(sys("/etc/ufw/after.rules"), "utf-8"), defaults: readFileSync(sys("/etc/default/ufw"), "utf-8") };

    const { status, out, calls } = firewallCommand(["off"]);
    expect(status, out).toBe(0);
    expect(out).toBe("Aethera's firewall is off. The machine's firewall is as it was before.\n");
    inOrder(calls, [
      "systemctl stop aethera-firewall-rollback.timer",
      "systemctl disable --now aethera-firewall.path",
      "systemctl daemon-reload",
      "ufw delete allow 22/tcp",
      "ufw default deny incoming",
      "ufw --force disable",
      "iptables -D DOCKER-USER -j aethera-forward",
      "iptables -F aethera-forward",
      "iptables -X aethera-forward",
      "ip6tables -D DOCKER-USER -j aethera-forward",
      "ip6tables -F aethera-forward",
      "ip6tables -X aethera-forward",
      "apt-get remove -y -qq ufw",
    ]);
    // The jump is deleted until there is none left.
    expect(calls.match(/^iptables -D .*$/gm)).toHaveLength(3);
    expect(calls.match(/^ip6tables -D .*$/gm)).toHaveLength(2);
    // The units were gone when systemd loaded the rest again.
    expect(had(calls, "systemctl daemon-reload")).toEqual([FILES.before, FILES.state, FILES.command, FILES.sync]);
    expect(calls).not.toMatch(/^ufw reload/m);

    for (const at of Object.values(FILES)) expect(existsSync(sys(at)), at).toBe(false);
    expect(existsSync(sys("/var/lib/aethera/firewall"))).toBe(false);
    expect(existsSync(path.join(bin, "ufw"))).toBe(false);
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
    for (const at of [FILES.state, FILES.path, FILES.service]) rmSync(sys(at));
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
    mkdirSync(path.join(dir, "srv", "x"));
    const crooked = `${dir}/srv/x/../run`;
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
