import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { parseCloudnetConfig } from "@/host/cloudnet/config";
import { parseLocalClaim } from "@/host/protocol/messages";
import { RELAY_BODY_MAX } from "@/host/protocol/cloudnet";
import { ENDPOINT_COMMENT, FALLBACK_METRIC, PEER_COMMENT, WIREGUARD_INTERFACE } from "@/host/cloudnet/helper/wireguard-system";
import { MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset, manifestText } from "@/host/protocol/release";
import { LOCAL_PROOF_LABEL, localProofText } from "@/host/rules/local-node";
import { ADOPTIUM_FINGERPRINT, ADOPTIUM_KEY, CLOUDNET_FILES } from "@/lib/nodes/cloudnet-pins";
import { installScript, type CloudnetInstall } from "@/lib/nodes/install-script";
import { CLOUDNET_FUNCTIONS, CLOUDNET_STOP_SECONDS, SERVICE_LOG_LINES, SERVICE_STOP_SECONDS, cloudnetFunctions } from "@/lib/nodes/install-cloudnet";
import { CONSOLE_LINE_MAX, CONSOLE_LINES_MAX } from "@/lib/networks/console-text";
import { CLOUDNET_UNINSTALL_ON_NODE } from "@/lib/constants/nodes";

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
  // What the install on the panel's own machine lets it claim, and the proof in Docker at that moment.
  '    [ -z "${AETHERA_LOCAL_NODE:-}" ] || { printf "%s" "$AETHERA_LOCAL_NODE" > "$STUB_DIR/claim"; cp "$STUB_DIR/volume" "$STUB_DIR/proof"; }',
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
const cloudnetUnit = (java: string, address = "0.0.0.0") => `[Unit]
Description=CloudNet node (Aethera)
StartLimitIntervalSec=0
After=network-online.target aethera-wireguard.service
Wants=network-online.target aethera-wireguard.service

[Service]
OOMPolicy=continue
Type=simple
User=cloudnet
Group=cloudnet
WorkingDirectory=/opt/cloudnet
RuntimeDirectory=cloudnet
RuntimeDirectoryMode=0700
Environment=CLOUDNET_CONFIG_LISTENERS=127.0.0.1%%1410 CLOUDNET_CONFIG_HOSTADDRESS=127.0.0.1 CLOUDNET_CONFIG_IPWHITELIST=127.0.0.1 CLOUDNET_CONFIG_JVMCOMMAND=${java}
Environment=CLOUDNET_CONFIG_IPALIASES=public;${address} CLOUDNET_CONFIG_PROCESSTERMINATIONTIMEOUTSECONDS=60
Environment=CLOUDNET_CONFIG_MAXSERVICECONSOLELOGCACHESIZE=255
ExecStartPre=-/bin/rm -rf /opt/cloudnet/temp/services
ExecStartPre=/usr/bin/mkfifo -m 0600 /run/cloudnet/console
ExecStartPre=/bin/sh -c '[ ! -e /var/lib/aethera/cloudnet-helper/cluster/cluster.json ] || exec /usr/local/bin/aethera-runner cloudnet-config'
ExecStart=/bin/sh -c 'exec 3<>/run/cloudnet/console; exec "$0" -Xms128M -Xmx128M -XX:+UseZGC -XX:+PerfDisableSharedMem -XX:+ExitOnOutOfMemoryError -Dcloudnet.max.node.idle.millis=1200000 -jar launcher.jar <&3 3<&-' ${java}
Restart=always
RestartSec=10
SuccessExitStatus=143
TimeoutStopSec=300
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
InaccessiblePaths=-/var/run/docker.sock -/run/docker.sock -/var/lib/aethera-runner -/var/lib/aethera/cloudnet-backups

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
ReadWritePaths=/var/lib/aethera-runner -/var/lib/aethera/cloudnet-backups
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
RuntimeMaxSec=300
TimeoutStopSec=90
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/aethera/cloudnet-helper /etc/ufw /usr/local/bin /run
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
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW CAP_DAC_READ_SEARCH
RestrictAddressFamilies=AF_UNIX AF_NETLINK AF_INET AF_INET6
SystemCallArchitectures=native
`;
/** The files helper: only the runner opens its socket, and it runs as CloudNet's user, with nothing of the machine's but that user's files. */
const FILES_SOCKET = `[Unit]
Description=Aethera CloudNet files helper socket

[Socket]
ListenStream=/run/aethera-cloudnet-files.sock
SocketUser=root
SocketGroup=aethera-runner
SocketMode=0660
Accept=yes
MaxConnections=16

[Install]
WantedBy=sockets.target
`;
const FILES_SERVICE = `[Unit]
Description=Aethera CloudNet files helper
CollectMode=inactive-or-failed

[Service]
Type=simple
User=cloudnet
Group=cloudnet
ExecStart=/usr/local/bin/aethera-runner files %i
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=86400
UMask=0022
MemoryMax=256M
TasksMax=64
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/opt/cloudnet
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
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
RestrictAddressFamilies=AF_UNIX
SystemCallArchitectures=native
SystemCallFilter=@system-service
InaccessiblePaths=-/var/run/docker.sock -/run/docker.sock -/var/lib/aethera/cloudnet-backups
`;
/** Nothing on a node alone in its network (its condition); else the cluster's interface, before CloudNet. */
const WIREGUARD_SERVICE = `[Unit]
Description=Aethera WireGuard between the nodes of a CloudNet network
After=network-pre.target
Before=cloudnet.service
ConditionPathExists=/var/lib/aethera/cloudnet-helper/wireguard/state.json

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/bin/aethera-runner wireguard
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/aethera/cloudnet-helper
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
CapabilityBoundingSet=CAP_NET_ADMIN CAP_DAC_READ_SEARCH
RestrictAddressFamilies=AF_UNIX AF_NETLINK AF_INET AF_INET6
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
`;

