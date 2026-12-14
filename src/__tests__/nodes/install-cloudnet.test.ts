import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { installScript, type CloudnetInstall } from "@/lib/nodes/install-script";
import { CLOUDNET_FUNCTIONS, cloudnetFunctions } from "@/lib/nodes/install-cloudnet";

// The install script's CloudNet part (--role cloudnet), run by `sh` with its
// system paths under a temp folder and the tools it asks on PATH as stubs:
// what it refuses before it changes anything. The real thing on a fresh
// Debian 12 and Ubuntu 24.04: cloudnet.docker.test.ts.

const IMAGE = `ghcr.io/jaameypr/aethera-runner:1.2.3@sha256:${"b".repeat(64)}`;
const TOKEN = "A".repeat(43);
const PANEL = "https://panel.example.com";
const RUNNER_VERSION = "1.4.0";
const keys = generateKeyPairSync("ed25519");
const RELEASE_KEY = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const CLOUDNET: CloudnetInstall = {
  version: RUNNER_VERSION,
  sha256: { amd64: "a".repeat(64), arm64: "c".repeat(64) },
  base: `${PANEL}/test/cloudnet`,
  releaseKeyPem: RELEASE_KEY,
};

/** The firewall's system paths, which the CloudNet install shares (install-firewall-paths.ts). */
const FIREWALL_PATHS = [
  "/etc/ufw",
  "/etc/default/ufw",
  "/etc/systemd/system",
  "/usr/local/lib/aethera",
  "/usr/local/sbin",
  "/var/lib/aethera/firewall",
  "/run/sshd",
  "/usr/sbin/sshd",
  "/proc/sys/net/ipv6",
];
/** The CloudNet install's own system paths, by the constant each is in. */
const CN_PATHS: [string, string][] = [
  ["CN_ETC", "/etc/aethera-runner"],
  ["CN_BIN", "/usr/local/bin"],
  ["CN_STATE", "/var/lib/aethera-runner"],
  ["CN_HELPER_STATE", "/var/lib/aethera/cloudnet-helper"],
  ["CN_DIR", "/opt/cloudnet"],
  ["CN_CONSOLE", "/run/cloudnet/console"],
  ["APT_KEYRINGS", "/etc/apt/keyrings"],
  ["APT_SOURCES", "/etc/apt/sources.list.d"],
  ["OS_RELEASE", "/etc/os-release"],
  ["SYSTEMD_RUN", "/run/systemd/system"],
];
/** Paths the CloudNet part may name outside its constants: what the units hold and what no run touches. */
const NAMED = [
  "/dev/null",
  "/usr/sbin/nologin",
  "/bin/sh",
  "/usr/bin/mkfifo",
  "/run/aethera-cloudnet-helper.sock",
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/run/containerd",
  "/bin/java",
];

const DEBIAN_12 = 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\nVERSION_CODENAME=bookworm\nID=debian\n';
const osRelease = (id: string, version: string | null, codename = "bookworm") =>
  `NAME="${id}"\n${version === null ? "" : `VERSION_ID="${version}"\n`}VERSION_CODENAME=${codename}\nID=${id}\n`;

/** The machine's own tools on PATH; every other name there is a stub. */
const LINKS = ["sh", "grep", "sed", "awk", "cat", "cp", "mv", "rm", "mkdir", "chmod", "tr", "cut", "head", "tail", "wc", "dirname", "basename", "readlink", "date"];

/**
 * The stubs, by name. Each logs its call to calls.log (its name and
 * arguments, a line) and answers from STUB_* settings or its state under the
 * test's folder ($STUB_DIR). docker and ufw are on PATH only when a test
 * puts them there (`with`).
 */
