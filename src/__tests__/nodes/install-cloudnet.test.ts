import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { parseCloudnetConfig } from "@/host/cloudnet/config";
import { MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset, manifestText } from "@/host/protocol/release";
import { ADOPTIUM_KEY, CLOUDNET_FILES } from "@/lib/nodes/cloudnet-pins";
import { installScript, type CloudnetInstall } from "@/lib/nodes/install-script";
import { CLOUDNET_FUNCTIONS, cloudnetFunctions } from "@/lib/nodes/install-cloudnet";

// The install script's CloudNet part (--role cloudnet), run by `sh` with its
// system paths under a temp folder and the tools it asks on PATH as stubs:
// what it refuses before it changes anything, the nine steps of its install
// and the undo when one fails. The real thing on a fresh
// Debian 12 and Ubuntu 24.04: cloudnet.docker.test.ts.

const IMAGE = `ghcr.io/jaameypr/aethera-runner:1.2.3@sha256:${"b".repeat(64)}`;
const TOKEN = "A".repeat(43);
const PANEL = "https://panel.example.com";
const RUNNER_VERSION = "1.4.0";
const keys = generateKeyPairSync("ed25519");
const RELEASE_KEY = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/**
 * The CloudNet runner of a test's release: it enrolls with the install
 * token it is given in its environment, as the real one does, and says its
 * version.
 */
const FAKE_RUNNER = [
  "#!/bin/sh",
  'echo "aethera-runner $*" >> "$STUB_DIR/calls.log"',
  'case "$1" in',
  "  enroll)",
  '    if [ -n "${STUB_ENROLL_REFUSED:-}" ]; then echo "[aethera] Enrollment refused: the install token has expired." >&2; exit 1; fi',
  `    [ "$AETHERA_INSTALL_TOKEN" = "${TOKEN}" ] || { echo "[aethera] No install token." >&2; exit 1; }`,
  '    [ -d "$AETHERA_RUNNER_STATE" ] || exit 4',
  '    : > "$AETHERA_RUNNER_STATE/runner.json"',
  '    echo "[aethera] Enrolled as node n-1."',
  "    ;;",
  `  version) echo '{"version":"${RUNNER_VERSION}"}' ;;`,
  "esac",
  "",
].join("\n");
const FAKE_RUNNER_ARM64 = FAKE_RUNNER.replace("#!/bin/sh\n", "#!/bin/sh\n# arm64\n");
const RUNNER_SHA = sha256(FAKE_RUNNER);
const RUNNER_SHA_ARM64 = sha256(FAKE_RUNNER_ARM64);

