import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { FIREWALL_SYNC } from "@/lib/nodes/firewall-sync";
import { firewallList, firewallPorts, portsFileText, type FirewallContainer } from "@/host/firewall/ports";
import {
  FIREWALL_DIR,
  FIREWALL_ERROR_MAX,
  FIREWALL_FILE_MAX_BYTES,
  FIREWALL_PORTS_MAX,
  FIREWALL_SSH_PORTS_MAX,
  PORTS_FILE,
  STATUS_FILE,
} from "@/host/rules/firewall";

// The firewall's sync (firewall-sync), run by python3 with its system paths
// rewritten to a temp folder, and ufw, iptables-restore and ip6tables-restore
// stood in for. The real ufw runs in the firewall's Docker test on the node
// harness.

const BLOCK = [
  "# BEGIN aethera",
  "# Aethera's firewall (aethera-firewall-sync): replaced whenever the servers' ports change.",
  "*filter",
  ":aethera-forward - [0:0]",
  "-A aethera-forward -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN",
  "-A aethera-forward -i docker0 -j RETURN",
  "-A aethera-forward -i br-+ -j RETURN",
  "-A aethera-forward -i lo -j RETURN",
  // Only what Docker DNATed: a published port, never a container reached straight on its own address.
  "-A aethera-forward -p tcp -m conntrack --ctstate NEW --ctorigdstport 25565 --ctdir ORIGINAL -m conntrack --ctstate DNAT -j RETURN",
  "-A aethera-forward -p udp -m conntrack --ctstate NEW --ctorigdstport 19132 --ctdir ORIGINAL -m conntrack --ctstate DNAT -j RETURN",
  "-A aethera-forward -o docker0 -m conntrack --ctstate NEW -j DROP",
  "-A aethera-forward -o br-+ -m conntrack --ctstate NEW -j DROP",
  "COMMIT",
  "# END aethera",
  "",
].join("\n");
/** The block for an empty list: no RETURN line for a port. */
const EMPTY_BLOCK = BLOCK.replace(/^-A aethera-forward -p .*\n/gm, "");
/** The one line of the block in a chain of ufw's: ufw loads it, a live load never. */
const JUMP6 = "-A ufw6-after-input -j aethera-input6";
/**
 * A block as after6.rules has it: a chain of its own too, aethera-input6,
 * which lets in each of accepts (where Docker's userland proxy serves a
 * published port over IPv6: INPUT, not FORWARD), and which ufw's
 * ufw6-after-input jumps to, the block's last rule.
 */
const block6 = (block: string, accepts: string[]) =>
  block
    .replace(":aethera-forward - [0:0]\n", ":aethera-forward - [0:0]\n:aethera-input6 - [0:0]\n")
    .replace("COMMIT\n", [...accepts, JUMP6, "COMMIT", ""].join("\n"));
const BLOCK6 = block6(BLOCK, ["-A aethera-input6 -p tcp --dport 25565 -j ACCEPT", "-A aethera-input6 -p udp --dport 19132 -j ACCEPT"]);
/** BLOCK's ports, none let in over IPv6: none runs, or Docker's userland proxy is not known to be on. */
const SHUT_BLOCK6 = block6(BLOCK, []);
const EMPTY_BLOCK6 = block6(EMPTY_BLOCK, []);
/** A block as a live load takes it: Aethera's chains alone, without the jump in ufw's chain. */
const live = (block: string) => block.replace(`${JUMP6}\n`, "");
/** BLOCK6 as ip6tables-restore --test gets it: ufw's chain, missing while ufw is inactive, declared for the test alone. */
const TESTED6 = BLOCK6.replace(":aethera-forward - [0:0]\n", ":aethera-forward - [0:0]\n:ufw6-after-input - [0:0]\n");

/** ports.json as the runner writes it: the list, and its ports whose container runs (all of them, unless given). */
const fileOf = (ports: string, running = ports) => `{"ports":${ports},"running":${running}}`;
const GOOD_LIST = '[{"port":25565,"proto":"tcp"},{"port":19132,"proto":"udp"}]';
const GOOD = fileOf(GOOD_LIST);
const GOOD_PORTS = [
  { port: 25565, proto: "tcp" },
  { port: 19132, proto: "udp" },
];
/** A good list that is not the one applied: what a followed link would bring in. */
const OTHER = fileOf('[{"port":8080,"proto":"tcp"}]');
const APPLIED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/** Why Docker's published ports pass by the block, as the status begins it. */
const NOT_FILTERED = "Docker's published ports are not filtered: ";
const NOT_FIRST = (tool: string) => `${tool}: DOCKER-USER does not begin with the jump to aethera-forward`;

/** ufw's own after.rules, shortened. */
const SAMPLE = `#
# rules.input-after
#
# Rules that should be run after the ufw command line added rules. Custom
# rules should be added to one of these chains:
#   ufw-after-input
#   ufw-after-output
#   ufw-after-forward
#

# Don't delete these required lines, otherwise there will be errors
*filter
:ufw-after-input - [0:0]
:ufw-after-output - [0:0]
:ufw-after-forward - [0:0]
# End required lines

# don't log noisy services by default
-A ufw-after-input -p udp --dport 137 -j ufw-skip-to-policy-input
-A ufw-after-input -p tcp --dport 139 -j ufw-skip-to-policy-input

# don't delete the 'COMMIT' line or these rules won't be processed
COMMIT
`;
const SAMPLE6 = SAMPLE.replaceAll("ufw-after", "ufw6-after").replaceAll("ufw-skip", "ufw6-skip");

describe("the sync's text", () => {
  it("is python3 in isolated mode, with no ${ and no backtick", () => {
    expect(FIREWALL_SYNC.startsWith("#!/usr/bin/python3 -I\n")).toBe(true);
    expect(FIREWALL_SYNC).not.toContain("${");
    expect(FIREWALL_SYNC).not.toContain("`");
  });

  it("takes the firewall's names and limits from the rules the runner shares", () => {
    expect([FIREWALL_DIR, PORTS_FILE, STATUS_FILE]).toEqual([".aethera-firewall", "ports.json", "status.json"]);
    expect([FIREWALL_PORTS_MAX, FIREWALL_FILE_MAX_BYTES, FIREWALL_SSH_PORTS_MAX, FIREWALL_ERROR_MAX]).toEqual([
      512, 65536, 16, 1024,
    ]);
    for (const line of [
      `FIREWALL_DIR = "${FIREWALL_DIR}"`,
      `PORTS_FILE = "${PORTS_FILE}"`,
      `STATUS_FILE = "${STATUS_FILE}"`,
      `PORTS_MAX = ${FIREWALL_PORTS_MAX}`,
      `FILE_MAX_BYTES = ${FIREWALL_FILE_MAX_BYTES}`,
      `SSH_PORTS_MAX = ${FIREWALL_SSH_PORTS_MAX}`,
      `ERROR_MAX = ${FIREWALL_ERROR_MAX}`,
    ]) {
      expect(FIREWALL_SYNC).toContain(`\n${line}\n`);
    }
  });
});

const python = process.platform === "linux" && spawnSync("python3", ["--version"]).status === 0;