const STUBS: Record<string, string[]> = {
  uname: ['case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; -n) echo cn-one ;; esac'],
  id: ['echo "${STUB_UID:-0}"'],
  sleep: ["true"],
  dpkg: ['case "$1" in --print-architecture) echo "${STUB_ARCH-amd64}" ;; *) exit 1 ;; esac'],
  // A package's status: installed for those in STUB_DPKG_INSTALLED, unknown for the rest.
  "dpkg-query": [
    "for p; do :; done",
    'case " ${STUB_DPKG_INSTALLED:-} " in *" $p "*) printf "installed"; exit 0 ;; esac',
    'echo "dpkg-query: no packages found matching $p" >&2; exit 1',
  ],
  // ps -a: STUB_PS's lines, each "<name> <image>".
  docker: ['case "$1" in ps) printf "%b" "${STUB_PS:-}" ;; *) exit 1 ;; esac'],
  systemctl: [
    'case "$*" in',
    '  "cat docker.service") [ -n "${STUB_DOCKER_UNIT:-}" ] || { echo "No files found for docker.service." >&2; exit 1; } ;;',
    '  *is-active*firewalld*) [ -n "${STUB_FIREWALLD:-}" ] || exit 3 ;;',
    '  *is-enabled*firewalld*) [ -n "${STUB_FIREWALLD_ENABLED:-}" ] || exit 1 ;;',
    '  *is-enabled*nftables.service*) [ -n "${STUB_NFTABLES_ENABLED:-}" ] || exit 1 ;;',
    "  *) exit 1 ;;",
    "esac",
  ],
  // ufw, its state in $STUB_DIR/ufw-stub: active (there or not) and rules (as show added prints them).
  ufw: [
    's="$STUB_DIR/ufw-stub"',
    'mkdir -p "$s"',
    '[ -f "$s/rules" ] || : > "$s/rules"',
    'case "$*" in',
    '  status*) if [ -f "$s/active" ]; then echo "Status: active"; else echo "Status: inactive"; fi ;;',
    "  \"show added\") echo \"Added user rules (see 'ufw status' for running firewall):\"; if [ -s \"$s/rules\" ]; then cat \"$s/rules\"; else echo \"(None)\"; fi ;;",
    '  *) echo "ERROR: Invalid syntax" >&2; exit 1 ;;',
    "esac",
  ],
  // df -Pk: the filesystem of the folder, with STUB_FREE_KB available (10 GiB when unset).
  df: [
    '[ "$1" = -Pk ] || exit 1',
    'echo "Filesystem     1024-blocks    Used Available Capacity Mounted on"',
    '[ -n "${STUB_DF_NONE:-}" ] || echo "/dev/sda1         41152736 3000000 ${STUB_FREE_KB:-10485760}       8% /"',
  ],
  // sshd -T: a port line for each of STUB_SSH_PORTS (22 when unset); it
  // fails while the (rewritten) privilege separation folder is missing.
  sshd: [
    '[ "${1:-}" = -T ] || exit 1',
    'if [ -n "${STUB_SSHD_FAIL:-}" ]; then echo "sshd_config line 3: Bad configuration option: Prot" >&2; exit 255; fi',
    'if [ ! -d "$STUB_DIR/root/run/sshd" ]; then echo "Missing privilege separation directory: /run/sshd" >&2; exit 255; fi',
    'for port in ${STUB_SSH_PORTS-22}; do echo "port $port"; done',
    'echo "addressfamily any"',
    'for port in ${STUB_SSH_PORTS-22}; do echo "listenaddress [::]:$port"; echo "listenaddress 0.0.0.0:$port"; done',
  ],
  // getent passwd|group <name>: there for the names in STUB_GETENT.
  getent: ['case " ${STUB_GETENT:-} " in *" $2 "*) echo "$2:x:999:999::/nonexistent:/usr/sbin/nologin" ;; *) exit 2 ;; esac'],
};
/** Stubs a test puts on PATH with `with`. */
const OPTIONAL = ["docker", "ufw"];