/** A zip of one file, stored: CloudNet.zip, as unzip reads it. */
function storedZip(name: string, data: Buffer): Buffer {
  const file = Buffer.from(name);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(10, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(10, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(file.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + file.length, 12);
  end.writeUInt32LE(local.length + file.length + data.length, 16);
  return Buffer.concat([local, file, data, central, file, end]);
}
const LAUNCHER = Buffer.from("fake launcher.jar\n");
/** The test's CloudNet files, by name: the script's pins are rewritten to them. */
const FAKE_FILES: Record<string, Buffer> = Object.fromEntries(
  CLOUDNET_FILES.map((f) => [f.name, f.to.startsWith("zip:") ? storedZip(f.to.slice("zip:".length), LAUNCHER) : Buffer.from(`fake ${f.name}\n`)]),
);

/** The units, as Task 16 has them, with S4's SuccessExitStatus and PR A's helper lines. */
const cloudnetUnit = (java: string) => `[Unit]
Description=CloudNet node (Aethera)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=cloudnet
Group=cloudnet
WorkingDirectory=/opt/cloudnet
RuntimeDirectory=cloudnet
RuntimeDirectoryMode=0700
Environment=CLOUDNET_CONFIG_LISTENERS=127.0.0.1%%1410 CLOUDNET_CONFIG_HOSTADDRESS=127.0.0.1 CLOUDNET_CONFIG_IPWHITELIST=127.0.0.1 CLOUDNET_CONFIG_JVMCOMMAND=${java}
ExecStartPre=/usr/bin/mkfifo -m 0600 /run/cloudnet/console
ExecStart=/bin/sh -c 'exec 3<>/run/cloudnet/console; exec "$0" -Xms128M -Xmx128M -XX:+UseZGC -XX:+PerfDisableSharedMem -XX:+ExitOnOutOfMemoryError -jar launcher.jar <&3 3<&-' ${java}
Restart=on-failure
RestartSec=10
SuccessExitStatus=143
TimeoutStopSec=90
LimitNOFILE=65535
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/opt/cloudnet
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
SystemCallArchitectures=native
InaccessiblePaths=-/var/run/docker.sock -/run/docker.sock -/var/lib/aethera-runner

[Install]
WantedBy=multi-user.target
`;
/** `extra`: the CA's environment line, with --ca-cert. */
const runnerUnit = (extra: string) => `[Unit]
Description=Aethera runner (CloudNet node)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=aethera-runner
Group=aethera-runner
Environment=AETHERA_RUNNER_STATE=/var/lib/aethera-runner${extra}
ExecStart=/usr/local/bin/aethera-runner run
Restart=always
RestartSec=5
UMask=0077
MemoryMax=256M
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/aethera-runner
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
SystemCallArchitectures=native
SystemCallFilter=@system-service
InaccessiblePaths=-/var/run/docker.sock -/run/docker.sock -/run/containerd

[Install]
WantedBy=multi-user.target
`;
const HELPER_SOCKET = `[Unit]
Description=Aethera CloudNet helper socket

[Socket]
ListenStream=/run/aethera-cloudnet-helper.sock
SocketUser=root
SocketGroup=aethera-runner
SocketMode=0660
Accept=yes
MaxConnections=2

[Install]
WantedBy=sockets.target
`;
const HELPER_SERVICE = `[Unit]
Description=Aethera CloudNet helper

[Service]
Type=simple
ExecStart=/usr/local/bin/aethera-runner helper %i
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=90
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/aethera/cloudnet-helper /etc/ufw /run
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW
RestrictAddressFamilies=AF_UNIX AF_NETLINK AF_INET AF_INET6
SystemCallArchitectures=native
`;

const CLOUDNET: CloudnetInstall = {
  version: RUNNER_VERSION,
  sha256: { amd64: RUNNER_SHA, arm64: RUNNER_SHA_ARM64 },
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
  // CloudNet's REST path, in a message: no file.
  "/api/v3/node",
  "/dev/null",
  "/usr/sbin/nologin",
  "/bin/sh",
  "/usr/bin/mkfifo",
  "/run/aethera-cloudnet-helper.sock",
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/run/containerd",
  "/bin/java",
  "/run",
];

const DEBIAN_12 = 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\nVERSION_CODENAME=bookworm\nID=debian\n';
const osRelease = (id: string, version: string | null, codename = "bookworm") =>
  `NAME="${id}"\n${version === null ? "" : `VERSION_ID="${version}"\n`}VERSION_CODENAME=${codename}\nID=${id}\n`;

/** The machine's own tools on PATH; every other name there is a stub. */
const LINKS = [
  "sh", "grep", "sed", "awk", "cat", "cp", "mv", "rm", "mkdir", "rmdir", "chmod", "tr", "cut", "head", "tail", "wc", "dirname", "basename",
  "readlink", "date", "mktemp", "cmp", "openssl", "sha256sum", "unzip", "timeout",
];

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
  // A package's status: installed for those in STUB_DPKG_INSTALLED, unknown for the rest.
  "dpkg-query": [
    "for p; do :; done",
    'case " ${STUB_DPKG_INSTALLED:-} " in *" $p "*) printf "installed"; exit 0 ;; esac',
    'echo "dpkg-query: no packages found matching $p" >&2; exit 1',
  ],
  // ps -a: STUB_PS's lines, each "<name> <image>".
  docker: ['case "$1" in ps) printf "%b" "${STUB_PS:-}" ;; *) exit 1 ;; esac'],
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
  dpkg: [
    'case "$1" in',
    '  --print-architecture) echo "${STUB_ARCH-amd64}" ;;',
    // The package's files: its java, unless STUB_NO_JAVA.
    '  -L) [ "$2" = temurin-25-jre ] || exit 1',
    '    j="$STUB_DIR/root/usr/lib/jvm/temurin-25-jre-amd64"',
    '    echo "$j"; [ -n "${STUB_NO_JAVA:-}" ] || echo "$j/bin/java"; echo "$j/bin/jfr" ;;',
    "  *) exit 1 ;;",
    "esac",
  ],
  // Installing ufw puts its stub on PATH and its defaults (STUB_UFW_DEFAULTS,
  // or IPV6=yes) where they are missing; temurin-25-jre its java. update
  // notes whether Adoptium's source is there.
  "apt-get": [
    'case "$*" in',
    "  *install*ufw*)",
    '    cp "$STUB_DIR/kit/ufw" "$STUB_DIR/bin/ufw"',
    '    mkdir -p "$STUB_DIR/root/etc/ufw" "$STUB_DIR/root/etc/default"',
    '    if [ ! -f "$STUB_DIR/root/etc/default/ufw" ]; then',
    '      if [ -n "${STUB_UFW_DEFAULTS:-}" ]; then printf "%b" "$STUB_UFW_DEFAULTS"; else printf "IPV6=yes\\nDEFAULT_INPUT_POLICY=\\"DROP\\"\\n"; fi > "$STUB_DIR/root/etc/default/ufw"',
    "    fi ;;",
    "  *install*temurin-25-jre*)",
    '    j="$STUB_DIR/root/usr/lib/jvm/temurin-25-jre-amd64/bin"; mkdir -p "$j"; printf "#!/bin/sh\\n" > "$j/java"; chmod 0755 "$j/java" ;;',
    '  update*) if [ -f "$STUB_DIR/root/etc/apt/sources.list.d/adoptium.list" ]; then echo "  has adoptium.list" >> "$STUB_DIR/calls.log"; fi ;;',
    "esac",
  ],
  systemctl: [
    'case "$*" in',
    '  "cat docker.service") [ -n "${STUB_DOCKER_UNIT:-}" ] || { echo "No files found for docker.service." >&2; exit 1; } ;;',
    '  *is-active*firewalld*) [ -n "${STUB_FIREWALLD:-}" ] || exit 3 ;;',
    '  *is-enabled*firewalld*) [ -n "${STUB_FIREWALLD_ENABLED:-}" ] || exit 1 ;;',
    '  *is-enabled*nftables.service*) [ -n "${STUB_NFTABLES_ENABLED:-}" ] || exit 1 ;;',
    "  daemon-reload) ;;",
    // CloudNet starts (its runtime folder, where its console is), unless STUB_CLOUDNET_DEAD.
    '  "enable --now cloudnet.service aethera-cloudnet-helper.socket")',
    '    mkdir -p "$STUB_DIR/root/run/cloudnet"',
    '    [ -n "${STUB_CLOUDNET_DEAD:-}" ] || : > "$STUB_DIR/cloudnet-up" ;;',
    // The runner has its session with the panel, unless STUB_NO_SESSION: session-ok holds its version.
    '  "enable --now aethera-runner.service")',
    `    [ -n "\${STUB_NO_SESSION:-}" ] || printf "%s" "\${STUB_SESSION_VERSION:-${RUNNER_VERSION}}" > "$STUB_DIR/root/var/lib/aethera-runner/session-ok" ;;`,
    '  "disable --now cloudnet.service") rm -f "$STUB_DIR/cloudnet-up" ;;',
    '  "disable --now "* | "stop "*) ;;',
    "  *) exit 1 ;;",
    "esac",
  ],
  // ufw, its state in $STUB_DIR/ufw-stub: active (there or not) and rules (as
  // show added prints them). STUB_UFW_FAIL is a call it fails. allow notes
  // the IPV6 line of ufw's defaults it saw.
  ufw: [
    's="$STUB_DIR/ufw-stub"',
    'mkdir -p "$s"',
    '[ -f "$s/rules" ] || : > "$s/rules"',
    'if [ -n "${STUB_UFW_FAIL:-}" ] && [ "$*" = "$STUB_UFW_FAIL" ]; then echo "ERROR: problem running ufw-init" >&2; exit 1; fi',
    'case "$*" in',
    '  status*) if [ -f "$s/active" ]; then echo "Status: active"; else echo "Status: inactive"; fi ;;',
    "  \"show added\") echo \"Added user rules (see 'ufw status' for running firewall):\"; if [ -s \"$s/rules\" ]; then cat \"$s/rules\"; else echo \"(None)\"; fi ;;",
    '  "allow "*)',
    '    l=$(grep "^IPV6=" "$STUB_DIR/root/etc/default/ufw" 2>/dev/null | tail -n 1); echo "  has ${l:-no IPV6 line}" >> "$STUB_DIR/calls.log"',
    "    if [ \"${3:-}\" = comment ]; then echo \"ufw allow $2 comment '$4'\" >> \"$s/rules\"; else echo \"ufw allow $2\" >> \"$s/rules\"; fi",
    '    echo "Rule added" ;;',
    '  "default "*) echo "Default $3 policy changed to \'$2\'" ;;',
    '  "--force enable") : > "$s/active"; echo "Firewall is active and enabled on system startup" ;;',
    '  "--force disable") rm -f "$s/active"; echo "Firewall stopped and disabled on system startup" ;;',
    '  "--force reset") rm -f "$s/active"; : > "$s/rules"; echo "Resetting all rules to installed defaults." ;;',
    '  *) echo "ERROR: Invalid syntax" >&2; exit 1 ;;',
    "esac",
  ],
  // getent passwd|group <name>: there for the names in STUB_GETENT and the users useradd made.
  getent: [
    'case " ${STUB_GETENT:-} " in *" $2 "*) echo "$2:x:999:999::/nonexistent:/usr/sbin/nologin"; exit 0 ;; esac',
    'grep -qx "$2" "$STUB_DIR/users" 2>/dev/null || exit 2',
    'echo "$2:x:998:998::/nonexistent:/usr/sbin/nologin"',
  ],
  // The user is the last argument.
  useradd: ['for name; do :; done', 'echo "$name" >> "$STUB_DIR/users"'],
  userdel: ['[ -f "$STUB_DIR/users" ] || exit 6', 'grep -vx "$1" "$STUB_DIR/users" > "$STUB_DIR/users.new" || true', 'mv "$STUB_DIR/users.new" "$STUB_DIR/users"'],
  // runuser -u <user> [-w <names>] -- <command>: runs it as this user; notes
  // that the install token, or a CA for the runner, is in its environment
  // (never the token itself).
  runuser: [
    '[ "$1" = -u ] || exit 1',
    "shift 2",
    '[ "$1" != -w ] || shift 2',
    '[ "$1" != -- ] || shift',
    '[ -z "${AETHERA_INSTALL_TOKEN:-}" ] || echo "  token set" >> "$STUB_DIR/calls.log"',
    '[ -z "${NODE_EXTRA_CA_CERTS:-}" ] || echo "  extra CA $NODE_EXTRA_CA_CERTS" >> "$STUB_DIR/calls.log"',
    'exec "$@"',
  ],
  // As root, chown gives CloudNet's folder to its user; the test's user keeps it.
  chown: ["true"],
  // ss -Hltn: sshd on each of STUB_SSH_PORTS, and CloudNet's two ports on
  // 127.0.0.1, IPv4-mapped as Java binds them, once it runs (unless
  // STUB_NO_REST); STUB_SS_WIDE adds its REST port on every address.
  ss: [
    '[ "$*" = -Hltn ] || exit 1',
    'for port in ${STUB_SSH_PORTS-22}; do echo "LISTEN 0      128          0.0.0.0:$port      0.0.0.0:*"; done',
    'if [ -f "$STUB_DIR/cloudnet-up" ] && [ -z "${STUB_NO_REST:-}" ]; then',
    '  echo "LISTEN 0      4096   [::ffff:127.0.0.1]:1410               *:*"',
    '  echo "LISTEN 0      50     [::ffff:127.0.0.1]:2812               *:*"',
    '  [ -z "${STUB_SS_WIDE:-}" ] || echo "LISTEN 0      50                     *:2812               *:*"',
    "fi",
  ],
  journalctl: ['echo "-- No entries --"'],
  // curl: the release's files and CloudNet's from the test's folder; CloudNet's
  // REST API answers as the spike saw it: auth 200 once the user was typed
  // into the console with the password curl was given on stdin, the node
  // 200 once its scope was too (STUB_AUTH_FAIL, STUB_NODE_403: never;
  // STUB_SCOPE_DROPPED: CloudNet drops the first scope line). The token is
  // STUB_TOKEN, if set.
  curl: [
    "out=; url=; cfg=",
    "while [ $# -gt 0 ]; do",
    '  case "$1" in',
    "    -o) out=$2; shift 2 ;;",
    '    -K) if [ "$2" = - ]; then cfg=$(cat); echo "  config on stdin" >> "$STUB_DIR/calls.log"; fi; shift 2 ;;',
    "    -w | -X | -H | --data | --max-filesize | --retry | --max-time | --proto) shift 2 ;;",
    "    -*) shift ;;",
    "    *) url=$1; shift ;;",
    "  esac",
    "done",
    'console="$STUB_DIR/root/run/cloudnet/console"',
    'case "$url" in',
    `  ${PANEL}/test/cloudnet/*) f="$STUB_DIR/release/\${url##*/}" ;;`,
    '  https://*) f="$STUB_DIR/files/${url##*/}" ;;',
    "  http://127.0.0.1:2812/api/v3/auth)",
    '    pw=$(printf "%s\\n" "$cfg" | sed -n "s/^user = \\"aethera:\\(.*\\)\\"$/\\1/p")',
    '    if [ -z "${STUB_AUTH_FAIL:-}" ] && [ -n "$pw" ] && grep -qx "rest user create aethera $pw" "$console" 2>/dev/null; then',
    '      printf \'{"accessToken":{"token":"%s","expiresIn":43199981},"refreshToken":{"token":"r","expiresIn":259199989},"scopes":[]}\' "${STUB_TOKEN-tok-ok}" > "$out"; printf 200',
    '    else : > "$out"; printf 401; fi',
    "    exit 0 ;;",
    "  http://127.0.0.1:2812/api/v3/node)",
    '    tok=$(printf "%s\\n" "$cfg" | sed -n "s/^header = \\"Authorization: Bearer \\(.*\\)\\"$/\\1/p")',
    '    scoped=$(grep -cx "rest user aethera add scope global:admin" "$console" 2>/dev/null)',
    '    if [ -n "${STUB_SCOPE_DROPPED:-}" ]; then scoped=$((scoped - 1)); fi',
    '    if [ -z "${STUB_NODE_403:-}" ] && [ "$tok" = tok-ok ] && [ "${scoped:-0}" -gt 0 ]; then printf 200; else printf 403; fi',
    "    exit 0 ;;",
    "  *) exit 6 ;;",
    "esac",
    '[ -f "$f" ] || { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }',
    'cp "$f" "$out"',
  ],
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
    expect(filled).toContain(`\nCN_RUNNER_SHA256_AMD64='${RUNNER_SHA}'\n`);
    expect(filled).toContain(`\nCN_RUNNER_SHA256_ARM64='${RUNNER_SHA_ARM64}'\n`);
    expect(filled).toContain(`<<'AETHERA_RELEASE_KEY'\n${RELEASE_KEY}AETHERA_RELEASE_KEY\n`);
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
  let realInstall: string;
  beforeAll(() => {
    realInstall = where("install");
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
  const mode = (at: string) => statSync(at).mode & 0o777;

  /** The test release: both executables, the manifest of `version` and `sha256`, signed with `key`. */
  function release({ version = RUNNER_VERSION, sha256: pins = CLOUDNET.sha256, key = keys.privateKey } = {}) {
    const at = path.join(dir, "release");
    mkdirSync(at, { recursive: true });
    writeFileSync(path.join(at, cloudnetAsset("amd64")), FAKE_RUNNER);
    writeFileSync(path.join(at, cloudnetAsset("arm64")), FAKE_RUNNER_ARM64);
    const manifest = manifestText(version, pins);
    writeFileSync(path.join(at, MANIFEST_NAME), manifest);
    writeFileSync(path.join(at, SIGNATURE_NAME), sign(null, Buffer.from(manifest), key));
  }
  /** The script with its system paths under the temp folder, every one of them. */
  function rewrite(script: string) {
    let out = FIREWALL_PATHS.reduce((done, p) => done.replaceAll(p, root + p), script);
    for (const [name, at] of CN_PATHS) {
      const line = `\n${name}=${at}\n`;
      expect(out, name).toContain(line);
      out = out.replace(line, `\n${name}=${root}${at}\n`);
    }
    // CloudNet's files are the test's: their pins are.
    for (const f of CLOUDNET_FILES) {
      expect(out.split(f.sha256).length, f.name).toBe(2);
      out = out.replace(f.sha256, sha256(FAKE_FILES[f.name]));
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
    // As root, install gives what it makes to -o and -g; the test's user keeps it.
    writeFileSync(
      path.join(kit, "install"),
      [
        "#!/bin/sh",
        'echo "install $*" >> "$STUB_DIR/calls.log"',
        "skip=",
        "n=$#",
        "for a; do",
        '  if [ -n "$skip" ]; then skip=; elif [ "$a" = -o ] || [ "$a" = -g ]; then skip=1; else set -- "$@" "$a"; fi',
        "done",
        'shift "$n"',
        `exec ${realInstall} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(path.join(kit, "install"), 0o755);
    release();
    mkdirSync(path.join(dir, "files"));
    for (const [name, data] of Object.entries(FAKE_FILES)) writeFileSync(path.join(dir, "files", name), data);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** PATH for a run: the links and the stubs, with the optional ones in `with` and without those in `without`; calls.log starts empty. */
  function fresh(withStubs: string[], without: string[]) {
    rmSync(bin, { recursive: true, force: true });
    mkdirSync(bin);
    for (const [tool, found] of linked) if (!without.includes(tool)) symlinkSync(found, path.join(bin, tool));
    for (const name of [...Object.keys(STUBS), "install"]) {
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
  describe("the install", () => {
    const JAVA = "/usr/lib/jvm/temurin-25-jre-amd64/bin/java";
    const UNITS = ["cloudnet.service", "aethera-runner.service", "aethera-cloudnet-helper.socket", "aethera-cloudnet-helper@.service"];
    /** A file of the install, with the temp root taken out of it. */
    const read = (at: string) => readFileSync(sys(at), "utf-8").replaceAll(root, "");
    const users = () => (existsSync(path.join(dir, "users")) ? readFileSync(path.join(dir, "users"), "utf-8").split("\n").filter(Boolean) : []);
    const ufwState = () => ({
      active: existsSync(path.join(dir, "ufw-stub", "active")),
      rules: existsSync(path.join(dir, "ufw-stub", "rules")) ? readFileSync(path.join(dir, "ufw-stub", "rules"), "utf-8") : "",
    });
    /** The index of the first line of calls that holds `part` (that starts with it, after a "^"), which must be there. */
    function at(calls: string, part: string) {
      const found = calls
        .split("\n")
        .findIndex((line) => (part.startsWith("^") ? line.startsWith(part.slice(1)) : line.includes(part)));
      expect(found, part).toBeGreaterThanOrEqual(0);
      return found;
    }
    function inOrder(calls: string, parts: string[]) {
      const found = parts.map((part) => at(calls, part));
      expect(found).toEqual([...found].sort((a, b) => a - b));
    }

    /** A failed install, undone: nothing of its own is left (no unit, user, folder, role file, runner or temp folder). */
    function undone(res: { status: number | null; out: string; calls: string }, step: number) {
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain(`The install stopped at step ${step} of 9. Undoing what it did...`);
      expect(res.out).toContain("Undone. What apt installed stays (Java, ufw and the rest), and Adoptium's apt source.");
      expect(res.out).not.toContain("Done: this node shows as online");
      for (const part of [
        "etc/aethera-runner",
        "var/lib/aethera-runner",
        "var/lib/aethera",
        "opt/cloudnet",
        "usr/local/bin/aethera-runner",
        ...UNITS.map((unit) => `etc/systemd/system/${unit}`),
      ]) {
        expect(existsSync(sys(part)), part).toBe(false);
      }
      expect(users()).toEqual([]);
      expect(readdirSync(sys("tmp"))).toEqual([]);
      for (const unit of ["aethera-runner.service", "cloudnet.service", "aethera-cloudnet-helper.socket"]) {
        expect(res.calls.split("\n")).toContain(`systemctl disable --now ${unit}`);
      }
    }

    it("installs in nine steps, in order, and waits until the node had a session with the panel", () => {
      const res = run(accepted());
      expect(res.out).toContain("Done: this node shows as online in the panel.");
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("EULA accepted (--accept-eula)");
      expect(res.out).toContain("SSH listens on port(s) 22: they stay open, and the proxy's port 25565/tcp.");
      expect(res.out).toContain("[aethera] Enrolled as node n-1.");
      inOrder(res.calls, [
        "apt-get update -qq",
        "apt-get install -y -qq --no-install-recommends ca-certificates curl openssl libatomic1 ufw unzip iproute2",
        `curl -fsSL --proto =https --tlsv1.2 --retry 3 --max-filesize 400M -o ${sys("tmp")}`,
        `${PANEL}/test/cloudnet/aethera-runner-cloudnet-linux-amd64`,
        `${PANEL}/test/cloudnet/aethera-runner-cloudnet.manifest`,
        `${PANEL}/test/cloudnet/aethera-runner-cloudnet.manifest.sig`,
        `install -m 0755 -o root -g root ${sys("tmp")}`,
        `useradd --system --user-group --shell /usr/sbin/nologin --home-dir ${sys("var/lib/aethera-runner")} --no-create-home aethera-runner`,
        `useradd --system --user-group --shell /usr/sbin/nologin --home-dir ${sys("opt/cloudnet")} --no-create-home cloudnet`,
        `install -d -m 0700 -o aethera-runner -g aethera-runner ${sys("var/lib/aethera-runner")}`,
        `install -d -m 0755 -o root -g root ${sys("var/lib/aethera/cloudnet-helper")}`,
        `install -d -m 0750 -o cloudnet -g cloudnet ${sys("opt/cloudnet")}`,
        `runuser -u aethera-runner -w AETHERA_INSTALL_TOKEN,AETHERA_RUNNER_STATE,NODE_EXTRA_CA_CERTS -- ${sys("usr/local/bin/aethera-runner")} enroll --panel ${PANEL}`,
        "  token set",
        `^aethera-runner enroll --panel ${PANEL}`,
        "apt-get install -y -qq --no-install-recommends temurin-8-jre temurin-17-jre temurin-21-jre temurin-25-jre",
        "dpkg -L temurin-25-jre",
        ...CLOUDNET_FILES.map((f) => f.url),
        `chown -R cloudnet:cloudnet ${sys("opt/cloudnet")}`,
        "systemctl daemon-reload",
        "systemctl enable --now cloudnet.service aethera-cloudnet-helper.socket",
        "ss -Hltn",
        `runuser -u cloudnet -- timeout 10 sh -c cat >> "$0" ${sys("run/cloudnet/console")}`,
        "http://127.0.0.1:2812/api/v3/auth",
        "http://127.0.0.1:2812/api/v3/node",
        `install -m 0600 -o aethera-runner -g aethera-runner ${sys("tmp")}`,
        "ufw default deny incoming",
        "ufw default allow outgoing",
        "ufw allow 22/tcp comment aethera-ssh",
        "ufw allow 25565/tcp comment aethera-proxy",
        "ufw --force enable",
        `${sys("etc/aethera-runner/cloudnet.json")}`,
        "systemctl enable --now aethera-runner.service",
      ]);
      // Adoptium's source is there for the second update.
      const lines = res.calls.split("\n");
      expect(lines.filter((line) => line === "apt-get update -qq")).toHaveLength(2);
      expect(lines[lines.lastIndexOf("apt-get update -qq") + 1]).toBe("  has adoptium.list");
      expect(read("etc/apt/keyrings/adoptium.asc")).toBe(`${ADOPTIUM_KEY}\n`);
      expect(read("etc/apt/sources.list.d/adoptium.list")).toBe(
        "deb [signed-by=/etc/apt/keyrings/adoptium.asc] https://packages.adoptium.net/artifactory/deb bookworm main\n",
      );

      // The token is in the enrollment's environment only, never in an argv.
      expect(res.calls).not.toContain(TOKEN);
      expect(lines.filter((line) => line === "  token set")).toHaveLength(1);

      expect(read("etc/aethera-runner/role")).toBe("cloudnet\n");
      expect(readFileSync(sys("usr/local/bin/aethera-runner"), "utf-8")).toBe(FAKE_RUNNER);
      expect(mode(sys("usr/local/bin/aethera-runner"))).toBe(0o755);
      expect(mode(sys("var/lib/aethera-runner"))).toBe(0o700);
      expect(mode(sys("var/lib/aethera/cloudnet-helper"))).toBe(0o755);
      expect(mode(sys("opt/cloudnet"))).toBe(0o750);
      expect(users()).toEqual(["aethera-runner", "cloudnet"]);

      // CloudNet's files, each the pinned one, and its launcher's settings.
      expect(readFileSync(sys("opt/cloudnet/launcher.jar"))).toEqual(LAUNCHER);
      for (const f of CLOUDNET_FILES.filter((one) => !one.to.startsWith("zip:"))) {
        expect(readFileSync(sys(`opt/cloudnet/${f.to}`)), f.to).toEqual(FAKE_FILES[f.name]);
      }
      expect(read("opt/cloudnet/launcher.cnl")).toBe(
        [
          "var cloudnet.dev true",
          "var cloudnet.debug.port -1",
          "var cloudnet.auto.update false",
          "var cloudnet.updateRepo CloudNetService/launchermeta",
          "var cloudnet.updateBranch beta",
          "var cloudnet.log.level INFO",
          "var cloudnet.node.memory 256",
          "var cloudnet.installation.skip true",
          "var cloudnet.net.leak-detection-enabled false",
          "",
        ].join("\n"),
      );

      // The units, as decided (S2, S4, S5, S8; PR A round 2).
      expect(read("etc/systemd/system/cloudnet.service")).toBe(cloudnetUnit(JAVA));
      expect(read("etc/systemd/system/aethera-runner.service")).toBe(runnerUnit(""));
      expect(read("etc/systemd/system/aethera-cloudnet-helper.socket")).toBe(HELPER_SOCKET);
      expect(read("etc/systemd/system/aethera-cloudnet-helper@.service")).toBe(HELPER_SERVICE);
      for (const unit of UNITS) expect(mode(sys(`etc/systemd/system/${unit}`)), unit).toBe(0o644);

      // The REST user: created, then given its scope, each its own command,
      // typed into the console; its password reached curl on stdin only.
      const rest = JSON.parse(readFileSync(sys("var/lib/aethera-runner/cloudnet-rest.json"), "utf-8"));
      expect(Object.keys(rest)).toEqual(["user", "password"]);
      expect(rest.user).toBe("aethera");
      expect(rest.password).toMatch(/^[0-9a-f]{48}$/);
      expect(mode(sys("var/lib/aethera-runner/cloudnet-rest.json"))).toBe(0o600);
      expect(readFileSync(sys("run/cloudnet/console"), "utf-8")).toBe(`rest user create aethera ${rest.password}\nrest user aethera add scope global:admin\n`);
      expect(res.calls).not.toContain(rest.password);
      expect(lines.filter((line) => line === "  config on stdin").length).toBeGreaterThanOrEqual(2);

      // The firewall: nothing in but SSH and the proxy.
      expect(ufwState()).toEqual({ active: true, rules: "ufw allow 22/tcp comment 'aethera-ssh'\nufw allow 25565/tcp comment 'aethera-proxy'\n" });

      // cloudnet.json, last: as the runner and its helper read it.
      const config = parseCloudnetConfig(JSON.parse(readFileSync(sys("etc/aethera-runner/cloudnet.json"), "utf-8")));
      expect(config).toEqual({
        cloudnetDir: sys("opt/cloudnet"),
        restUrl: "http://127.0.0.1:2812",
        cloudnetVersion: "4.0.0-RC17",
        proxyPort: 25565,
        sshPorts: [22],
        nodePort: 1410,
        restPort: 2812,
        wireguardPort: 51820,
        eulaAcceptedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
      });
      expect(Math.abs(Date.parse(config.eulaAcceptedAt) - Date.now())).toBeLessThan(60_000);
      expect(mode(sys("etc/aethera-runner/cloudnet.json"))).toBe(0o644);
      // The temp folder is gone; nothing is undone.
      expect(readdirSync(sys("tmp"))).toEqual([]);
      expect(res.out).not.toContain("Undoing");
    });

    it("on arm64 and Ubuntu 24.04, with a CA, another proxy port and two SSH ports: each where it goes", () => {
      writeFileSync(sys("etc/os-release"), osRelease("ubuntu", "24.04", "noble"));
      const ca = path.join(dir, "panel-ca.pem");
      writeFileSync(ca, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
      const res = run(accepted("--proxy-port", "25570", "--ca-cert", ca), { STUB_ARCH: "arm64", STUB_SSH_PORTS: "22 2222" });
      expect(res.status, res.out).toBe(0);
      expect(res.calls).toContain(`${PANEL}/test/cloudnet/aethera-runner-cloudnet-linux-arm64`);
      expect(res.calls).not.toContain("aethera-runner-cloudnet-linux-amd64");
      expect(readFileSync(sys("usr/local/bin/aethera-runner"), "utf-8")).toBe(FAKE_RUNNER_ARM64);
      expect(read("etc/apt/sources.list.d/adoptium.list")).toContain(" noble main\n");
      expect(read("etc/aethera-runner/panel-ca.pem")).toBe(readFileSync(ca, "utf-8"));
      expect(read("etc/systemd/system/aethera-runner.service")).toBe(runnerUnit("\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/aethera-runner/panel-ca.pem"));
      expect(res.calls).toContain(`  extra CA ${sys("etc/aethera-runner/panel-ca.pem")}`);
      expect(ufwState().rules).toBe(
        "ufw allow 22/tcp comment 'aethera-ssh'\nufw allow 2222/tcp comment 'aethera-ssh'\nufw allow 25570/tcp comment 'aethera-proxy'\n",
      );
      const config = parseCloudnetConfig(JSON.parse(readFileSync(sys("etc/aethera-runner/cloudnet.json"), "utf-8")));
      expect(config.proxyPort).toBe(25570);
      expect(config.sshPorts).toEqual([22, 2222]);
    });

    it("sets ufw's IPV6=yes before it allows SSH, where the kernel has IPv6", () => {
      mkdirSync(sys("proc/sys/net/ipv6"), { recursive: true });
      const res = run(accepted(), { STUB_UFW_DEFAULTS: 'IPV6=no\\nDEFAULT_INPUT_POLICY="DROP"\\n' });
      expect(res.status, res.out).toBe(0);
      const lines = res.calls.split("\n");
      expect(lines[lines.indexOf("ufw allow 22/tcp comment aethera-ssh") + 1]).toBe("  has IPV6=yes");
      expect(read("etc/default/ufw")).toBe('IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n');
    });

    it.skipIf(!terminal)("on a terminal: one question, the EULA, and the install", () => {
      const res = onTerminal(cloudnet(), {}, "y\n");
      expect(res.out.split("[y/N]").length - 1).toBe(1);
      expect(res.out).toContain("Done: this node shows as online in the panel.");
      expect(res.status, res.out).toBe(0);
    });

    describe("a wrong download stops at step 2, and nothing of it is installed", () => {
      it.each([
        ["a manifest signed by another key", () => release({ key: generateKeyPairSync("ed25519").privateKey }), "The runner's manifest is not signed with the release key"],
        ["a manifest of another version", () => release({ version: "1.4.1" }), "The release's manifest names the runner 1.4.1, but this panel installs 1.4.0"],
        [
          "a manifest of other SHA-256s",
          () => release({ sha256: { amd64: "d".repeat(64), arm64: RUNNER_SHA_ARM64 } }),
          "The release's manifest does not name the SHA-256s this panel pins",
        ],
        [
          "a runner with a changed byte",
          () => writeFileSync(path.join(dir, "release", "aethera-runner-cloudnet-linux-amd64"), FAKE_RUNNER.replace("enroll)", "enrol))")),
          "The runner downloaded is not the one its manifest names",
        ],
        ["no signature", () => rmSync(path.join(dir, "release", "aethera-runner-cloudnet.manifest.sig")), "Could not download"],
      ])("%s", (_what, change, text) => {
        change();
        const res = run(accepted());
        expect(res.out).toContain(text);
        undone(res, 2);
        expect(res.calls).not.toContain("useradd");
        expect(res.calls).not.toContain("enroll");
        expect(res.out).not.toContain("The node was enrolled");
      });
    });

    it("a CloudNet file with a changed byte stops at step 6, says the node was enrolled, and undoes", () => {
      writeFileSync(path.join(dir, "files", "cloudnet-rest.jar"), "fake cloudnet-rest.jar, changed\n");
      const res = run(accepted());
      expect(res.out).toContain("A CloudNet file is not the one this panel pins (see above): CloudNet is not installed.");
      undone(res, 6);
      expect(res.calls).not.toContain("systemctl enable");
      expect(res.out).toContain("The node was enrolled. Remove it in the panel, add it again, and run the new command.");
    });

    it("a refused enrollment stops at step 4 with the runner's text, and undoes", () => {
      const res = run(accepted(), { STUB_ENROLL_REFUSED: "1" });
      expect(res.out).toContain("[aethera] Enrollment refused: the install token has expired.");
      expect(res.out).toContain("The node could not enroll (see above). Make a new command in the panel and run it again.");
      undone(res, 4);
      expect(res.out).not.toContain("The node was enrolled");
      expect(res.calls).not.toContain("temurin");
    });

    it("no java of temurin-25-jre stops at step 5, and undoes", () => {
      const res = run(accepted(), { STUB_NO_JAVA: "1" });
      expect(res.out).toContain("temurin-25-jre is installed, but dpkg names no java of it.");
      undone(res, 5);
    });

    it("CloudNet never listening on 2812 stops after the wait, shows CloudNet's journal, and undoes", () => {
      const res = run(accepted(), { STUB_NO_REST: "1", CN_WAIT_SCALE: "100" });
      expect(res.out).toContain("CloudNet's REST API did not come up on 127.0.0.1:2812 within 5 minutes (see above).");
      expect(res.calls.split("\n").filter((line) => line === "ss -Hltn")).toHaveLength(3);
      expect(res.calls).toContain("journalctl -a -u cloudnet -n 30 --no-pager");
      undone(res, 7);
      expect(res.calls).not.toContain("ufw default");
      expect(res.calls).not.toContain("runuser -u cloudnet");
    });

    it("CloudNet listening on more than 127.0.0.1 stops the install, and undoes", () => {
      const res = run(accepted(), { STUB_SS_WIDE: "1" });
      expect(res.out).toContain("CloudNet listens on *:2812, which other machines could reach: the install stops.");
      undone(res, 7);
      expect(res.calls).not.toContain("ufw default");
    });

    it("a REST user CloudNet does not take: typed three times at most, then the install stops", () => {
      const res = run(accepted(), { STUB_AUTH_FAIL: "1" });
      expect(res.out).toContain("CloudNet's REST API does not take the user the install created (the auth answered 401; see above).");
      expect(res.calls).toContain("journalctl -a -u cloudnet -n 30 --no-pager");
      undone(res, 7);
      expect(res.calls.split("\n").filter((line) => line.startsWith("runuser -u cloudnet"))).toHaveLength(3);
    });

    it("a REST user without its scope stops the install: an auth alone proves nothing", () => {
      const res = run(accepted(), { STUB_NODE_403: "1" });
      expect(res.out).toContain("CloudNet's REST API does not let the install's user read the node (GET /api/v3/node answered 403; see above).");
      expect(res.calls).toContain("journalctl -a -u cloudnet -n 30 --no-pager");
      undone(res, 7);
      // The user typed once, its scope three times.
      expect(res.calls.split("\n").filter((line) => line.startsWith("runuser -u cloudnet"))).toHaveLength(4);
    });

    it("a scope line CloudNet drops is typed again, and the install goes on", () => {
      const res = run(accepted(), { STUB_SCOPE_DROPPED: "1" });
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("Done: this node shows as online in the panel.");
      expect(res.calls.split("\n").filter((line) => line.startsWith("runuser -u cloudnet"))).toHaveLength(3);
    });

    it.each([
      ["no token", "", "the auth's answer holds no token"],
      ["a token that is not a JWT", "a+b/c=", "the auth's token is not a JWT"],
      ["a token that would end the line of curl's config", "a\\\\b", "the auth's token is not a JWT"],
    ])("an auth with %s stops the install at step 7, and says so", (_name, token, seen) => {
      const res = run(accepted(), { STUB_TOKEN: token });
      expect(res.out).toContain(`CloudNet's REST API does not let the install's user read the node (${seen}; see above).`);
      expect(res.calls).not.toContain("http://127.0.0.1:2812/api/v3/node");
      undone(res, 7);
    });

    it("ufw failing at step 8: the undo turns ufw off and resets it, puts IPV6 back, and says to remove the node in the panel", () => {
      mkdirSync(sys("proc/sys/net/ipv6"), { recursive: true });
      const res = run(accepted(), { STUB_UFW_FAIL: "--force enable", STUB_UFW_DEFAULTS: 'IPV6=no\\nDEFAULT_INPUT_POLICY="DROP"\\n' });
      undone(res, 8);
      inOrder(res.calls, ["ufw --force enable", "ufw --force disable", "ufw --force reset"]);
      expect(ufwState()).toEqual({ active: false, rules: "" });
      expect(read("etc/default/ufw")).toBe('IPV6=no\nDEFAULT_INPUT_POLICY="DROP"\n');
      expect(res.out).toContain("The node was enrolled. Remove it in the panel, add it again, and run the new command.");
    });

    it("a runner that never has a session stops at step 9 after a minute, and undoes, the firewall too", () => {
      const res = run(accepted(), { STUB_NO_SESSION: "1", CN_WAIT_SCALE: "30" });
      expect(res.out).toContain("The runner did not reach the panel within a minute (see above).");
      expect(res.calls).toContain("journalctl -u aethera-runner -n 20 --no-pager");
      undone(res, 9);
      inOrder(res.calls, ["ufw --force enable", "ufw --force disable", "ufw --force reset"]);
      expect(ufwState().active).toBe(false);
    });

    it("a session-ok of another version is no session", () => {
      const res = run(accepted(), { STUB_SESSION_VERSION: "1.3.9", CN_WAIT_SCALE: "30" });
      undone(res, 9);
    });
  });
});