describe.skipIf(!python)("the firewall's sync, run", () => {
  let dir: string;
  let bin: string;
  let ufwDir: string;
  let defaults: string;
  let kernelIpv6: string;
  let stateDir: string;
  let data: string;
  let fwDir: string;
  let script: string;
  let procDir: string;
  let daemonJson: string;

  const after = () => path.join(ufwDir, "after.rules");
  const after6 = () => path.join(ufwDir, "after6.rules");
  const rules = () => readFileSync(after(), "utf-8");
  const rules6 = () => readFileSync(after6(), "utf-8");
  const portsPath = () => path.join(fwDir, PORTS_FILE);
  const statusPath = () => path.join(fwDir, STATUS_FILE);
  const status = () => JSON.parse(readFileSync(statusPath(), "utf-8"));
  const stubFile = (name: string) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf-8") : "");
  const writePorts = (text: string) => writeFileSync(portsPath(), text);
  const setState = (text: string) => writeFileSync(path.join(stateDir, "state"), text);
  const forget = () => {
    for (const name of ["ufw.log", "restore.log", "iptables.log", "reload-1.rules", "reload-2.rules", "iptables-restore.live", "ip6tables-restore.live"]) {
      rmSync(path.join(dir, name), { force: true });
    }
  };
  /** The stub's DOCKER-USER (-A lines) of iptables or ip6tables; null without the chain. */
  const dockerUser = (tool: string) => (existsSync(path.join(dir, `${tool}.user`)) ? readFileSync(path.join(dir, `${tool}.user`), "utf-8") : null);
  const JUMP = "-A DOCKER-USER -j aethera-forward\n";
  /** A process in the stand-in for the kernel's process files: its name (comm) and its arguments (cmdline). */
  const proc = (pid: number | string, comm: string, args: string[]) => {
    mkdirSync(path.join(procDir, String(pid)), { recursive: true });
    writeFileSync(path.join(procDir, String(pid), "comm"), `${comm}\n`);
    writeFileSync(path.join(procDir, String(pid), "cmdline"), args.map((arg) => `${arg}\0`).join(""));
  };
  /** dockerd as systemd's docker.service starts it. */
  const DOCKERD = ["/usr/bin/dockerd", "-H", "fd://", "--containerd=/run/containerd/containerd.sock"];

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "aethera-fw-sync-"));
    bin = path.join(dir, "bin");
    ufwDir = path.join(dir, "ufw");
    defaults = path.join(dir, "default-ufw");
    // The kernel's IPv6, as ufw asks for it.
    kernelIpv6 = path.join(dir, "proc-sys-net-ipv6");
    mkdirSync(kernelIpv6);
    stateDir = path.join(dir, "state");
    data = path.join(dir, "data");
    fwDir = path.join(data, FIREWALL_DIR);
    for (const d of [bin, ufwDir, stateDir, fwDir]) mkdirSync(d, { recursive: true });
    writeFileSync(after(), SAMPLE);
    writeFileSync(after6(), SAMPLE6);
    writeFileSync(defaults, '# ufw\nIPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n');
    setState(`data_dir=${data}\nssh_ports=22 2222\n`);
    writePorts(GOOD);
    writeFileSync(path.join(dir, "ufw-status"), "active");
    // The kernel's process files: dockerd runs, with its userland proxy on
    // (Docker's default), and there is no daemon.json.
    procDir = path.join(dir, "proc");
    daemonJson = path.join(dir, "docker-daemon.json");
    proc(1, "systemd", ["/sbin/init"]);
    proc(812, "dockerd", DOCKERD);
    proc(813, "containerd", ["/usr/bin/containerd"]);
    mkdirSync(path.join(procDir, "sys", "net"), { recursive: true });

    const stub = (name: string, lines: string[]) => {
      writeFileSync(path.join(bin, name), ["#!/bin/sh", ...lines, ""].join("\n"));
      chmodSync(path.join(bin, name), 0o755);
    };
    // status reads active or inactive from a file, and answers in German, as
    // on a German Ubuntu, unless asked with LC_ALL=C and LANGUAGE unset or C
    // (python's gettext, which ufw's frontend asks, takes LANGUAGE first);
    // reload is logged, with the after.rules it saw, and fails while
    // STUB_RELOAD_FAILS counts down above 0. A reload or an enable loads the
    // after-files: the block's chains are there after it, and ufw6-after-input
    // jumps to aethera-input6 only where after6.rules says so. With
    // STUB_RELOAD_DISABLES a reload leaves ufw off, as one cut short leaves
    // ENABLED=no, and exits 0; --force enable fails with STUB_ENABLE_FAILS.
    stub("ufw", [
      'echo "$*" >> "$STUB_DIR/ufw.log"',
      "load() {",
      '  if grep -q "^:aethera-forward " "$STUB_UFW_DIR/after.rules"; then : > "$STUB_DIR/iptables.chain"; fi',
      `  if grep -qx -e "${JUMP6}" "$STUB_UFW_DIR/after6.rules" 2>/dev/null; then : > "$STUB_DIR/ip6tables.chain"; : > "$STUB_DIR/ip6tables.input6"; : > "$STUB_DIR/ip6tables.jump6"`,
      '  else rm -f "$STUB_DIR/ip6tables.jump6"; fi',
      "}",
      "german=1",
      'if [ "${LC_ALL:-}" = C ]; then case "${LANGUAGE:-}" in "" | C) german= ;; esac; fi',
      'case "$1" in',
      "  status)",
      '    if [ -z "$german" ]; then echo "Status: $(cat "$STUB_DIR/ufw-status")"',
      '    elif [ "$(cat "$STUB_DIR/ufw-status")" = active ]; then echo "Status: aktiv"; else echo "Status: inaktiv"; fi ;;',
      "  reload)",
      '    n=$(grep -c "^reload$" "$STUB_DIR/ufw.log")',
      '    cp "$STUB_UFW_DIR/after.rules" "$STUB_DIR/reload-$n.rules"',
      '    left=$(cat "$STUB_DIR/reload-fails" 2>/dev/null || echo "${STUB_RELOAD_FAILS:-0}")',
      '    if [ "$left" -gt 0 ]; then',
      '      echo $((left - 1)) > "$STUB_DIR/reload-fails"',
      '      echo "ERROR: problem running ufw-init" >&2',
      "      exit 1",
      "    fi",
      '    if [ -n "${STUB_RELOAD_DISABLES:-}" ]; then echo inactive > "$STUB_DIR/ufw-status"; echo "Firewall reloaded"; exit 0; fi',
      "    load",
      '    echo "Firewall reloaded" ;;',
      "  --force)",
      '    if [ -n "${STUB_ENABLE_FAILS:-}" ]; then echo "ERROR: problem running ufw-init" >&2; exit 1; fi',
      '    echo active > "$STUB_DIR/ufw-status"; load; echo "Firewall is active and enabled on system startup" ;;',
      "esac",
    ]);
    // Each records its arguments and stdin, and exits with STUB_RESTORE_EXIT.
    // iptables-restore also writes STUB_LIST as the list, as the runner does
    // (a temp file renamed over it), its first STUB_LIST_WRITES times.
    for (const name of ["iptables-restore", "ip6tables-restore"]) {
      stub(name, [
        'echo "$(basename "$0") $*" >> "$STUB_DIR/restore.log"',
        ...(name === "iptables-restore"
          ? [
              'if [ "$(cat "$STUB_DIR/list-writes" 2>/dev/null || echo 0)" -lt "${STUB_LIST_WRITES:-0}" ]; then',
              '  echo $(($(cat "$STUB_DIR/list-writes" 2>/dev/null || echo 0) + 1)) > "$STUB_DIR/list-writes"',
              '  printf "%s" "$STUB_LIST" > "$STUB_PORTS.new" && mv -f "$STUB_PORTS.new" "$STUB_PORTS"',
              "fi",
            ]
          : []),
        // A live load (--noflush alone) keeps its text in <name>.live, and fails with STUB_<tool>_LIVE_EXIT;
        // with STUB_KILL_SYNC the sync is killed as it starts, before the load commits.
        'if [ "$*" = --noflush ]; then',
        '  if [ -n "${STUB_KILL_SYNC:-}" ]; then kill -9 "$PPID"; exit 1; fi',
        '  cat > "$STUB_DIR/$(basename "$0").live"',
        `  e=\${STUB_${name.replace("-restore", "")}_LIVE_EXIT:-0}`,
        '  if [ "$e" != 0 ]; then echo "$(basename "$0"): line 3 failed" >&2; fi',
        '  exit "$e"',
        "fi",
        'cat > "$STUB_DIR/$(basename "$0").in"',
        'if [ "${STUB_RESTORE_EXIT:-0}" != 0 ]; then printf "%s\\n" "${STUB_RESTORE_ERR:-$(basename "$0"): line 12 failed}" >&2; fi',
        'exit "${STUB_RESTORE_EXIT:-0}"',
      ]);
    }

    // iptables and ip6tables, their chains in files: <tool>.chain is there with
    // the block's chain, which ufw loaded; <tool>.user holds DOCKER-USER's rules
    // and is there with the chain; <tool>.forward holds FORWARD's rules;
    // <tool>.docker is there with Docker's own chain, DOCKER. In ip6tables,
    // .ufw6 is there while ufw runs with IPv6 (its ufw6-after-input), .input6
    // with aethera-input6, and .jump6 with ufw6-after-input's jump to it.
    for (const name of ["iptables", "ip6tables"]) {
      stub(name, [
        't=$(basename "$0"); s="$STUB_DIR/$t"',
        'echo "$t $*" >> "$STUB_DIR/iptables.log"',
        // STUB_PROBE_FAIL ("<tool> <args>") fails with STUB_PROBE_EXIT; STUB_PROBE_SLOW never ends in time.
        'if [ "$t $*" = "${STUB_PROBE_FAIL:-}" ]; then echo "$t: Resource temporarily unavailable" >&2; exit "${STUB_PROBE_EXIT:-4}"; fi',
        'if [ "$t $*" = "${STUB_PROBE_SLOW:-}" ]; then exec sleep 10; fi',
        'none() { echo "$t: No chain/target/match by that name." >&2; exit 1; }',
        'case "$*" in',
        '  "-S aethera-forward") [ -f "$s.chain" ] || none; echo "-N aethera-forward" ;;',
        '  "-S ufw6-after-input") [ -f "$s.ufw6" ] || none; echo "-N ufw6-after-input" ;;',
        '  "-S aethera-input6") [ -f "$s.input6" ] || none; echo "-N aethera-input6" ;;',
        '  "-C ufw6-after-input -j aethera-input6") [ -f "$s.jump6" ] || { echo "$t: Bad rule (does a matching rule exist in that chain?)." >&2; exit 1; } ;;',
        '  "-S DOCKER") [ -f "$s.docker" ] || none; echo "-N DOCKER" ;;',
        '  "-S DOCKER-USER") [ -f "$s.user" ] || none; echo "-N DOCKER-USER"; cat "$s.user" ;;',
        '  "-S FORWARD") echo "-P FORWARD DROP"; cat "$s.forward" 2>/dev/null ;;',
        '  "-N DOCKER-USER") if [ -f "$s.user" ]; then echo "$t: Chain already exists." >&2; exit 1; fi; : > "$s.user" ;;',
        '  "-C DOCKER-USER -j aethera-forward") [ -f "$s.user" ] || none; grep -qx -e "-A DOCKER-USER -j aethera-forward" "$s.user" || { echo "$t: Bad rule (does a matching rule exist in that chain?)." >&2; exit 1; } ;;',
        '  "-I DOCKER-USER 1 -j aethera-forward")',
        '    [ -f "$s.chain" ] && [ -f "$s.user" ] && [ -z "${STUB_JUMP_FAIL:-}" ] || { echo "$t: Couldn\'t load target aethera-forward" >&2; exit 2; }',
        '    { echo "-A DOCKER-USER -j aethera-forward"; cat "$s.user"; } > "$s.user.new" && mv "$s.user.new" "$s.user" ;;',
        '  *) echo "$t: not stood in for: $*" >&2; exit 9 ;;',
        "esac",
      ]);
      writeFileSync(path.join(dir, `${name}.chain`), "");
      writeFileSync(path.join(dir, `${name}.user`), "");
      writeFileSync(path.join(dir, `${name}.forward`), "-A FORWARD -j DOCKER-USER\n-A FORWARD -j DOCKER-FORWARD\n");
      writeFileSync(path.join(dir, `${name}.docker`), "");
    }
    // ufw runs with IPv6; the block it loaded, if any, has no aethera-input6 yet.
    writeFileSync(path.join(dir, "ip6tables.ufw6"), "");

    const text = FIREWALL_SYNC.replaceAll("/etc/default/ufw", defaults)
      .replaceAll("/proc/sys/net/ipv6", kernelIpv6)
      .replaceAll('PROC_DIR = "/proc"', `PROC_DIR = "${procDir}"`)
      .replaceAll("/etc/docker/daemon.json", daemonJson)
      .replaceAll("/etc/ufw", ufwDir)
      .replaceAll("/var/lib/aethera/firewall", stateDir);
    expect(text).toContain(`PROC_DIR = "${procDir}"`);
    expect(text).not.toMatch(/"\/proc"/);
    // A run must never reach the machine's own firewall.
    expect(text).not.toMatch(/\/etc\/|\/var\/lib\//);
    script = path.join(dir, "firewall-sync");
    writeFileSync(script, text);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Under umask 077, so that a mode the script does not set shows. */
  function sync(args: string[] = [], env: Record<string, string> = {}) {
    const result = spawnSync("sh", ["-c", 'umask 077 && exec python3 -I "$@"', "sh", script, "--data", data, ...args], {
      env: { PATH: `${bin}:${process.env.PATH}`, STUB_DIR: dir, STUB_UFW_DIR: ufwDir, ...env } as unknown as NodeJS.ProcessEnv,
      encoding: "utf-8",
      timeout: 20_000,
    });
    return { code: result.status, out: result.stdout, err: result.stderr };
  }

  /** sync(), started now; it ends when the promise does. */
  function started(args: string[] = []) {
    const child = spawn("sh", ["-c", 'umask 077 && exec python3 -I "$@"', "sh", script, "--data", data, ...args], {
      env: { PATH: `${bin}:${process.env.PATH}`, STUB_DIR: dir, STUB_UFW_DIR: ufwDir } as unknown as NodeJS.ProcessEnv,
      stdio: "ignore",
    });
    return new Promise<number | null>((resolve) => child.on("close", resolve));
  }

  /**
   * The sync's lock (sync.lock in the state folder), held as another run
   * holds it: until release(), which first notes "released" in ufw.log.
   */
  async function holdLock() {
    const held = path.join(dir, "held");
    const holder = spawn("flock", [path.join(stateDir, "sync.lock"), "sh", "-c", ': > "$0"; read go; echo released >> "$1"', held, path.join(dir, "ufw.log")], {
      stdio: ["pipe", "ignore", "inherit"],
    });
    const closed = new Promise<number | null>((resolve) => holder.on("close", resolve));
    for (let tries = 0; !existsSync(held); tries++) {
      if (tries > 400) throw new Error("flock did not take the lock");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return {
      release: () => {
        holder.stdin?.end("go\n");
        return closed;
      },
    };
  }

  it("writes the blocks above at the end of after.rules and after6.rules, and keeps ufw's own lines", () => {
    // A file that does not end in a newline gets one before the block.
    writeFileSync(after6(), SAMPLE6.trimEnd());

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(rules6()).toBe(`${SAMPLE6.trimEnd()}\n${BLOCK6}`);
    // It never names DOCKER-USER: declared in a restore with -n, as ufw loads
    // its after-files, that chain would be emptied, the owner's rules with it.
    // Nor does it declare ufw's ufw6-after-input, which after6.rules declares
    // before it: that would empty ufw's own rules there.
    for (const block of [BLOCK, BLOCK6]) expect(block).not.toContain("DOCKER-USER");
    expect(BLOCK6).not.toContain(":ufw6-after-input");
    expect(stubFile("restore.log")).toBe("iptables-restore --test --noflush\nip6tables-restore --test --noflush\n");
    expect(stubFile("iptables-restore.in")).toBe(BLOCK);
    expect(stubFile("ip6tables-restore.in")).toBe(TESTED6);
  });

  it("in after6.rules alone, lets each port of the list in through aethera-input6 while its container runs, tcp and udp in the list's order; ufw6-after-input jumps to it", () => {
    writePorts(fileOf('[{"port":19132,"proto":"udp"},{"port":8080,"proto":"tcp"},{"port":25565,"proto":"tcp"},{"port":7777,"proto":"udp"}]'));

    expect(sync()).toMatchObject({ code: 0, err: "" });

    // As the list is applied: tcp first, then by number.
    const input = [
      "-A aethera-input6 -p tcp --dport 8080 -j ACCEPT",
      "-A aethera-input6 -p tcp --dport 25565 -j ACCEPT",
      "-A aethera-input6 -p udp --dport 7777 -j ACCEPT",
      "-A aethera-input6 -p udp --dport 19132 -j ACCEPT",
    ];
    expect(status().ports).toEqual([
      { port: 8080, proto: "tcp" },
      { port: 25565, proto: "tcp" },
      { port: 7777, proto: "udp" },
      { port: 19132, proto: "udp" },
    ]);
    const block6 = rules6().slice(SAMPLE6.length).split("\n");
    expect(block6.filter((line) => line.startsWith("-A aethera-input6"))).toEqual(input);
    // In the block's own *filter section, after the aethera-forward lines; then ufw's chain jumps to them, before COMMIT.
    const at = block6.indexOf(input[0]);
    expect(block6.slice(at - 1, at + input.length + 3)).toEqual([
      "-A aethera-forward -o br-+ -m conntrack --ctstate NEW -j DROP",
      ...input,
      JUMP6,
      "COMMIT",
      "# END aethera",
    ]);
    expect(block6.filter((line) => line.includes("ufw6-after-input"))).toEqual([JUMP6]);
    // Over IPv4 Docker DNATs a published port: it passes FORWARD, never INPUT.
    expect(rules().slice(SAMPLE.length)).not.toMatch(/input/);

    // An empty list lets nothing in.
    writePorts(fileOf("[]"));
    expect(sync().code).toBe(0);
    expect(rules6()).toBe(SAMPLE6 + EMPTY_BLOCK6);
  });

  it("gives the same bytes when run twice, and replaces only its own block", () => {
    expect(sync().code).toBe(0);
    const first = [rules(), rules6()];
    expect(sync().code).toBe(0);
    expect([rules(), rules6()]).toEqual(first);

    // An owner's lines after an old block stay where they are; the block moves to the end.
    const owner = "# the owner's own\n*filter\n-A ufw-after-forward -s 10.1.0.0/16 -j ACCEPT\nCOMMIT\n";
    writeFileSync(after(), SAMPLE + EMPTY_BLOCK + owner);
    expect(sync().code).toBe(0);
    expect(rules()).toBe(SAMPLE + owner + BLOCK);
    expect(rules6()).toBe(SAMPLE6 + BLOCK6);
  });

  it("renders each port once and in order, whatever the order of the list", () => {
    writePorts(fileOf('[{"port":19132,"proto":"udp"},{"port":25565,"proto":"tcp"},{"port":19132,"proto":"udp"}]'));

    expect(sync().code).toBe(0);

    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(status().ports).toEqual(GOOD_PORTS);
  });

  /** The block's lines in aethera-input6: what it lets in over IPv6 through INPUT. */
  const input6 = () =>
    rules6()
      .slice(rules6().indexOf("# BEGIN aethera"))
      .split("\n")
      .filter((line) => line.startsWith("-A aethera-input6"));

  it("lets in over IPv6 only the ports whose container runs: the list's others stay in FORWARD alone", () => {
    const list = '[{"port":8080,"proto":"tcp"},{"port":25565,"proto":"tcp"},{"port":19132,"proto":"udp"}]';
    writePorts(fileOf(list, '[{"port":25565,"proto":"tcp"}]'));

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(input6()).toEqual(["-A aethera-input6 -p tcp --dport 25565 -j ACCEPT"]);
    for (const [port, proto] of [[8080, "tcp"], [25565, "tcp"], [19132, "udp"]]) {
      const forward = `-A aethera-forward -p ${proto} -m conntrack --ctstate NEW --ctorigdstport ${port} `;
      expect(rules()).toContain(forward);
      expect(rules6()).toContain(forward);
    }
    expect(status().ports).toEqual(JSON.parse(list));

    // None runs: nothing over IPv6 through INPUT; FORWARD as before.
    writePorts(fileOf(GOOD_LIST, "[]"));
    expect(sync().code).toBe(0);
    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(rules6()).toBe(SAMPLE6 + SHUT_BLOCK6);
    expect(status().ports).toEqual(GOOD_PORTS);
  });

  it("never lets an SSH port in over IPv6, whichever protocol, though a running server publishes it; FORWARD keeps it", () => {
    // The state's SSH ports: 22 and 2222.
    writePorts(fileOf('[{"port":2222,"proto":"tcp"},{"port":25565,"proto":"tcp"},{"port":22,"proto":"udp"}]'));

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(input6()).toEqual(["-A aethera-input6 -p tcp --dport 25565 -j ACCEPT"]);
    for (const [port, proto] of [[2222, "tcp"], [25565, "tcp"], [22, "udp"]]) {
      expect(rules6()).toContain(`-A aethera-forward -p ${proto} -m conntrack --ctstate NEW --ctorigdstport ${port} `);
    }

    // SSH on 25565 instead: that one is shut over IPv6 now, the others let in.
    setState(`data_dir=${data}\nssh_ports=25565\n`);
    expect(sync().code).toBe(0);
    expect(input6()).toEqual(["-A aethera-input6 -p tcp --dport 2222 -j ACCEPT", "-A aethera-input6 -p udp --dport 22 -j ACCEPT"]);
  });

  it.each<[string, () => void]>([
    ["dockerd runs with --userland-proxy=false", () => proc(812, "dockerd", [...DOCKERD, "--userland-proxy=false"])],
    ["dockerd runs with --userland-proxy=0", () => proc(812, "dockerd", [...DOCKERD, "--userland-proxy=0"])],
    ["a second dockerd runs with --userland-proxy=false", () => proc(4242, "dockerd", ["dockerd", "--userland-proxy=false"])],
    ["dockerd runs with a --config-file of its own", () => proc(812, "dockerd", [...DOCKERD, "--config-file", "/srv/docker.json"])],
    ["dockerd runs with --config-file=", () => proc(812, "dockerd", [...DOCKERD, "--config-file=/srv/docker.json"])],
    ['daemon.json says "userland-proxy": false', () => writeFileSync(daemonJson, '{"log-level":"warn","userland-proxy":false}')],
    ['daemon.json says "userland-proxy": "true", a string', () => writeFileSync(daemonJson, '{"userland-proxy":"true"}')],
    ["daemon.json is not JSON", () => writeFileSync(daemonJson, '{"userland-proxy":')],
    ["daemon.json has a key twice", () => writeFileSync(daemonJson, '{"userland-proxy":true,"userland-proxy":false}')],
    ["daemon.json is not an object", () => writeFileSync(daemonJson, "[]")],
    ["daemon.json is a folder", () => mkdirSync(daemonJson)],
    ["no dockerd runs", () => rmSync(path.join(procDir, "812"), { recursive: true })],
    [
      "dockerd's cmdline cannot be read",
      () => {
        rmSync(path.join(procDir, "812", "cmdline"));
        mkdirSync(path.join(procDir, "812", "cmdline"));
      },
    ],
    ["the process files cannot be listed", () => rmSync(procDir, { recursive: true })],
  ])("lets nothing in over IPv6 through INPUT where Docker's userland proxy is off or not known to be on: %s", (_name, spoil) => {
    spoil();

    expect(sync()).toMatchObject({ code: 0, err: "" });

    // The block in after6.rules without INPUT lines: FORWARD's, as in after.rules, and an empty aethera-input6.
    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(rules6()).toBe(SAMPLE6 + SHUT_BLOCK6);
    expect(status()).toMatchObject({ on: true, ports: GOOD_PORTS, error: null });
  });

  it("lets the running ports in over IPv6 where Docker's userland proxy is on: by default, or as its flag and daemon.json say", () => {
    const on: [string, () => void][] = [
      ["by default", () => undefined],
      ["--userland-proxy=true", () => proc(812, "dockerd", [...DOCKERD, "--userland-proxy=true"])],
      ["--userland-proxy, a flag alone", () => proc(812, "dockerd", [...DOCKERD, "--userland-proxy"])],
      ["daemon.json true", () => writeFileSync(daemonJson, '{"userland-proxy":true,"userland-proxy-path":"/usr/libexec/docker/docker-proxy"}')],
      // Not dockerd: another program's arguments say nothing.
      ["another program", () => proc(4243, "sh", ["dockerd", "--userland-proxy=false"])],
    ];
    for (const [name, make] of on) {
      make();
      writeFileSync(after6(), SAMPLE6);
      forget();
      expect(sync(), name).toMatchObject({ code: 0, err: "" });
      expect(rules6(), name).toBe(SAMPLE6 + BLOCK6);
    }
  });

  it("says off after an apply while Docker's published ports pass by the block, and why", () => {
    // Docker's rules in another iptables than ufw's: FORWARD never reaches DOCKER-USER.
    writeFileSync(path.join(dir, "iptables.forward"), "-A FORWARD -j ufw-before-forward\n");

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(status()).toMatchObject({ on: false, ports: GOOD_PORTS, error: `${NOT_FILTERED}iptables: FORWARD does not pass through DOCKER-USER` });
  });

  describe("--recheck", () => {
    const CHANGED = /^ip6?tables -[NIDAXP] /m;

    it("says on as ufw and Docker's path are now; ports and appliedAt stay, and no rule changes", () => {
      expect(sync().code).toBe(0);
      const applied = status();
      expect(applied).toMatchObject({ on: true, error: null });
      const before = [rules(), rules6()];
      const unchanged = () => {
        expect([rules(), rules6()]).toEqual(before);
        expect(stubFile("ufw.log")).not.toContain("reload");
        expect(stubFile("restore.log")).toBe("");
        expect(stubFile("iptables.log")).not.toMatch(CHANGED);
      };

      // ufw turned off by hand.
      writeFileSync(path.join(dir, "ufw-status"), "inactive");
      forget();
      expect(sync(["--recheck"])).toEqual({ code: 0, out: "", err: "" });
      expect(status()).toEqual({ ...applied, on: false });
      unchanged();

      // On again, but the jump went missing.
      writeFileSync(path.join(dir, "ufw-status"), "active");
      writeFileSync(path.join(dir, "iptables.user"), "-A DOCKER-USER -j RETURN\n");
      forget();
      expect(sync(["--recheck"])).toEqual({ code: 0, out: "", err: "" });
      expect(status()).toEqual({ ...applied, on: false, error: `${NOT_FILTERED}${NOT_FIRST("iptables")}` });
      unchanged();

      // The jump back: on.
      writeFileSync(path.join(dir, "iptables.user"), JUMP);
      forget();
      expect(sync(["--recheck"])).toEqual({ code: 0, out: "", err: "" });
      expect(status()).toEqual(applied);
      unchanged();
    });

    it("keeps the last apply's refusal, which the apply notes 0600 in root's state folder; an apply that goes through takes it away", () => {
      expect(sync().code).toBe(0);
      writePorts('{"ports":[{"port":25565,');
      expect(sync().code).toBe(1);
      const note = path.join(stateDir, "sync-refused");
      expect(readFileSync(note, "utf-8")).toBe("ports.json is not JSON");
      expect(statSync(note).mode & 0o777).toBe(0o600);

      expect(sync(["--recheck"]).code).toBe(0);
      expect(status()).toMatchObject({ on: true, ports: GOOD_PORTS, error: "ports.json is not JSON" });
      // The jump gone too: both.
      writeFileSync(path.join(dir, "iptables.user"), "");
      expect(sync(["--recheck"]).code).toBe(0);
      expect(status()).toMatchObject({ on: false, ports: GOOD_PORTS, error: `ports.json is not JSON; ${NOT_FILTERED}${NOT_FIRST("iptables")}` });

      // A list that goes through: no refusal left.
      writePorts(GOOD);
      expect(sync().code).toBe(0);
      expect(existsSync(note)).toBe(false);
      expect(sync(["--recheck"]).code).toBe(0);
      expect(status()).toMatchObject({ on: true, error: null });
    });

    it("does nothing before the first apply, refuses a status it cannot read, and waits for the sync's lock", async () => {
      expect(sync(["--recheck"])).toEqual({ code: 0, out: "", err: "" });
      expect(existsSync(statusPath())).toBe(false);
      rmSync(fwDir, { recursive: true });
      expect(sync(["--recheck"])).toEqual({ code: 0, out: "", err: "" });
      mkdirSync(fwDir);
      writePorts(GOOD);

      writeFileSync(statusPath(), '{"on": true}');
      expect(sync(["--recheck"])).toEqual({ code: 1, out: "", err: "status.json is not a status of this sync\n" });

      expect(sync().code).toBe(0);
      writeFileSync(path.join(dir, "ufw-status"), "inactive");
      forget();
      const lock = await holdLock();
      const rechecked = started(["--recheck"]);
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(stubFile("ufw.log")).toBe("");
      expect(status().on).toBe(true);
      await lock.release();
      expect(await rechecked).toBe(0);
      expect(stubFile("ufw.log")).toBe("released\nstatus\n");
      expect(status().on).toBe(false);
    });
  });

  const entry = (bad: string) => fileOf(`[{"port":25565,"proto":"tcp"},${bad}]`, "[]");
  const NOT_AN_ENTRY = /^Entry 2 of "ports" in ports\.json is not /;
  const many = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ port: 1000 + i, proto: "tcp" })));
  const NOT_THE_FORM = /^ports\.json is not \{ "ports": \[\.\.\.\], "running": \[\.\.\.\] \}$/;
  const SPOILED: [string, () => void, RegExp][] = [
    ["not JSON", () => writePorts('{"ports":[{"port":25565,'), /^ports\.json is not JSON/],
    ["65537 bytes", () => writePorts(GOOD + " ".repeat(65537 - GOOD.length)), /^ports\.json is larger than 65536 bytes/],
    [
      "ports.json a link to a good list",
      () => {
        writeFileSync(path.join(dir, "other.json"), OTHER);
        rmSync(portsPath());
        symlinkSync(path.join(dir, "other.json"), portsPath());
      },
      /^ports\.json is a link/,
    ],
    [
      ".aethera-firewall a link",
      () => {
        const elsewhere = path.join(dir, "elsewhere");
        renameSync(fwDir, elsewhere);
        writeFileSync(path.join(elsewhere, PORTS_FILE), OTHER);
        symlinkSync(elsewhere, fwDir);
      },
      /\.aethera-firewall is a link/,
    ],
    ["port 0", () => writePorts(entry('{"port":0,"proto":"tcp"}')), NOT_AN_ENTRY],
    ["port 65536", () => writePorts(entry('{"port":65536,"proto":"tcp"}')), NOT_AN_ENTRY],
    ['port "25565"', () => writePorts(entry('{"port":"25565","proto":"tcp"}')), NOT_AN_ENTRY],
    ["port 1.5", () => writePorts(entry('{"port":1.5,"proto":"tcp"}')), NOT_AN_ENTRY],
    ["port true", () => writePorts(entry('{"port":true,"proto":"tcp"}')), NOT_AN_ENTRY],
    ['proto "sctp"', () => writePorts(entry('{"port":25565,"proto":"sctp"}')), NOT_AN_ENTRY],
    ["a key more", () => writePorts(entry('{"port":8080,"proto":"tcp","host":"0.0.0.0"}')), NOT_AN_ENTRY],
    ["a key twice", () => writePorts(entry('{"port":8080,"proto":"tcp","port":25565}')), /^ports\.json has a key twice/],
    ["513 entries", () => writePorts(fileOf(many(513), "[]")), /^"ports" in ports\.json has more than 512 entries$/],
    ["513 running", () => writePorts(fileOf(many(512), many(513))), /^"running" in ports\.json has more than 512 entries$/],
    ["a list, as before the ports that run were named", () => writePorts(GOOD_LIST), NOT_THE_FORM],
    ["an entry for an object", () => writePorts('{"port":25565,"proto":"tcp"}'), NOT_THE_FORM],
    ["a key more", () => writePorts('{"ports":[],"running":[],"stopped":[]}'), NOT_THE_FORM],
    ["no running", () => writePorts('{"ports":[]}'), NOT_THE_FORM],
    ['"running" an object', () => writePorts('{"ports":[],"running":{}}'), /^"running" in ports\.json is not a list$/],
    ['"ports" null', () => writePorts('{"ports":null,"running":[]}'), /^"ports" in ports\.json is not a list$/],
    ["a bad entry in running", () => writePorts(fileOf(GOOD_LIST, '[{"port":0,"proto":"tcp"}]')), /^Entry 1 of "running" in ports\.json is not /],
    [
      "a running port that is not on the list",
      () => writePorts(fileOf('[{"port":25565,"proto":"tcp"}]', '[{"port":25565,"proto":"tcp"},{"port":25565,"proto":"udp"}]')),
      /^"running" in ports\.json has 25565\/udp, which "ports" has not$/,
    ],
    ["no ports.json", () => rmSync(portsPath()), /^The runner has not written the list of ports yet$/],
    [
      "ports.json a FIFO",
      () => {
        rmSync(portsPath());
        expect(spawnSync("mkfifo", [portsPath()]).status).toBe(0);
      },
      /^ports\.json is not a plain file/,
    ],
  ];

  it.each(SPOILED)("refuses %s, keeps the last rules, does not reload, and says why in status.json", (name, spoil, reason) => {
    expect(sync().code).toBe(0);
    const before = { rules: rules(), rules6: rules6(), status: readFileSync(statusPath(), "utf-8") };
    const last = status();
    spoil();
    forget();

    const result = sync();

    expect(result.code).toBe(1);
    expect(result.err.trim()).toMatch(reason);
    expect(rules()).toBe(before.rules);
    expect(rules6()).toBe(before.rules6);
    expect(stubFile("ufw.log")).not.toContain("reload");
    expect(stubFile("restore.log")).toBe("");
    if (name === ".aethera-firewall a link") {
      // Nothing is written through the link: the folder behind it keeps its status.
      expect(readFileSync(statusPath(), "utf-8")).toBe(before.status);
    } else {
      const now = status();
      expect(now.error).toMatch(reason);
      expect(now).toMatchObject({ on: true, ports: GOOD_PORTS, sshPorts: [22, 2222], appliedAt: last.appliedAt });
    }
  });

  it("never opens what is not a plain file: the writer of a FIFO in a file's place never gets a reader", async () => {
    /** A FIFO at `at`, and a writer that waits for its reader: it notes "opened" only if something opens it. */
    async function fifo(at: string) {
      rmSync(at);
      expect(spawnSync("mkfifo", [at]).status).toBe(0);
      const ready = path.join(dir, "ready");
      const opened = path.join(dir, "opened");
      rmSync(ready, { force: true });
      rmSync(opened, { force: true });
      const writer = spawn("sh", ["-c", ': > "$1"; exec 3>"$0"; : > "$2"', at, ready, opened], { stdio: "ignore" });
      for (let tries = 0; !existsSync(ready); tries++) {
        if (tries > 400) throw new Error("the writer did not start");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // Waiting in its open by now.
      await new Promise((resolve) => setTimeout(resolve, 300));
      return {
        opened: async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          writer.kill("SIGKILL");
          return existsSync(opened);
        },
      };
    }

    // The runner's list, opened relative to the folder.
    const list = await fifo(portsPath());
    const refused = sync();
    expect(refused.code).toBe(1);
    expect(refused.err.trim()).toBe("ports.json is not a plain file");
    expect(await list.opened()).toBe(false);

    // One of ufw's after-files, opened by its path.
    rmSync(portsPath());
    writePorts(GOOD);
    const rules = await fifo(after6());
    const refused6 = sync();
    expect(refused6.code).toBe(1);
    expect(refused6.err.trim()).toBe(`${after6()} is not a plain file`);
    expect(await rules.opened()).toBe(false);
  });

  it("opens only the very file it looked at: one put in its place meanwhile is refused", () => {
    // The sync as a module, its open_plain run with ports.json replaced by
    // another plain file between its look and its open.
    const probe = [
      "import importlib.machinery, importlib.util, os, sys",
      'loader = importlib.machinery.SourceFileLoader("sync", sys.argv[1])',
      'sync = importlib.util.module_from_spec(importlib.util.spec_from_loader("sync", loader))',
      "loader.exec_module(sync)",
      "folder = sys.argv[2]",
      "real = os.open",
      "def swapped(name, *args, **kwargs):",
      '    if name == "ports.json":',
      '        os.replace(os.path.join(folder, "other.json"), os.path.join(folder, "ports.json"))',
      "    return real(name, *args, **kwargs)",
      "os.open = swapped",
      "dir_fd = real(folder, os.O_RDONLY | os.O_DIRECTORY)",
      "try:",
      '    sync.open_plain("ports.json", dir_fd)',
      "except sync.Refused as refused:",
      "    print(refused)",
      "else:",
      '    print("opened")',
    ].join("\n");
    writeFileSync(path.join(fwDir, "other.json"), OTHER);
    const result = spawnSync("python3", ["-I", "-c", probe, script, fwDir], { encoding: "utf-8" });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("ports.json was replaced while it was opened\n");
  });

  it("takes exactly 512 entries, and exactly 65536 bytes", () => {
    const all = JSON.stringify(Array.from({ length: 512 }, (_, i) => ({ port: 1000 + i, proto: i % 2 ? "udp" : "tcp" })));
    const text = fileOf(all);
    writePorts(text + " ".repeat(65536 - Buffer.byteLength(text)));
    expect(statSync(portsPath()).size).toBe(65536);

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(rules().match(/--ctorigdstport/g)).toHaveLength(512);
    expect(rules6().match(/^-A aethera-input6 .* -j ACCEPT$/gm)).toHaveLength(512);
    expect(status().ports).toHaveLength(512);
  });

  it("takes the longest list as the runner writes it, in the runner's order", () => {
    // 256 servers, each with a TCP and a UDP port, given in no order.
    const servers: FirewallContainer[] = Array.from({ length: FIREWALL_PORTS_MAX / 2 }, (_, i) => ({
      name: `aethera-mc-p1-s${i}`,
      labels: { "aethera.type": "minecraft", "aethera.project": "p1", "aethera.identifier": `s${i}` },
      env: [],
      bindings: [
        { containerPort: 25565, proto: "tcp", hostIp: "", hostPort: String(65535 - i) },
        { containerPort: 19132, proto: "udp", hostIp: "0.0.0.0", hostPort: String(1 + i) },
      ],
      running: true,
    }));
    const ports = firewallPorts(servers);
    expect(ports).toHaveLength(FIREWALL_PORTS_MAX);
    writePorts(portsFileText(firewallList(servers)));

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(status().ports).toEqual(ports);
    expect(sync(["--ports"]).out).toBe(ports.map((entry) => `${entry.port}/${entry.proto}\n`).join(""));
  });

  it.each([
    ["a BEGIN without an END", () => writeFileSync(after(), `${SAMPLE}# BEGIN aethera\n*filter\nCOMMIT\n`)],
    ["an END without a BEGIN", () => writeFileSync(after6(), `${SAMPLE6}COMMIT\n# END aethera\n`)],
    ["a BEGIN inside the block", () => writeFileSync(after(), `${SAMPLE}# BEGIN aethera\n${BLOCK}`)],
  ])("refuses a file whose markers do not pair (%s), and changes nothing", (_name, spoil) => {
    spoil();
    const before = { rules: rules(), rules6: rules6() };

    const result = sync();

    expect(result.code).toBe(1);
    expect(result.err).toMatch(/markers .* do not pair/);
    expect(status().error).toMatch(/markers .* do not pair/);
    expect(rules()).toBe(before.rules);
    expect(rules6()).toBe(before.rules6);
    expect(stubFile("restore.log")).toBe("");
    expect(stubFile("ufw.log")).not.toContain("reload");
  });

  it("refuses a block that iptables-restore --test rejects, and changes nothing", () => {
    // Nothing applied before: ufw loaded no block, and there is no jump to it.
    for (const tool of ["iptables", "ip6tables"]) rmSync(path.join(dir, `${tool}.chain`));

    const result = sync([], { STUB_RESTORE_EXIT: "2" });

    expect(result.code).toBe(1);
    expect(rules()).toBe(SAMPLE);
    expect(rules6()).toBe(SAMPLE6);
    expect(stubFile("ufw.log")).not.toContain("reload");
    expect(status()).toMatchObject({ on: false, ports: [], appliedAt: null });
    expect(status().error).toContain("iptables-restore: line 12 failed");
    // Not on: Docker's published ports do not pass through a block.
    expect(status().error).toMatch(/; Docker's published ports are not filtered: iptables: DOCKER-USER does not begin with the jump to aethera-forward; ip6tables: /);
  });

  it("reloads an active ufw where the block is not live yet; after a failed reload it puts the files back and reloads again", () => {
    expect(sync().code).toBe(0);
    // ufw is still on after its reload.
    expect(stubFile("ufw.log")).toBe("status\nreload\nstatus\n");
    expect(stubFile("reload-1.rules")).toBe(SAMPLE + BLOCK);
    const applied = status();
    expect(applied).toMatchObject({ on: true, ports: GOOD_PORTS, error: null });

    // A block of a release before aethera-input6, as ufw loaded it.
    rmSync(path.join(dir, "ip6tables.input6"));
    rmSync(path.join(dir, "ip6tables.jump6"));
    writePorts(OTHER);
    forget();
    const result = sync([], { STUB_RELOAD_FAILS: "1" });

    expect(result.code).toBe(1);
    expect(stubFile("ufw.log")).toBe("status\nreload\nreload\nstatus\nstatus\n");
    // The first reload saw the new list, the second the rules from before.
    expect(stubFile("reload-1.rules")).toContain("--ctorigdstport 8080 ");
    expect(stubFile("reload-2.rules")).toBe(SAMPLE + BLOCK);
    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(rules6()).toBe(SAMPLE6 + BLOCK6);
    expect(status()).toMatchObject({ on: true, ports: GOOD_PORTS, appliedAt: applied.appliedAt });
    expect(status().error).toMatch(/^ufw did not reload .*ERROR: problem running ufw-init.* The rules from before are back/);
  });

  it("loads a changed list live where the block is live: Aethera's chains alone, one restore each, and no reload, which would let everything in", () => {
    expect(sync().code).toBe(0);
    forget();
    // The server stopped: its ports leave aethera-input6.
    writePorts(fileOf(GOOD_LIST, "[]"));

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(stubFile("ufw.log")).toBe("status\n");
    expect(stubFile("restore.log")).toBe(
      "iptables-restore --test --noflush\nip6tables-restore --test --noflush\niptables-restore --noflush\nip6tables-restore --noflush\n",
    );
    expect(rules6()).toBe(SAMPLE6 + SHUT_BLOCK6);
    expect(stubFile("iptables-restore.live")).toBe(BLOCK);
    expect(stubFile("ip6tables-restore.live")).toBe(live(SHUT_BLOCK6));
    // Each declares Aethera's chains alone, which the restore empties and refills in one commit; nothing of ufw's.
    expect(stubFile("iptables-restore.live").match(/^:.*$/gm)).toEqual([":aethera-forward - [0:0]"]);
    expect(stubFile("ip6tables-restore.live").match(/^:.*$/gm)).toEqual([":aethera-forward - [0:0]", ":aethera-input6 - [0:0]"]);
    expect(stubFile("ip6tables-restore.live")).not.toContain("ufw");
    expect(status()).toMatchObject({ on: true, ports: GOOD_PORTS, error: null });

    // It runs again: live again.
    writePorts(GOOD);
    forget();
    expect(sync().code).toBe(0);
    expect(stubFile("ufw.log")).toBe("status\n");
    expect(stubFile("ip6tables-restore.live")).toBe(live(BLOCK6));

    // Nothing changed: loaded live all the same, and ufw is not reloaded.
    forget();
    expect(sync().code).toBe(0);
    expect(stubFile("ufw.log")).toBe("status\n");
    expect(stubFile("restore.log")).toBe(
      "iptables-restore --test --noflush\nip6tables-restore --test --noflush\niptables-restore --noflush\nip6tables-restore --noflush\n",
    );
    expect(stubFile("ip6tables-restore.live")).toBe(live(BLOCK6));
  });

  it("loads live at every apply where the block is live, also where no file changed: after a sync killed between the files and the load, the running chains follow the files again", () => {
    expect(sync().code).toBe(0);
    writePorts(OTHER);
    forget();

    // Killed as it loads: the files hold the new list, the running chains the old one.
    expect(sync([], { STUB_KILL_SYNC: "1" }).code).toBeNull();
    expect(rules()).toContain("--ctorigdstport 8080 ");
    expect(stubFile("iptables-restore.live")).toBe("");
    expect(status()).toMatchObject({ ports: GOOD_PORTS });

    // The next apply, no file changed: both load live, no reload.
    forget();
    expect(sync()).toMatchObject({ code: 0, err: "" });
    const files = [rules(), rules6()];
    expect(stubFile("ufw.log")).toBe("status\n");
    expect(stubFile("restore.log")).toBe(
      "iptables-restore --test --noflush\nip6tables-restore --test --noflush\niptables-restore --noflush\nip6tables-restore --noflush\n",
    );
    expect(stubFile("iptables-restore.live")).toBe(files[0].slice(SAMPLE.length));
    expect(stubFile("ip6tables-restore.live")).toBe(live(files[1].slice(SAMPLE6.length)));
    expect(status()).toMatchObject({ on: true, ports: [{ port: 8080, proto: "tcp" }], error: null });
  });

  /** A list change that a probe of the running tables keeps from going in: nothing changes, and ufw is not reloaded. */
  const refusedByProbe = (env: Record<string, string>, why: string, spoil = () => {}) => {
    writePorts(GOOD);
    expect(sync().code).toBe(0);
    const applied = status();
    writePorts(OTHER);
    forget();
    spoil();

    const refused = sync([], env);

    const reason = `Cannot tell whether Aethera's block is live: ${why}. Nothing was changed.`;
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(reason);
    expect([rules(), rules6()]).toEqual([SAMPLE + BLOCK, SAMPLE6 + BLOCK6]);
    expect(stubFile("ufw.log")).not.toContain("reload");
    expect(stubFile("restore.log")).toBe("iptables-restore --test --noflush\nip6tables-restore --test --noflush\n");
    expect(status()).toMatchObject({ ports: GOOD_PORTS, appliedAt: applied.appliedAt });
    expect(status().error).toContain(reason);
  };

  it.each(["iptables -S aethera-forward", "ip6tables -S ufw6-after-input", "ip6tables -S aethera-input6", "ip6tables -C ufw6-after-input -j aethera-input6"])(
    "refuses, changing nothing and never reloading ufw, where %s fails otherwise than with no such chain or rule",
    (probe) => {
      refusedByProbe({ STUB_PROBE_FAIL: probe, STUB_PROBE_EXIT: "4" }, `${probe} failed (${probe.split(" ")[0]}: Resource temporarily unavailable)`);
    },
  );

  it("refuses the same where a probe does not end in time, or ip6tables is missing", () => {
    writeFileSync(script, readFileSync(script, "utf-8").replace("COMMAND_SECONDS = 120\n", "COMMAND_SECONDS = 1\n"));
    refusedByProbe({ STUB_PROBE_SLOW: "ip6tables -C ufw6-after-input -j aethera-input6" }, "ip6tables -C ufw6-after-input -j aethera-input6 failed (ip6tables did not finish in 1 s)");

    // No ip6tables where the kernel has IPv6; none in the machine's sbin either.
    refusedByProbe({ PATH: `${bin}:/usr/bin:/bin` }, "ip6tables -S ufw6-after-input failed (ip6tables: No such file or directory)", () =>
      rmSync(path.join(bin, "ip6tables")),
    );
  });

  it("reloads ufw only where a file changed and the block is not live; where ufw runs without IPv6, loads iptables' block alone", () => {
    // ufw loaded no block of this release (no aethera-input6), but the files are as the list says: no reload.
    writeFileSync(after(), SAMPLE + BLOCK);
    writeFileSync(after6(), SAMPLE6 + BLOCK6);
    expect(sync()).toMatchObject({ code: 0, err: "" });
    expect(stubFile("ufw.log")).toBe("status\n");
    expect(stubFile("restore.log")).toBe("iptables-restore --test --noflush\nip6tables-restore --test --noflush\n");

    // ufw runs without IPv6: it loads no after6.rules, so the block in iptables is all that is live.
    rmSync(path.join(dir, "ip6tables.ufw6"));
    writePorts(OTHER);
    forget();
    expect(sync()).toMatchObject({ code: 0, err: "" });
    expect(stubFile("ufw.log")).toBe("status\n");
    expect(stubFile("restore.log")).toBe("iptables-restore --test --noflush\nip6tables-restore --test --noflush\niptables-restore --noflush\n");
    expect(rules6()).toContain("--ctorigdstport 8080 ");

    // No block in iptables either, which ufw has not loaded yet: a reload.
    rmSync(path.join(dir, "iptables.chain"));
    writePorts(GOOD);
    forget();
    expect(sync()).toMatchObject({ code: 0, err: "" });
    expect(stubFile("ufw.log")).toBe("status\nreload\nstatus\n");
    expect(stubFile("restore.log")).toBe("iptables-restore --test --noflush\nip6tables-restore --test --noflush\n");
  });

  it("changes nothing where a live load fails: the files go back, and iptables' load, done already, is loaded back as it was", () => {
    expect(sync().code).toBe(0);
    const applied = status();
    writePorts(OTHER);
    forget();

    const failed = sync([], { STUB_ip6tables_LIVE_EXIT: "1" });

    const why = "ip6tables-restore did not load the new rules (ip6tables-restore: line 3 failed). The rules from before are back.";
    expect(failed).toEqual({ code: 1, out: "", err: `${why}\n` });
    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(rules6()).toBe(SAMPLE6 + BLOCK6);
    expect(stubFile("restore.log")).toBe(
      "iptables-restore --test --noflush\nip6tables-restore --test --noflush\niptables-restore --noflush\nip6tables-restore --noflush\niptables-restore --noflush\n",
    );
    expect(stubFile("iptables-restore.live")).toBe(BLOCK);
    expect(stubFile("ufw.log")).not.toContain("reload");
    expect(status()).toMatchObject({ on: true, ports: GOOD_PORTS, appliedAt: applied.appliedAt, error: why });
  });

  it("turns ufw on again where its reload left it off, as one cut short does; where it stays off, puts the files back and says so", () => {
    const left = sync([], { STUB_RELOAD_DISABLES: "1" });
    expect(left).toMatchObject({ code: 0, err: "ufw was off after its reload: turning it on again\n" });
    expect(stubFile("ufw.log")).toBe("status\nreload\nstatus\n--force enable\nstatus\n");
    expect(stubFile("ufw-status").trim()).toBe("active");
    expect(status()).toMatchObject({ on: true, ports: GOOD_PORTS, error: null });

    rmSync(path.join(dir, "ip6tables.input6"));
    writePorts(OTHER);
    forget();
    const off = sync([], { STUB_RELOAD_DISABLES: "1", STUB_ENABLE_FAILS: "1" });

    expect(off.code).toBe(1);
    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(stubFile("ufw-status").trim()).toBe("inactive");
    const stayed = "ufw was off after its reload, and ufw --force enable did not turn it on (ERROR: problem running ufw-init)";
    expect(status()).toMatchObject({
      on: false,
      ports: GOOD_PORTS,
      error: `ufw did not reload the new rules (${stayed}). The rules from before are back. ufw did not reload them either (${stayed}).`,
    });
  });

  it("tells on stderr when the refusal cannot be noted for --recheck", () => {
    expect(sync().code).toBe(0);
    mkdirSync(path.join(stateDir, "sync-refused"));
    writePorts('{"ports":[{"port":25565,');

    expect(sync()).toEqual({ code: 1, out: "", err: `Cannot note the refusal for --recheck in ${stateDir}: Is a directory\nports.json is not JSON\n` });
    expect(status().error).toBe("ports.json is not JSON");
  });

  it("applies the list again when the runner wrote a new one meanwhile, which systemd's path unit does not start it again for", () => {
    const changed = { STUB_LIST: OTHER, STUB_PORTS: portsPath(), STUB_LIST_WRITES: "1" };
    expect(sync([], changed)).toMatchObject({ code: 0, err: "" });
    // The first round's reload loaded the block: the second loads live.
    expect(stubFile("ufw.log")).toBe("status\nreload\nstatus\nstatus\n");
    expect(stubFile("restore.log")).toMatch(/\niptables-restore --noflush\nip6tables-restore --noflush\n$/);
    expect(stubFile("reload-1.rules")).toContain("--ctorigdstport 25565 ");
    expect(rules()).toContain("--ctorigdstport 8080 ");
    expect(rules()).not.toContain("25565");
    expect(status()).toMatchObject({ on: true, ports: [{ port: 8080, proto: "tcp" }], error: null });

    // Refused, then a new list: that one is tried too.
    writePorts(GOOD);
    rmSync(path.join(dir, "list-writes"));
    forget();
    const refused = sync([], { ...changed, STUB_RESTORE_EXIT: "1" });
    expect(refused.code).toBe(1);
    expect(stubFile("restore.log")).toBe("iptables-restore --test --noflush\niptables-restore --test --noflush\n");
    expect(status().error).toMatch(/^iptables-restore --test rejects the block/);

    // A list that keeps changing: 5 rounds, the last one's stays.
    writePorts(GOOD);
    rmSync(path.join(dir, "list-writes"));
    forget();
    expect(sync([], { ...changed, STUB_LIST_WRITES: "100" }).code).toBe(0);
    // Live loads, and none once the files stay the same: no reload.
    expect(stubFile("ufw.log")).toBe("status\n".repeat(5));
    expect(status()).toMatchObject({ ports: [{ port: 8080, proto: "tcp" }], error: null });
  });

  it("takes its lock around reading, applying and the status, and around --remove: a run started meanwhile waits for it", async () => {
    // The lock is root's alone.
    expect(sync().code).toBe(0);
    expect(statSync(path.join(stateDir, "sync.lock")).mode & 0o777).toBe(0o600);
    forget();

    // The path unit's run holds it: the installer's own waits, then reads and applies.
    writePorts(OTHER);
    let lock = await holdLock();
    const apply = started();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(stubFile("ufw.log")).toBe("");
    expect(rules()).toBe(SAMPLE + BLOCK);
    await lock.release();
    expect(await apply).toBe(0);
    expect(stubFile("ufw.log")).toBe("released\nstatus\n");
    expect(rules()).toContain("--ctorigdstport 8080 ");
    writePorts(GOOD);
    expect(sync().code).toBe(0);
    expect(rules()).toBe(SAMPLE + BLOCK);

    // off's --remove waits for a run in progress too.
    lock = await holdLock();
    const removed = started(["--remove"]);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(rules()).toBe(SAMPLE + BLOCK);
    await lock.release();
    expect(await removed).toBe(0);
    expect(rules()).toBe(SAMPLE);
  });

  it("asks ufw in English on a German machine: an active ufw is reloaded", () => {
    // As systemd runs it with the system's locale; LANGUAGE, which gettext takes first, too.
    expect(sync([], { LANG: "de_DE.UTF-8", LANGUAGE: "de_DE:de" })).toMatchObject({ code: 0, err: "" });
    expect(stubFile("ufw.log")).toBe("status\nreload\nstatus\n");
    expect(status()).toMatchObject({ on: true, ports: GOOD_PORTS, error: null });
  });

  it("does not reload an inactive ufw; status.json says on: false", () => {
    writeFileSync(path.join(dir, "ufw-status"), "inactive");

    expect(sync().code).toBe(0);

    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(stubFile("ufw.log")).toBe("status\n");
    expect(status()).toMatchObject({ on: false, ports: GOOD_PORTS, error: null });
    // Nothing loaded the block: no jump to it.
    expect(stubFile("iptables.log")).toBe("");
  });

  const OWNER = "-A DOCKER-USER -s 10.0.0.0/8 -j DROP\n-A DOCKER-USER -j RETURN\n";

  it("after each reload, puts the jump from DOCKER-USER to aethera-forward first, once, and keeps the owner's rules there", () => {
    writeFileSync(path.join(dir, "iptables.user"), OWNER);

    expect(sync()).toMatchObject({ code: 0, err: "" });
    expect(dockerUser("iptables")).toBe(JUMP + OWNER);
    expect(dockerUser("ip6tables")).toBe(JUMP);
    expect(status()).toMatchObject({ on: true, ports: GOOD_PORTS, error: null });

    // Again, the files as they were: no reload, and never twice.
    forget();
    expect(sync().code).toBe(0);
    expect(stubFile("ufw.log")).toBe("status\n");
    expect(dockerUser("iptables")).toBe(JUMP + OWNER);
    expect(dockerUser("ip6tables")).toBe(JUMP);
    expect(stubFile("iptables.log")).not.toMatch(/ -I /);

    // A jump that cannot be put: the list is applied, and the status says why.
    writeFileSync(path.join(dir, "iptables.user"), OWNER);
    const failed = sync([], { STUB_JUMP_FAIL: "1" });
    expect(failed.code).toBe(1);
    const why = "iptables: the jump to aethera-forward could not be put first in DOCKER-USER (iptables: Couldn't load target aethera-forward)";
    expect(failed.err.trim()).toBe(why);
    // Docker's published ports pass by the block: the firewall is not on.
    expect(status()).toMatchObject({ on: false, ports: GOOD_PORTS, error: `${why}; ${NOT_FILTERED}iptables: DOCKER-USER does not begin with the jump to aethera-forward` });
  });

  it("puts the jump first again when it refuses a list, wherever ufw loaded the block; the refusal stays as it was", () => {
    expect(sync().code).toBe(0);
    const last = status();
    // As when the early unit failed at boot: no jump.
    writeFileSync(path.join(dir, "iptables.user"), OWNER);
    writeFileSync(path.join(dir, "ip6tables.user"), "");
    writePorts('{"ports":[{"port":25565,');
    forget();

    const refused = sync();

    expect(refused).toEqual({ code: 1, out: "", err: "ports.json is not JSON\n" });
    expect(status()).toEqual({ ...last, error: "ports.json is not JSON" });
    expect(dockerUser("iptables")).toBe(JUMP + OWNER);
    expect(dockerUser("ip6tables")).toBe(JUMP);
    // It applies nothing.
    expect(stubFile("restore.log")).toBe("");
    expect(stubFile("ufw.log")).not.toContain("reload");

    // A jump that cannot be put changes nothing of the refusal; the status says the firewall is not on, and why.
    writeFileSync(path.join(dir, "iptables.user"), "");
    expect(sync([], { STUB_JUMP_FAIL: "1" })).toEqual({ code: 1, out: "", err: "ports.json is not JSON\n" });
    expect(status()).toMatchObject({ on: false, error: `ports.json is not JSON; ${NOT_FILTERED}${NOT_FIRST("iptables")}` });
    expect(dockerUser("iptables")).toBe("");

    // Its folder a link, refused before the list is read: the jump all the
    // same; none where ufw loaded no block.
    rmSync(path.join(dir, "ip6tables.chain"));
    writeFileSync(path.join(dir, "ip6tables.user"), "");
    const elsewhere = path.join(dir, "elsewhere");
    renameSync(fwDir, elsewhere);
    symlinkSync(elsewhere, fwDir);
    const link = sync();
    expect(link.code).toBe(1);
    expect(link.err.trim()).toMatch(/\.aethera-firewall is a link$/);
    expect(dockerUser("iptables")).toBe(JUMP);
    expect(dockerUser("ip6tables")).toBe("");
  });

  it("--jump --boot, as at boot before Docker: makes DOCKER-USER where it is missing and puts the jump first where the block's chain is", () => {
    // No DOCKER-USER yet; ufw loaded no IPv6 block.
    rmSync(path.join(dir, "iptables.user"));
    rmSync(path.join(dir, "ip6tables.user"));
    rmSync(path.join(dir, "ip6tables.chain"));

    expect(sync(["--jump", "--boot"])).toMatchObject({ code: 0, err: "" });
    expect(dockerUser("iptables")).toBe(JUMP);
    expect(dockerUser("ip6tables")).toBeNull();
    // It applies nothing.
    expect(stubFile("ufw.log")).toBe("");
    expect(stubFile("restore.log")).toBe("");
    expect(rules()).toBe(SAMPLE);
    expect(existsSync(statusPath())).toBe(false);

    // ufw loaded the IPv6 block too: ip6tables gets DOCKER-USER and the jump,
    // as Docker would get its own when it starts.
    writeFileSync(path.join(dir, "ip6tables.chain"), "");
    expect(sync(["--jump", "--boot"]).code).toBe(0);
    expect(dockerUser("iptables")).toBe(JUMP);
    expect(dockerUser("ip6tables")).toBe(JUMP);

    // Again: once. Docker's own DOCKER-USER, made meanwhile, gets it too.
    writeFileSync(path.join(dir, "ip6tables.user"), "-A DOCKER-USER -j RETURN\n");
    expect(sync(["--jump", "--boot"]).code).toBe(0);
    expect(dockerUser("iptables")).toBe(JUMP);
    expect(dockerUser("ip6tables")).toBe(`${JUMP}-A DOCKER-USER -j RETURN\n`);

    rmSync(path.join(dir, "iptables.user"));
    const failed = sync(["--jump", "--boot"], { STUB_JUMP_FAIL: "1" });
    expect(failed.code).toBe(1);
    expect(failed.err.trim()).toBe(
      "iptables: the jump to aethera-forward could not be put first in DOCKER-USER (iptables: Couldn't load target aethera-forward)",
    );
    // --boot goes with --jump only.
    expect(sync(["--boot"])).toMatchObject({ code: 2, err: expect.stringContaining("--boot goes with --jump only") });
  });

  it("makes no DOCKER-USER in ip6tables but at boot: an apply and --jump put the jump in ip6tables only where Docker made the chain", () => {
    // Docker keeps no IPv6 rules: no DOCKER-USER in ip6tables.
    rmSync(path.join(dir, "ip6tables.user"));
    rmSync(path.join(dir, "ip6tables.docker"));

    expect(sync()).toMatchObject({ code: 0, err: "" });
    expect(sync(["--jump"])).toMatchObject({ code: 0, err: "" });
    expect(dockerUser("iptables")).toBe(JUMP);
    expect(dockerUser("ip6tables")).toBeNull();
    expect(stubFile("iptables.log")).not.toMatch(/^ip6tables -[NI] /m);
    // That passes: Docker's IPv6 traffic, which there is none of, is not looked at.
    expect(sync(["--check"])).toEqual({ code: 0, out: "", err: "" });

    // Docker made it meanwhile: an apply puts the jump there.
    writeFileSync(path.join(dir, "ip6tables.user"), "");
    expect(sync().code).toBe(0);
    expect(dockerUser("ip6tables")).toBe(JUMP);
  });

  it("--check says whether Docker's published ports pass through the block, and changes nothing", () => {
    const check = () => sync(["--check"]);
    const not = (...why: string[]) => ({ code: 1, out: "", err: `Docker's published ports do not pass through the firewall: ${why.join("; ")}\n` });

    // Before the jump.
    expect(check()).toEqual(not(NOT_FIRST("iptables"), NOT_FIRST("ip6tables")));
    expect(sync(["--jump"]).code).toBe(0);
    forget();
    expect(check()).toEqual({ code: 0, out: "", err: "" });
    expect(stubFile("iptables.log")).not.toMatch(/ -[NIDAC] /);

    // An owner's rule put above the jump.
    writeFileSync(path.join(dir, "iptables.user"), `-A DOCKER-USER -s 10.0.0.0/8 -j DROP\n${JUMP}`);
    expect(check()).toEqual(not(NOT_FIRST("iptables")));
    writeFileSync(path.join(dir, "iptables.user"), JUMP);

    // Docker's rules in another iptables than ufw's (legacy and nft): FORWARD never reaches DOCKER-USER.
    writeFileSync(path.join(dir, "iptables.forward"), "-A FORWARD -j ufw-before-forward\n");
    rmSync(path.join(dir, "iptables.user"));
    expect(check()).toEqual(not("iptables: FORWARD does not pass through DOCKER-USER", NOT_FIRST("iptables")));
    writeFileSync(path.join(dir, "iptables.forward"), "-A FORWARD -j DOCKER-USER\n");
    writeFileSync(path.join(dir, "iptables.user"), JUMP);

    // Docker keeps no IPv6 rules: ip6tables is not looked at.
    rmSync(path.join(dir, "ip6tables.docker"));
    writeFileSync(path.join(dir, "ip6tables.user"), "");
    expect(check()).toEqual({ code: 0, out: "", err: "" });
  });

  it("--check and --show say so where one of ufw's rule files declares DOCKER-USER outside the block, which each load of ufw's rules empties", () => {
    expect(sync().code).toBe(0);
    expect(sync(["--check"])).toEqual({ code: 0, out: "", err: "" });
    const declared = (file: string) => `${path.join(ufwDir, file)} declares DOCKER-USER: each load of ufw's rules empties it, the jump with it`;

    // The owner's section before Aethera's block.
    writeFileSync(after(), `${SAMPLE}*filter\n:DOCKER-USER - [0:0]\n-A DOCKER-USER -j RETURN\nCOMMIT\n${BLOCK}`);
    expect(sync(["--check"])).toEqual({ code: 1, out: "", err: `Docker's published ports do not pass through the firewall: ${declared("after.rules")}\n` });
    expect(sync(["--show"]).out).toContain(`\nDocker's published ports: NOT filtered: ${declared("after.rules")}\n`);

    // In a before-file, which ufw loads the same way.
    writeFileSync(after(), SAMPLE + BLOCK);
    writeFileSync(path.join(ufwDir, "before6.rules"), "*filter\n:DOCKER-USER - [0:0]\nCOMMIT\n");
    expect(sync(["--check"]).err).toBe(`Docker's published ports do not pass through the firewall: ${declared("before6.rules")}\n`);

    // A comment, or a rule that names the chain without declaring it, empties nothing.
    writeFileSync(path.join(ufwDir, "before6.rules"), "# :DOCKER-USER - [0:0]\n*filter\n-A DOCKER-USER -j RETURN\nCOMMIT\n");
    expect(sync(["--check"])).toEqual({ code: 0, out: "", err: "" });
  });

  it("writes status.json 0644 as { on, ports, sshPorts, appliedAt, error }, never through a link", () => {
    const target = path.join(dir, "elsewhere.json");
    writeFileSync(target, "keep");
    symlinkSync(target, statusPath());

    expect(sync().code).toBe(0);

    expect(readFileSync(target, "utf-8")).toBe("keep");
    const written = lstatSync(statusPath());
    expect(written.isFile()).toBe(true);
    expect(written.mode & 0o777).toBe(0o644);
    const s = status();
    expect(Object.keys(s)).toEqual(["on", "ports", "sshPorts", "appliedAt", "error"]);
    expect(s).toEqual({ on: true, ports: GOOD_PORTS, sshPorts: [22, 2222], appliedAt: expect.stringMatching(APPLIED_AT), error: null });
    // No temporary file is left behind, here or in ufw's folder.
    expect(readdirSync(fwDir).sort()).toEqual([PORTS_FILE, STATUS_FILE]);
    expect(readdirSync(ufwDir).sort()).toEqual(["after.rules", "after6.rules"]);
  });

  it("cuts the error to 1024 characters without control characters, and lists at most 16 SSH ports", () => {
    setState(`ssh_ports=${Array.from({ length: 20 }, (_, i) => 2201 + i).join(" ")}\n`);
    const result = sync([], { STUB_RESTORE_EXIT: "1", STUB_RESTORE_ERR: `bad\nrule\u001b[31m${"x".repeat(3000)}` });

    expect(result.code).toBe(1);
    const s = status();
    expect(s.sshPorts).toEqual(Array.from({ length: 16 }, (_, i) => 2201 + i));
    expect(s.error).toHaveLength(1024);
    expect(s.error).toContain("bad rule?[31mxxx");
    expect(s.error).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);

    // Counted as JavaScript counts: a character outside the BMP is two.
    const reason = `${"y".repeat(1023)}\u{1F600}z`;
    expect(sync(["--remove", "--reason", reason]).code).toBe(0);
    expect(status().error).toBe("y".repeat(1023));
  });

  it("puts the block in after6.rules too whatever ufw's IPV6 says, which ufw may read otherwise than the sync", () => {
    for (const ipv6 of ["IPV6=no\n", "IPV6=yes # ufw's own frontend takes this for no\n", ""]) {
      writeFileSync(defaults, ipv6);
      writeFileSync(after(), SAMPLE);
      writeFileSync(after6(), SAMPLE6);
      forget();

      expect(sync(), ipv6).toMatchObject({ code: 0, err: "" });

      expect(rules()).toBe(SAMPLE + BLOCK);
      expect(rules6()).toBe(`${SAMPLE6.trimEnd()}\n${BLOCK6}`);
      expect(stubFile("restore.log")).toMatch(/^iptables-restore --test --noflush\nip6tables-restore --test --noflush\n/);
    }
  });

  it("without after6.rules puts the block in after.rules alone; without the kernel's IPv6 never asks ip6tables-restore", () => {
    rmSync(after6());

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(existsSync(after6())).toBe(false);
    // ufw loaded a block before: the new one goes in live, in iptables alone.
    expect(stubFile("restore.log")).toBe("iptables-restore --test --noflush\niptables-restore --noflush\n");
    expect(sync(["--remove"]).code).toBe(0);
    expect(rules()).toBe(SAMPLE);

    // No IPv6 in the kernel: ip6tables-restore cannot test anything, and ufw loads no after6.rules.
    rmSync(kernelIpv6, { recursive: true });
    writeFileSync(after6(), SAMPLE6);
    forget();

    expect(sync()).toMatchObject({ code: 0, err: "" });

    expect(rules()).toBe(SAMPLE + BLOCK);
    expect(rules6()).toBe(`${SAMPLE6.trimEnd()}\n${BLOCK6}`);
    expect(stubFile("restore.log")).toBe("iptables-restore --test --noflush\niptables-restore --noflush\n");

    // after.rules is ufw's own: without it, nothing.
    rmSync(after());
    expect(sync().code).toBe(1);
    expect(status().error).toBe(`${after()} is missing`);
  });

  it("--remove takes the block out and deletes status.json; with --reason it writes the reason", () => {
    expect(sync().code).toBe(0);
    forget();

    expect(sync(["--remove"])).toMatchObject({ code: 0, err: "" });

    expect(rules()).toBe(SAMPLE);
    expect(rules6()).toBe(SAMPLE6);
    expect(existsSync(statusPath())).toBe(false);
    // It never reloads: the caller reloads or disables ufw.
    expect(stubFile("ufw.log")).toBe("");

    expect(sync().code).toBe(0);
    forget();
    const reason = "Not confirmed within 2 minutes: turned off again.";
    expect(sync(["--remove", "--reason", reason]).code).toBe(0);

    expect(rules()).toBe(SAMPLE);
    expect(rules6()).toBe(SAMPLE6);
    expect(stubFile("ufw.log")).toBe("");
    expect(status()).toEqual({ on: false, ports: [], sshPorts: [], appliedAt: expect.stringMatching(APPLIED_AT), error: reason });
  });

  it("--show prints the open ports, SSH, the last change, the error and whether Docker's published ports pass through it", () => {
    const FILTERED = "Docker's published ports: filtered\n";
    // Before the first sync.
    expect(sync(["--show"])).toEqual({
      code: 0,
      out: `Open for Aethera's servers: none\nSSH: 22/tcp, 2222/tcp\nLast change: never\nDocker's published ports: NOT filtered: ${NOT_FIRST("iptables")}; ${NOT_FIRST("ip6tables")}\n`,
      err: "",
    });

    expect(sync().code).toBe(0);
    const lines = `Open for Aethera's servers: 25565/tcp, 19132/udp\nSSH: 22/tcp, 2222/tcp\nLast change: ${status().appliedAt}\n`;
    expect(sync(["--show"])).toEqual({ code: 0, out: lines + FILTERED, err: "" });

    // A refusal adds its reason; the last list stays.
    rmSync(portsPath());
    expect(sync().code).toBe(1);
    expect(sync(["--show"]).out).toBe(`${lines}Error: The runner has not written the list of ports yet\n${FILTERED}`);

    writePorts(fileOf("[]"));
    expect(sync().code).toBe(0);
    expect(rules()).toBe(SAMPLE + EMPTY_BLOCK);
    expect(sync(["--show"]).out).toMatch(/^Open for Aethera's servers: none\nSSH: 22\/tcp, 2222\/tcp\n/);

    // What it prints holds no control character, whoever wrote status.json.
    writeFileSync(
      statusPath(),
      JSON.stringify({ on: true, ports: [], sshPorts: [22], appliedAt: null, error: "\u001b[2Jgone\nnext" }),
    );
    expect(sync(["--show"]).out).toBe(`Open for Aethera's servers: none\nSSH: 22/tcp\nLast change: never\nError: ?[2Jgone next\n${FILTERED}`);
  });

  it("--ports prints the list as last applied, a port/proto a line, and changes nothing", () => {
    // Nothing applied yet.
    expect(sync(["--ports"])).toEqual({ code: 1, out: "", err: "status.json is missing\n" });
    expect(sync().code).toBe(0);
    forget();
    expect(sync(["--ports"])).toEqual({ code: 0, out: "25565/tcp\n19132/udp\n", err: "" });
    // A refusal keeps the last list.
    writePorts("[1]");
    expect(sync().code).toBe(1);
    forget();
    expect(sync(["--ports"])).toEqual({ code: 0, out: "25565/tcp\n19132/udp\n", err: "" });
    expect([stubFile("ufw.log"), stubFile("restore.log"), stubFile("iptables.log")]).toEqual(["", "", ""]);
  });

  it("keeps the after-files' mode (0640)", () => {
    chmodSync(after(), 0o640);
    chmodSync(after6(), 0o640);

    expect(sync().code).toBe(0);
    expect(statSync(after()).mode & 0o777).toBe(0o640);
    expect(statSync(after6()).mode & 0o777).toBe(0o640);

    expect(sync(["--remove"]).code).toBe(0);
    expect(statSync(after()).mode & 0o777).toBe(0o640);
    expect(statSync(after6()).mode & 0o777).toBe(0o640);
  });
});