/** A change to the machine: any of these in calls.log. */
const CHANGES = /^(ufw (allow|delete|default|--force|reload|enable|disable|reset)|apt-get|systemctl (enable|disable|start|stop|restart|daemon-reload)|useradd|userdel|groupadd|runuser|curl|install |chown|docker (pull|run|rm))/m;

const shell = process.platform === "linux" && spawnSync("sh", ["-c", "true"]).status === 0;
const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout.toString().trim();
const terminal = shell && where("script") !== "";

describe("the CloudNet part's values", () => {
  it("fills in the pinned runner, the release's address and key; nothing without one", () => {
    const filled = cloudnetFunctions(CLOUDNET);
    expect(filled).toContain(`\nCN_RUNNER_VERSION='${RUNNER_VERSION}'\n`);
    expect(filled).toContain(`\nCN_RUNNER_SHA256_AMD64='${"a".repeat(64)}'\n`);
    expect(filled).toContain(`\nCN_RUNNER_SHA256_ARM64='${"c".repeat(64)}'\n`);
    expect(filled).toContain(`\nCN_RUNNER_BASE='${PANEL}/test/cloudnet'\n`);
    expect(filled).not.toMatch(/__CN_[A-Z0-9_]+__/);
    const none = cloudnetFunctions(null);
    expect(none).toContain("\nCN_RUNNER_VERSION=''\n");
    expect(none).toContain("\nCN_RUNNER_BASE=''\n");
    expect(none).not.toMatch(/__CN_[A-Z0-9_]+__/);
    // installScript takes it; without it, none.
    expect(installScript({ panelUrl: PANEL, runnerImage: IMAGE, cloudnet: CLOUDNET })).toContain(`\nCN_RUNNER_VERSION='${RUNNER_VERSION}'\n`);
    expect(installScript({ panelUrl: PANEL, runnerImage: IMAGE })).toContain("\nCN_RUNNER_VERSION=''\n");
  });

  it.each([
    ["a version that is not one", { version: "1.4" }],
    ["a version that ends a quote", { version: "1.4.0-x'y" }],
    ["a short SHA-256", { sha256: { amd64: "a".repeat(63), arm64: "c".repeat(64) } }],
    ["an upper-case SHA-256", { sha256: { amd64: "a".repeat(64), arm64: "C".repeat(64) } }],
    ["an http address", { base: "http://panel.example.com/test" }],
    ["an address with a quote", { base: "https://panel.example.com/te'st" }],
    ["an address with a token's underscores", { base: "https://panel.example.com/__CN_RUNNER_VERSION__" }],
    ["an address with a space", { base: "https://panel.example.com/a b" }],
    ["a private key", { releaseKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString() }],
    ["a key with a line around it", { releaseKeyPem: `${RELEASE_KEY}AETHERA_RELEASE_KEY\n` }],
    ["no key", { releaseKeyPem: "" }],
  ])("refuses %s", (_what, change) => {
    expect(() => cloudnetFunctions({ ...CLOUDNET, ...change } as CloudnetInstall)).toThrow();
  });

  it("names each of its system paths once, in its constant, and no other but the units' and the ones no run touches", () => {
    const count = (text: string, part: string) => text.split(part).length - 1;
    for (const [name, at] of CN_PATHS) {
      expect(count(CLOUDNET_FUNCTIONS, at), at).toBe(1);
      expect(CLOUDNET_FUNCTIONS).toContain(`\n${name}=${at}\n`);
    }
    // The firewall's paths come from its constants (UNIT_DIR, UFW_DIR, ...).
    for (const at of FIREWALL_PATHS) expect(count(CLOUDNET_FUNCTIONS, at), at).toBe(0);
    const rest = NAMED.reduce(
      (text, at) => text.replaceAll(at, ""),
      CLOUDNET_FUNCTIONS.split("\n")
        .filter((line) => !/^[A-Z_]+=\//.test(line))
        .join("\n"),
    );
    expect(rest).not.toMatch(/(^|[\s"'=(])\/[a-z]/m);
  });
});

describe.skipIf(!shell)("install.sh --role cloudnet", () => {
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

  /** A system path, as a run has it under its temp folder. */
  const sys = (at: string) => path.join(root, at);
  /** The script with its system paths under the temp folder, every one of them. */
  function rewrite(script: string) {
    let out = FIREWALL_PATHS.reduce((done, p) => done.replaceAll(p, root + p), script);
    for (const [name, at] of CN_PATHS) {
      const line = `\n${name}=${at}\n`;
      expect(out, name).toContain(line);
      out = out.replace(line, `\n${name}=${root}${at}\n`);
    }
    const proc = out.replace("\nPROC_DIR=/proc\n", `\nPROC_DIR=${path.join(root, "proc")}\n`);
    expect(proc).not.toBe(out);
    // A run never reaches the machine's own paths: the firewall's are all
    // rewritten; the CloudNet part names its own only in the constants
    // rewritten above (the servers part names some of them too, out of reach).
    for (const p of FIREWALL_PATHS) expect(proc.split(p).length, p).toBe(proc.split(root + p).length);
    return proc;
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "aethera-cn-install-"));
    root = path.join(dir, "root");
    kit = path.join(dir, "kit");
    bin = path.join(dir, "bin");
    // A fresh Debian 12 with systemd: its folders, its os-release, an apt source of its own.
    for (const d of ["run/systemd/system", "etc/systemd/system", "etc/apt/sources.list.d", "opt", "usr/sbin", "usr/local/bin", "var/lib", "tmp"]) {
      mkdirSync(sys(d), { recursive: true });
    }
    writeFileSync(sys("etc/os-release"), DEBIAN_12);
    writeFileSync(sys("etc/apt/sources.list.d/debian.sources"), "Types: deb\nURIs: http://deb.debian.org/debian\nSuites: bookworm\nComponents: main\n");
    mkdirSync(kit);
    for (const [name, lines] of Object.entries(STUBS)) {
      writeFileSync(path.join(kit, name), ["#!/bin/sh", `echo "${name} $*" >> "$STUB_DIR/calls.log"`, ...lines, ""].join("\n"));
      chmodSync(path.join(kit, name), 0o755);
    }
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** PATH for a run: the links and the stubs, with the optional ones in `with` and without those in `without`; calls.log starts empty. */
  function fresh(withStubs: string[], without: string[]) {
    rmSync(bin, { recursive: true, force: true });
    mkdirSync(bin);
    for (const [tool, found] of linked) if (!without.includes(tool)) symlinkSync(found, path.join(bin, tool));
    for (const name of Object.keys(STUBS)) {
      if (without.includes(name) || (OPTIONAL.includes(name) && !withStubs.includes(name))) continue;
      symlinkSync(path.join(kit, name), path.join(bin, name));
    }
    rmSync(path.join(dir, "calls.log"), { force: true });
  }
  const callsLog = () => (existsSync(path.join(dir, "calls.log")) ? readFileSync(path.join(dir, "calls.log"), "utf-8") : "");

  /** Every file under the temp root, with its content. */
  function files(at = root): Record<string, string> {
    const found: Record<string, string> = {};
    for (const name of readdirSync(at)) {
      const full = path.join(at, name);
      if (lstatSync(full).isDirectory()) Object.assign(found, files(full));
      else found[path.relative(root, full)] = lstatSync(full).isSymbolicLink() ? "link" : readFileSync(full, "utf-8");
    }
    return found;
  }

  interface RunOptions {
    with?: string[];
    without?: string[];
    cloudnet?: CloudnetInstall | null;
  }
  const scriptFor = (cloudnet: CloudnetInstall | null) => rewrite(installScript({ panelUrl: PANEL, runnerImage: IMAGE, cloudnet }));

  /** Runs the script as `curl ... | sudo sh -s -- <args>` does on a machine nobody watches: no terminal, umask 077. */
  function run(args: string[], env: Record<string, string> = {}, o: RunOptions = {}) {
    fresh(o.with ?? [], o.without ?? []);
    const inner = [sh, "-c", 'umask 077 && exec sh -s -- "$@"', "sh", ...args];
    const res = spawnSync(setsid || sh, setsid ? inner : inner.slice(1), {
      input: scriptFor(o.cloudnet === undefined ? CLOUDNET : o.cloudnet),
      env: { PATH: bin, STUB_DIR: dir, TMPDIR: sys("tmp"), ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}`, stdout: `${res.stdout}`, calls: callsLog() };
  }

  /** Runs the script on a terminal, as an owner does who answers its question with `answer`. */
  function onTerminal(args: string[], env: Record<string, string>, answer: string) {
    fresh([], []);
    writeFileSync(path.join(dir, "install.sh"), scriptFor(CLOUDNET));
    const res = spawnSync(pty, ["-qec", `sh ${path.join(dir, "install.sh")} ${args.join(" ")}`, "/dev/null"], {
      input: answer,
      env: { PATH: bin, STUB_DIR: dir, TMPDIR: sys("tmp"), ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}`, calls: callsLog() };
  }

  const cloudnet = (...more: string[]) => ["--token", TOKEN, "--role", "cloudnet", ...more];
  const accepted = (...more: string[]) => cloudnet("--accept-eula", ...more);

  /** A refused run: exit 1, the text, nothing changed, no file made or changed under the temp root. */
  function refused(args: string[], env: Record<string, string>, text: string, o: RunOptions = {}) {
    const before = files();
    const res = run(args, env, o);
    expect(res.out).toContain(text);
    expect(res.status, res.out).toBe(1);
    expect(res.calls).not.toMatch(CHANGES);
    expect(files()).toEqual(before);
    return res;
  }

  describe("refuses a machine that is not one for a CloudNet node, before it changes anything", () => {
    it("1: not root", () => {
      refused(accepted(), { STUB_UID: "1000" }, "Run this as root (sudo).");
    });

    it.each([
      ["Debian 11", osRelease("debian", "11", "bullseye")],
      ["Ubuntu 20.04", osRelease("ubuntu", "20.04", "focal")],
      ["Ubuntu 21.10", osRelease("ubuntu", "21.10", "impish")],
      ["Debian testing, which has no version", osRelease("debian", null, "trixie")],
      ["Fedora", osRelease("fedora", "40", "")],
      ["a version that is not a number", osRelease("debian", "12x")],
      ["no codename", osRelease("debian", "12", "")],
      ["no os-release", null],
    ])("2: %s", (_what, release) => {
      if (release === null) rmSync(sys("etc/os-release"));
      else writeFileSync(sys("etc/os-release"), release);
      refused(accepted(), {}, "A CloudNet node needs Debian 12+ or Ubuntu 22.04+");
    });

    it.each([
      ["Debian 12", osRelease("debian", "12", "bookworm")],
      ["Debian 13", osRelease("debian", "13", "trixie")],
      ["Ubuntu 22.04", osRelease("ubuntu", "22.04", "jammy")],
      ["Ubuntu 24.04", osRelease("ubuntu", "24.04", "noble")],
      ["Ubuntu 22.10", osRelease("ubuntu", "22.10", "kinetic")],
    ])("2: takes %s", (_what, release) => {
      writeFileSync(sys("etc/os-release"), release);
      // The next check refuses: row 2 did not.
      refused(accepted(), { STUB_ARCH: "armhf" }, "A CloudNet node needs amd64 or arm64.");
    });

    it.each(["armhf", "i386", ""])("3: architecture %j", (arch) => {
      refused(accepted(), { STUB_ARCH: arch }, "A CloudNet node needs amd64 or arm64.");
    });

    it("3: takes arm64", () => {
      rmSync(sys("run/systemd/system"), { recursive: true });
      refused(accepted(), { STUB_ARCH: "arm64" }, "A CloudNet node needs systemd.");
    });

    it("4: no systemd", () => {
      rmSync(sys("run/systemd/system"), { recursive: true });
      refused(accepted(), {}, "A CloudNet node needs systemd.");
    });

    it("5: the panel's machine, with its words, not Docker's", () => {
      const res = refused(accepted(), { STUB_PS: "aethera-app ghcr.io/jaameypr/aethera-next:1.3.0\\n" }, "This is the panel's machine. A CloudNet node needs a machine of its own.", {
        with: ["docker"],
      });
      expect(res.out).not.toContain("Docker is installed");
    });

    it("6: a servers node's runner, with its words, not Docker's", () => {
      const res = refused(
        accepted(),
        { STUB_PS: "aethera-runner ghcr.io/jaameypr/aethera-runner:1.3.0\\nmc-1 itzg/minecraft-server\\n" },
        "This machine runs a servers node's runner. A CloudNet node needs a machine of its own.",
        { with: ["docker"] },
      );
      expect(res.out).not.toContain("Docker is installed");
    });

    it("7: Docker, on PATH or as a unit", () => {
      const text = "Docker is installed: its published ports bypass the firewall. A CloudNet node runs on a machine without Docker.";
      refused(accepted(), { STUB_PS: "web nginx\\n" }, text, { with: ["docker"] });
      refused(accepted(), { STUB_DOCKER_UNIT: "1" }, text);
    });

    it("8: CloudNet installed already", () => {
      mkdirSync(sys("etc/aethera-runner"));
      writeFileSync(sys("etc/aethera-runner/cloudnet.json"), "{}");
      refused(accepted(), {}, "CloudNet is installed here already.");
    });

    it.each([
      ["etc/aethera-runner", "dir"],
      ["var/lib/aethera-runner", "dir"],
      ["var/lib/aethera/cloudnet-helper", "dir"],
      ["opt/cloudnet", "dir"],
      ["usr/local/bin/aethera-runner", "file"],
      ["etc/systemd/system/cloudnet.service", "file"],
      ["etc/systemd/system/aethera-runner.service", "file"],
      ["etc/systemd/system/aethera-cloudnet-helper.socket", "file"],
      ["etc/systemd/system/aethera-cloudnet-helper@.service", "file"],
    ])("what an install makes, there before: %s", (at, kind) => {
      if (kind === "dir") mkdirSync(sys(at), { recursive: true });
      else writeFileSync(sys(at), "");
      refused(accepted(), {}, `${sys(at)} is there already`);
    });

    it.each(["aethera-runner", "cloudnet"])("the user or group %s, there before", (name) => {
      refused(accepted(), { STUB_GETENT: name }, `The user or group ${name} is there already.`);
    });

    it.each([
      [{ STUB_FIREWALLD: "1" }, "firewalld is active. The CloudNet install uses ufw and does not run beside another firewall."],
      [{ STUB_FIREWALLD_ENABLED: "1" }, "firewalld is enabled: it would start at the next boot. The CloudNet install uses ufw and does not run beside another firewall."],
      [{ STUB_NFTABLES_ENABLED: "1" }, "nftables.service is enabled: at boot it loads rules of its own, which may flush ufw's. The CloudNet install does not run beside it"],
      [{ STUB_DPKG_INSTALLED: "netfilter-persistent" }, "netfilter-persistent is installed, which ufw's package breaks"],
      [{ STUB_DPKG_INSTALLED: "iptables-persistent" }, "iptables-persistent is installed, which ufw's package breaks"],
    ])("9: another firewall (%j)", (env, text) => {
      refused(accepted(), env, text);
    });

    it("10: ufw active, or with a rule", () => {
      const text = "ufw has rules already. The CloudNet install sets the firewall up on a fresh machine.";
      mkdirSync(path.join(dir, "ufw-stub"));
      writeFileSync(path.join(dir, "ufw-stub", "active"), "");
      refused(accepted(), {}, text, { with: ["ufw"] });
      rmSync(path.join(dir, "ufw-stub", "active"));
      writeFileSync(path.join(dir, "ufw-stub", "rules"), "ufw allow 22/tcp\n");
      refused(accepted(), {}, text, { with: ["ufw"] });
    });

    it("an apt source of Adoptium's of someone else's", () => {
      writeFileSync(sys("etc/apt/sources.list.d/temurin.list"), "deb https://packages.adoptium.net/artifactory/deb bookworm main\n");
      refused(accepted(), {}, `${sys("etc/apt/sources.list.d/temurin.list")} names Adoptium's repository already.`);
    });

    it("12: less than 4 GiB free on /opt, or df says nothing, and before sshd -T", () => {
      let res = refused(accepted(), { STUB_FREE_KB: String(4 * 1024 * 1024 - 1) }, `CloudNet needs 4 GiB free on ${sys("opt")}.`);
      expect(res.calls.split("\n")).toContain(`df -Pk ${sys("opt")}`);
      expect(res.calls).not.toMatch(/^sshd/m);
      res = refused(accepted(), { STUB_DF_NONE: "1" }, `CloudNet needs 4 GiB free on ${sys("opt")}, and df does not say how much is.`);
      expect(res.calls).not.toMatch(/^sshd/m);
    });

    it.each([
      ["no SSH server", {}, ["sshd"], "No SSH server found. The CloudNet install keeps SSH open and must know its port."],
      ["sshd -T failing", { STUB_SSHD_FAIL: "1" }, [], "sshd -T does not say SSH's port: The CloudNet install changes nothing."],
      ["sshd -T without a port", { STUB_SSH_PORTS: "" }, [], "sshd -T does not say SSH's port: The CloudNet install changes nothing."],
      [
        "more than 16 SSH ports",
        { STUB_SSH_PORTS: Array.from({ length: 17 }, (_, i) => 2200 + i).join(" ") },
        [],
        "SSH listens on more than 16 ports. The CloudNet install keeps at most 16 SSH ports open.",
      ],
    ])("11: %s", (_what, env, without, text) => {
      refused(accepted(), env, text, { without });
    });

    it("the proxy's port is SSH's", () => {
      refused(accepted(), { STUB_SSH_PORTS: "22 25565" }, "The proxy port 25565 is SSH's. Give the proxy another port (--proxy-port).");
      refused(accepted("--proxy-port", "2222"), { STUB_SSH_PORTS: "2222" }, "The proxy port 2222 is SSH's.");
    });

    it.each(["1023", "1410", "2812", "51820", "65536", "0", "025565", "x25565", "25565 ", "-1"])("13: the proxy port %j, before any other check", (port) => {
      const res = refused(accepted("--proxy-port", port), { STUB_UID: "1000" }, "The proxy port must be from 1024 to 65535 and not 1410, 2812 or 51820.");
      expect(res.calls).toBe("");
    });
  });

  describe("its options", () => {
    it.each([
      ["--data-dir", "/srv/run"],
      ["--backup-dir", "/srv/backup"],
      ["--yes"],
      ["--firewall"],
      ["--update"],
      ["--uninstall"],
      ["--allowed-images", "ghcr.io/me/mc"],
      ["--server-hardening"],
      ["--routing-subnet", "10.214.0.0/16"],
    ])("refuses %s with --role cloudnet, before anything", (...option) => {
      const res = refused(accepted(...option), {}, `${option[0]} is not for a CloudNet node.`);
      expect(res.calls).toBe("");
    });

    it("refuses no token, or not one the panel makes", () => {
      refused(["--role", "cloudnet", "--accept-eula"], {}, "No install token given, or not one the panel makes.");
      refused(["--role", "cloudnet", "--token", "short"], {}, "No install token given, or not one the panel makes.");
    });

    it("refuses another role", () => {
      refused(["--token", TOKEN, "--role", "servers"], {}, "--role takes cloudnet, for a CloudNet node; a servers node takes no --role.");
    });

    it("refuses --accept-eula and --proxy-port without --role cloudnet", () => {
      refused(["--token", TOKEN, "--accept-eula"], {}, "--accept-eula is for a CloudNet node (--role cloudnet).");
      refused(["--token", TOKEN, "--proxy-port", "25570"], {}, "--proxy-port is for a CloudNet node (--role cloudnet).");
    });

    it("refuses --role cloudnet in a build without a CloudNet runner", () => {
      refused(accepted(), {}, "This panel build cannot install CloudNet nodes.", { cloudnet: null });
    });

    it("refuses a CA certificate it cannot read", () => {
      refused(accepted("--ca-cert", path.join(dir, "missing.pem")), {}, `Cannot read the CA certificate ${path.join(dir, "missing.pem")}`);
    });
  });

  describe("the servers install on a CloudNet node", () => {
    const text = "This machine is a CloudNet node. A servers node needs a machine of its own.";

    it("is refused by the role file, first, in every mode", () => {
      mkdirSync(sys("etc/aethera-runner"));
      writeFileSync(sys("etc/aethera-runner/role"), "cloudnet\n");
      for (const args of [["--token", TOKEN], ["--update"], ["--uninstall"], ["--firewall"], ["--firewall-off"]]) {
        const res = refused(args, { STUB_UID: "1000" }, text);
        // Before its own checks: root is asked after.
        expect(res.calls).toBe("");
      }
    });

    it("is refused by the runner's unit", () => {
      writeFileSync(sys("etc/systemd/system/aethera-runner.service"), "[Unit]\n");
      refused(["--token", TOKEN], {}, text);
    });

    it("is not refused by a role file that names another role", () => {
      mkdirSync(sys("etc/aethera-runner"));
      writeFileSync(sys("etc/aethera-runner/role"), "cloudnetx\n");
      const res = run(["--token", TOKEN], { STUB_UID: "1000" });
      expect(res.out).not.toContain(text);
      expect(res.out).toContain("Run this as root");
    });
  });

  describe("the EULA", () => {
    it("passes every check on a fresh machine, with --accept-eula", () => {
      const res = run(accepted());
      expect(res.out).toContain("EULA accepted (--accept-eula)");
      expect(res.out).toContain("SSH listens on port(s) 22: they stay open, and the proxy's port 25565/tcp.");
      expect(res.out).not.toContain("refused");
    });

    it("takes a ufw that is installed but has no rule and is off, and Adoptium's source as the install writes it", () => {
      mkdirSync(path.join(dir, "ufw-stub"));
      writeFileSync(sys("etc/apt/sources.list.d/adoptium.list"), "deb [signed-by=" + sys("etc/apt/keyrings") + "/adoptium.asc] https://packages.adoptium.net/artifactory/deb bookworm main\n");
      const res = run(accepted("--proxy-port", "25570"), {}, { with: ["ufw"] });
      expect(res.out).toContain("SSH listens on port(s) 22: they stay open, and the proxy's port 25570/tcp.");
      expect(res.out).toContain("EULA accepted (--accept-eula)");
    });

    it("without --accept-eula and without a terminal, is refused", () => {
      refused(cloudnet(), {}, "Accept the Minecraft EULA: run again with --accept-eula, or in a terminal.");
    });

    it.skipIf(!terminal)("asked on a terminal, once, and answered no, is refused", () => {
      const before = files();
      const res = onTerminal(cloudnet(), {}, "n\n");
      expect(res.out).toContain("Do you accept the Minecraft EULA (https://aka.ms/MinecraftEULA)? [y/N]");
      expect(res.out.split("[y/N]").length - 1).toBe(1);
      expect(res.out).toContain("The EULA was not accepted. Nothing was changed.");
      expect(res.status).toBe(1);
      expect(res.calls).not.toMatch(CHANGES);
      expect(files()).toEqual(before);
    });
  });
});