/** The update of CloudNet: root's, without the rights to write where it likes (CloudNet's folder is its user's). */
const UPDATE_SERVICE = `[Unit]
Description=Aethera update of CloudNet
After=network-online.target cloudnet.service
Wants=network-online.target
ConditionPathExists=/var/lib/aethera/cloudnet-helper/cloudnet-update/work.json

[Service]
Type=exec
ExecStart=/usr/local/bin/aethera-runner cloudnet-update
RuntimeMaxSec=5400
TimeoutStopSec=1200
KillMode=mixed
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/aethera/cloudnet-helper /etc/aethera-runner /opt/cloudnet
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
CapabilityBoundingSet=CAP_DAC_READ_SEARCH CAP_SETUID CAP_SETGID CAP_KILL
RestrictAddressFamilies=AF_UNIX AF_INET
IPAddressDeny=any
IPAddressAllow=127.0.0.1
SystemCallArchitectures=native
InaccessiblePaths=-/var/run/docker.sock -/run/docker.sock

[Install]
WantedBy=multi-user.target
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
  ["UFW_SHARE", "/usr/share/ufw/iptables"],
  ["DOCKER_SOCKET", "/run/docker.sock"],
  ["SNAP_BIN", "/snap/bin"],
  ["CN_BACKUPS", "/var/lib/aethera/cloudnet-backups"],
  ["CN_HELPER_SOCKET", "/run/aethera-cloudnet-helper.sock"],
  ["CN_FILES_SOCKET", "/run/aethera-cloudnet-files.sock"],
  // --force-local's (install-cloudnet-local.ts).
  ["CL_CGROUP", "/sys/fs/cgroup"],
  ["CL_DOCKER_ROOT", "/var/lib/docker"],
  ["CL_CONTAINERD_ROOT", "/var/lib/containerd"],
  ["CL_CONTAINERD_SOCKET", "/run/containerd/containerd.sock"],
  ["CL_NFT_BIN", "/usr/sbin/nft"],
];
/** What systemd leaves of the node's sockets when they stop. */
const SOCKETS = ["run/aethera-cloudnet-helper.sock", "run/aethera-cloudnet-files.sock"];
/** Paths the CloudNet part may name outside its constants: what the units hold and what no run touches. */
const NAMED = [
  // CloudNet's REST path, in a message: no file.
  "/api/v3/node",
  "/dev/null",
  "/usr/sbin/nologin",
  "/bin/sh",
  "/bin/rm",
  "/usr/bin/mkfifo",
  // In the units only; /var/run is /run on every machine the install takes (DOCKER_SOCKET).
  "/var/run/docker.sock",
  "/run/containerd",
  "/run/docker",
  "/run/dbus",
  "/bin/java",
  // --force-local: bind mounts of any container's, which are no data of the panel's.
  "/etc/localtime",
  "/etc/timezone",
  "/etc/hosts",
  "/etc/hostname",
  "/etc/resolv.conf",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/group",
  "/etc/ssl/certs",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/usr/share/zoneinfo",
  "/usr/share/ca-certificates",
  "/usr/local/share/ca-certificates",
  "/proc",
  "/sys",
  "/dev",
  "/run",
];

const DEBIAN_12 = 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\nVERSION_CODENAME=bookworm\nID=debian\n';
const osRelease = (id: string, version: string | null, codename = "bookworm") =>
  `NAME="${id}"\n${version === null ? "" : `VERSION_ID="${version}"\n`}VERSION_CODENAME=${codename}\nID=${id}\n`;

/** The machine's own tools on PATH; every other name there is a stub. */
const LINKS = [
  "sh", "grep", "sed", "awk", "cat", "cp", "mv", "rm", "mkdir", "rmdir", "chmod", "tr", "cut", "head", "tail", "wc", "dirname", "basename",
  "readlink", "mktemp", "cmp", "openssl", "sha256sum", "unzip", "timeout", "sort", "ln", "stat", "tar", "find",
];
/**
 * The tools the script may hand a secret to: each logs its arguments to
 * argv.log, as every user of the machine could read them in /proc, then is
 * the real one. A call that matches the shell pattern STUB_TOOL_FAIL fails
 * with 2, as grep does on an error. The stubs use the real tools
 * ($STUB_DIR/real).
 */
const WATCHED = ["grep", "sed", "cut", "awk", "cp"];

/** The run of CloudNet's unit, as systemd names it (InvocationID). */
const INVOCATION = "0f".repeat(16);

/**
 * The stubs, by name. Each logs its call to calls.log (its name and
 * arguments, a line) and answers from STUB_* settings or its state under the
 * test's folder ($STUB_DIR). docker and ufw are on PATH only when a test
 * puts them there (`with`).
 */
const STUBS: Record<string, string[]> = {
  uname: ['case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; -n) echo cn-one ;; esac'],
  id: ['echo "${STUB_UID:-0}"'],
  // The clock: sleep moves it on, date +%s reads it ($STUB_DIR/clock, in
  // seconds). Any other date is the real one; STUB_RACE makes the install's
  // folder then, as a second install would between the checks and step 1.
  sleep: ['echo $(( $(cat "$STUB_DIR/clock" 2>/dev/null || echo 0) + ${1:-1} )) > "$STUB_DIR/clock"'],
  date: [
    'if [ "$*" = +%s ]; then echo $(( 1700000000 + $(cat "$STUB_DIR/clock" 2>/dev/null || echo 0) )); exit 0; fi',
    '[ -z "${STUB_RACE:-}" ] || mkdir -p "$STUB_DIR/root/etc/aethera-runner"',
    'PATH=/usr/bin:/bin exec date "$@"',
  ],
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
  // Installing ufw puts its stub on PATH, its rules files (the package's in
  // /usr/share/ufw/iptables, and in /etc/ufw those that are missing there)
  // and its defaults (STUB_UFW_DEFAULTS, or IPV6=yes) where they are
  // missing; temurin-25-jre its java. update notes whether Adoptium's
  // source is there.
  "apt-get": [
    'case "$*" in',
    "  *install*ufw*)",
    '    cp "$STUB_DIR/kit/ufw" "$STUB_DIR/bin/ufw"',
    '    mkdir -p "$STUB_DIR/root/etc/ufw" "$STUB_DIR/root/etc/default" "$STUB_DIR/root/usr/share/ufw/iptables"',
    "    for f in before.rules after.rules before6.rules after6.rules user.rules user6.rules; do",
    '      printf "# ufw: %s\\n" "$f" > "$STUB_DIR/root/usr/share/ufw/iptables/$f"',
    '      [ -f "$STUB_DIR/root/etc/ufw/$f" ] || cp "$STUB_DIR/root/usr/share/ufw/iptables/$f" "$STUB_DIR/root/etc/ufw/$f"',
    "    done",
    '    [ -f "$STUB_DIR/root/etc/ufw/ufw.conf" ] || echo "ENABLED=no" > "$STUB_DIR/root/etc/ufw/ufw.conf"',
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
    // Docker as a snap: its units.
    '  "list-unit-files --no-legend snap.docker*") [ -z "${STUB_SNAP_DOCKER:-}" ] || echo "snap.docker.dockerd.service enabled enabled" ;;',
    "  daemon-reload) ;;",
    '  "enable --now aethera-cloudnet-files.socket") [ -z "${STUB_FILES_FAIL:-}" ] || exit 1; : > "$STUB_DIR/root/run/aethera-cloudnet-files.sock" ;;',
    // CloudNet starts (its runtime folder, where its console is), unless STUB_CLOUDNET_DEAD.
    '  "enable --now cloudnet.service aethera-cloudnet-helper.socket")',
    '    mkdir -p "$STUB_DIR/root/run/cloudnet"; : > "$STUB_DIR/root/run/aethera-cloudnet-helper.sock"',
    '    [ -n "${STUB_CLOUDNET_DEAD:-}" ] || : > "$STUB_DIR/cloudnet-up" ;;',
    // The runner has its session with the panel, unless STUB_NO_SESSION: session-ok holds its version.
    '  "enable aethera-cloudnet-update.service" | "enable aethera-wireguard.service") ;;',
    '  "kill -s KILL aethera-cloudnet-update.service") ;;',
    '  "enable --now aethera-runner.service")',
    `    [ -n "\${STUB_NO_SESSION:-}" ] || printf "%s" "\${STUB_SESSION_VERSION:-${RUNNER_VERSION}}" > "$STUB_DIR/root/var/lib/aethera-runner/session-ok" ;;`,
    '  "disable --now cloudnet.service") rm -f "$STUB_DIR/cloudnet-up" ;;',
    // The unit's run. STUB_NO_INVOCATION: systemd names none; STUB_RESTARTED: CloudNet is started again once a line was typed.
    '  "show -p InvocationID --value cloudnet.service")',
    '    if [ -n "${STUB_NO_INVOCATION:-}" ]; then echo ""',
    `    elif [ -n "\${STUB_RESTARTED:-}" ] && [ -s "$STUB_DIR/root/run/cloudnet/console" ]; then echo ${"1e".repeat(16)}`,
    `    else echo ${INVOCATION}; fi ;;`,
    '  "disable --now "* | "stop "* | "reset-failed "*) ;;',
    // STUB_STAYS: a unit that does not stop.
    '  "is-active "*) [ "$2" = "${STUB_STAYS:-}" ] || { echo inactive; exit 3; }; echo active ;;',
    // The runner at its place starts and has its session, as the version it
    // holds, unless that is STUB_NO_SESSION_AS; STUB_START_FAIL: systemd does not start it.
    '  "start aethera-runner.service" | "restart aethera-runner.service")',
    '    [ -z "${STUB_START_FAIL:-}" ] || [ "$1" != start ] || { echo "Job for aethera-runner.service failed." >&2; exit 1; }',
    '    v=$(sed -n \'s/.*{"version":"\\([^"]*\\)"}.*/\\1/p\' "$STUB_DIR/root/usr/local/bin/aethera-runner")',
    '    [ "$v" = "${STUB_NO_SESSION_AS:-}" ] || printf "%s" "$v" > "$STUB_DIR/root/var/lib/aethera-runner/session-ok" ;;',
    "  *) exit 1 ;;",
    "esac",
  ],
  // ufw, its state in $STUB_DIR/ufw-stub: active (there or not) and rules (as
  // show added prints them). STUB_UFW_FAIL is a call it fails. delete takes
  // a rule away, whatever its comment, from its rules and user.rules. allow notes
  // the IPV6 line of ufw's defaults it saw. As the real one, it writes its
  // files: allow into user.rules, default into its defaults; reset moves
  // each rules file aside and puts the package's in its place; enable and
  // disable say in ufw.conf whether it is on at boot. STUB_HUP_UNDO: disable
  // hangs up on the install and breaks its pipe, as a dropped SSH session
  // does. STUB_UFW_HALF: disable stops it, but leaves it on at boot;
  // STUB_UFW_DEAD: once it is on, every call fails; STUB_UFW_BROKEN: each one does.
  ufw: [
    's="$STUB_DIR/ufw-stub"',
    'u="$STUB_DIR/root/etc/ufw"',
    'mkdir -p "$s"',
    '[ -f "$s/rules" ] || : > "$s/rules"',
    'if [ -n "${STUB_UFW_BROKEN:-}" ] || { [ -n "${STUB_UFW_DEAD:-}" ] && [ -f "$s/active" ]; }; then echo "ERROR: problem running iptables" >&2; exit 1; fi',
    'if [ -n "${STUB_UFW_FAIL:-}" ] && [ "$*" = "$STUB_UFW_FAIL" ]; then echo "ERROR: problem running ufw-init" >&2; exit 1; fi',
    'case "$*" in',
    '  status*) if [ -f "$s/active" ]; then echo "Status: active"; else echo "Status: inactive"; fi ;;',
    "  \"show added\") echo \"Added user rules (see 'ufw status' for running firewall):\"; if [ -s \"$s/rules\" ]; then cat \"$s/rules\"; else echo \"(None)\"; fi ;;",
    '  "allow "*)',
    '    l=$(grep "^IPV6=" "$STUB_DIR/root/etc/default/ufw" 2>/dev/null | tail -n 1); echo "  has ${l:-no IPV6 line}" >> "$STUB_DIR/calls.log"',
    '    a=$*; r=${a%% comment *}',
    "    if [ \"$r\" != \"$a\" ]; then echo \"ufw $r comment '${a#* comment }'\" >> \"$s/rules\"; else echo \"ufw $r\" >> \"$s/rules\"; fi",
    '    [ ! -d "$u" ] || echo "### tuple ### $r" >> "$u/user.rules"',
    '    echo "Rule added" ;;',
    '  "delete "* | "route delete "*)',
    '    shift; what=$*; [ "$1" != delete ] || { shift; what="route $*"; }',
    '    { grep -vx -e "ufw $what" -e "ufw $what comment .*" "$s/rules" || true; } > "$s/rules.new"; mv "$s/rules.new" "$s/rules"',
    '    { grep -vx "### tuple ### $what" "$u/user.rules" || true; } > "$u/user.rules.new"; cat "$u/user.rules.new" > "$u/user.rules"; rm "$u/user.rules.new"',
    '    echo "Rule deleted" ;;',
    '  "default "*)',
    '    [ ! -f "$STUB_DIR/root/etc/default/ufw" ] || echo "# ufw default $2 $3" >> "$STUB_DIR/root/etc/default/ufw"',
    '    echo "Default $3 policy changed to \'$2\'" ;;',
    '  "--force enable") : > "$s/active"; echo "ENABLED=yes" > "$u/ufw.conf"; echo "Firewall is active and enabled on system startup" ;;',
    '  "--force disable")',
    '    rm -f "$s/active"',
    '    [ -n "${STUB_UFW_HALF:-}" ] || echo "ENABLED=no" > "$u/ufw.conf"',
    '    [ -z "${STUB_HUP_UNDO:-}" ] || { kill -HUP $PPID; kill -PIPE $PPID; }',
    '    echo "Firewall stopped and disabled on system startup" ;;',
    '  "--force reset")',
    '    rm -f "$s/active"; : > "$s/rules"',
    '    for f in "$u"/*.rules; do [ -f "$f" ] || continue; mv "$f" "$f.20261214_120000"; cp "$STUB_DIR/root/usr/share/ufw/iptables/${f##*/}" "$f"; done',
    '    echo "Resetting all rules to installed defaults." ;;',
    '  *) echo "ERROR: Invalid syntax" >&2; exit 1 ;;',
    "esac",
  ],
  // iptables -S ufw-user-input: the chain of the rules ufw has live, once it
  // is active; STUB_LIVE_EXTRA's ports are in it too, as rules an earlier
  // ufw left would be. ip6tables the same, for IPv6 (STUB_LIVE6_EXTRA).
  iptables: [
    '[ "$*" = "-S ufw-user-input" ] || exit 1',
    '[ -f "$STUB_DIR/ufw-stub/active" ] || { echo "iptables: No chain/target/match by that name." >&2; exit 1; }',
    'echo "-N ufw-user-input"',
    'sed -n "s|^ufw allow \\([0-9]*\\)/tcp.*|-A ufw-user-input -p tcp -m tcp --dport \\1 -j ACCEPT|p" "$STUB_DIR/ufw-stub/rules"',
    'for p in ${STUB_LIVE_EXTRA:-}; do echo "-A ufw-user-input -p tcp -m tcp --dport $p -j ACCEPT"; done',
  ],
  ip6tables: [
    '[ "$*" = "-S ufw6-user-input" ] || exit 1',
    '[ -f "$STUB_DIR/ufw-stub/active" ] || { echo "ip6tables: No chain/target/match by that name." >&2; exit 1; }',
    'echo "-N ufw6-user-input"',
    'sed -n "s|^ufw allow \\([0-9]*\\)/tcp.*|-A ufw6-user-input -p tcp -m tcp --dport \\1 -j ACCEPT|p" "$STUB_DIR/ufw-stub/rules"',
    'for p in ${STUB_LIVE6_EXTRA:-}; do echo "-A ufw6-user-input -p tcp -m tcp --dport $p -j ACCEPT"; done',
  ],
  // getent passwd|group <name>: there for the names in STUB_GETENT and the
  // users useradd made, with the home and uid (STUB_USER_UID) of each.
  getent: [
    'case " ${STUB_GETENT:-} " in *" $2 "*) echo "$2:x:999:999::/nonexistent:/usr/sbin/nologin"; exit 0 ;; esac',
    'grep -qx "$2" "$STUB_DIR/users" 2>/dev/null || exit 2',
    'case "$2" in cloudnet) home=$STUB_DIR/root/opt/cloudnet ;; *) home=$STUB_DIR/root/var/lib/aethera-runner ;; esac',
    'echo "$2:x:${STUB_USER_UID:-998}:${STUB_USER_UID:-998}::$home:/usr/sbin/nologin"',
  ],
  // ip: the interface of $STUB_DIR/ip/link and the routes of $STUB_DIR/ip/routes,
  // none when a test made none. STUB_IP_FAIL: it deletes nothing.
  ip: [
    'r="$STUB_DIR/ip/routes"; l="$STUB_DIR/ip/link"',
    'case "$*" in *delete*) [ -z "${STUB_IP_FAIL:-}" ] || { echo "RTNETLINK answers: Operation not permitted" >&2; exit 2; } ;; esac',
    'case "$*" in',
    '  "link show dev "*) [ "$(cat "$l" 2>/dev/null)" = "$4" ] || { echo "Device \\"$4\\" does not exist." >&2; exit 1; } ;;',
    '  "link delete dev "*) [ "$(cat "$l" 2>/dev/null)" = "$4" ] || exit 1; rm "$l" ;;',
    '  "-4 route show") cat "$r" 2>/dev/null || true ;;',
    '  "route delete unreachable "*)',
    '    grep -qx "unreachable $4 $5 $6 *" "$r" || exit 2',
    '    { grep -vx "unreachable $4 $5 $6 *" "$r" || true; } > "$r.new"; mv "$r.new" "$r" ;;',
    "  *) exit 1 ;;",
    "esac",
  ],
  groupdel: ["true"],
  // The user is the last argument. STUB_PIPE: the pipe the install writes
  // to breaks then, as when what reads it is gone with the session.
  useradd: ['for name; do :; done', 'echo "$name" >> "$STUB_DIR/users"', '[ -z "${STUB_PIPE:-}" ] || kill -PIPE $PPID'],
  // STUB_USERDEL_FAIL: a user userdel cannot remove, as one a process still runs as.
  userdel: [
    'if [ "$1" = "${STUB_USERDEL_FAIL:-}" ]; then echo "userdel: user $1 is currently used by process 4242" >&2; exit 8; fi',
    '[ -f "$STUB_DIR/users" ] || exit 6',
    'grep -vx "$1" "$STUB_DIR/users" > "$STUB_DIR/users.new" || true',
    'mv "$STUB_DIR/users.new" "$STUB_DIR/users"',
  ],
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
  // ss -Hlun: a program on each of STUB_UDP_PORTS.
  // ss -Hltn: sshd on each of STUB_SSH_PORTS, and CloudNet's two ports on
  // 127.0.0.1, IPv4-mapped as Java binds them, once it runs (unless
  // STUB_NO_REST); STUB_SS_WIDE adds its REST port on every address.
  ss: [
    'if [ "$*" = -Hlun ]; then for port in ${STUB_UDP_PORTS:-}; do echo "UNCONN 0      0            0.0.0.0:$port      0.0.0.0:*"; done; exit 0; fi',
    '[ "$*" = -Hltn ] || exit 1',
    'for port in ${STUB_SSH_PORTS-22}; do echo "LISTEN 0      128          0.0.0.0:$port      0.0.0.0:*"; done',
    'if [ -f "$STUB_DIR/cloudnet-up" ] && [ -z "${STUB_NO_REST:-}" ]; then',
    '  echo "LISTEN 0      4096   [::ffff:127.0.0.1]:1410               *:*"',
    '  echo "LISTEN 0      50     [::ffff:127.0.0.1]:2812               *:*"',
    '  [ -z "${STUB_SS_WIDE:-}" ] || echo "LISTEN 0      50                     *:2812               *:*"',
    "fi",
  ],
  // journalctl -o cat: CloudNet's journal, of the run it is asked for: what
  // it logs at its start, that the start is done once the clock is at
  // STUB_STARTED_AT (default 0; STUB_NOT_STARTED: never), and its answer to
  // each line typed (STUB_JOURNAL_CUT: none, as of a journal that ends
  // before; STUB_ANSWER_AT: once the clock is there). STUB_JOURNAL_EMPTY: no entry, as with Storage=none, which is no
  // error; STUB_JOURNAL_FAIL: it cannot be read. STUB_ECHO: in any form, the
  // console shows each create line it is reading again, twice on a line, as
  // JLine does when CloudNet logs meanwhile, with the password's first 20
  // characters.
  journalctl: [
    'console="$STUB_DIR/root/run/cloudnet/console"',
    'none() { case " $* " in *" -q "*) ;; *) echo "-- No entries --" ;; esac; exit 0; }',
    'case "$*" in',
    '  *"-o cat"*)',
    '    [ -z "${STUB_JOURNAL_FAIL:-}" ] || { echo "Failed to open journal" >&2; exit 1; }',
    '    [ -z "${STUB_JOURNAL_EMPTY:-}" ] && [ -f "$STUB_DIR/cloudnet-up" ] || none "$@"',
    `    case "$*" in *_SYSTEMD_INVOCATION_ID=*) case "$*" in *"_SYSTEMD_INVOCATION_ID=${INVOCATION} "*) ;; *) none "$@" ;; esac ;; esac`,
    '    echo "[15.12 04:38:15.151] INFO : Loaded 11 service versions..."',
    '    if [ -z "${STUB_NOT_STARTED:-}" ] && [ "$(cat "$STUB_DIR/clock" 2>/dev/null || echo 0)" -ge "${STUB_STARTED_AT:-0}" ]; then',
    '      echo "[15.12 04:38:18.301] INFO : Startup done, starting tick loop (Took 4,128ms)"',
    "    fi",
    '    [ -n "${STUB_JOURNAL_CUT:-}" ] || [ ! -f "$console" ] || [ "$(cat "$STUB_DIR/clock" 2>/dev/null || echo 0)" -lt "${STUB_ANSWER_AT:-0}" ] || sed -n -e "s/^ *rest user create aethera .*/INFO : The rest user aethera was successfully created/p" -e "s/^ *rest user aethera add scope \\(.*\\)/INFO : The scope \\1 was successfully added to rest user aethera/p" "$console"',
    "    ;;",
    '  *"-u cloudnet -n 30"*) echo "-- No entries --" ;;',
    '  *) echo "-- No entries --"; exit 0 ;;',
    "esac",
    '[ -z "${STUB_ECHO:-}" ] || sed -n "s/^ *\\(rest user create aethera .\\{20\\}\\).*/cloudnet@4.0.0-RC17 => \\1 cloudnet@4.0.0-RC17 => \\1 [2K[15.12 04:38:18.301] INFO : Startup done/p" "$console" 2>/dev/null',
    "exit 0",
  ],
  // curl: the release's files and CloudNet's from the test's folder; CloudNet's
  // REST API answers as the spike saw it: auth 200 once the user was typed
  // into the console with the password curl was given on stdin (CloudNet
  // trims the line), the node
  // 200 once its scope was too (STUB_AUTH_FAIL, STUB_NODE_403: never;
  // STUB_SCOPE_DROPPED: CloudNet drops the first scope line). The token is
  // STUB_TOKEN, if set. STUB_CURL_SLOW: each call to the REST API takes that
  // many seconds of the clock, as one that hangs until --max-time.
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
    'case "$url" in http://127.0.0.1:*) [ -z "${STUB_CURL_SLOW:-}" ] || echo $(( $(cat "$STUB_DIR/clock" 2>/dev/null || echo 0) + STUB_CURL_SLOW )) > "$STUB_DIR/clock" ;; esac',
    'case "$url" in',
    `  ${PANEL}/test/cloudnet/*) f="$STUB_DIR/release/\${url##*/}" ;;`,
    '  https://*) f="$STUB_DIR/files/${url##*/}" ;;',
    "  http://127.0.0.1:2812/api/v3/auth)",
    '    pw=$(printf "%s\\n" "$cfg" | sed -n "s/^user = \\"aethera:\\(.*\\)\\"$/\\1/p")',
    '    if [ -z "${STUB_AUTH_FAIL:-}" ] && [ -n "$pw" ] && grep -qx " *rest user create aethera $pw" "$console" 2>/dev/null; then',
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
/** Docker's networks on the panel's machine: its own bridge, and one named by its id. */
const BRIDGES = `${"a".repeat(64)} docker0\\n0123456789ab${"c".repeat(52)}`;
/** The stubs of the panel's own machine (#64), put over the ones above where --force-local is tested. */
const LOCAL_STUBS: Record<string, string[]> = {
  // The machine's containers are folders in $STUB_DIR/docker: a file for
  // each thing the script asks of one. STUB_NO_DOCKER: it does not answer.
  docker: [
    'd="$STUB_DIR/docker"',
    '[ -z "${STUB_NO_DOCKER:-}" ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }',
    // STUB_FAR_DOCKER: the owner's Docker context is of another machine, where no panel is.
    'if [ -n "${STUB_FAR_DOCKER:-}" ]; then [ "${DOCKER_HOST:-}" = "unix://$STUB_DIR/root/run/docker.sock" ] && [ -z "${DOCKER_CONTEXT:-}" ] || d="$STUB_DIR/far"; fi',
    'case "$*" in',
    "  info) exit 0 ;;",
    '  "info -f "*) echo "$STUB_DIR/root/var/lib/docker"; exit 0 ;;',
    '  "ps -aq --filter label=aethera.type=minecraft") for c in "$d"/*; do [ ! -f "$c/server" ] || echo "${c##*/}"; done; exit 0 ;;',
    '  "ps -aq") for c in "$d"/*; do [ ! -d "$c" ] || echo "${c##*/}"; done; exit 0 ;;',
    '  "ps -a"*) for c in "$d"/*; do [ ! -d "$c" ] || case "$*" in *"{{.ID}}"*) echo "${c##*/} ${c##*/} $(cat "$c/image")" ;; *) echo "${c##*/} $(cat "$c/image")" ;; esac; done; exit 0 ;;',
    '  "network inspect bridge "*) printf "%b" "${STUB_GATEWAY-172.17.0.1\\n}"; exit 0 ;;',
    // Docker's bridge networks: STUB_BRIDGES's lines, each "<id> <its bridge's name option, or nothing>"; STUB_ROUTER_NET: the router's id.
    '  "network ls -q --no-trunc --filter driver=bridge --filter label=aethera.type=router-net") echo "${STUB_ROUTER_NET:-}"; exit 0 ;;',
    `  "network ls -q --no-trunc --filter driver=bridge") printf "%b\\n" "\${STUB_BRIDGES:-${BRIDGES}}" | sed "s/ .*//"; exit 0 ;;`,
    `  "network inspect --format "*) shift 4; for id; do printf "%b\\n" "\${STUB_BRIDGES:-${BRIDGES}}" | grep "^$id" | sed "s/ *$//; s/^[^ ]*$/& <no value>/"; done; exit 0 ;;`,
    '  "volume rm "*) rm -f "$STUB_DIR/volume"; exit 0 ;;',
    '  "volume create --label "*) [ -z "${STUB_NO_VOLUME:-}" ] || exit 1; echo "$4" > "$STUB_DIR/volume"; echo "$5"; exit 0 ;;',
    '  "cp aethera-runner:"*" -") [ -f "$d/aethera-runner/state.json" ] && exec tar -cf - -C "$d/aethera-runner" state.json; exit 1 ;;',
    "esac",
    '[ "$1" = inspect ] || exit 1',
    "shift",
    "f=",
    'if [ "$1" = -f ]; then f=$2; shift 2; fi',
    "for c; do",
    '  c="$d/$c"',
    '  [ -d "$c" ] || { echo "Error: No such object: ${c##*/}" >&2; exit 1; }',
    '  case "$f" in',
    '    "") echo "[{}]"; continue ;;',
    '    *State.Running*) cat "$c/running" 2>/dev/null || echo true; continue ;;',
    "    *Config.Env*) k=env ;;",
    "    *.Mounts*) k=binds ;;",
    '    *working_dir*) cat "$c/workdir" 2>/dev/null || echo; continue ;;',
    '    *config_files*) cat "$c/composed" 2>/dev/null || echo "<no value>,<no value>"; continue ;;',
    '    *HostConfig.Memory*) cat "$c/memory" 2>/dev/null || echo 0; continue ;;',
    '    *Config.User*) cat "$c/user" 2>/dev/null || echo; continue ;;',
    "    *PortBindings*) k=ports ;;",
    "    *) exit 1 ;;",
    "  esac",
    // "<port>" or "<port>/udp" a line, as Docker names the port inside too.
    '  if [ "$k" = ports ]; then sed "/[/]udp$/!s|^|25565/tcp |; s|^\\(.*\\)/udp$|19132/udp \\1|; s|$| /${c##*/}|" "$c/ports" 2>/dev/null || true; else cat "$c/$k" 2>/dev/null || true; fi',
    "done",
  ],
  // STUB_ROUTE_DEV, STUB_ROUTE6_DEV: what a default route leaves through; STUB_LINK: one more interface.
  ip: [
    'case "$*" in',
    '  "-4 -o addr show") echo "1: lo    inet 127.0.0.1/8 scope host lo"; echo "3: docker0    inet ${STUB_DOCKER0:-172.17.0.1}/16 brd 172.17.255.255 scope global docker0" ;;',
    '  "route show default") echo "default via 10.0.0.1 dev ${STUB_ROUTE_DEV:-eth0} proto static" ;;',
    '  "-6 route show default") [ -z "${STUB_ROUTE6_DEV:-}" ] || echo "default via fe80::1 dev $STUB_ROUTE6_DEV proto ra metric 1024 pref medium" ;;',
    '  "-o link show") for l in lo eth0 docker0 br-0123456789ab veth1a2b3c4@if2 ${STUB_LINK:-}; do echo "7: $l: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500"; done ;;',
    "  *) exit 1 ;;",
    "esac",
  ],
  // The users useradd made, each with the number it was given.
  useradd: [
    "for name; do :; done",
    'mkdir -p "$STUB_DIR/uids"',
    'while [ $# -gt 1 ]; do if [ "$1" = --uid ]; then echo "${STUB_OTHER_UID:-$2}" > "$STUB_DIR/uids/$name"; fi; shift; done',
    'echo "$name" >> "$STUB_DIR/users"',
  ],
  getent: [
    'if [ $# -gt 1 ]; then',
    '  grep -qx "$2" "$STUB_DIR/users" 2>/dev/null || exit 2',
    '  case "$2" in cloudnet) home=$STUB_DIR/root/opt/cloudnet ;; *) home=$STUB_DIR/root/var/lib/aethera-runner ;; esac',
    '  u=$(cat "$STUB_DIR/uids/$2"); echo "$2:x:$u:$u::$home:/usr/sbin/nologin"; exit 0',
    "fi",
    'echo "root:x:0:0::/root:/bin/sh"; echo "lxd:x:${STUB_TAKEN:-100}:"',
    'for u in "$STUB_DIR"/uids/*; do [ ! -f "$u" ] || echo "${u##*/}:x:$(cat "$u"):"; done',
  ],
  id: ['[ $# -gt 1 ] || { echo 0; exit 0; }', 'cat "$STUB_DIR/uids/$2"', '[ "$1" != -G ] || [ -z "${STUB_MORE_GROUPS:-}" ] || echo 998'],
  // Whose the processes are: "uid gid" lines.
  stat: ['case "$*" in "-c %u %g "*) printf "%b" "${STUB_PROCS:-}" ;; *) exec /usr/bin/env PATH=/usr/bin:/bin stat "$@" ;; esac'],
  // Tried as a user, each path is shut but the ones STUB_OPEN is a shell
  // pattern of; STUB_OPEN_INSIDE: only from a service (nsenter).
  runuser: [
    '[ "$1" = -u ] || exit 1',
    'u=$2; shift 2; [ "$1" != -w ] || { echo "  passes $2" >> "$STUB_DIR/calls.log"; shift 2; }; [ "$1" != -- ] || shift',
    'case "$*" in',
    '  "sh -c :") exit "${STUB_NO_RUNUSER:-0}" ;;',
    '  *"[ -r "*)',
    "    for p; do :; done",
    '    case "$u $p" in ${STUB_OPEN:-none}) exit 0 ;; esac',
    '    if [ -n "${INSIDE:-}" ]; then case "$u $p" in ${STUB_OPEN_INSIDE:-none}) exit 0 ;; esac; fi',
    "    exit 1 ;;",
    "esac",
    'exec "$@"',
  ],
  nsenter: ['[ "$1 $2 $3 $4" = "-t 4242 -m --" ] || exit 1', "shift 4", 'INSIDE=1 exec "$@"'],
  setfacl: ['[ -z "${STUB_NO_ACL:-}" ] || { echo "setfacl: Operation not supported" >&2; exit 1; }'],
  // STUB_ACL: what a folder has once the install's two are gone.
  getfacl: ['printf "%b" "${STUB_ACL:-user::rwx\\ngroup::r-x\\nmask::r-x\\nother::r-x\\n\\n}"'],
  // What it does not answer itself it passes on, to be logged there.
  systemctl: [
    'log() { echo "systemctl $*" >> "$STUB_DIR/calls.log"; }',
    'case "$*" in',
    '  --version) log "$@"; echo "systemd 255 (255.4-1ubuntu8)"; echo "+PAM +AUDIT ${STUB_BPF:--BPF_FRAMEWORK} +XKBCOMMON"; exit 0 ;;',
    '  "show -p MainPID --value "*) log "$@"; echo "${STUB_PID-4242}"; exit 0 ;;',
    '  "show -p ControlGroup --value cloudnet.service") log "$@"; echo "/a.slice/${STUB_SLICE-system-aethera.slice/}cloudnet.service"; exit 0 ;;',
    '  "reload-or-restart aethera-cloudnet-net.service") log "$@"; [ -z "${STUB_NO_NET:-}" ] || exit 1; exit 0 ;;',
    '  "enable --now aethera-cloudnet-net.service") log "$@"; [ -z "${STUB_NO_NET:-}" ] || exit 1; exit 0 ;;',
    '  "enable --now aethera-cloudnet-walls.timer") log "$@"; [ -z "${STUB_NO_TIMER:-}" ] || exit 1; exit 0 ;;',
    '  "enable --now cloudnet.service aethera-cloudnet-helper.socket")',
    // The kernel's limit, as systemd sets it from the unit.
    '    m=$(sed -n "s/^MemoryMax=\\([0-9]*\\)M$/\\1/p" "$STUB_DIR/root/etc/systemd/system/system-aethera.slice")',
    '    g="$STUB_DIR/root/sys/fs/cgroup/a.slice/system-aethera.slice"; mkdir -p "$g"; echo max > "$STUB_DIR/root/sys/fs/cgroup/a.slice/memory.max"',
    '    if [ -n "${STUB_NO_LIMIT:-}" ]; then echo max; else echo $((m * 1048576)); fi > "$g/memory.max" ;;',
    "esac",
    'exec "$STUB_DIR/kit/systemctl-of-any" "$@"',
  ],
};
/** nft, with the rules the kernel has in $STUB_DIR/kernel; STUB_NFT_FAIL: it takes no file. */
const NFT = `#!/bin/sh
echo "nft $*" >> "$STUB_DIR/calls.log"
case "$*" in
  "-f "*) [ -z "\${STUB_NFT_FAIL:-}" ] || { echo "Error: syntax error" >&2; exit 1; }; cp "$2" "$STUB_DIR/kernel" ;;
  "-t list table inet aethera_cloudnet") cat "$STUB_DIR/kernel" ;;
  "delete table inet aethera_cloudnet") rm -f "$STUB_DIR/kernel" ;;
  *) exit 1 ;;
esac
`;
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

  it("keeps the script on the node where the panel says it is", () => {
    expect(CLOUDNET_FUNCTIONS).toContain("\nCN_SCRIPT=$LIB_DIR/cloudnet-node.sh\n");
    expect(CLOUDNET_UNINSTALL_ON_NODE).toBe("sudo sh /usr/local/lib/aethera/cloudnet-node.sh --role cloudnet --uninstall");
  });

  it("takes away the cluster's interface and route by the names the helper gives them", () => {
    expect(CLOUDNET_FUNCTIONS).toContain(`\nCN_INTERFACE=${WIREGUARD_INTERFACE}\nCN_ROUTE_METRIC=${FALLBACK_METRIC}\n`);
    // Next to the panel, where only the node's own rules go: those of its cluster are named too.
    expect([ENDPOINT_COMMENT, PEER_COMMENT]).toEqual(["aethera-wireguard", "aethera-cluster"]);
    expect(CLOUDNET_FUNCTIONS).toContain("comment 'aethera-\\(cloudnet\\|wireguard\\|cluster\\|port\\)'");
  });

  it("names each of its system paths once, in its constant, and no other but the units' and the ones no run touches", () => {
    // Whole paths: /run/docker.sock is not in /var/run/docker.sock.
    const count = (text: string, part: string) =>
      text.split(new RegExp(`(?<![A-Za-z0-9._/])${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9._-])`)).length - 1;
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
    expect(rest).not.toMatch(/(^|[\s"'=(-])\/[a-z]/m);
  });

  it("gives CloudNet one name for the address a proxy is reached at, and keeps the node and all else on 127.0.0.1", () => {
    // One value, in one place: a node on the panel's machine gets another.
    expect(CLOUDNET_FUNCTIONS.split("0.0.0.0")).toHaveLength(2);
    expect(CLOUDNET_FUNCTIONS).toContain("\nCN_PUBLIC_ADDRESS=0.0.0.0\n");
    const set = [...CLOUDNET_FUNCTIONS.matchAll(/^Environment=(CLOUDNET_CONFIG_.*)$/gm)].flatMap((line) => line[1].split(" "));
    expect(set).toContain("CLOUDNET_CONFIG_IPALIASES=public;$CN_PUBLIC_ADDRESS");
    expect(set).toContain("CLOUDNET_CONFIG_HOSTADDRESS=127.0.0.1");
    expect(set.filter((one) => /PUBLIC_ADDRESS|0\.0\.0\.0/.test(one))).toHaveLength(1);
  });

  it("gives a service the time to save its world, all of them side by side more, and a server that never ends an end", () => {
    expect(SERVICE_STOP_SECONDS).toBeGreaterThanOrEqual(60);
    expect(CLOUDNET_FUNCTIONS).toContain(`CLOUDNET_CONFIG_PROCESSTERMINATIONTIMEOUTSECONDS=${SERVICE_STOP_SECONDS}\n`);
    // They save at the same time, on one disk.
    expect(CLOUDNET_STOP_SECONDS).toBeGreaterThanOrEqual(2 * SERVICE_STOP_SECONDS);
    // A Paper server that still boots never ends by the signal: a restart of CloudNet waits this long for it.
    expect(CLOUDNET_STOP_SECONDS).toBeLessThanOrEqual(5 * 60);
    expect(CLOUDNET_FUNCTIONS).toContain(`\nTimeoutStopSec=${CLOUDNET_STOP_SECONDS}\n`);
  });

  it("has CloudNet keep as much of a service's log as fits into one answer, and no more than the page holds", () => {
    // CloudNet keeps one line more than it is told to.
    expect(CLOUDNET_FUNCTIONS).toContain(`\nEnvironment=CLOUDNET_CONFIG_MAXSERVICECONSOLELOGCACHESIZE=${SERVICE_LOG_LINES - 1}\n`);
    expect(SERVICE_LOG_LINES).toBe(256);
    expect(SERVICE_LOG_LINES * CONSOLE_LINE_MAX).toBeLessThanOrEqual(RELAY_BODY_MAX);
    expect(SERVICE_LOG_LINES).toBeLessThanOrEqual(CONSOLE_LINES_MAX);
  });
});

describe("the pins", () => {
  it("embed Adoptium's key, whose v4 fingerprint is the one Adoptium publishes", () => {
    expect(ADOPTIUM_FINGERPRINT).toBe("3B04D753C9050D9A5D343F39843C48A565F8F04B");
    const lines = ADOPTIUM_KEY.split("\n");
    expect(lines[0]).toBe("-----BEGIN PGP PUBLIC KEY BLOCK-----");
    // The armor: headers, a blank line, the data in base64, its checksum ("=...").
    const start = lines.indexOf("") + 1;
    const end = lines.findIndex((line, i) => i >= start && line.startsWith("="));
    const data = Buffer.from(lines.slice(start, end).join(""), "base64");
    // The first packet, the public key (tag 6): its body, by its header's form.
    let length: number;
    let offset: number;
    if (data[0] & 0x40) {
      expect(data[0] & 0x3f).toBe(6);
      if (data[1] < 192) [length, offset] = [data[1], 2];
      else if (data[1] < 224) [length, offset] = [((data[1] - 192) << 8) + data[2] + 192, 3];
      else [length, offset] = [data.readUInt32BE(2), 6];
    } else {
      expect((data[0] >> 2) & 0x0f).toBe(6);
      const kind = data[0] & 0x03;
      if (kind === 0) [length, offset] = [data[1], 2];
      else if (kind === 1) [length, offset] = [data.readUInt16BE(1), 3];
      else [length, offset] = [data.readUInt32BE(1), 5];
    }
    const body = data.subarray(offset, offset + length);
    expect(body[0]).toBe(4);
    // RFC 4880 12.2: SHA-1 over 0x99, the body's length in two bytes, the body.
    const fingerprint = createHash("sha1")
      .update(Buffer.from([0x99, length >> 8, length & 0xff]))
      .update(body)
      .digest("hex")
      .toUpperCase();
    expect(fingerprint).toBe(ADOPTIUM_FINGERPRINT);
  });
});

describe.skipIf(!shell)("install.sh --role cloudnet", () => {
  let sh: string;
  let setsid: string;
  let pty: string;
  let linked: string[][];
  let realInstall: string;
  /** A panel's CA certificate, as openssl makes one (PEM). */
  let CERT: string;
  beforeAll(() => {
    realInstall = where("install");
    sh = where("sh");
    setsid = where("setsid");
    pty = where("script");
    linked = LINKS.map((tool) => [tool, where(tool)]).filter(([, found]) => found);
    const made = mkdtempSync(path.join(os.tmpdir(), "aethera-cn-ca-"));
    try {
      const res = spawnSync(where("openssl"), [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=panel", "-days", "2",
        "-keyout", path.join(made, "key.pem"), "-out", path.join(made, "ca.pem"),
      ]);
      expect(res.status, `${res.stderr}`).toBe(0);
      CERT = readFileSync(path.join(made, "ca.pem"), "utf-8");
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  let dir: string;
  let root: string;
  let kit: string;
  let bin: string;
  /** Stubs a run has on PATH besides (LOCAL_STUBS). */
  let extra: string[] = [];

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
      writeFileSync(path.join(kit, name), ["#!/bin/sh", 'PATH="$STUB_DIR/real:$PATH"', `echo "${name} $*" >> "$STUB_DIR/calls.log"`, ...lines, ""].join("\n"));
      chmodSync(path.join(kit, name), 0o755);
    }
    mkdirSync(path.join(dir, "real"));
    for (const [tool, found] of linked.filter(([name]) => WATCHED.includes(name))) {
      symlinkSync(found, path.join(dir, "real", tool));
      writeFileSync(
        path.join(kit, tool),
        [
          "#!/bin/sh",
          `printf '%s\\n' "${tool} $*" >> "$STUB_DIR/argv.log"`,
          `[ -z "\${STUB_TOOL_FAIL:-}" ] || case "${tool} $*" in $STUB_TOOL_FAIL) echo "${tool}: failed" >&2; exit 2 ;; esac`,
          `exec ${found} "$@"`,
          "",
        ].join("\n"),
      );
      chmodSync(path.join(kit, tool), 0o755);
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
    for (const [tool, found] of linked) {
      if (!without.includes(tool) && !extra.includes(tool)) symlinkSync(WATCHED.includes(tool) ? path.join(kit, tool) : found, path.join(bin, tool));
    }
    for (const name of new Set([...Object.keys(STUBS), "install", ...extra])) {
      if (without.includes(name) || (OPTIONAL.includes(name) && !withStubs.includes(name))) continue;
      symlinkSync(path.join(kit, name), path.join(bin, name));
    }
    for (const log of ["calls.log", "argv.log", "clock"]) rmSync(path.join(dir, log), { force: true });
  }
  /** What the WATCHED tools were given in their argv, a line for each call. */
  const argvLog = () => readFileSync(path.join(dir, "argv.log"), "utf-8");
  const callsLog = () => (existsSync(path.join(dir, "calls.log")) ? readFileSync(path.join(dir, "calls.log"), "utf-8") : "");
  /** The seconds the stubs' clock moved on (sleep, and a slow REST API). */
  const clock = () => (existsSync(path.join(dir, "clock")) ? Number(readFileSync(path.join(dir, "clock"), "utf-8").trim()) : 0);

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
    /** The address the script is from; PANEL unless it says another. */
    panelUrl?: string;
  }
  const scriptFor = (cloudnet: CloudnetInstall | null, panelUrl = PANEL) => rewrite(installScript({ panelUrl, runnerImage: IMAGE, cloudnet }));

  /** Runs the script as `curl ... | sudo sh -s -- <args>` does on a machine nobody watches: no terminal, umask 077. */
  function run(args: string[], env: Record<string, string> = {}, o: RunOptions = {}) {
    fresh(o.with ?? [], o.without ?? []);
    const inner = [sh, "-c", 'umask 077 && exec sh -s -- "$@"', "sh", ...args];
    const res = spawnSync(setsid || sh, setsid ? inner : inner.slice(1), {
      input: scriptFor(o.cloudnet === undefined ? CLOUDNET : o.cloudnet, o.panelUrl),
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

    it("7: Docker, on PATH, as a unit, by its socket, or as a snap that sudo's PATH does not find", () => {
      const text = "Docker is installed: its published ports bypass the firewall. A CloudNet node runs on a machine without Docker.";
      refused(accepted(), { STUB_PS: "web nginx\\n" }, text, { with: ["docker"] });
      refused(accepted(), { STUB_DOCKER_UNIT: "1" }, text);
      refused(accepted(), { STUB_SNAP_DOCKER: "1" }, text);
      writeFileSync(sys("run/docker.sock"), "");
      refused(accepted(), {}, text);
      rmSync(sys("run/docker.sock"));
      mkdirSync(sys("snap/bin"), { recursive: true });
      writeFileSync(sys("snap/bin/docker"), "");
      refused(accepted(), {}, text);
    });

    it("8: CloudNet installed already, and what removes it", () => {
      mkdirSync(sys("etc/aethera-runner"));
      writeFileSync(sys("etc/aethera-runner/cloudnet.json"), "{}");
      refused(
        accepted(),
        {},
        "CloudNet is installed here already. To install it again, remove it first: run this command with --role cloudnet --uninstall and no other option, as the panel shows it.",
      );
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
      ["etc/systemd/system/aethera-cloudnet-files.socket", "file"],
      ["etc/systemd/system/aethera-cloudnet-files@.service", "file"],
      ["etc/systemd/system/aethera-cloudnet-update.service", "file"],
      ["var/lib/aethera/cloudnet-backups", "dir"],
      ["usr/local/lib/aethera/cloudnet-node.sh", "file"],
      ["etc/systemd/system/aethera-wireguard.service", "file"],
      ["etc/aethera-runner", "link"],
      ["var/lib/aethera-runner", "link"],
      ["var/lib/aethera/cloudnet-helper", "link"],
      ["opt/cloudnet", "link"],
      ["usr/local/bin/aethera-runner", "link"],
      ["etc/systemd/system/cloudnet.service", "link"],
      ["etc/systemd/system/aethera-runner.service", "link"],
      ["etc/systemd/system/aethera-cloudnet-helper.socket", "link"],
      ["etc/systemd/system/aethera-cloudnet-helper@.service", "link"],
      ["etc/systemd/system/aethera-wireguard.service", "link"],
    ])("what an install makes, there before: %s (%s)", (at, kind) => {
      mkdirSync(path.dirname(sys(at)), { recursive: true });
      if (kind === "dir") mkdirSync(sys(at));
      else if (kind === "file") writeFileSync(sys(at), "");
      // A link to nothing: the undo's rm would take the owner's link.
      else symlinkSync("/nonexistent", sys(at));
      refused(accepted(), {}, `Already on this machine: ${sys(at)}. A CloudNet install that was cut short left this`);
    });

    it.each(["aethera-runner", "cloudnet"])("the user or group %s, there before", (name) => {
      refused(accepted(), { STUB_GETENT: name }, `Already on this machine: the user or group ${name}. A CloudNet install`);
    });

    it("all that is there before, in one message", () => {
      mkdirSync(sys("var/lib/aethera-runner"));
      mkdirSync(sys("opt/cloudnet"));
      writeFileSync(sys("etc/systemd/system/cloudnet.service"), "");
      refused(
        accepted(),
        { STUB_GETENT: "cloudnet" },
        `Already on this machine: ${sys("var/lib/aethera-runner")}, ${sys("opt/cloudnet")}, ${sys("etc/systemd/system/cloudnet.service")}, the user or group cloudnet. ` +
          "A CloudNet install that was cut short left this, or something else uses it, and the install's undo would remove it. Nothing was changed. --role cloudnet --uninstall removes what an install left (with --purge also the data an uninstall kept); else remove it yourself. Then run this again.",
      );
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

    it.each([
      ["user.rules", "*filter\n### tuple ### allow tcp 3306 0.0.0.0/0 any 0.0.0.0/0 in\n-A ufw-user-input -p tcp --dport 3306 -j ACCEPT\nCOMMIT\n"],
      ["user6.rules", "*filter\n### tuple ### allow tcp 3306 ::/0 any ::/0 in\n-A ufw6-user-input -p tcp --dport 3306 -j ACCEPT\nCOMMIT\n"],
      // On again as its package is installed again, before SSH is allowed.
      ["ufw.conf", "# /etc/ufw/ufw.conf\nENABLED=yes\nLOGLEVEL=low\n"],
    ])("10: %s of a ufw that was removed, not purged: its package would take it again", (file, content) => {
      mkdirSync(sys("etc/ufw"));
      writeFileSync(sys(`etc/ufw/${file}`), content);
      refused(accepted(), {}, "ufw has rules already. The CloudNet install sets the firewall up on a fresh machine.");
    });

    it.each(["before.rules", "after.rules", "before6.rules", "after6.rules"])("10: an installed ufw whose %s is not its package's", (file) => {
      mkdirSync(path.join(dir, "ufw-stub"));
      mkdirSync(sys("etc/ufw"));
      mkdirSync(sys("usr/share/ufw/iptables"), { recursive: true });
      for (const f of ["before.rules", "after.rules", "before6.rules", "after6.rules", "user.rules", "user6.rules"]) {
        writeFileSync(sys(`usr/share/ufw/iptables/${f}`), `# ufw: ${f}\n`);
        writeFileSync(sys(`etc/ufw/${f}`), `# ufw: ${f}\n`);
      }
      writeFileSync(sys(`etc/ufw/${file}`), `# ufw: ${file}\n-A ufw-before-input -p tcp --dport 3306 -j ACCEPT\n`);
      refused(
        accepted(),
        {},
        `${sys(`etc/ufw/${file}`)} is not ufw's own (${sys(`usr/share/ufw/iptables/${file}`)}): its rules would be live once the install turns the firewall on. The CloudNet install sets the firewall up on a fresh machine.`,
        { with: ["ufw"] },
      );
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

  describe("on the panel's own machine (--force-local)", () => {
    const local = (...more: string[]) => accepted("--force-local", ...more);
    const DOCKER = { with: ["docker"] };
    const ROOM = { STUB_FREE_KB: String(50 * 1024 * 1024) };
    const GIB = 1024 ** 3;
    const read = (at: string) => readFileSync(sys(at), "utf-8").replaceAll(root, "");

    type Container = {
      image?: string;
      running?: boolean;
      env?: string[];
      binds?: string[];
      workdir?: string;
      /** Its compose file and its env file. */
      composed?: [string, string];
      memory?: number;
      user?: string;
      ports?: string[];
      server?: boolean;
      state?: string;
    };
    /** A container of the machine: what `docker inspect` says of it, a file for each thing. */
    function container(name: string, say: Container) {
      const at = path.join(dir, "docker", name);
      mkdirSync(at, { recursive: true });
      const put = (file: string, text: string) => writeFileSync(path.join(at, file), text);
      const lines = (of: string[]) => of.map((one) => `${one}\n`).join("");
      put("image", say.image ?? "itzg/minecraft-server");
      put("running", `${say.running ?? true}\n`);
      if (say.env) put("env", lines(say.env));
      if (say.binds) put("binds", lines(say.binds));
      if (say.workdir) put("workdir", `${say.workdir}\n`);
      if (say.composed) put("composed", `${say.composed.join(",")}\n`);
      if (say.memory !== undefined) put("memory", `${say.memory}\n`);
      if (say.user) put("user", `${say.user}\n`);
      if (say.ports) put("ports", lines(say.ports));
      if (say.server) put("server", "");
      if (say.state) put("state.json", say.state);
    }
    const panel = (more: Container = {}) =>
      container("aethera-app", {
        image: "ghcr.io/jaameypr/aethera-next:latest",
        env: ["JWT_SECRET=very-secret", `APP_PUBLIC_URL=${PANEL}`, "PORT=3000"],
        binds: ["/var/run/docker.sock", sys("srv/data"), sys("srv/backup")],
        workdir: sys("srv/aethera"),
        memory: GIB,
        ...more,
      });
    const memory = (mb: number) => writeFileSync(sys("proc/meminfo"), `MemTotal:       ${mb * 1024} kB\nMemFree:  1 kB\n`);

    /** A panel's machine: the panel, its database and its folders, Docker, 16 GiB of memory. */
    beforeEach(() => {
      copyFileSync(path.join(kit, "systemctl"), path.join(kit, "systemctl-of-any"));
      chmodSync(path.join(kit, "systemctl-of-any"), 0o755);
      for (const [name, lines] of Object.entries(LOCAL_STUBS)) {
        const log = name === "systemctl" ? [] : [`echo "${name} $*" >> "$STUB_DIR/calls.log"`];
        writeFileSync(path.join(kit, name), ["#!/bin/sh", 'PATH="$STUB_DIR/real:$PATH"', ...log, ...lines, ""].join("\n"));
        chmodSync(path.join(kit, name), 0o755);
      }
      extra = Object.keys(LOCAL_STUBS);
      for (const d of ["srv/data", "srv/backup", "srv/aethera", "proc/sys/net", "sys/fs/cgroup", "var/lib/docker", "run/containerd", "usr/sbin"]) {
        mkdirSync(sys(d), { recursive: true });
      }
      writeFileSync(sys("sys/fs/cgroup/cgroup.controllers"), "cpuset cpu io memory hugetlb pids\n");
      writeFileSync(sys("run/docker.sock"), "");
      writeFileSync(sys("usr/sbin/nft"), NFT, { mode: 0o755 });
      memory(16384);
      panel();
      container("aethera-mongo", { image: "mongo:7", memory: GIB / 2, ports: ["27017"] });
    });
    afterEach(() => {
      extra = [];
    });

    /** Refused before anything changed, also in Docker. */
    function refusedHere(args: string[], env: Record<string, string>, text: string) {
      const res = refused(args, { ...ROOM, ...env }, text, DOCKER);
      expect(res.calls).not.toMatch(/^(docker (volume|cp|run|rm|stop|restart|exec)|setfacl|nft|systemctl (enable|stop))/m);
      return res;
    }
    const install = (args: string[] = [], env: Record<string, string> = {}) => run(local(...args), { ...ROOM, ...env }, DOCKER);
    const config = () => parseCloudnetConfig(JSON.parse(readFileSync(sys("etc/aethera-runner/cloudnet.json"), "utf-8")));
    /** The lines of a unit's part, and of what a service gets on top here. */
    const section = (unit: string, name: string) => read(`etc/systemd/system/${unit}`).split(`[${name}]\n`)[1].split("\n\n")[0].trimEnd().split("\n");
    const dropin = (unit: string) => read(`etc/systemd/system/${unit}.d/50-aethera-local.conf`).split("\n");
    /** The lines of a chain of the rules. */
    const chain = (name: string) =>
      read("etc/aethera-runner/cloudnet.nft").split(`  chain ${name} {\n`)[1].split("\n  }\n")[0].split("\n").map((line) => line.trim());
    /** The bridges the rules name. */
    const defined = () => read("etc/aethera-runner/bridges.nft").split("\n").filter((line) => line.startsWith("define "));

    /** Everything of an install gone from the test's machine, as after an uninstall. */
    function wipe() {
      for (const at of ["etc/aethera-runner", "var/lib/aethera-runner", "var/lib/aethera", "opt/cloudnet", "run/cloudnet", "etc/systemd/system", "usr/local/bin/aethera-runner"]) {
        rmSync(sys(at), { recursive: true, force: true });
      }
      mkdirSync(sys("etc/systemd/system"));
      for (const at of ["users", "uids", "cloudnet-up", "claim", "proof"]) rmSync(path.join(dir, at), { recursive: true, force: true });
    }

    /** A failed install next to the panel, undone: nothing of its own is left, the rest is as it was. */
    function undoneHere(res: { status: number | null; out: string; calls: string }, step: number, text: string) {
      expect(res.out).toContain(text);
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain(`The install stopped at step ${step} of 9. Undoing what it did...`);
      expect(res.out).toContain(
        "Undone. What apt installed stays (Java and the rest), and Adoptium's apt source. The panel, its containers and your firewall are as they were.",
      );
      expect(readdirSync(sys("etc/systemd/system"))).toEqual([]);
      for (const at of ["etc/aethera-runner", "var/lib/aethera-runner", "var/lib/aethera", "opt/cloudnet", "usr/local/bin/aethera-runner"]) {
        expect(existsSync(sys(at)), at).toBe(false);
      }
      expect(existsSync(path.join(dir, "volume")), "the proof").toBe(false);
      const users = path.join(dir, "users");
      expect(existsSync(users) ? readFileSync(users, "utf-8") : "").toBe("");
      // Never ufw's on and off, never a container, never another volume.
      expect(res.calls).not.toMatch(/^ufw (?!status|show|allow in on br-aethera-rt proto tcp to |delete |--force delete )/m);
      expect(res.calls).not.toMatch(/^docker (run|rm|stop|restart|exec|kill|system|pull)/m);
      expect(res.calls).not.toMatch(/^docker volume (rm (?!aethera-local-node-proof$)|create (?!--label ))/m);
      for (const folder of ["srv/data", "srv/backup", "srv/aethera"]) expect(existsSync(sys(folder)), folder).toBe(true);
      for (const [, folder] of res.calls.matchAll(/^setfacl -n -m \S+ (.*)$/gm)) {
        for (const user of ["cloudnet", "aethera-runner"]) expect(res.calls).toContain(`setfacl -n -x u:${user} ${folder}\n`);
      }
      return res;
    }

    describe("refuses", () => {
      it("the install without the flag, and names the flag", () => {
        const res = refused(accepted(), {}, "This is the panel's machine. A CloudNet node needs a machine of its own.", DOCKER);
        expect(res.out).toContain("--force-local puts it here");
      });

      it.each<[string, () => void, Record<string, string>, string]>([
        ["without Docker", () => {}, { STUB_NO_DOCKER: "1" }, "/run/docker.sock), in which the panel runs"],
        ["with no panel in Docker", () => rmSync(path.join(dir, "docker", "aethera-app"), { recursive: true }), {}, "the panel is not here. On any other machine leave --force-local out."],
        ["with the panel stopped", () => panel({ running: false }), {}, "The panel on this machine does not run. Start it first"],
        ["with another panel", () => panel({ env: ["APP_PUBLIC_URL=https://panel.example.org"] }), {}, `is not the one this command is from (${PANEL})`],
        ["with a panel that says no address", () => panel({ env: ["PORT=3000"] }), {}, "is not the one this command is from"],
      ])("a machine %s: the flag turns off no check elsewhere", (_what, change, env, text) => {
        change();
        refusedHere(local(), env, text);
      });

      it("a machine whose nftables service flushes every rule, one without cgroup v2, and less than 20 GiB", () => {
        refusedHere(local(), { STUB_NFTABLES_ENABLED: "1" }, "may flush the ones that keep CloudNet away from the panel");
        refusedHere(local(), { STUB_FREE_KB: String(20 * 1024 * 1024 - 1) }, "CloudNet needs 20 GiB free");
        writeFileSync(sys("sys/fs/cgroup/cgroup.controllers"), "cpuset cpu io pids\n");
        refusedHere(local(), {}, "systemd cannot limit CloudNet's memory here");
        rmSync(sys("sys/fs/cgroup/cgroup.controllers"));
        refusedHere(local(), {}, "systemd cannot limit CloudNet's memory here");
      });

      it.each<[string, Record<string, string>, string]>([
        ["a bridge of its owner's called br-lan", { STUB_LINK: "br-lan" }, "br-lan is not the bridge of a Docker network, but is named like one"],
        ["a bridge named as one of a Docker network that is gone", { STUB_LINK: "br-fedcba987654" }, "br-fedcba987654 is not the bridge of a Docker network"],
        ["a default route through a br-* bridge", { STUB_ROUTE_DEV: "br-0123456789ab" }, "This machine's default route leaves through br-0123456789ab, which counts as a bridge of Docker's"],
        ["a default route through docker0", { STUB_ROUTE_DEV: "docker0" }, "This machine's default route leaves through docker0"],
        ["an IPv6 default route through a br-* bridge", { STUB_ROUTE6_DEV: "br-0123456789ab" }, "This machine's IPv6 default route leaves through br-0123456789ab"],
      ])("a machine with %s: its network would pass for the containers", (_what, env, text) => {
        const res = refusedHere(local(), env, text);
        expect(res.out).toContain("a name that does not start with br-, such as br0, then run this again. Nothing was changed.");
      });

      it("a Docker network whose bridge no rule can name", () => {
        refusedHere(local(), { STUB_BRIDGES: `${BRIDGES}\\n${"b".repeat(64)} my+bridge` }, "The bridge my+bridge of a Docker network has more in its name");
      });

      it("a second node here, and what an install left", () => {
        mkdirSync(sys("etc/aethera-runner"));
        writeFileSync(sys("etc/aethera-runner/cloudnet.json"), "{}");
        refusedHere(local(), {}, "CloudNet is installed here already.");
        rmSync(sys("etc/aethera-runner"), { recursive: true });
        writeFileSync(sys("etc/systemd/system/aethera-cloudnet-net.service"), "");
        refusedHere(local(), {}, "Already on this machine");
      });

      it.each<[string, string[], string]>([
        ["a proxy port among the services'", ["--proxy-port", "44960"], "The proxy port 44960 is one of the services' (44955-45954)."],
        ["services below CloudNet's own first port", ["--service-ports", "40000-41000"], "The services' ports are from 44955 to 65535: 40000-41000"],
        ["a range that ends before it starts", ["--service-ports", "46000-45000"], "The services get 100 to 2000 ports"],
        ["too few", ["--service-ports", "45000-45098"], "The services get 100 to 2000 ports"],
        ["too many", ["--service-ports", "45000-47000"], "The services get 100 to 2000 ports"],
        ["WireGuard's port in it", ["--service-ports", "51000-52000"], "hold 51820"],
        ["no range", ["--service-ports", "45000"], "--service-ports takes the first and the last port"],
        ["a range with more to it", ["--service-ports", "45000-46000 x"], "--service-ports takes the first and the last port"],
        ["a memory that is no number", ["--memory", "4G"], "--memory takes a number of MB: 4G"],
        ["a memory too small", ["--memory", "1000"], "CloudNet needs at least 1536 MB (--memory 1000)."],
        ["a memory that leaves the panel none", ["--memory", "13825"], "The most is 13824 MB."],
      ])("%s", (_what, args, text) => {
        refusedHere(local(...args), {}, text);
      });

      it("--memory and --service-ports without it, and all three for a servers node", () => {
        for (const option of [["--memory", "4096"], ["--service-ports", "45000-46000"]]) {
          expect(refused(accepted(...option), {}, "go with --force-local, on the panel's own machine.").calls).toBe("");
        }
        for (const option of [["--force-local"], ["--memory", "4096"], ["--service-ports", "45000-46000"]]) {
          refused(["--token", TOKEN, ...option], {}, "are for a CloudNet node (--role cloudnet).");
        }
        refused(["--role", "cloudnet", "--update", "--force-local"], {}, "--force-local does not go with --role cloudnet --update");
      });

      it("a port another program or a server has, also one that is stopped, and names it", () => {
        refusedHere(local(), { STUB_SSH_PORTS: "22 44950" }, "Port 44950 is taken by a program that listens on it.");
        refusedHere(local(), { STUB_SSH_PORTS: "22 45954" }, "Port 45954 is taken by a program that listens on it.");
        container("aethera-mc-demo-one", { server: true, running: false, memory: GIB, ports: ["44960"] });
        const res = refusedHere(local(), {}, "Port 44960 is taken by the container aethera-mc-demo-one.");
        expect(res.out).toContain("Your servers keep their ports");
        // A range of ports that only reaches into the services'.
        container("aethera-mc-demo-one", { ports: ["44900-44955"] });
        refusedHere(local(), {}, "Port 44955 is taken by the container aethera-mc-demo-one.");
        container("aethera-mc-demo-one", { ports: ["2812"] });
        refusedHere(local(), {}, "Port 2812 is taken by the container aethera-mc-demo-one.");
      });

      it("a port of the services' that is taken over udp, but none of CloudNet's other ports", () => {
        refusedHere(local(), { STUB_UDP_PORTS: "68 45000" }, "Port 45000 (udp) is taken by a program that listens on it.");
        container("aethera-mc-demo-one", { server: true, running: false, memory: GIB, ports: ["44960/udp"] });
        refusedHere(local(), {}, "Port 44960 (udp) is taken by the container aethera-mc-demo-one.");
        container("aethera-mc-demo-one", { ports: ["2812/udp", "44950/udp"] });
        const res = install();
        expect(res.status, res.out).toBe(0);
        expect(res.out).not.toContain("is taken by");
      });

      it("too little memory, with the numbers", () => {
        memory(3900);
        refusedHere(
          local(),
          {},
          "Too little memory is left for CloudNet, which needs 1536 MB. This machine has 3900 MB of memory. 2560 MB are kept for the panel (1024), its database (512), your servers (0) and the system (1024). That leaves 1340 MB.",
        );
      });

      it.each<[string, () => string, string]>([
        ["that holds CloudNet's", () => sys("opt"), "which CloudNet's services need"],
        ["that holds the helper's", () => sys("var/lib/aethera"), "which CloudNet's services need"],
        ["that is the whole disk", () => "/", "or is the whole disk"],
        ["with a space", () => sys("srv/my data"), "holds more than letters"],
        ["that a unit reads as more", () => `${sys("srv")}/x%n`, "holds more than letters"],
        ["by a link", () => sys("srv/link"), "which CloudNet's services need"],
      ])("a folder of the panel's %s", (_what, folder, text) => {
        symlinkSync(sys("opt"), sys("srv/link"));
        panel({ binds: [folder()] });
        refusedHere(local(), {}, text);
      });
    });

    it("finds the panel by its image too, beside an old one that is stopped, and reads its address as a browser does", () => {
      rmSync(path.join(dir, "docker", "aethera-app"), { recursive: true });
      container("my-panel", {
        image: "ghcr.io/jaameypr/aethera-next:1.4.0",
        env: ["APP_PUBLIC_URL=HTTPS://Panel.Example.com:443/ui/"],
        binds: [sys("srv/data")],
        memory: 0,
      });
      container("aethera-old", { image: "ghcr.io/jaameypr/aethera-next:1.2.0", running: false });
      const res = install();
      expect(res.status, res.out).toBe(0);
    });

    it("installs next to the panel: its users, its walls, its limit and what the runner is told", () => {
      container("aethera-mc-demo-one", { server: true, memory: 4 * GIB, ports: ["25570"], user: "899" });
      container("aethera-mc-demo-two", { server: true, running: false, memory: 2 * GIB, ports: ["25571"], user: "897:898" });
      container("aethera-runner", { image: "ghcr.io/jaameypr/aethera-runner:1.3.0", binds: [sys("srv/node-data"), "/etc/localtime"] });
      mkdirSync(sys("srv/node-data"));
      const res = install([], { STUB_PROCS: "0 0\\n896 100\\n" });
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("16384 MB of memory. 8704 MB are kept for the panel (1024), its database (512), your servers (6144) and the system (1024).");
      expect(res.out).toContain("CloudNet gets at most 7680 MB of memory, 44950 for its proxy and 44955 to 45954 for its services. Your firewall stays as it is.");
      expect(res.out).toContain("tasks task Proxy set hostAddress public");

      // None of ufw's calls, and no change in Docker but the proof's.
      expect(res.calls).not.toMatch(/^(ufw|sshd|iptables)/m);
      expect(res.calls.match(/^apt-get install .*/gm)?.[0]).toBe(
        "apt-get install -y -qq --no-install-recommends ca-certificates curl openssl libatomic1 unzip iproute2 wireguard-tools nftables acl",
      );
      const inDocker = res.calls.split("\n").filter((line) => line.startsWith("docker "));
      expect(inDocker.filter((line) => !/^docker (info|ps|inspect|network (inspect|ls))( |$)/.test(line))).toEqual([
        "docker volume rm aethera-local-node-proof",
        expect.stringMatching(/^docker volume create --label aethera\.local-node=[0-9a-f]{64} aethera-local-node-proof$/),
        "docker volume rm aethera-local-node-proof",
      ]);

      // Numbers nothing has: 899 to 896 are a container's or a process's.
      expect(res.calls).toContain("useradd --system --user-group --uid 895 --shell /usr/sbin/nologin");
      expect(res.calls).toContain("useradd --system --user-group --uid 894 --shell /usr/sbin/nologin");
      expect(read("etc/aethera-runner/role")).toBe("cloudnet\nlocal\n");

      // Each folder, shut to both users before one of them runs anything, and tried.
      const folders = ["srv/aethera", "srv/backup", "srv/data", "srv/node-data"];
      expect(readFileSync(sys("etc/aethera-runner/protected"), "utf-8").split("\n").filter(Boolean)).toEqual(
        [...folders, "var/lib/containerd", "var/lib/docker"].map(sys).sort(),
      );
      expect(mode(sys("etc/aethera-runner/protected"))).toBe(0o600);
      const lines = res.calls.split("\n");
      const enrolled = lines.findIndex((line) => line.startsWith("aethera-runner enroll"));
      for (const folder of folders) {
        const shut = lines.indexOf(`setfacl -n -m u:cloudnet:---,u:aethera-runner:--- ${sys(folder)}`);
        expect(shut, folder).toBeGreaterThan(0);
        expect(shut).toBeLessThan(enrolled);
        for (const user of ["cloudnet", "aethera-runner"]) {
          const tried = lines.findIndex((line) => line.startsWith(`runuser -u ${user} -- sh -c [ -r`) && line.endsWith(` ${sys(folder)}`));
          expect(tried, `${user} ${folder}`).toBeGreaterThan(shut);
          expect(tried).toBeLessThan(enrolled);
        }
      }
      expect(lines.some((line) => line.startsWith("nsenter") && line.endsWith(` ${sys("run/docker.sock")}`))).toBe(true);

      // The proof: the label is the hash of the bytes and the token, and it is gone.
      const claim = parseLocalClaim(JSON.parse(readFileSync(path.join(dir, "claim"), "utf-8")));
      expect(claim).toEqual({ nonce: expect.any(String), proxyPort: 44950, servicePorts: [44955, 45954], memoryMaxMb: 7680 });
      expect(readFileSync(path.join(dir, "proof"), "utf-8")).toBe(`${LOCAL_PROOF_LABEL}=${sha256(localProofText(claim.nonce, TOKEN))}\n`);
      expect(existsSync(path.join(dir, "volume"))).toBe(false);
      for (const given of [res.calls, argvLog(), res.out]) {
        expect(given).not.toContain(claim.nonce);
        expect(given).not.toContain(TOKEN);
        expect(given).not.toContain("very-secret");
      }
      expect(res.calls).toContain("  passes AETHERA_INSTALL_TOKEN,AETHERA_RUNNER_STATE,NODE_EXTRA_CA_CERTS,AETHERA_LOCAL_NODE");

      // The units are every node's; what differs is in drop-ins.
      // One value is another here: "public" is Docker's bridge, never every address of the panel's machine.
      expect(read("etc/systemd/system/cloudnet.service")).toBe(cloudnetUnit("/usr/lib/jvm/temurin-25-jre-amd64/bin/java", "172.17.0.1"));
      expect(read("etc/systemd/system/aethera-runner.service")).toBe(runnerUnit(""));
      expect(read("etc/systemd/system/aethera-cloudnet-helper@.service")).toBe(HELPER_SERVICE);
      expect(section("system-aethera.slice", "Slice")).toEqual(["MemoryAccounting=yes", "MemoryMax=7680M", "MemorySwapMax=0", "CPUWeight=50", "IOWeight=50"]);
      expect(read("etc/systemd/system/cloudnet.service.d/50-aethera-local.conf")).toBe(`# Aethera: CloudNet next to the panel, in the slice with the limit, and with
# fewer rights. When memory runs out, its services end before the panel.
# Written again by the install script's --role cloudnet --update: what you
# change yourself goes into a drop-in of another name.
[Unit]
After=docker.service aethera-cloudnet-net.service
Requires=aethera-cloudnet-net.service

[Service]
Slice=system-aethera.slice
ExecStartPre=+/usr/sbin/nft -f /etc/aethera-runner/cloudnet.nft
OOMScoreAdjust=500
TasksMax=4096
UMask=0077
KeyringMode=private
RemoveIPC=yes
ProtectProc=invisible
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
Environment=CLOUDNET_CONFIG_MAXMEMORY=5184
`);
      // The helper, which is root, cannot write ufw's rules here.
      expect(read("etc/systemd/system/aethera-cloudnet-helper@.service.d/50-aethera-local.conf")).toContain(
        "\nReadOnlyPaths=-/etc/ufw\n",
      );
      // Every service the install wrote has its walls, whichever it is: but for
      // the two that load the rules, each one by its name.
      const services = readdirSync(sys("etc/systemd/system")).filter((name) => name.endsWith(".service"));
      expect(services.sort()).toEqual([
        "aethera-cloudnet-files@.service",
        "aethera-cloudnet-helper@.service",
        "aethera-cloudnet-net.service",
        "aethera-cloudnet-update.service",
        "aethera-cloudnet-walls.service",
        "aethera-runner.service",
        "aethera-wireguard.service",
        "cloudnet.service",
      ]);
      const hidden =
        "InaccessiblePaths=-/srv/aethera -/srv/backup -/srv/data -/srv/node-data -/var/lib/containerd -/var/lib/docker -/var/run/docker.sock -/run/docker.sock -/run/docker -/run/containerd";
      // Root's own may ask systemd; what runs as one of the two users may not.
      const users = ["cloudnet.service", "aethera-runner.service", "aethera-cloudnet-files@.service"];
      for (const unit of services.filter((name) => !/-(net|walls)\.service$/.test(name))) {
        expect(read(`etc/systemd/system/${unit}.d/60-aethera-local-paths.conf`).trimEnd().split("\n").at(-1), unit).toBe(
          `${hidden}${users.includes(unit) ? " -/run/dbus" : ""}`,
        );
        // None of the two users sees another process of the machine's.
        expect(dropin(unit).includes("ProtectProc=invisible"), unit).toBe(users.includes(unit));
      }
      // One limit for all that works for CloudNet.
      for (const unit of ["cloudnet.service", "aethera-cloudnet-files@.service", "aethera-cloudnet-update.service"]) {
        expect(dropin(unit), unit).toContain("Slice=system-aethera.slice");
      }
      // Neither CloudNet, nor the runner, nor another node of the network without the rules.
      for (const unit of ["cloudnet.service", "aethera-runner.service", "aethera-wireguard.service"]) {
        expect(dropin(unit), unit).toContain("Requires=aethera-cloudnet-net.service");
        expect(dropin(unit).some((line) => /^After=.*aethera-cloudnet-net\.service$/.test(line)), unit).toBe(true);
      }

      // What each of the two users may reach on the machine, loaded before CloudNet runs.
      expect(chain("out").slice(1)).toEqual(["meta skuid 894 jump cloudnet", "meta skuid 895 jump runner"]);
      const bridges = ["oifname $docker_bridges reject", 'oifname "br-*" reject'];
      const cloud = ["ip daddr { 169.254.0.0/16, 100.100.100.200, 168.63.129.16 } reject", "ip6 daddr { fe80::/10, fd00:ec2::254 } reject"];
      expect(chain("cloudnet")).toEqual([
        "ct direction reply tcp sport { 1410, 2812, 44950, 44955-45954 } accept",
        "ct direction reply udp sport { 44955-45954 } accept",
        "ct direction reply drop",
        "ct state established,related accept",
        "meta l4proto { tcp, udp } ct original proto-dst 53 accept",
        'include "/etc/aethera-runner/own.[n]ft"',
        "ct status dnat reject",
        'oifname "lo" tcp dport { 1410, 2812, 44950, 44955-45954 } accept',
        'oifname "lo" udp dport { 44955-45954 } accept',
        'oifname "lo" reject',
        // Of the other side of WireGuard: the nodes of its network, from its own address.
        'oifname "aethera0" ip daddr . ip saddr @cluster_peers meta l4proto tcp accept',
        'oifname "aethera0" reject',
        ...bridges,
        ...cloud,
      ]);
      // The runner: name service, CloudNet's REST API and the panel's port. It listens on nothing.
      expect(chain("runner")).toEqual([
        "ct direction reply drop",
        "ct state established,related accept",
        "meta l4proto { tcp, udp } ct original proto-dst 53 accept",
        "ct status dnat meta l4proto tcp ct original proto-dst 443 accept",
        "ct status dnat reject",
        'oifname "lo" tcp dport { 2812, 443 } accept',
        'oifname "lo" reject',
        'oifname "aethera0" reject',
        ...bridges,
        ...cloud,
      ]);
      // CloudNet's ports, at every address of the machine over IPv4 and IPv6:
      // the proxy's for the router's network, all others for the machine alone.
      expect(chain("in")).toEqual([
        "type filter hook input priority filter; policy accept;",
        // The machine's own connections to its containers have ports of this range too.
        "ct state established,related accept",
        'iifname "lo" accept',
        'iifname "aethera0" ip saddr . ip daddr @cluster_peers tcp dport { 1410, 44955-45954 } accept',
        'iifname "aethera0" drop',
        "udp dport @cluster_port ip saddr @cluster_from4 accept",
        "udp dport @cluster_port ip6 saddr @cluster_from6 accept",
        "udp dport @cluster_port drop",
        "iifname $router_bridges tcp dport 44950 accept",
        "tcp dport { 1410, 2812, 44950, 44955-45954 } drop",
        "udp dport { 44955-45954 } drop",
      ]);
      // No container gets to another node, and no other node to a container.
      expect(chain("forward").slice(1)).toEqual(['iifname "aethera0" drop', 'oifname "aethera0" drop']);
      const rules = read("etc/aethera-runner/cloudnet.nft").split("\n").map((line) => line.trim());
      // Every interface is named there: no pattern lets one in.
      expect(rules.filter((line) => line.includes("iifname") && line.includes("*"))).toEqual([]);
      expect(rules).toContain('include "/etc/aethera-runner/bridges.nft"');
      // Who the other nodes are is root's helper's to say, after the table is there.
      expect(rules.filter(Boolean).at(-1)).toBe('include "/var/lib/aethera/cloudnet-helper/firewall/cluster.[n]ft"');
      expect(mode(sys("etc/aethera-runner/bridges.nft"))).toBe(0o644);
      expect(defined()).toEqual(['define router_bridges = { "br-aethera-rt" }', 'define docker_bridges = { "br-0123456789ab", "docker0" }']);
      const loaded = lines.indexOf("systemctl enable --now aethera-cloudnet-net.service");
      expect(loaded).toBeGreaterThan(0);
      const started = lines.findIndex((line) => line.startsWith("systemctl enable --now cloudnet.service"));
      expect(loaded).toBeLessThan(started);
      expect(read("etc/systemd/system/aethera-cloudnet-net.service")).toContain("\nExecStart=/usr/sbin/nft -f /etc/aethera-runner/cloudnet.nft\n");
      // And looked after.
      expect(lines.indexOf("systemctl enable --now aethera-cloudnet-walls.timer")).toBeGreaterThan(loaded);
      expect(section("aethera-cloudnet-walls.timer", "Timer")).toEqual(["OnActiveSec=30", "OnUnitActiveSec=30", "AccuracySec=5"]);
      expect(section("aethera-cloudnet-walls.service", "Service")).toContain("ExecStart=/bin/sh /etc/aethera-runner/walls.sh");

      expect(config()).toMatchObject({
        proxyPort: 44950,
        sshPorts: [],
        local: { servicePorts: [44955, 45954], memoryMaxMb: 7680, proxyAddress: "172.17.0.1" },
      });
      expect(readdirSync(sys("tmp"))).toEqual([]);
    });

    it.each<[string, string[], number]>([
      ["the usual ports", [], 44950],
      ["a proxy on 25565", ["--proxy-port", "25565"], 25565],
      ["a proxy below CloudNet's own", ["--proxy-port", "1200"], 1200],
      ["a proxy next to a port of CloudNet's", ["--proxy-port", "1411"], 1411],
      ["a proxy above, and other ports for the services", ["--proxy-port", "60000", "--service-ports", "50000-51000"], 60000],
      ["services up to the last port", ["--service-ports", "64000-65535"], 44950],
    ])("lets CloudNet open its ports and no other where systemd can: %s", (_what, args, proxy) => {
      const res = install(args, { STUB_BPF: "+BPF_FRAMEWORK" });
      expect(res.status, res.out).toBe(0);
      const at = args.indexOf("--service-ports");
      const [from, to] = at < 0 ? [44955, 45954] : args[at + 1].split("-").map(Number);
      const denied = [...read("etc/systemd/system/cloudnet.service.d/50-aethera-local.conf").matchAll(/^SocketBindDeny=(tcp|udp):(\d+)-(\d+)$/gm)];
      for (const proto of ["tcp", "udp"]) {
        const open = new Set(Array.from({ length: 65536 }, (_, port) => port));
        for (const [, of, low, high] of denied) {
          if (of !== proto) continue;
          expect(Number(low)).toBeLessThanOrEqual(Number(high));
          for (let port = Number(low); port <= Number(high); port++) open.delete(port);
        }
        const services = Array.from({ length: to - from + 1 }, (_, i) => from + i);
        // 0 is "any free port", which CloudNet and Netty ask for.
        const own = proto === "tcp" ? [0, 1410, 2812, proxy, ...services] : [0, ...services];
        expect([...open]).toEqual([...new Set(own)].sort((a, b) => a - b));
      }
    });

    it("says so when WireGuard's port is another program's, as a VPN of the owner's", () => {
      const res = install([], { STUB_UDP_PORTS: "51820" });
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("Port 51820 (udp) is taken by a program that listens on it. The node runs all the same, but cannot be connected with other nodes");
    });

    it("asks the Docker of this machine, whatever context its owner uses", () => {
      const env = { STUB_FAR_DOCKER: "1", DOCKER_HOST: "ssh://root@other.example.com", DOCKER_CONTEXT: "other" };
      const res = install([], env);
      expect(res.status, res.out).toBe(0);
      expect(run(["--role", "cloudnet", "--update"], env, DOCKER).out).toContain("CloudNet is kept out of: ");
    });

    it("keeps CloudNet out of an env and a compose file that are elsewhere, and leaves it what every program needs", () => {
      mkdirSync(sys("etc/secrets"), { recursive: true });
      writeFileSync(sys("etc/secrets/panel.env"), "MONGO_PASS=x");
      writeFileSync(sys("srv/stack.yml"), "services: {}");
      panel({
        binds: ["/var/run/docker.sock", sys("srv/data"), "/etc/hosts", "/etc/resolv.conf", "/etc/ssl/certs", "/etc/ssl/certs/ca-certificates.crt", "/usr/share/zoneinfo/Europe/Berlin", "/usr/local/share/ca-certificates"],
        composed: [`${sys("srv/aethera")}/docker-compose.yml,${sys("srv/stack.yml")}`, sys("etc/secrets/panel.env")],
      });
      const res = install();
      expect(res.status, res.out).toBe(0);
      expect(readFileSync(sys("etc/aethera-runner/protected"), "utf-8").split("\n").filter(Boolean)).toEqual(
        ["etc/secrets/panel.env", "srv/aethera", "srv/data", "srv/stack.yml", "var/lib/containerd", "var/lib/docker"].map(sys).sort(),
      );
      expect(res.calls).toContain(`setfacl -n -m u:cloudnet:---,u:aethera-runner:--- ${sys("etc/secrets/panel.env")}\n`);
      expect(res.calls).not.toMatch(/^setfacl .*(hosts|resolv|\/ssl|zoneinfo|ca-certificates)/m);
    });

    it("takes no number a container's server runs as, also one that is stopped", () => {
      container("aethera-mc-demo-one", { server: true, running: false, memory: GIB, env: ["RCON_PASSWORD=very-secret", "UID=899", "GID=898", "PUID=897"] });
      const res = install();
      expect(res.status, res.out).toBe(0);
      expect(res.calls).toContain("useradd --system --user-group --uid 896 ");
      expect(res.calls).toContain("useradd --system --user-group --uid 895 ");
      expect(`${res.out}${res.calls}${argvLog()}`).not.toContain("very-secret");
    });

    it.each([
      ["https://panel.example.com:8443", 8443],
      ["http://192.0.2.10:3000", 3000],
      ["http://panel.lan", 80],
    ])("lets the runner reach a panel at %s by its port alone", (panelUrl, port) => {
      panel({ env: [`APP_PUBLIC_URL=${panelUrl}`] });
      const res = run(local(), ROOM, { ...DOCKER, panelUrl });
      expect(res.status, res.out).toBe(0);
      expect(chain("runner")).toContain(`ct status dnat meta l4proto tcp ct original proto-dst ${port} accept`);
      expect(chain("runner")).toContain(`oifname "lo" tcp dport { 2812, ${port} } accept`);
    });

    describe("what looks after the rules", () => {
      const walls = (env: Record<string, string> = {}) =>
        spawnSync(sh, [sys("etc/aethera-runner/walls.sh")], { env: { PATH: process.env.PATH, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv });
      const kernel = () => path.join(dir, "kernel");
      const said = () => JSON.parse(readFileSync(sys("var/lib/aethera/cloudnet-helper/walls.json"), "utf-8")) as { ok: boolean; at: number; lostAt: number | null };
      const want = () => readFileSync(sys("etc/aethera-runner/cloudnet.nft"), "utf-8");

      it("loads them again when another program took them away or changed them, and notes when that was", () => {
        expect(install().status).toBe(0);
        writeFileSync(kernel(), want());
        expect(walls().status).toBe(0);
        expect(said()).toEqual({ ok: true, at: expect.any(Number), lostAt: null });
        // The runner, another user, reads it.
        expect(mode(sys("var/lib/aethera/cloudnet-helper/walls.json"))).toBe(0o644);

        // nft flush ruleset
        rmSync(kernel());
        const lost = walls();
        expect(lost.status).toBe(0);
        expect(lost.stderr.toString()).toContain("<4>The rules that keep CloudNet away from the panel were gone or changed.");
        expect(readFileSync(kernel(), "utf-8")).toBe(want());
        const { lostAt } = said();
        expect(Math.abs(Date.now() / 1000 - lostAt!)).toBeLessThan(60);

        // Found whole the next time: when they were gone is still known.
        const again = walls();
        expect(again.stderr.toString()).toBe("");
        expect(said().lostAt).toBe(lostAt);

        // One chain flushed, the table still there.
        writeFileSync(kernel(), want().replace(/ {2}chain cloudnet \{[^}]*\}/, "  chain cloudnet {}"));
        expect(walls().stderr.toString()).toContain("gone or changed");
        expect(readFileSync(kernel(), "utf-8")).toBe(want());
      });

      it("says when they cannot be loaded", () => {
        expect(install().status).toBe(0);
        expect(walls({ STUB_NFT_FAIL: "1" }).status).toBe(1);
        expect(said()).toEqual({ ok: false, at: expect.any(Number), lostAt: null });
      });
    });

    it("takes --memory over the worked-out limit, with a warning, and another range", () => {
      const res = install(["--memory", "9000", "--service-ports", "50000-50999"]);
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("Warning: --memory 9000 is more than the 8192 MB that are left over.");
      expect(config().local).toMatchObject({ memoryMaxMb: 9000, servicePorts: [50000, 50999] });
    });

    it.each<[string, Record<string, string>]>([
      ["that is switched off", { STUB_GATEWAY: "" }],
      ["whose address the machine does not have", { STUB_DOCKER0: "172.18.0.1" }],
      ["of IPv6 alone", { STUB_GATEWAY: "fd00::1\\n" }],
    ])("with a bridge of Docker's %s, has no address for the router and says so", (_what, env) => {
      const res = install([], env);
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("Docker has no bridge of its own here (docker0)");
      expect(res.out).not.toContain("set hostAddress public");
      // A proxy that is given the name all the same is open to nobody.
      expect(read("etc/systemd/system/cloudnet.service")).toBe(cloudnetUnit("/usr/lib/jvm/temurin-25-jre-amd64/bin/java", "127.0.0.1"));
      expect(chain("in").slice(-2)).toEqual(["tcp dport { 1410, 2812, 44950, 44955-45954 } drop", "udp dport { 44955-45954 } drop"]);
      expect(config().local?.proxyAddress).toBeNull();
    });

    it("names the servers runner whose servers run here, where the panel's own host is off", () => {
      const state = JSON.stringify({ nodeId: "65f0000000000000000000a1", nodeName: "here" }, null, 2);
      container("aethera-runner", { image: "ghcr.io/jaameypr/aethera-runner:1.3.0", state });
      panel({ env: [`APP_PUBLIC_URL=${PANEL}`, "AETHERA_LOCAL_HOST= Off "] });
      const res = install();
      expect(res.status, res.out).toBe(0);
      expect(parseLocalClaim(JSON.parse(readFileSync(path.join(dir, "claim"), "utf-8"))).serversNode).toBe("65f0000000000000000000a1");
    });

    it("stops where that runner does not say which node it is", () => {
      container("aethera-runner", { image: "ghcr.io/jaameypr/aethera-runner:1.3.0" });
      panel({ env: [`APP_PUBLIC_URL=${PANEL}`, "AETHERA_LOCAL_HOST=off"] });
      undoneHere(install(), 4, "it does not say which node it is");
    });

    it("names the bridge of a router's network that is older, and each of Docker's with a name of its own", () => {
      const id = `fedcba987654${"d".repeat(52)}`;
      const state = path.join(dir, "ufw-stub");
      mkdirSync(state);
      writeFileSync(path.join(state, "active"), "");
      const res = run(
        local(),
        { ...ROOM, STUB_ROUTER_NET: id, STUB_LINK: "br-fedcba987654 br-lan mybridge", STUB_BRIDGES: `${BRIDGES}\\n${id}\\n${"b".repeat(64)} mybridge\\n${"e".repeat(64)} br-lan` },
        { with: ["docker", "ufw"] },
      );
      expect(res.status, res.out).toBe(0);
      expect(defined()).toEqual([
        'define router_bridges = { "br-aethera-rt", "br-fedcba987654" }',
        'define docker_bridges = { "br-0123456789ab", "br-fedcba987654", "br-lan", "docker0", "mybridge" }',
      ]);
      expect(res.calls.split("\n").filter((line) => line.startsWith("ufw allow"))).toEqual([
        "ufw allow in on br-aethera-rt proto tcp to 172.17.0.1 port 44950 comment aethera-cloudnet",
        "ufw allow in on br-fedcba987654 proto tcp to 172.17.0.1 port 44950 comment aethera-cloudnet",
      ]);
    });

    it("adds one rule to a ufw that is on, for the router's network alone, and nothing to one that is off or has it", () => {
      const state = path.join(dir, "ufw-stub");
      mkdirSync(state);
      const withUfw = { with: ["docker", "ufw"] };
      const changes = (calls: string) => calls.split("\n").filter((line) => line.startsWith("ufw ") && !/^ufw (status|show)/.test(line));
      let res = run(local(), ROOM, withUfw);
      expect(res.status, res.out).toBe(0);
      expect(changes(res.calls)).toEqual([]);
      wipe();
      writeFileSync(path.join(state, "active"), "");
      writeFileSync(path.join(state, "rules"), "ufw allow 22/tcp\n");
      res = run(local(), ROOM, withUfw);
      expect(res.status, res.out).toBe(0);
      expect(changes(res.calls)).toEqual(["ufw allow in on br-aethera-rt proto tcp to 172.17.0.1 port 44950 comment aethera-cloudnet"]);
      for (const mine of ["ufw allow to 172.17.0.1 port 44950 proto tcp", "ufw allow in on br-aethera-rt to 172.17.0.1 port 44950 proto tcp comment 'mine'"]) {
        wipe();
        writeFileSync(path.join(state, "rules"), `${mine}\n`);
        res = run(local(), ROOM, withUfw);
        expect(res.status, res.out).toBe(0);
        expect(res.out).toContain("already: it stays as it is.");
        expect(changes(res.calls)).toEqual([]);
      }
    });

    it.each<[string, number, Record<string, string>, string]>([
      ["the enrollment is refused", 4, { STUB_ENROLL_REFUSED: "1" }, "The node could not enroll"],
      ["Docker makes no volume", 4, { STUB_NO_VOLUME: "1" }, "Docker could not make the volume that proves where this runs"],
      ["a user gets another number", 3, { STUB_OTHER_UID: "999" }, "did not get a number from 700 to 899"],
      ["a user is in another group", 3, { STUB_MORE_GROUPS: "1" }, "a group of its own"],
      ["CloudNet's user gets at the panel's folder", 3, { STUB_OPEN: "cloudnet */srv/data" }, "The user cloudnet"],
      ["the runner's user gets at the panel's folder", 3, { STUB_OPEN: "aethera-runner */srv/aethera" }, "The user aethera-runner"],
      ["Docker's socket is open to everyone", 3, { STUB_OPEN: "* */run/docker.sock" }, "run/docker.sock"],
      ["no ACL, and the folder is open", 3, { STUB_NO_ACL: "1", STUB_OPEN: "cloudnet */srv/backup" }, "Take the rights of others away from it"],
      ["nothing can be tried as the user", 3, { STUB_NO_RUNUSER: "1" }, "could not be tried"],
      ["nothing looks after the rules", 7, { STUB_NO_TIMER: "1" }, "What looks after the rules that keep CloudNet away from the panel did not start"],
      ["CloudNet is not in the slice", 7, { STUB_SLICE: "" }, "CloudNet runs without its memory limit (the kernel says nothing, not 8192 MB)"],
      ["the rules are not loaded", 7, { STUB_NO_NET: "1" }, "The rules that keep CloudNet away from the panel were not loaded"],
      ["CloudNet does not come up", 7, { STUB_CLOUDNET_DEAD: "1", CN_WAIT_SCALE: "300" }, "CloudNet's REST API did not come up"],
      ["the limit did not land", 7, { STUB_NO_LIMIT: "1" }, "CloudNet runs without its memory limit (the kernel says max, not 8192 MB)"],
      ["its service sees a folder", 7, { STUB_OPEN_INSIDE: "cloudnet */srv/data" }, "from its service"],
      ["its service has no process", 7, { STUB_PID: "0" }, "systemd does not name the process of cloudnet.service"],
      ["the runner does not reach the panel", 9, { STUB_NO_SESSION: "1", CN_WAIT_SCALE: "60" }, "The runner did not reach the panel within a minute"],
    ])("undoes what it did when %s", (_what, step, env, text) => {
      const res = undoneHere(install([], env), step, text);
      if (step >= 7) expect(res.calls).toContain("nft delete table inet aethera_cloudnet");
    });

    it("goes on where the file system has no ACL but its modes keep the users out", () => {
      const res = install([], { STUB_NO_ACL: "1" });
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("takes no rule for single users; its own rights decide.");
    });

    it("takes its own rule out of ufw again, and no other, when a later step fails", () => {
      const state = path.join(dir, "ufw-stub");
      mkdirSync(state);
      writeFileSync(path.join(state, "active"), "");
      writeFileSync(path.join(state, "rules"), "ufw allow 22/tcp comment 'mine'\n");
      const res = run(local(), { ...ROOM, STUB_NO_SESSION: "1", CN_WAIT_SCALE: "60" }, { with: ["docker", "ufw"] });
      undoneHere(res, 9, "The runner did not reach the panel");
      expect(readFileSync(path.join(state, "rules"), "utf-8")).toBe("ufw allow 22/tcp comment 'mine'\n");
      expect(existsSync(path.join(state, "active"))).toBe(true);
    });

    it("gives a folder back the rights it had: a list of rights of the owner's own stays", () => {
      const env = { STUB_ENROLL_REFUSED: "1" };
      const data = sys("srv/data");
      // No one else is in the list: it goes whole, and the mode stays.
      expect(install([], env).calls).toContain(`setfacl -b ${data}\n`);
      wipe();
      const res = install([], { ...env, STUB_ACL: "user::rwx\\nuser:www-data:r-x\\ngroup::rwx\\nmask::r-x\\nother::---\\n\\n" });
      expect(res.calls).toContain(`setfacl -n -x u:cloudnet ${data}\n`);
      expect(res.calls).not.toContain("setfacl -b");
    });

    describe("afterwards", () => {
      const UPDATE = ["--role", "cloudnet", "--update"];
      const SERVICES = ["cloudnet.service", "aethera-runner.service", "aethera-cloudnet-helper@.service", "aethera-cloudnet-files@.service", "aethera-cloudnet-update.service", "aethera-wireguard.service"];

      it("a servers runner of this machine is still updated and removed here, but none is installed", () => {
        mkdirSync(sys("etc/aethera-runner"));
        writeFileSync(sys("etc/aethera-runner/role"), "cloudnet\nlocal\n");
        for (const args of [["--update"], ["--uninstall"], ["--firewall-off"]]) {
          expect(run(args, {}, DOCKER).out, args[0]).not.toContain("This machine is a CloudNet node");
        }
        refused(["--token", TOKEN], {}, "This machine is a CloudNet node. A servers node needs a machine of its own.", DOCKER);
        refused(["--firewall"], {}, "--firewall is for servers nodes.", DOCKER);
      });

      it("an update covers a folder the panel has since, also when the runner is this panel's already", () => {
        expect(install().status).toBe(0);
        mkdirSync(sys("srv/more"));
        // srv/backup is no mount any more: it stays shut, and known.
        panel({ binds: [sys("srv/more"), sys("srv/data")] });
        const unit = read("etc/systemd/system/cloudnet.service.d/50-aethera-local.conf");
        const res = run(UPDATE, {}, DOCKER);
        expect(res.status, res.out).toBe(0);
        expect(res.out).toContain("nothing to update");
        expect(res.calls).toContain(`setfacl -n -m u:cloudnet:---,u:aethera-runner:--- ${sys("srv/more")}\n`);
        for (const name of SERVICES) {
          expect(read(`etc/systemd/system/${name}.d/60-aethera-local-paths.conf`)).toContain("-/srv/aethera -/srv/backup -/srv/data -/srv/more ");
        }
        expect(read("etc/systemd/system/cloudnet.service.d/50-aethera-local.conf")).toBe(unit);
        expect(res.calls).not.toMatch(/^systemctl (restart|stop|start) cloudnet/m);
      });

      it("an update writes every wall again as this panel has it, and keeps what is the owner's", () => {
        expect(install(["--memory", "4096", "--proxy-port", "44000", "--service-ports", "46000-47000"]).status).toBe(0);
        const ours = [
          ...["bridges.nft", "cloudnet.nft", "walls.sh"].map((name) => `etc/aethera-runner/${name}`),
          ...["system-aethera.slice", "aethera-cloudnet-net.service", "aethera-cloudnet-walls.service", "aethera-cloudnet-walls.timer"].map((name) => `etc/systemd/system/${name}`),
          ...SERVICES.flatMap((name) => ["50-aethera-local.conf", "60-aethera-local-paths.conf"].map((file) => `etc/systemd/system/${name}.d/${file}`)),
        ];
        const before = ours.map(read);
        for (const file of ours) writeFileSync(sys(file), "# as an older panel wrote it\n");
        writeFileSync(sys("etc/aethera-runner/own.nft"), "ip daddr 127.0.0.1 tcp dport 3306 accept\n");
        writeFileSync(sys("etc/systemd/system/cloudnet.service.d/90-mine.conf"), "[Service]\nTasksMax=2048\n");
        const res = run(UPDATE, {}, DOCKER);
        expect(res.status, res.out).toBe(0);
        expect(ours.map(read)).toEqual(before);
        expect(read("etc/aethera-runner/own.nft")).toBe("ip daddr 127.0.0.1 tcp dport 3306 accept\n");
        expect(read("etc/systemd/system/cloudnet.service.d/90-mine.conf")).toBe("[Service]\nTasksMax=2048\n");
        // Also where the panel is gone, or Docker does not answer: what Docker would say stays.
        const bridges = read("etc/aethera-runner/bridges.nft");
        for (const file of ours.filter((name) => !name.endsWith("bridges.nft"))) writeFileSync(sys(file), "# old\n");
        const without = run(UPDATE, { STUB_NO_DOCKER: "1" }, DOCKER);
        expect(without.status, without.out).toBe(0);
        expect(ours.map(read)).toEqual(before);
        expect(read("etc/aethera-runner/bridges.nft")).toBe(bridges);
      });

      it("an update puts the walls up before the new runner starts, which may need them", () => {
        expect(install().status).toBe(0);
        writeFileSync(sys("usr/local/bin/aethera-runner"), "#!/bin/sh\nexit 0\n");
        const res = run(UPDATE, {}, DOCKER);
        expect(res.status, res.out).toBe(0);
        const lines = res.calls.split("\n");
        const loaded = lines.indexOf("systemctl reload-or-restart aethera-cloudnet-net.service");
        expect(loaded).toBeGreaterThan(0);
        expect(loaded).toBeLessThan(lines.indexOf("systemctl start aethera-runner.service"));
      });

      it("an update names the bridges Docker has by then, and loads the rules again without a stop of CloudNet", () => {
        expect(install().status).toBe(0);
        const res = run(UPDATE, { STUB_BRIDGES: `${BRIDGES}\\n${"b".repeat(64)} mybridge` }, DOCKER);
        expect(res.status, res.out).toBe(0);
        expect(defined()[1]).toBe('define docker_bridges = { "br-0123456789ab", "docker0", "mybridge" }');
        expect(res.calls).toContain("systemctl reload-or-restart aethera-cloudnet-net.service\n");
        expect(res.calls).not.toMatch(/^systemctl (restart|stop|start) /m);
      });

      it.each<[string, Record<string, string>, string]>([
        ["a bridge called br-lan", { STUB_LINK: "br-lan" }, "br-lan is not the bridge of a Docker network"],
        ["a default route through a br-* bridge", { STUB_ROUTE_DEV: "br-lan" }, "This machine's default route leaves through br-lan"],
        ["an IPv6 default route through a br-* bridge", { STUB_ROUTE6_DEV: "br-lan" }, "This machine's IPv6 default route leaves through br-lan"],
      ])("an update refuses a machine that has %s since, and touches nothing", (_what, env, text) => {
        expect(install().status).toBe(0);
        // Another runner than this panel's, which an update would replace.
        writeFileSync(sys("usr/local/bin/aethera-runner"), "#!/bin/sh\nexit 0\n");
        const files = ["bridges.nft", "cloudnet.nft", "protected"].map((name) => read(`etc/aethera-runner/${name}`));
        const res = run(UPDATE, env, DOCKER);
        expect(res.status, res.out).toBe(1);
        expect(res.out).toContain(text);
        expect(res.out).toContain("Nothing was updated, and what runs stays as it is.");
        expect(res.calls).not.toMatch(CHANGES);
        expect(res.calls).not.toMatch(/^(setfacl|nft) /m);
        expect(readFileSync(sys("usr/local/bin/aethera-runner"), "utf-8")).toBe("#!/bin/sh\nexit 0\n");
        expect(["bridges.nft", "cloudnet.nft", "protected"].map((name) => read(`etc/aethera-runner/${name}`))).toEqual(files);
      });

      it("an update says when a new folder is still open to CloudNet", () => {
        expect(install().status).toBe(0);
        mkdirSync(sys("srv/more"));
        panel({ binds: [sys("srv/more")] });
        const res = run(UPDATE, { STUB_OPEN: "cloudnet */srv/more" }, DOCKER);
        expect(res.status).toBe(1);
        expect(res.out).toContain(`gets at ${sys("srv/more")}`);
      });

      describe("the uninstall", () => {
        const UNINSTALL = ["--role", "cloudnet", "--uninstall", "--yes"];
        const ufw = { with: ["docker", "ufw"] };
        const state = () => path.join(dir, "ufw-stub");

        it.each<[string, () => void, Record<string, string>]>([
          ["beside the panel", () => {}, {}],
          ["with the panel gone", () => rmSync(path.join(dir, "docker", "aethera-app"), { recursive: true }), {}],
          ["with Docker stopped", () => {}, { STUB_NO_DOCKER: "1" }],
        ])("%s takes CloudNet off and leaves Docker, the firewall and the panel's folders", (_what, change, env) => {
          mkdirSync(state());
          writeFileSync(path.join(state(), "active"), "");
          writeFileSync(path.join(state(), "rules"), "ufw allow 22/tcp\nufw allow 2222/tcp comment 'aethera-ssh'\n");
          expect(run(local(), ROOM, ufw).status).toBe(0);
          expect(readFileSync(path.join(state(), "rules"), "utf-8")).toContain("comment 'aethera-cloudnet'");
          writeFileSync(sys("opt/cloudnet/world.dat"), "a world");
          change();
          const res = run(UNINSTALL, env, ufw);
          expect(res.status, res.out).toBe(0);
          expect(res.out).toContain("The panel and its containers are as they were.");

          const lines = res.calls.split("\n");
          expect(lines.filter((line) => line.startsWith("docker "))).toEqual([]);
          // The one rule of the install: not a servers node's, nor ufw's on and off.
          expect(lines.filter((line) => line.startsWith("ufw ") && !/^ufw (status|show)/.test(line))).toEqual([
            "ufw delete allow in on br-aethera-rt proto tcp to 172.17.0.1 port 44950",
          ]);
          expect(readFileSync(path.join(state(), "rules"), "utf-8")).toBe("ufw allow 22/tcp\nufw allow 2222/tcp comment 'aethera-ssh'\n");
          expect(existsSync(path.join(state(), "active"))).toBe(true);

          // The folders get their rights back while the users are there to name.
          const user = lines.indexOf("userdel cloudnet");
          for (const folder of ["srv/data", "srv/backup", "srv/aethera"]) {
            const open = lines.indexOf(`setfacl -n -x u:cloudnet ${sys(folder)}`);
            expect(open, folder).toBeGreaterThan(0);
            expect(open).toBeLessThan(user);
            expect(existsSync(sys(folder))).toBe(true);
          }
          // The rules stay until CloudNet has stopped.
          expect(lines.indexOf("nft delete table inet aethera_cloudnet")).toBeGreaterThan(lines.indexOf("systemctl stop cloudnet.service"));
          expect(readdirSync(sys("etc/systemd/system"))).toEqual([]);
          expect(existsSync(sys("etc/aethera-runner"))).toBe(false);
          expect(mode(sys("opt/cloudnet"))).toBe(0o700);
          expect(readFileSync(sys("opt/cloudnet/world.dat"), "utf-8")).toBe("a world");
        });

        it("deletes the data it kept when asked later, and nothing that is not such data", () => {
          expect(install().status).toBe(0);
          writeFileSync(sys("opt/cloudnet/world.dat"), "a world");
          expect(run(UNINSTALL, {}, DOCKER).status).toBe(0);
          expect(existsSync(sys("opt/cloudnet/world.dat"))).toBe(true);
          const purged = run([...UNINSTALL, "--purge"], {}, DOCKER);
          expect(purged.status, purged.out).toBe(0);
          expect(purged.out).toContain("Done: CloudNet's data is deleted.");
          expect(existsSync(sys("opt/cloudnet"))).toBe(false);
          expect(purged.calls).not.toMatch(CHANGES);
          for (const folder of ["srv/data", "srv/backup", "srv/aethera"]) expect(existsSync(sys(folder)), folder).toBe(true);

          // A folder of the name without the uninstall's note is somebody's own.
          mkdirSync(sys("opt/cloudnet"), { recursive: true });
          const own = run([...UNINSTALL, "--purge"], {}, DOCKER);
          expect(own.status).toBe(1);
          expect(own.out).toContain("no CloudNet install marked it as a node. Nothing was removed.");
          expect(existsSync(sys("opt/cloudnet"))).toBe(true);
        });

        it("takes an install away that was cut short, and one can be made again", () => {
          const res = install([], { STUB_ENROLL_REFUSED: "1" });
          expect(res.status).toBe(1);
          mkdirSync(sys("etc/aethera-runner"), { recursive: true });
          writeFileSync(sys("etc/aethera-runner/role"), "cloudnet\nlocal\n");
          writeFileSync(sys("etc/systemd/system/aethera-cloudnet-net.service"), "[Unit]\n");
          const after = run(UNINSTALL, {}, DOCKER);
          expect(after.status, after.out).toBe(0);
          rmSync(path.join(dir, "uids"), { recursive: true, force: true });
          expect(install().status).toBe(0);
        });
      });

      it("an update after the panel moved away leaves the folders as they are", () => {
        expect(install().status).toBe(0);
        rmSync(path.join(dir, "docker", "aethera-app"), { recursive: true });
        const res = run(UPDATE, {}, DOCKER);
        expect(res.status, res.out).toBe(0);
        expect(res.out).toContain("The panel does not run on this machine");
        expect(res.calls).not.toMatch(/^setfacl/m);
      });
    });
  });

  describe("its options", () => {
    it.each([
      ["--data-dir", "/srv/run"],
      ["--backup-dir", "/srv/backup"],
      ["--yes"],
      ["--firewall"],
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

    it("refuses a CA certificate that is a symlink, before anything", () => {
      writeFileSync(path.join(dir, "ca.pem"), CERT);
      symlinkSync(path.join(dir, "ca.pem"), path.join(dir, "link.pem"));
      const res = refused(accepted("--ca-cert", path.join(dir, "link.pem")), {}, `The CA certificate ${path.join(dir, "link.pem")} is a symlink: give the file itself.`);
      expect(res.calls).toBe("");
    });

    it("checks the CA certificate's path as its folder really is, not as a link names it", () => {
      // /proc/self/status by a linked folder: a file root may not hand out.
      symlinkSync("/proc/self", path.join(dir, "proc-link"));
      const res = refused(accepted("--ca-cert", path.join(dir, "proc-link", "status")), {}, "The CA certificate cannot be /proc/");
      expect(res.calls).toBe("");
    });

    it.each([
      ["a private key besides the certificate", () => `${CERT}-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----\n`, "holds more than certificates: give the panel's CA certificate alone."],
      ["a private key alone", () => "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n-----END EC PRIVATE KEY-----\n", "holds more than certificates: give the panel's CA certificate alone."],
      ["no certificate at all", () => "root:x:0:0:root:/root:/bin/bash\n", "holds no certificate (PEM)."],
    ])("refuses a CA file with %s, before anything", (_what, content, text) => {
      const ca = path.join(dir, "ca.pem");
      writeFileSync(ca, content());
      const res = refused(accepted("--ca-cert", ca), {}, `The CA certificate ${ca} ${text}`);
      expect(res.calls).toBe("");
    });
  });

  describe("the servers install on a CloudNet node", () => {
    const text = "This machine is a CloudNet node. A servers node needs a machine of its own.";

    it("is refused by the role file, first, in every mode, with the mode's words", () => {
      mkdirSync(sys("etc/aethera-runner"));
      writeFileSync(sys("etc/aethera-runner/role"), "cloudnet\n");
      for (const [args, said] of [
        [["--token", TOKEN], text],
        [["--token", TOKEN, "--firewall"], text],
        [["--update"], "This machine is a CloudNet node. --update is for servers nodes. Here it is --role cloudnet --update."],
        [["--uninstall"], "This machine is a CloudNet node. --uninstall is for servers nodes. Here it is --role cloudnet --uninstall."],
        [["--firewall"], "This machine is a CloudNet node. --firewall is for servers nodes."],
        [["--firewall-off"], "This machine is a CloudNet node. --firewall-off is for servers nodes."],
      ] as [string[], string][]) {
        const res = refused(args, { STUB_UID: "1000" }, said);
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

  describe("the update by hand (--role cloudnet --update)", () => {
    const UPDATE = ["--role", "cloudnet", "--update"];
    const OLD_RUNNER = FAKE_RUNNER.replaceAll(RUNNER_VERSION, "1.3.0");
    const RUNNER = "usr/local/bin/aethera-runner";
    const LOCK = "var/lib/aethera/cloudnet-helper/update.lock";
    const RESULT = "var/lib/aethera/cloudnet-helper/last-update.json";

    const UNIT = "etc/systemd/system";
    const BACKUPS = "var/lib/aethera/cloudnet-backups";
    /** The lines of the two units that an update touches, as the install before this one wrote them. */
    const runnerPaths = () => `ReadWritePaths=${sys("var/lib/aethera-runner")}`;
    const cloudnetPaths = () => `InaccessiblePaths=-/var/run/docker.sock -${sys("run/docker.sock")} -${sys("var/lib/aethera-runner")}`;
    const plain = (at: string) => readFileSync(sys(at), "utf-8").replaceAll(root, "");

    /** A CloudNet node as an install left it, with the runner 1.3.0, from before there were files and backups. */
    beforeEach(() => {
      writeFileSync(sys(`${UNIT}/aethera-runner.service`), `[Service]\n${runnerPaths()}\nProtectHome=yes\n`);
      writeFileSync(sys(`${UNIT}/cloudnet.service`), `[Service]\n${cloudnetPaths()}\n\n[Install]\n`);
      for (const d of ["etc/aethera-runner", "var/lib/aethera-runner", "var/lib/aethera/cloudnet-helper"]) mkdirSync(sys(d), { recursive: true });
      writeFileSync(sys("etc/aethera-runner/role"), "cloudnet\n");
      writeFileSync(sys("etc/aethera-runner/cloudnet.json"), "{}\n");
      writeFileSync(sys("var/lib/aethera-runner/session-ok"), "1.3.0");
      writeFileSync(sys(RUNNER), OLD_RUNNER, { mode: 0o755 });
    });

    /** The runner before is there and runs, and nothing of the update is left. */
    function back(res: { status: number | null; out: string; calls: string }) {
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain("The runner was not updated.");
      expect(readFileSync(sys(RUNNER), "utf-8")).toBe(OLD_RUNNER);
      expect(readdirSync(sys("usr/local/bin"))).toEqual(["aethera-runner"]);
      expect(existsSync(sys(LOCK))).toBe(false);
      expect(readdirSync(sys("tmp"))).toEqual([]);
    }

    it("replaces the runner with this panel's, keeps the one before, and adds what files and backups need", () => {
      const before = files();
      const res = run(UPDATE);
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain(`Done: the runner is ${RUNNER_VERSION}. The one before is kept as ${sys(RUNNER)}.old.`);
      expect(readFileSync(sys(RUNNER), "utf-8")).toBe(FAKE_RUNNER);
      expect(mode(sys(RUNNER))).toBe(0o755);
      expect(files()).toEqual({
        ...before,
        [RUNNER]: FAKE_RUNNER,
        [`${RUNNER}.old`]: OLD_RUNNER,
        "var/lib/aethera-runner/session-ok": RUNNER_VERSION,
        [`${UNIT}/aethera-runner.service`]: `[Service]\n${runnerPaths()} -${sys(BACKUPS)}\nProtectHome=yes\n`,
        [`${UNIT}/cloudnet.service`]: `[Service]\nOOMPolicy=continue\n${cloudnetPaths()} -${sys(BACKUPS)}\n\n[Install]\n`,
        [`${UNIT}/aethera-cloudnet-files.socket`]: expect.any(String),
        [`${UNIT}/aethera-cloudnet-files@.service`]: expect.any(String),
        "run/aethera-cloudnet-files.sock": "",
        [RESULT]: expect.stringContaining('"ok":true'),
      });
      expect(plain(`${UNIT}/aethera-cloudnet-files.socket`)).toBe(FILES_SOCKET);
      expect(plain(`${UNIT}/aethera-cloudnet-files@.service`)).toBe(FILES_SERVICE);
      expect(mode(sys(`${UNIT}/aethera-cloudnet-files@.service`))).toBe(0o644);
      expect(mode(sys(BACKUPS))).toBe(0o700);
      // Checked before the runner stops; the runner is never run by the script, and nothing but it is restarted.
      const steps = res.calls.split("\n").filter((line) => /^(curl|install|systemctl|aethera-runner|runuser|ufw|apt-get)/.test(line));
      expect(steps.map((line) => line.split(" ").slice(0, 3).join(" ")).filter((line) => !line.startsWith("curl"))).toEqual([
        "install -m 0755",
        "systemctl stop aethera-runner.service",
        "install -d -m",
        "systemctl daemon-reload",
        "systemctl enable --now",
        "systemctl start aethera-runner.service",
      ]);
      expect(steps.filter((line) => line.startsWith("curl"))).toHaveLength(3);
    });

    it("adds what files and backups need to a node whose runner is this panel's already, as after an update the panel ordered", () => {
      writeFileSync(sys(RUNNER), FAKE_RUNNER, { mode: 0o755 });
      const res = run(UPDATE);
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("and the node has now the units it lacked");
      expect(plain(`${UNIT}/aethera-cloudnet-files@.service`)).toBe(FILES_SERVICE);
      expect(plain(`${UNIT}/aethera-runner.service`)).toContain("ReadWritePaths=/var/lib/aethera-runner -/var/lib/aethera/cloudnet-backups\n");
      expect(res.calls).toContain("systemctl enable --now aethera-cloudnet-files.socket");
      // The runner only starts again: none is fetched, and CloudNet keeps running.
      expect(res.calls).toContain("systemctl restart aethera-runner.service");
      expect(res.calls).not.toMatch(/^curl|cloudnet\.service/m);
      expect(readdirSync(sys("usr/local/bin"))).toEqual(["aethera-runner"]);
      expect(existsSync(sys(LOCK))).toBe(false);
      expect(readdirSync(sys("tmp"))).toEqual([]);
      const again = run(UPDATE);
      expect(again.out).toContain("nothing to update");
      expect(again.calls).not.toMatch(CHANGES);
    });

    it.each([
      ["of neither", (unit: string) => unit.replace("OOMPolicy=continue\n", "").replace("StartLimitIntervalSec=0\n", "").replace("Restart=always", "Restart=on-failure")],
      ["that stopped whole when memory ran out", (unit: string) => unit.replace("OOMPolicy=continue\n", "")],
    ])("gives a node from before it (%s) the CloudNet unit that is started again whatever ended it, and loses one service to a lack of memory, not all", (_, before) => {
      const now = cloudnetUnit("/usr/lib/jvm/java/bin/java");
      const then = before(now);
      expect(then).not.toBe(now);
      const unit = sys(`${UNIT}/cloudnet.service`);
      writeFileSync(unit, then);
      const res = run(UPDATE);
      expect(res.status, res.out).toBe(0);
      expect(readFileSync(unit, "utf-8")).toBe(now);
      expect(mode(unit)).toBe(0o644);
      expect(res.calls).not.toMatch(/systemctl (stop|start|restart).* cloudnet\.service/);

      // The same where the runner, and what files and backups need, are this panel's already.
      writeFileSync(unit, then);
      const again = run(UPDATE);
      expect(again.status, again.out).toBe(0);
      expect(readFileSync(unit, "utf-8")).toBe(now);
      expect(again.calls).toContain("systemctl daemon-reload");
      expect(again.calls).not.toMatch(/systemctl (stop|start|restart).* cloudnet\.service/);
      expect(run(UPDATE).out).toContain("nothing to update");
    });

    it("leaves how often CloudNet is started again, and what a lack of memory ends, to an owner who changed it", () => {
      const unit = sys(`${UNIT}/cloudnet.service`);
      writeFileSync(unit, cloudnetUnit("/usr/lib/jvm/java/bin/java").replace("Restart=always", "Restart=no").replace("OOMPolicy=continue", "OOMPolicy=kill"));
      const res = run(UPDATE);
      expect(res.status, res.out).toBe(0);
      expect(readFileSync(unit, "utf-8")).toContain("\nRestart=no\n");
      expect(readFileSync(unit, "utf-8").match(/^OOMPolicy=.*$/gm)).toEqual(["OOMPolicy=kill"]);
    });

    it("leaves a unit the owner changed, and says what to add to it", () => {
      const own = `[Service]\nReadWritePaths=${sys("var/lib/aethera-runner")} /srv\n`;
      writeFileSync(sys(`${UNIT}/aethera-runner.service`), own);
      const res = run(UPDATE);
      expect(res.status, res.out).toBe(0);
      expect(readFileSync(sys(`${UNIT}/aethera-runner.service`), "utf-8")).toBe(own);
      expect(res.out).toContain(`${sys(`${UNIT}/aethera-runner.service`)} is not as the install wrote it, so it stays as it is.`);
      expect(res.out).toContain(`Add this line to its [Service] part: ReadWritePaths=-${sys(BACKUPS)}`);
    });

    it("puts the runner before back when the files helper's socket does not start", () => {
      const res = run(UPDATE, { STUB_FILES_FAIL: "1" });
      expect(res.out).toContain("The files helper's socket did not start");
      back(res);
      expect(res.calls).toContain("systemctl restart aethera-runner.service");
    });

    it("on arm64, takes its executable; a second update says there is nothing to do", () => {
      expect(run(UPDATE, { STUB_ARCH: "arm64" }).status).toBe(0);
      expect(readFileSync(sys(RUNNER), "utf-8")).toBe(FAKE_RUNNER_ARM64);
      const res = run(UPDATE, { STUB_ARCH: "arm64" });
      expect(res.status).toBe(0);
      expect(res.out).toContain(`The runner is this panel's already (${RUNNER_VERSION}): nothing to update.`);
      expect(res.calls).not.toMatch(CHANGES);
      expect(readFileSync(sys(`${RUNNER}.old`), "utf-8")).toBe(OLD_RUNNER);
    });

    it("puts the runner before back when the new one has no session with the panel within a minute", () => {
      const res = run(UPDATE, { STUB_NO_SESSION_AS: RUNNER_VERSION, CN_WAIT_SCALE: "30" });
      expect(res.out).toContain("The new runner did not reach the panel within a minute (see above).");
      expect(res.out).toContain("The runner before is back and runs.");
      back(res);
      expect(res.calls).toContain("journalctl -u aethera-runner -n 20 --no-pager");
      expect(res.calls).toContain("systemctl restart aethera-runner.service");
      expect(readFileSync(sys("var/lib/aethera-runner/session-ok"), "utf-8")).toBe("1.3.0");
    });

    it("puts the runner before back when systemd does not start the new one", () => {
      const res = run(UPDATE, { STUB_START_FAIL: "1" });
      expect(res.out).toContain("The new runner did not start (journalctl -u aethera-runner).");
      back(res);
      expect(res.calls).toContain("systemctl restart aethera-runner.service");
    });

    it.each([
      ["a manifest another key signed", () => release({ key: generateKeyPairSync("ed25519").privateKey }), "is not signed with the release key"],
      ["a manifest of another version", () => release({ version: "1.4.1" }), "names the runner 1.4.1, but this panel installs 1.4.0"],
      ["a manifest of other SHA-256s", () => release({ sha256: { amd64: "a".repeat(64), arm64: "b".repeat(64) } }), "does not name the SHA-256s this panel pins"],
      ["an executable its manifest does not name", () => writeFileSync(path.join(dir, "release", cloudnetAsset("amd64")), "other"), "is not the one its manifest names"],
      ["a release that is gone", () => rmSync(path.join(dir, "release", MANIFEST_NAME)), "Could not download"],
    ])("%s: the runner is not stopped", (_what, change, text) => {
      change();
      const res = run(UPDATE);
      expect(res.out).toContain(text);
      expect(res.status).toBe(1);
      expect(res.calls).not.toContain("systemctl");
      expect(readFileSync(sys(RUNNER), "utf-8")).toBe(OLD_RUNNER);
      expect(readdirSync(sys("usr/local/bin"))).toEqual(["aethera-runner"]);
      expect(readdirSync(sys("tmp"))).toEqual([]);
    });

    it("waits for no other update: one under way refuses it, one whose process is gone does not", () => {
      writeFileSync(sys(LOCK), `${process.pid}\n`);
      const res = run(UPDATE);
      expect(res.out).toContain(
        `An update of this runner is under way (${sys(LOCK)}): try again in a few minutes. ` +
          "If it stays so, stop the runner (systemctl stop aethera-runner) and run this command again.",
      );
      expect(res.status).toBe(1);
      expect(res.calls).not.toContain("systemctl");
      expect(readFileSync(sys(RUNNER), "utf-8")).toBe(OLD_RUNNER);
      // The other one's lock stays.
      expect(readFileSync(sys(LOCK), "utf-8")).toBe(`${process.pid}\n`);
      const gone = spawnSync(sh, ["-c", "echo $$"]).stdout.toString().trim();
      writeFileSync(sys(LOCK), `${gone}\n`);
      expect(run(UPDATE).status).toBe(0);
      expect(existsSync(sys(LOCK))).toBe(false);
    });

    it("takes a lock older than any update runs as left behind, also when its number is another process's now, or it has none", () => {
      const minutesOld = (minutes: number) => {
        const at = new Date(Date.now() - minutes * 60_000);
        utimesSync(sys(LOCK), at, at);
      };
      for (const holder of [`${process.pid}\n`, ""]) {
        writeFileSync(sys(RUNNER), OLD_RUNNER, { mode: 0o755 });
        writeFileSync(sys(LOCK), holder);
        // A helper its unit stops after 5 minutes has 90 s more to go back.
        minutesOld(6);
        expect(run(UPDATE).out).toContain("An update of this runner is under way");
        minutesOld(8);
        const res = run(UPDATE);
        expect(res.status, res.out).toBe(0);
        expect(existsSync(sys(LOCK))).toBe(false);
      }
    });

    it("says that an update before was cut short (a power cut), and where the runner before that is", () => {
      const CUT_SHORT = "An update before this one was cut short";
      writeFileSync(sys(`${RUNNER}.old`), OLD_RUNNER);
      const gone = spawnSync(sh, ["-c", "echo $$"]).stdout.toString().trim();
      writeFileSync(sys(LOCK), `${gone}\n`);
      const res = run(UPDATE);
      expect(res.out).toContain(CUT_SHORT);
      expect(res.out).toContain(`${sys(RUNNER)}.old`);
      expect(res.status, res.out).toBe(0);
      // Not of one that had ended: its result is there.
      writeFileSync(sys(RUNNER), OLD_RUNNER, { mode: 0o755 });
      writeFileSync(sys(LOCK), `${gone}\n`);
      writeFileSync(sys(RESULT), '{"version":"1.4.0","ok":true,"at":"2026-12-13T10:00:00.000Z"}');
      const next = run(UPDATE);
      expect(next.out).not.toContain(CUT_SHORT);
      expect(next.status, next.out).toBe(0);
    });

    it("writes how it ended in place of how the update before did, as the helper would, and nothing when it failed", async () => {
      writeFileSync(sys(RESULT), '{"version":"1.4.0","ok":false,"at":"2026-12-13T10:00:00.000Z","reason":"The new runner had no session"}');
      expect(run(UPDATE).status).toBe(0);
      const { readLastUpdate } = await import("@/host/cloudnet/helper/update");
      const said = await readLastUpdate(sys(RESULT));
      expect(said).toEqual({ version: RUNNER_VERSION, ok: true, at: expect.any(String) });
      expect(Math.abs(Date.now() - Date.parse(said!.at))).toBeLessThan(60_000);
      expect(mode(sys(RESULT))).toBe(0o644);

      writeFileSync(sys(RUNNER), OLD_RUNNER, { mode: 0o755 });
      rmSync(sys(`${RUNNER}.old`));
      back(run(UPDATE, { STUB_START_FAIL: "1" }));
      expect(existsSync(sys(RESULT))).toBe(false);
    });

    it("goes through where the runner before put a folder, or a link to one, in session-ok's place", () => {
      const marker = sys("var/lib/aethera-runner/session-ok");
      const elsewhere = path.join(dir, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(path.join(elsewhere, "kept"), "x");
      for (const plant of [
        () => {
          mkdirSync(path.join(marker, "a"), { recursive: true });
          writeFileSync(path.join(marker, "a", "b"), "x");
          symlinkSync(elsewhere, path.join(marker, "link"));
        },
        () => symlinkSync(elsewhere, marker),
      ]) {
        writeFileSync(sys(RUNNER), OLD_RUNNER, { mode: 0o755 });
        rmSync(marker, { recursive: true, force: true });
        plant();
        const res = run(UPDATE);
        expect(res.status, res.out).toBe(0);
        expect(readFileSync(marker, "utf-8")).toBe(RUNNER_VERSION);
        expect(lstatSync(marker).isFile()).toBe(true);
        // Only the link goes, never what it leads to.
        expect(readdirSync(elsewhere)).toEqual(["kept"]);
      }
    });

    it.each([
      ["not root", { STUB_UID: "1000" }, "Run this as root (sudo)."],
      ["another architecture", { STUB_ARCH: "armhf" }, "A CloudNet node needs amd64 or arm64."],
    ])("%s is refused", (_what, env, text) => {
      refused(UPDATE, env as Record<string, string>, text);
    });

    it("a machine without systemd, or of another system, is refused", () => {
      writeFileSync(sys("etc/os-release"), osRelease("fedora", "42"));
      refused(UPDATE, {}, "A CloudNet node needs Debian 12+ or Ubuntu 22.04+.");
      writeFileSync(sys("etc/os-release"), DEBIAN_12);
      rmSync(sys("run/systemd/system"), { recursive: true });
      refused(UPDATE, {}, "A CloudNet node needs systemd.");
    });

    it("a machine that is no CloudNet node, or whose runner is a link, is refused", () => {
      symlinkSync("/bin/true", path.join(dir, "elsewhere"));
      rmSync(sys(RUNNER));
      symlinkSync(path.join(dir, "elsewhere"), sys(RUNNER));
      refused(UPDATE, {}, "The runner of this CloudNet node is not as the install left it");
      rmSync(sys("etc/aethera-runner/cloudnet.json"));
      refused(UPDATE, {}, "This machine is not a CloudNet node");
    });

    it.each([
      ["--token", TOKEN],
      ["--accept-eula"],
      ["--proxy-port", "25570"],
      ["--ca-cert", "/tmp/ca.pem"],
      ["--yes"],
      ["--firewall"],
      ["--data-dir", "/srv/run"],
      ["--purge"],
    ])("refuses %s beside it, before anything", (...option) => {
      const res = refused([...UPDATE, ...option], {}, `${option[0]} does not go with --role cloudnet --update, which takes no other option.`);
      expect(res.calls).toBe("");
    });

    it("is refused in a build without a CloudNet runner", () => {
      refused(UPDATE, {}, "This panel build cannot install CloudNet nodes.", { cloudnet: null });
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
    const UNITS = [
      "cloudnet.service",
      "aethera-runner.service",
      "aethera-cloudnet-helper.socket",
      "aethera-cloudnet-helper@.service",
      "aethera-cloudnet-files.socket",
      "aethera-cloudnet-files@.service",
      "aethera-cloudnet-update.service",
      "aethera-wireguard.service",
    ];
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
    function undone(res: { status: number | null; out: string; calls: string }, step: number, status = 1) {
      expect(res.status, res.out).toBe(status);
      expect(res.out).toContain(`The install stopped at step ${step} of 9. Undoing what it did...`);
      // From step 8 on the undo has ufw to turn off, and says that it is.
      const ufw = step < 8 ? "" : "ufw is off again, with its files as they were. ";
      expect(res.out).toContain(`Undone. ${ufw}What apt installed stays (Java, ufw and the rest), and Adoptium's apt source.`);
      expect(res.out).not.toContain("Not everything could be removed");
      expect(res.out).not.toContain("ufw is still on");
      expect(res.out).not.toContain("Done: this node shows as online");
      gone(res.calls);
    }
    /** Nothing of the install's own is left but, maybe, ufw's state. */
    function gone(calls: string) {
      for (const part of [
        "etc/aethera-runner",
        "var/lib/aethera-runner",
        "var/lib/aethera",
        "opt/cloudnet",
        "usr/local/bin/aethera-runner",
        ...SOCKETS,
        ...UNITS.map((unit) => `etc/systemd/system/${unit}`),
      ]) {
        expect(existsSync(sys(part)), part).toBe(false);
      }
      expect(users()).toEqual([]);
      expect(readdirSync(sys("tmp"))).toEqual([]);
      for (const unit of [
        "aethera-runner.service",
        "cloudnet.service",
        "aethera-cloudnet-helper.socket",
        "aethera-cloudnet-files.socket",
        "aethera-cloudnet-update.service",
        "aethera-wireguard.service",
      ]) {
        expect(calls.split("\n")).toContain(`systemctl disable --now ${unit}`);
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
        "apt-get install -y -qq --no-install-recommends ca-certificates curl openssl libatomic1 ufw unzip iproute2 wireguard-tools",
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
        // What the helper writes of a cluster: root's, for CloudNet's user to read.
        `install -d -m 2750 -o root -g cloudnet ${sys("var/lib/aethera/cloudnet-helper/cluster")}`,
        `runuser -u aethera-runner -w AETHERA_INSTALL_TOKEN,AETHERA_RUNNER_STATE,NODE_EXTRA_CA_CERTS -- ${sys("usr/local/bin/aethera-runner")} enroll --panel ${PANEL}`,
        "  token set",
        `^aethera-runner enroll --panel ${PANEL}`,
        "apt-get install -y -qq --no-install-recommends temurin-8-jre temurin-17-jre temurin-21-jre temurin-25-jre",
        "dpkg -L temurin-25-jre",
        ...CLOUDNET_FILES.map((f) => f.url),
        `chown -R cloudnet:cloudnet ${sys("opt/cloudnet")}`,
        `install -d -m 0700 -o aethera-runner -g aethera-runner ${sys("var/lib/aethera/cloudnet-backups")}`,
        "systemctl daemon-reload",
        "systemctl enable aethera-cloudnet-update.service",
        "systemctl enable aethera-wireguard.service",
        "systemctl enable --now aethera-cloudnet-files.socket",
        "systemctl enable --now cloudnet.service aethera-cloudnet-helper.socket",
        "ss -Hltn",
        // CloudNet's start done, as its journal of this run of its unit says.
        "systemctl show -p InvocationID --value cloudnet.service",
        `journalctl -a _SYSTEMD_INVOCATION_ID=${INVOCATION} -o cat --no-pager -q`,
        `runuser -u cloudnet -- timeout 10 sh -c cat >> "$0" ${sys("run/cloudnet/console")}`,
        "http://127.0.0.1:2812/api/v3/auth",
        "http://127.0.0.1:2812/api/v3/node",
        `install -m 0600 -o aethera-runner -g aethera-runner ${sys("tmp")}`,
        "ufw default deny incoming",
        "ufw default allow outgoing",
        "ufw allow 22/tcp comment aethera-ssh",
        "ufw allow 25565/tcp comment aethera-proxy",
        "ufw --force enable",
        // What is live then: SSH and the proxy, nothing else.
        "iptables -S ufw-user-input",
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
      expect(mode(sys("var/lib/aethera/cloudnet-backups"))).toBe(0o700);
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
      expect(read("etc/systemd/system/aethera-cloudnet-files.socket")).toBe(FILES_SOCKET);
      expect(read("etc/systemd/system/aethera-cloudnet-files@.service")).toBe(FILES_SERVICE);
      expect(read("etc/systemd/system/aethera-cloudnet-update.service")).toBe(UPDATE_SERVICE);
      expect(read("etc/systemd/system/aethera-wireguard.service")).toBe(WIREGUARD_SERVICE);
      for (const unit of UNITS) expect(mode(sys(`etc/systemd/system/${unit}`)), unit).toBe(0o644);

      // The REST user: created, then given its scope, each its own command,
      // typed into the console; its password reached curl on stdin only.
      const rest = JSON.parse(readFileSync(sys("var/lib/aethera-runner/cloudnet-rest.json"), "utf-8"));
      expect(Object.keys(rest)).toEqual(["user", "password"]);
      expect(rest.user).toBe("aethera");
      expect(rest.password).toMatch(/^[0-9a-f]{48}$/);
      expect(mode(sys("var/lib/aethera-runner/cloudnet-rest.json"))).toBe(0o600);
      // The space before the create keeps it out of the history CloudNet's
      // console writes to its folder (JLine: HISTORY_IGNORE_SPACE).
      expect(readFileSync(sys("run/cloudnet/console"), "utf-8")).toBe(` rest user create aethera ${rest.password}\nrest user aethera add scope global:admin\n`);
      // No part of it in any argv, which every user could read in /proc.
      const argv = argvLog();
      expect(argv).toMatch(/^grep .*\/journal$/m);
      for (const given of [res.calls, argv]) {
        for (let i = 0; i + 12 <= rest.password.length; i++) expect(given).not.toContain(rest.password.slice(i, i + 12));
      }
      expect(lines.filter((line) => line === "  config on stdin").length).toBeGreaterThanOrEqual(2);
      // Once the user can read the node, CloudNet's journal of this run
      // is read again, for the line with the password, before it is kept.
      const node = lines.reduce((last, line, i) => (line.includes("http://127.0.0.1:2812/api/v3/node") ? i : last), -1);
      const kept = lines.findIndex((line, i) => i > node && line.startsWith("install -m 0600 -o aethera-runner"));
      expect(node).toBeGreaterThan(0);
      expect(kept).toBeGreaterThan(node);
      expect(lines.slice(node, kept)).toContain(`journalctl -a _SYSTEMD_INVOCATION_ID=${INVOCATION} -o cat --no-pager -q`);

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
        servicePorts: [44955, 65535],
        eulaAcceptedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
      });
      expect(Math.abs(Date.parse(config.eulaAcceptedAt) - Date.now())).toBeLessThan(60_000);
      expect(mode(sys("etc/aethera-runner/cloudnet.json"))).toBe(0o644);
      // The temp folder is gone; nothing is undone, nothing typed twice.
      expect(readdirSync(sys("tmp"))).toEqual([]);
      expect(res.out).not.toContain("Undoing");
      expect(res.out).not.toContain("typing it again");
      // The REST API's calls wait 5 s at most each.
      const restCalls = lines.filter((line) => line.startsWith("curl ") && line.includes("http://127.0.0.1:2812/"));
      expect(restCalls.length).toBeGreaterThanOrEqual(2);
      for (const line of restCalls) expect(line).toContain(" --max-time 5 ");
    });

    it("on arm64 and Ubuntu 24.04, with a CA, another proxy port and two SSH ports: each where it goes", () => {
      writeFileSync(sys("etc/os-release"), osRelease("ubuntu", "24.04", "noble"));
      const ca = path.join(dir, "panel-ca.pem");
      // openssl x509 -text's words around it: only the certificate is copied.
      writeFileSync(ca, `subject=CN = panel\nissuer=CN = panel\n${CERT}`);
      const res = run(accepted("--proxy-port", "25570", "--ca-cert", ca), { STUB_ARCH: "arm64", STUB_SSH_PORTS: "22 2222" });
      expect(res.status, res.out).toBe(0);
      expect(res.calls).toContain(`${PANEL}/test/cloudnet/aethera-runner-cloudnet-linux-arm64`);
      expect(res.calls).not.toContain("aethera-runner-cloudnet-linux-amd64");
      expect(readFileSync(sys("usr/local/bin/aethera-runner"), "utf-8")).toBe(FAKE_RUNNER_ARM64);
      expect(read("etc/apt/sources.list.d/adoptium.list")).toContain(" noble main\n");
      expect(read("etc/aethera-runner/panel-ca.pem")).toBe(CERT);
      // A CA is public: root's, readable by all.
      expect(mode(sys("etc/aethera-runner/panel-ca.pem"))).toBe(0o644);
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
      expect(read("etc/default/ufw")).toBe('IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n# ufw default deny incoming\n# ufw default allow outgoing\n');
      // What is live over IPv6 is checked too.
      inOrder(res.calls, ["ufw --force enable", "iptables -S ufw-user-input", "ip6tables -S ufw6-user-input"]);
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

    it("CloudNet never listening on 2812 stops after the wait, by the clock, shows CloudNet's journal, and undoes", () => {
      const res = run(accepted(), { STUB_NO_REST: "1", CN_WAIT_SCALE: "100" });
      expect(res.out).toContain("CloudNet's REST API did not come up on 127.0.0.1:2812 within 5 minutes (see above).");
      // 300 s cut by 100: a try at 0, 1, 2 and 3 s.
      expect(clock()).toBe(3);
      expect(res.calls.split("\n").filter((line) => line === "ss -Hltn")).toHaveLength(4);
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

    /** The lines of `calls` that are `line`. */
    const times = (calls: string, line: string) => calls.split("\n").filter((l) => l === line).length;
    const JOURNAL = "journalctl -a -u cloudnet -n 30 --no-pager";

    it("a REST user CloudNet does not take: typed three times at most, each time said, in 30 s, then the install stops", () => {
      const res = run(accepted(), { STUB_AUTH_FAIL: "1" });
      expect(res.out).toContain("CloudNet's REST API does not take the user the install created (the auth answered 401; see above).");
      expect(res.out).toContain("CloudNet did not take the line; typing it again (round 2)");
      expect(res.out).toContain("CloudNet did not take the line; typing it again (round 3)");
      // CloudNet's journal at each retype, and at the end.
      expect(times(res.calls, JOURNAL)).toBe(3);
      expect(clock()).toBe(30);
      undone(res, 7);
      expect(res.calls.split("\n").filter((line) => line.startsWith("runuser -u cloudnet"))).toHaveLength(3);
    });

    it("a REST user without its scope stops the install: an auth alone proves nothing", () => {
      const res = run(accepted(), { STUB_NODE_403: "1" });
      expect(res.out).toContain("CloudNet's REST API does not let the install's user read the node (GET /api/v3/node answered 403; see above).");
      expect(res.out).toContain("CloudNet did not take the line; typing it again (round 2)");
      expect(res.out).toContain("CloudNet did not take the line; typing it again (round 3)");
      expect(times(res.calls, JOURNAL)).toBe(3);
      expect(clock()).toBe(30);
      undone(res, 7);
      // The user typed once, its scope three times.
      expect(res.calls.split("\n").filter((line) => line.startsWith("runuser -u cloudnet"))).toHaveLength(4);
    });

    it("a scope line CloudNet drops is typed again, said, with CloudNet's journal, and the install goes on", () => {
      const res = run(accepted(), { STUB_SCOPE_DROPPED: "1" });
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("Done: this node shows as online in the panel.");
      expect(res.out.split("CloudNet did not take the line; typing it again (round 2)").length - 1).toBe(1);
      expect(res.out).not.toContain("(round 3)");
      expect(times(res.calls, JOURNAL)).toBe(1);
      expect(res.calls.split("\n").filter((line) => line.startsWith("runuser -u cloudnet"))).toHaveLength(3);
    });

    it("a REST API that hangs ends each round by its deadline, not by a count of tries", () => {
      // Each call takes 5 s: a try of the scope (auth, node) 10 s.
      const res = run(accepted(), { STUB_NODE_403: "1", STUB_CURL_SLOW: "5" });
      expect(res.out).toContain("CloudNet's REST API does not let the install's user read the node (GET /api/v3/node answered 403; see above).");
      // The user's auth (5 s), then three rounds of 10 s, each over by one try at most.
      expect(clock()).toBeLessThanOrEqual(5 + 3 * (10 + 10));
      undone(res, 7);
    });

    // PR C round 1: on all three distributions CloudNet's REST port listened
    // a second before its console knew the rest command ("Command could not
    // be found!", 9 installs of 10), and a line it was still reading while
    // it logged came back in its journal, the password with it (JLine).
    const OF_RUN = `journalctl -a _SYSTEMD_INVOCATION_ID=${INVOCATION} -o cat --no-pager -q`;
    const NOT_STARTED = "CloudNet did not say within a minute that its start is done; the install types its lines now.";
    const ECHOED =
      "CloudNet wrote the line with its REST user's password into its journal. The install stops, and its undo removes CloudNet with that user, so the password opens nothing. This command's install token is spent: the next install needs a new command from the panel.";
    /** The REST user's password as the install typed it into CloudNet's console. */
    const typedPassword = () => /^ *rest user create aethera ([0-9a-f]{48})$/m.exec(readFileSync(sys("run/cloudnet/console"), "utf-8"))?.[1] ?? "";

    it("types the first line only once CloudNet says its start is done, by the clock", () => {
      const res = run(accepted(), { STUB_STARTED_AT: "5" });
      expect(res.status, res.out).toBe(0);
      expect(res.out).not.toContain(NOT_STARTED);
      expect(res.out).not.toContain("typing it again");
      // A try at 0, 1, 2, 3, 4 and 5 s, then the line.
      expect(clock()).toBe(5);
      const lines = res.calls.split("\n");
      const first = lines.findIndex((line) => line.startsWith("runuser -u cloudnet"));
      expect(lines.slice(0, first).filter((line) => line === OF_RUN)).toHaveLength(6);
    });

    it("a CloudNet that never says its start is done gets its lines after a minute, said", () => {
      const res = run(accepted(), { STUB_NOT_STARTED: "1" });
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain(NOT_STARTED);
      expect(clock()).toBe(60);
      expect(res.out).toContain("Done: this node shows as online in the panel.");
    });

    it("a password CloudNet echoed into its journal stops the install, and the undo takes the user with CloudNet", () => {
      const res = run(accepted(), { STUB_ECHO: "1" });
      expect(res.out).toContain(ECHOED);
      undone(res, 7);
      // What to do about the spent token, last.
      expect(res.out).toContain("The node was enrolled. Remove it in the panel, add it again, and run the new command.");
      const password = typedPassword();
      expect(password).toMatch(/^[0-9a-f]{48}$/);
      expect(res.out).not.toContain(password.slice(0, 12));
      expect(res.calls).not.toContain("ufw default");
    });

    it("CloudNet's journal at a retype hides the password it echoed, each time a line shows it", () => {
      const res = run(accepted(), { STUB_ECHO: "1", STUB_SCOPE_DROPPED: "1" });
      expect(res.out).toContain("CloudNet did not take the line; typing it again (round 2)");
      expect(res.out.split("rest user create aethera (password hidden)").length - 1).toBe(2);
      expect(res.out).not.toContain(typedPassword().slice(0, 12));
      expect(res.out).toContain(ECHOED);
      undone(res, 7);
    });

    // The check for the password passes only on a journal that shows the
    // install's lines answered, searched without an error.
    it.each([
      ["cannot be read", { STUB_JOURNAL_FAIL: "1" }, "could not be read"],
      ["is empty (journald keeps none)", { STUB_JOURNAL_EMPTY: "1" }, "shows no answer to the install's lines (does journald keep a journal? See Storage= in journald.conf)"],
      ["ends before the install's lines", { STUB_JOURNAL_CUT: "1" }, "shows no answer to the install's lines (does journald keep a journal? See Storage= in journald.conf)"],
      ["cannot be searched", { STUB_TOOL_FAIL: "grep*/journal" }, "could not be searched"],
      ["is of another run: CloudNet was started again", { STUB_RESTARTED: "1" }, "is not of one start (CloudNet was started again meanwhile)"],
    ])("a journal that %s stops the install: it cannot tell the password is not in it", (_what, env, why) => {
      const res = run(accepted(), env);
      expect(res.out).toContain(`CloudNet's journal ${why}, so the install cannot tell its REST user's password is not in it. The install stops.`);
      undone(res, 7);
      expect(res.calls).not.toContain("ufw default");
    });

    it("waits for CloudNet's answers to reach the journal before it looks for the password there", () => {
      const res = run(accepted(), { STUB_ANSWER_AT: "3" });
      expect(res.status, res.out).toBe(0);
      expect(clock()).toBe(3);
    });

    it("a CloudNet whose run systemd does not name gets no line: its journal could not be told from an earlier one's", () => {
      const res = run(accepted(), { STUB_NO_INVOCATION: "1" });
      expect(res.out).toContain("systemd does not name CloudNet's run (InvocationID).");
      undone(res, 7);
      expect(res.calls).not.toContain("runuser -u cloudnet");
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

    /** ufw's files as its package installed them, and its defaults as `defaults`: what the undo puts back. */
    function ufwAsInstalled(defaults: string) {
      expect(read("etc/ufw/ufw.conf")).toBe("ENABLED=no\n");
      const rules = readdirSync(sys("etc/ufw")).filter((name) => name !== "ufw.conf").sort();
      expect(rules).toEqual(["after.rules", "after6.rules", "before.rules", "before6.rules", "user.rules", "user6.rules"]);
      for (const f of rules) expect(read(`etc/ufw/${f}`), f).toBe(`# ufw: ${f}\n`);
      expect(read("etc/default/ufw")).toBe(defaults);
    }

    it("ufw failing at step 8: the undo turns ufw off, puts its files back as they were, and says to remove the node in the panel", () => {
      mkdirSync(sys("proc/sys/net/ipv6"), { recursive: true });
      const res = run(accepted(), { STUB_UFW_FAIL: "--force enable", STUB_UFW_DEFAULTS: 'IPV6=no\\nDEFAULT_INPUT_POLICY="DROP"\\n' });
      undone(res, 8);
      inOrder(res.calls, ["ufw --force enable", "ufw --force disable"]);
      // Not ufw's reset, which puts the package's files in place of the owner's.
      expect(res.calls).not.toContain("ufw --force reset");
      expect(ufwState().active).toBe(false);
      ufwAsInstalled('IPV6=no\nDEFAULT_INPUT_POLICY="DROP"\n');
      expect(res.out).toContain("The node was enrolled. Remove it in the panel, add it again, and run the new command.");
    });

    it.each([
      ["IPv4", {}, "iptables -S ufw-user-input", { STUB_LIVE_EXTRA: "3306" }, "-A ufw-user-input -p tcp -m tcp --dport 3306 -j ACCEPT"],
      ["IPv6", { ipv6: true }, "ip6tables -S ufw6-user-input", { STUB_LIVE6_EXTRA: "3306" }, "-A ufw6-user-input -p tcp -m tcp --dport 3306 -j ACCEPT"],
    ])("a rule the install did not write, live over %s once the firewall is on, stops step 8, and undoes", (_what, o, command, env, line) => {
      if ((o as { ipv6?: boolean }).ipv6) mkdirSync(sys("proc/sys/net/ipv6"), { recursive: true });
      const res = run(accepted(), env);
      expect(res.out).toContain(`ufw's live rules (${command}) let in more than SSH and the proxy: rules the install did not write, which an earlier ufw left. The install stops.`);
      expect(res.out).toContain(line);
      undone(res, 8);
      expect(ufwState().active).toBe(false);
      ufwAsInstalled('IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n');
    });

    it("a before.rules a removed ufw left stops the install once ufw is installed again, before the firewall, and undoes; the file stays", () => {
      mkdirSync(sys("etc/ufw"));
      writeFileSync(sys("etc/ufw/before.rules"), "# the owner's\n-A ufw-before-input -p tcp --dport 3306 -j ACCEPT\n");
      const res = run(accepted());
      expect(res.out).toContain(
        `${sys("etc/ufw/before.rules")} is not ufw's own (${sys("usr/share/ufw/iptables/before.rules")}): its rules would be live once the install turns the firewall on.`,
      );
      undone(res, 1);
      expect(res.calls).not.toContain("ufw default");
      expect(read("etc/ufw/before.rules")).toBe("# the owner's\n-A ufw-before-input -p tcp --dport 3306 -j ACCEPT\n");
    });

    it("a runner that never has a session stops at step 9 after a minute, and undoes, the firewall too", () => {
      const res = run(accepted(), { STUB_NO_SESSION: "1", CN_WAIT_SCALE: "30" });
      expect(res.out).toContain("The runner did not reach the panel within a minute (see above).");
      expect(res.calls).toContain("journalctl -u aethera-runner -n 20 --no-pager");
      undone(res, 9);
      inOrder(res.calls, ["ufw --force enable", "ufw --force disable"]);
      expect(res.calls).not.toContain("ufw --force reset");
      expect(ufwState().active).toBe(false);
      ufwAsInstalled('IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n');
    });

    it.each([
      ["cannot be turned off", { STUB_UFW_FAIL: "--force disable" }],
      ["is off now, but on at the next boot", { STUB_UFW_HALF: "1" }],
      ["does not say whether it is on", { STUB_UFW_DEAD: "1" }],
    ])("a ufw that %s keeps the rules that let SSH in, and the undo says so", (_what, env) => {
      const res = run(accepted(), { STUB_NO_SESSION: "1", CN_WAIT_SCALE: "30", ...env });
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain("The install stopped at step 9 of 9. Undoing what it did...");
      // The package's files have no rule for SSH: put back under a ufw that is on, they would lock the owner out.
      expect(read("etc/ufw/user.rules")).toContain("### tuple ### allow 22/tcp");
      expect(read("etc/default/ufw")).toContain("# ufw default deny incoming");
      expect(res.out).toContain(
        "ufw is still on, or does not say that it is off: its rules stay as the install wrote them, SSH (22) and the proxy's port (25565/tcp) open, the rest closed. Turn it off and take them away (ufw reset) before you install again.",
      );
      expect(res.out).not.toContain("Undone.");
      expect(res.out).toContain("The rest is undone. What apt installed stays (Java, ufw and the rest), and Adoptium's apt source.");
      gone(res.calls);
    });

    it("a ufw that fails before the install turned it on is off as before: undone", () => {
      const res = run(accepted(), { STUB_UFW_BROKEN: "1" });
      undone(res, 8);
      expect(res.calls).not.toContain("ufw --force enable");
      ufwAsInstalled('IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n');
    });

    it.each([
      ["rules files", "cp*/etc/ufw/"],
      ["defaults", "cp*/etc/default/ufw"],
    ])("ufw's %s that cannot be put back are said, not undone", (_what, call) => {
      const res = run(accepted(), { STUB_NO_SESSION: "1", CN_WAIT_SCALE: "30", STUB_TOOL_FAIL: call });
      expect(res.status, res.out).toBe(1);
      expect(ufwState().active).toBe(false);
      expect(res.out).toContain(
        `ufw is off, but its files (${sys("etc/ufw")}, ${sys("etc/default/ufw")}) could not all be put back as they were. Put its package's there (ufw reset) before you install again.`,
      );
      expect(res.out).not.toContain("Undone.");
      expect(res.out).toContain("The rest is undone.");
      gone(res.calls);
    });

    it("a session-ok of another version is no session", () => {
      const res = run(accepted(), { STUB_SESSION_VERSION: "1.3.9", CN_WAIT_SCALE: "30" });
      undone(res, 9);
    });

    it("a dropped SSH session during the undo (a hangup, a broken pipe): the undo goes on to its end", () => {
      const res = run(accepted(), { STUB_UFW_FAIL: "--force enable", STUB_HUP_UNDO: "1" });
      undone(res, 8);
      ufwAsInstalled('IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n');
    });

    it("a broken pipe during the install (its reader is gone with the session) undoes it", () => {
      const res = run(accepted(), { STUB_PIPE: "1" });
      undone(res, 3, 141);
    });

    it("a second install at once stops at step 1 with nothing to undo: the first's folder is its lock", () => {
      const res = run(accepted(), { STUB_RACE: "1" });
      expect(res.out).toContain(`Another CloudNet install runs here, or one was cut short: ${sys("etc/aethera-runner")} is there. Nothing was changed.`);
      expect(res.status).toBe(1);
      expect(res.out).not.toContain("Undoing");
      expect(res.calls).not.toMatch(CHANGES);
      // The other install's folder stays.
      expect(existsSync(sys("etc/aethera-runner"))).toBe(true);
    });

    it("an undo that cannot remove everything says what is left, not that it is undone", () => {
      const res = run(accepted(), { STUB_ENROLL_REFUSED: "1", STUB_USERDEL_FAIL: "cloudnet" });
      expect(res.status).toBe(1);
      expect(res.out).toContain("The install stopped at step 4 of 9. Undoing what it did...");
      expect(res.out).toContain(
        "Not everything could be removed: the user or group cloudnet. Remove it with --role cloudnet --uninstall, then run this again. What apt installed stays (Java, ufw and the rest), and Adoptium's apt source.",
      );
      expect(res.out).not.toContain("Undone.");
      expect(users()).toEqual(["cloudnet"]);
      // The mark stays, and the uninstall takes the rest by it.
      expect(readdirSync(sys("etc/aethera-runner"))).toEqual(["role"]);
      const after = run(["--role", "cloudnet", "--uninstall", "--yes"], {}, { with: ["ufw"] });
      expect(after.status, after.out).toBe(0);
      expect(users()).toEqual([]);
      expect(existsSync(sys("etc/aethera-runner"))).toBe(false);
    });

    it("a CA certificate openssl cannot read stops at step 3, and undoes", () => {
      const ca = path.join(dir, "ca.pem");
      writeFileSync(ca, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
      const res = run(accepted("--ca-cert", ca));
      expect(res.out).toContain(`The CA certificate ${ca} is not one openssl can read.`);
      undone(res, 3);
      expect(res.calls).not.toContain("enroll");
    });
  });

  describe("the uninstall (--role cloudnet --uninstall)", () => {
    const UNINSTALL = ["--role", "cloudnet", "--uninstall"];
    const UFW = { with: ["ufw"] };
    const NOTE = "AETHERA-KEPT.txt";
    const users = () => (existsSync(path.join(dir, "users")) ? readFileSync(path.join(dir, "users"), "utf-8").split("\n").filter(Boolean) : []);
    const rules = () => readFileSync(path.join(dir, "ufw-stub", "rules"), "utf-8");
    const ufwOn = () => existsSync(path.join(dir, "ufw-stub", "active"));
    const read = (at: string) => readFileSync(sys(at), "utf-8");
    /** A finished install, with some of CloudNet's data, a backup and a port the panel opened. */
    function installed(env: Record<string, string> = {}) {
      writeFileSync(path.join(dir, "files", "install.sh"), scriptFor(CLOUDNET));
      const res = run(accepted(), env);
      expect(res.status, res.out).toBe(0);
      mkdirSync(sys("opt/cloudnet/local/services/lobby-1/world"), { recursive: true });
      writeFileSync(sys("opt/cloudnet/local/services/lobby-1/world/level.dat"), "a world", { mode: 0o644 });
      writeFileSync(sys("var/lib/aethera/cloudnet-backups/b1.tar.gz"), "a backup", { mode: 0o644 });
      writeFileSync(path.join(dir, "ufw-stub", "rules"), `${rules()}ufw allow 25570/tcp comment 'aethera-port'\n`);
      return res;
    }
    /** The units an uninstall stops and takes away, those of the services' files too. */
    const UNITS = [
      "aethera-runner.service",
      "aethera-cloudnet-helper.socket",
      "aethera-cloudnet-helper@.service",
      "aethera-cloudnet-files.socket",
      "aethera-cloudnet-files@.service",
      "aethera-cloudnet-update.service",
      "cloudnet.service",
      "aethera-wireguard.service",
    ];
    /** The node is in a cluster: its key and peers, its interface, the route for the range, and the rules for two peers. */
    const RANGE = "10.71.5.0/24";
    const PEER_RULES =
      "ufw allow from 203.0.113.7 to any port 51820 proto udp comment 'aethera-wireguard'\n" +
      "ufw allow in on aethera0 from 10.71.5.2 to 10.71.5.1 port 1410,44950:45049 proto tcp comment 'aethera-cluster'\n";
    const OWN_ROUTES = "default via 192.0.2.1 dev eth0 \nunreachable 10.9.0.0/24 metric 50 \nunreachable 192.168.7.0/24 metric 4294967294 \n";
    const routes = () => readFileSync(path.join(dir, "ip", "routes"), "utf-8");
    const linkThere = () => existsSync(path.join(dir, "ip", "link"));
    function clustered() {
      installed();
      mkdirSync(sys("var/lib/aethera/cloudnet-helper/wireguard"), { mode: 0o700 });
      writeFileSync(sys("var/lib/aethera/cloudnet-helper/wireguard/private.key"), "a key\n", { mode: 0o600 });
      writeFileSync(sys("var/lib/aethera/cloudnet-helper/wireguard/state.json"), "{}\n", { mode: 0o600 });
      writeFileSync(sys("var/lib/aethera/cloudnet-helper/cluster/cluster.json"), "{}\n", { mode: 0o640 });
      mkdirSync(path.join(dir, "ip"), { recursive: true });
      writeFileSync(path.join(dir, "ip", "link"), "aethera0");
      writeFileSync(path.join(dir, "ip", "routes"), `${OWN_ROUTES}unreachable ${RANGE} metric 4294967294 \n`);
      writeFileSync(path.join(dir, "ufw-stub", "rules"), `${rules()}${PEER_RULES}`);
    }
    /** Nothing of the node is left but, maybe, its data. */
    function nodeGone() {
      for (const at of [
        "etc/aethera-runner",
        "var/lib/aethera-runner",
        "var/lib/aethera/cloudnet-helper",
        "usr/local/bin/aethera-runner",
        "usr/local/bin/aethera-runner.old",
        "usr/local/lib/aethera",
        ...SOCKETS,
        ...UNITS.map((unit) => `etc/systemd/system/${unit}`),
      ]) {
        expect(existsSync(sys(at)), at).toBe(false);
      }
      expect(users()).toEqual([]);
    }

    it("the install keeps this script on the node, for root, and says how to remove it without the panel", () => {
      const res = installed();
      expect(read("usr/local/lib/aethera/cloudnet-node.sh")).toBe(scriptFor(CLOUDNET));
      expect(mode(sys("usr/local/lib/aethera/cloudnet-node.sh"))).toBe(0o700);
      expect(res.out).toContain(`sudo sh ${sys("usr/local/lib/aethera/cloudnet-node.sh")} --role cloudnet --uninstall`);
      expect(res.calls).toContain(`${PANEL}/api/nodes/install.sh`);
    });

    it.each([
      ["not there", null],
      ["cut short", "#!/bin/sh\nset -eu\n"],
      ["a page of a proxy", "<html>\n"],
    ])("a script that cannot be kept (%s) does not fail the install, and nothing of it stays", (_what, text) => {
      if (text !== null) writeFileSync(path.join(dir, "files", "install.sh"), text);
      const res = run(accepted());
      expect(res.status, res.out).toBe(0);
      expect(res.out).toContain("This script could not be kept on the node.");
      expect(existsSync(sys("usr/local/lib/aethera"))).toBe(false);
    });

    it("takes the node away and keeps CloudNet's data and the backups, root's alone, and says where", () => {
      installed();
      writeFileSync(sys("usr/local/bin/aethera-runner.old"), "x");
      mkdirSync(sys("etc/systemd/system/cloudnet.service.d"));
      writeFileSync(sys("etc/systemd/system/cloudnet.service.d/50-x.conf"), "[Service]\n");
      for (const unit of ["aethera-cloudnet-files.socket", "aethera-cloudnet-files@.service"]) writeFileSync(sys(`etc/systemd/system/${unit}`), "[Unit]\n");
      mkdirSync(sys("etc/systemd/system/multi-user.target.wants"));
      symlinkSync(sys("etc/systemd/system/cloudnet.service"), sys("etc/systemd/system/multi-user.target.wants/cloudnet.service"));
      const res = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      nodeGone();
      expect(existsSync(sys("etc/systemd/system/cloudnet.service.d"))).toBe(false);
      expect(readdirSync(sys("etc/systemd/system/multi-user.target.wants"))).toEqual([]);

      for (const [at, file, text] of [
        ["opt/cloudnet", "local/services/lobby-1/world/level.dat", "a world"],
        ["var/lib/aethera/cloudnet-backups", "b1.tar.gz", "a backup"],
      ]) {
        expect(mode(sys(at)), at).toBe(0o700);
        expect(read(`${at}/${file}`)).toBe(text);
        expect(mode(sys(`${at}/${file}`)) & 0o077, file).toBe(0);
        expect(read(`${at}/${NOTE}`)).toContain("The CloudNet node of Aethera on this machine was removed on ");
        expect(mode(sys(`${at}/${NOTE}`))).toBe(0o600);
        expect(res.calls).toContain(`chown -h root:root ${sys(at)}\n`);
        expect(res.calls).toContain(`chown -hR root:root ${sys(at)}\n`);
      }
      expect(res.out).toContain(`Its data stays in ${sys("opt/cloudnet")} and ${sys("var/lib/aethera/cloudnet-backups")}, readable by root only.`);
      expect(res.out).toContain("If the panel still shows this node, remove it there too.");

      // The runner stops first and CloudNet last; the data is root's before its user is deleted.
      const lines = res.calls.split("\n");
      const order = [
        "systemctl disable --now aethera-runner.service",
        "systemctl disable --now aethera-cloudnet-helper.socket",
        "systemctl stop aethera-cloudnet-helper@*.service",
        "systemctl disable --now cloudnet.service",
        "systemctl daemon-reload",
        "ufw --force disable",
        `chown -hR root:root ${sys("opt/cloudnet")}`,
        `chown -hR root:root ${sys("var/lib/aethera/cloudnet-backups")}`,
        "userdel cloudnet",
      ].map((line) => lines.indexOf(line));
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // Nothing is asked of the panel, the runner or CloudNet.
      expect(res.calls).not.toMatch(/^(curl|runuser|aethera-runner|apt-get)/m);
    });

    it("with --purge the data and the backups go too", () => {
      installed();
      const res = run([...UNINSTALL, "--purge", "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      nodeGone();
      expect(existsSync(sys("opt/cloudnet"))).toBe(false);
      expect(existsSync(sys("var/lib/aethera"))).toBe(false);
      expect(res.out).toContain("Done: the CloudNet node and its data are removed from this machine.");
    });

    it("ufw is off again after it, without a rule, its defaults as they were; SSH's rule goes only once ufw is off", () => {
      mkdirSync(sys("proc/sys/net/ipv6"), { recursive: true });
      const defaults = 'IPV6=no\\nDEFAULT_INPUT_POLICY="DROP"\\n';
      installed({ STUB_UFW_DEFAULTS: defaults });
      expect(read("etc/default/ufw")).toContain("IPV6=yes");
      const res = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      expect(ufwOn()).toBe(false);
      expect(rules()).toBe("");
      expect(read("etc/ufw/user.rules")).toBe("# ufw: user.rules\n");
      expect(read("etc/ufw/ufw.conf")).toBe("ENABLED=no\n");
      expect(read("etc/default/ufw")).toBe(defaults.replaceAll("\\n", "\n"));
      expect(res.out).toContain("ufw is off again, as it was before the install");
      const lines = res.calls.split("\n");
      expect(lines.indexOf("ufw delete allow 22/tcp")).toBeGreaterThan(lines.indexOf("ufw --force disable"));
    });

    it("ufw's defaults that the owner changed after the install stay", () => {
      installed();
      writeFileSync(sys("etc/default/ufw"), "IPV6=yes\n# mine\n");
      expect(run([...UNINSTALL, "--yes"], {}, UFW).status).toBe(0);
      expect(read("etc/default/ufw")).toBe("IPV6=yes\n# mine\n");
    });

    it("with a rule of the owner's, ufw stays on, with it and SSH's: nobody is locked out", () => {
      installed();
      writeFileSync(path.join(dir, "ufw-stub", "rules"), `${rules()}ufw allow 8080/tcp\nufw route allow 9000/udp comment 'aethera-wg'\n`);
      const res = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      nodeGone();
      expect(ufwOn()).toBe(true);
      expect(res.calls).not.toContain("--force disable");
      expect(rules()).toBe("ufw allow 22/tcp comment 'aethera-ssh'\nufw allow 8080/tcp\n");
      expect(res.out).toContain("ufw has rules of yours, so it stays as it is");
      expect(res.out).toContain("The install's rule for SSH stays too, so that you are not locked out: allow 22/tcp.");
    });

    it("a ufw that does not go off keeps every rule, SSH's with them, and that is said", () => {
      installed();
      const res = run([...UNINSTALL, "--yes"], { STUB_UFW_HALF: "1" }, UFW);
      expect(res.status, res.out).toBe(0);
      expect(rules()).toContain("ufw allow 22/tcp comment 'aethera-ssh'");
      expect(res.calls).not.toContain("ufw delete");
      expect(res.out).toContain("ufw is still on, or does not say that it is off: its rules stay, SSH open");
    });

    it("a ufw that does not answer, or is gone, does not hold the uninstall up", () => {
      installed();
      const broken = run([...UNINSTALL, "--yes"], { STUB_UFW_BROKEN: "1" }, UFW);
      expect(broken.status, broken.out).toBe(0);
      expect(broken.out).toContain("ufw does not say its rules");
      nodeGone();
    });

    it("a second time there is nothing to remove; --purge then deletes the data that was kept", () => {
      installed();
      expect(run([...UNINSTALL, "--yes"], {}, UFW).status).toBe(0);
      const again = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(again.status, again.out).toBe(0);
      expect(again.out).toContain("The CloudNet node was removed from this machine before. Its data is in ");
      expect(again.calls).not.toMatch(CHANGES);
      expect(read("opt/cloudnet/local/services/lobby-1/world/level.dat")).toBe("a world");
      // An install says what is in its way, and what takes it away.
      refused(accepted(), {}, `Already on this machine: ${sys("opt/cloudnet")}, ${sys("var/lib/aethera/cloudnet-backups")}.`);
      const purge = run([...UNINSTALL, "--purge", "--yes"], {}, UFW);
      expect(purge.status, purge.out).toBe(0);
      expect(purge.out).toContain("Done: CloudNet's data is deleted.");
      expect(existsSync(sys("opt/cloudnet"))).toBe(false);
      expect(existsSync(sys("var/lib/aethera"))).toBe(false);
      const none = run([...UNINSTALL, "--purge", "--yes"], {}, UFW);
      expect(none.status).toBe(0);
      expect(none.out).toContain("There is no CloudNet node on this machine: nothing to remove.");
      // And the machine takes an install again.
      expect(run(accepted(), {}, UFW).status).toBe(0);
    });

    it("works on an install that was killed half way", () => {
      mkdirSync(sys("etc/aethera-runner"));
      writeFileSync(sys("etc/aethera-runner/role"), "cloudnet\n");
      writeFileSync(sys("usr/local/bin/aethera-runner"), FAKE_RUNNER);
      mkdirSync(sys("var/lib/aethera-runner"));
      writeFileSync(path.join(dir, "users"), "aethera-runner\n");
      const res = run([...UNINSTALL, "--yes"]);
      expect(res.status, res.out).toBe(0);
      nodeGone();
      expect(res.calls).not.toMatch(/^ufw /m);
    });

    it("works on an install killed right after its first change: an empty folder", () => {
      mkdirSync(sys("etc/aethera-runner"));
      const res = run([...UNINSTALL, "--yes"]);
      expect(res.status, res.out).toBe(0);
      expect(existsSync(sys("etc/aethera-runner"))).toBe(false);
    });

    it("what it cannot remove keeps the mark, is said, and a second run finishes it", () => {
      installed();
      const res = run([...UNINSTALL, "--yes"], { STUB_USERDEL_FAIL: "cloudnet" }, UFW);
      expect(res.status).toBe(1);
      expect(res.out).toContain("Not everything could be removed: the user or group cloudnet. Run this again");
      expect(read("etc/aethera-runner/role")).toBe("cloudnet\n");
      const again = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(again.status, again.out).toBe(0);
      nodeGone();
      expect(read("opt/cloudnet/local/services/lobby-1/world/level.dat")).toBe("a world");
    });

    it("a CloudNet that does not stop stops the uninstall before anything is removed", () => {
      installed();
      const before = files();
      const res = run([...UNINSTALL, "--yes"], { STUB_STAYS: "cloudnet.service" }, UFW);
      expect(res.status).toBe(1);
      expect(res.out).toContain("cloudnet.service did not stop");
      expect(files()).toEqual(before);
      expect(users()).toEqual(["aethera-runner", "cloudnet"]);
      expect(res.calls).not.toMatch(/^ufw (delete|--force)/m);
    });

    // This test's own processes stand in for theirs, and the script ends none of root's.
    it.skipIf(process.getuid?.() === 0)("ends what still runs as the node's users, and nothing else", () => {
      installed();
      const child = spawn("sleep", ["60"]);
      const other = spawn("sleep", ["60"]);
      try {
        // The stand-in for /proc names one of the two, which is this user's.
        mkdirSync(sys(`proc/${child.pid}`), { recursive: true });
        run([...UNINSTALL, "--yes"], { STUB_USER_UID: String(process.getuid!()) }, UFW);
        expect(spawnSync("sh", ["-c", `kill -0 ${other.pid}`]).status).toBe(0);
        const state = readFileSync(`/proc/${child.pid}/stat`, "utf-8").split(") ")[1]?.[0];
        expect(state).toBe("Z");
      } finally {
        child.kill("SIGKILL");
        other.kill("SIGKILL");
      }
    });

    it.each(["etc/aethera-runner", "var/lib/aethera-runner", "var/lib/aethera/cloudnet-helper", "opt/cloudnet", "var/lib/aethera/cloudnet-backups"])(
      "%s turned into a link is not followed: refused, nothing changed, what it names untouched",
      (at) => {
        installed();
        const target = path.join(dir, "elsewhere");
        mkdirSync(target);
        writeFileSync(path.join(target, "mine"), "mine");
        writeFileSync(path.join(target, "role"), "cloudnet\n");
        rmSync(sys(at), { recursive: true });
        symlinkSync(target, sys(at));
        const res = refused([...UNINSTALL, "--purge", "--yes"], {}, `${sys(at)} is a link, which no CloudNet install makes`, UFW);
        expect(res.calls).not.toContain("chown");
        expect(readFileSync(path.join(target, "mine"), "utf-8")).toBe("mine");
      },
    );

    it.each(["opt/cloudnet/local/services", "var/lib/aethera/cloudnet-backups/nas", "var/lib/aethera-runner/x", "var/lib/aethera/cloudnet-helper/y"])(
      "something mounted at %s is named and refused, with nothing changed: its files are not the node's",
      (at) => {
        installed();
        mkdirSync(sys("proc/self"), { recursive: true });
        const line = (point: string) => `36 25 8:1 /srv/worlds ${point} rw,relatime shared:1 - ext4 /dev/sda1 rw\n`;
        writeFileSync(sys("proc/self/mountinfo"), `${line("/")}${line(sys(at))}`);
        for (const more of [[], ["--purge"]]) {
          refused([...UNINSTALL, ...more, "--yes"], {}, `is mounted inside a folder of the node: ${sys(at)}. `, UFW);
        }
      },
    );

    it("a disk of its own for CloudNet's folder, and what is mounted elsewhere, is not in the way", () => {
      installed();
      mkdirSync(sys("proc/self"), { recursive: true });
      writeFileSync(sys("proc/self/mountinfo"), ["opt/cloudnet", "opt/cloudnet2/x", "srv"].map((at) => `36 25 8:1 / ${sys(at)} rw - ext4 /dev/sda1 rw\n`).join(""));
      const res = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      nodeGone();
    });

    it("a folder CloudNet's user put where the note goes does not keep the node from being removed", () => {
      installed();
      mkdirSync(sys(`opt/cloudnet/${NOTE}/x`), { recursive: true });
      const res = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      expect(lstatSync(sys(`opt/cloudnet/${NOTE}`)).isFile()).toBe(true);
      nodeGone();
    });

    it("links CloudNet's user put into its folder are not followed, nor is one where the note goes", () => {
      installed();
      const target = path.join(dir, "victim");
      mkdirSync(target);
      writeFileSync(path.join(target, "file"), "victim's", { mode: 0o644 });
      chmodSync(target, 0o755);
      symlinkSync(target, sys("opt/cloudnet/local/out"));
      symlinkSync(path.join(target, "file"), sys(`opt/cloudnet/${NOTE}`));
      symlinkSync(target, sys("var/lib/aethera-runner/out"));
      const res = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      expect(readFileSync(path.join(target, "file"), "utf-8")).toBe("victim's");
      expect(mode(path.join(target, "file"))).toBe(0o644);
      expect(mode(target)).toBe(0o755);
      expect(lstatSync(sys(`opt/cloudnet/${NOTE}`)).isFile()).toBe(true);
      expect(run([...UNINSTALL, "--purge", "--yes"], {}, UFW).status).toBe(0);
      expect(readFileSync(path.join(target, "file"), "utf-8")).toBe("victim's");
    });

    it("refuses on the panel's own machine, unless the mark says the node is next to the panel", () => {
      installed();
      const panel = { STUB_PS: "aethera-app ghcr.io/jaameypr/aethera-next:1.4.0\\n" };
      const both = { with: ["ufw", "docker"] };
      refused([...UNINSTALL, "--yes"], panel, "This is the panel's machine, and no CloudNet install marked it as a node.", both);
      writeFileSync(sys("etc/aethera-runner/role"), "cloudnet\nlocal\n");
      writeFileSync(path.join(dir, "ufw-stub", "rules"), `${rules()}ufw allow in proto tcp to 172.17.0.1 port 44950 comment 'aethera-cloudnet'\n`);
      const res = run([...UNINSTALL, "--yes"], panel, both);
      expect(res.status, res.out).toBe(0);
      nodeGone();
      // There the firewall is the owner's: it stays on, and only that node's rules go, with the ports opened from the panel.
      expect(ufwOn()).toBe(true);
      expect(rules()).toBe("ufw allow 22/tcp comment 'aethera-ssh'\nufw allow 25565/tcp comment 'aethera-proxy'\n");
    });

    it("what no install marked is left alone", () => {
      mkdirSync(sys("opt/cloudnet"));
      writeFileSync(sys("opt/cloudnet/mine"), "mine");
      refused([...UNINSTALL, "--purge", "--yes"], {}, `${sys("opt/cloudnet")} is there, but nothing says that a CloudNet install made it.`);
      writeFileSync(sys("etc/systemd/system/cloudnet.service"), "[Unit]\n");
      refused([...UNINSTALL, "--purge", "--yes"], {}, `On this machine: ${sys("etc/systemd/system/cloudnet.service")}. Nothing says that a CloudNet install made it`);
      const none = run([...UNINSTALL], { STUB_UID: "1000" });
      expect(none.out).toContain("Run this as root (sudo).");
    });

    it("a node of a cluster: its interface, the route for the range, its key and its peers' rules go, no other route", () => {
      clustered();
      const res = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      nodeGone();
      expect(linkThere()).toBe(false);
      expect(routes()).toBe(OWN_ROUTES);
      expect(rules()).toBe("");
      // CloudNet listens on the interface until it has stopped.
      const lines = res.calls.split("\n");
      expect(lines.indexOf("ip link delete dev aethera0")).toBeGreaterThan(lines.indexOf("systemctl disable --now cloudnet.service"));
      expect(lines.indexOf("systemctl disable --now aethera-wireguard.service")).toBeGreaterThan(lines.indexOf("systemctl disable --now cloudnet.service"));
    });

    it("next to the panel the rules of its cluster go too", () => {
      clustered();
      writeFileSync(sys("etc/aethera-runner/role"), "cloudnet\nlocal\n");
      const res = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(res.status, res.out).toBe(0);
      expect(rules()).not.toMatch(/aethera-(wireguard|cluster)/);
      expect(rules()).toContain("ufw allow 22/tcp comment 'aethera-ssh'");
      expect(linkThere()).toBe(false);
    });

    it("an interface that does not go is named, and the uninstall run again finds it without the helper's files", () => {
      clustered();
      const res = run([...UNINSTALL, "--yes"], { STUB_IP_FAIL: "1" }, UFW);
      expect(res.status).not.toBe(0);
      expect(res.out).toContain(`Not everything could be removed: the network interface aethera0, the route unreachable ${RANGE}.`);
      expect(existsSync(sys("var/lib/aethera/cloudnet-helper"))).toBe(false);
      const again = run([...UNINSTALL, "--yes"], {}, UFW);
      expect(again.status, again.out).toBe(0);
      nodeGone();
      expect(linkThere()).toBe(false);
      expect(routes()).toBe(OWN_ROUTES);
    });

    it("a user of the name that the install did not make is left alone", () => {
      installed();
      refused([...UNINSTALL, "--yes"], { STUB_GETENT: "cloudnet" }, "The user cloudnet on this machine is not the one the install makes", UFW);
    });

    it("asks nobody without a terminal: refused without --yes", () => {
      installed();
      refused(UNINSTALL, {}, "There is nobody to ask. Add --yes to remove the node without asking.", UFW);
      refused([...UNINSTALL, "--purge"], {}, "There is nobody to ask. Add --yes to remove the node and delete its data without asking.", UFW);
    });

    it.skipIf(!terminal)("on a terminal it asks once; --purge takes the word DELETE and nothing else", () => {
      installed();
      const before = files();
      for (const [args, answer] of [
        [UNINSTALL, "n\n"],
        [[...UNINSTALL, "--purge"], "y\n"],
        [[...UNINSTALL, "--purge"], "delete\n"],
      ] as const) {
        const res = onTerminal([...args], {}, answer);
        expect(res.out).toContain("Nothing was removed.");
        expect(res.status).toBe(1);
        expect(files()).toEqual(before);
      }
      const res = onTerminal([...UNINSTALL, "--purge"], {}, "DELETE\n");
      expect(res.out).toContain("Type DELETE to go on:");
      expect(res.status, res.out).toBe(0);
      expect(existsSync(sys("opt/cloudnet"))).toBe(false);
    });

    it("works in a build without a CloudNet runner, and takes no other option", () => {
      installed();
      refused([...UNINSTALL, "--yes", "--accept-eula"], {}, "--accept-eula does not go with --role cloudnet --uninstall", UFW);
      const res = run([...UNINSTALL, "--yes"], {}, { ...UFW, cloudnet: null });
      expect(res.status, res.out).toBe(0);
      nodeGone();
    });

    it("a dropped SSH session does not cut it short", () => {
      installed();
      const res = run([...UNINSTALL, "--yes"], { STUB_HUP_UNDO: "1" }, UFW);
      expect(res.status, res.out).toBe(0);
      nodeGone();
    });
  });
});
