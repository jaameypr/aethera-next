import {
  CLOUDNET_NODE_PORT,
  CLOUDNET_REST_PORT,
  PORT_MIN,
  PROXY_PORT_DEFAULT,
  PUBLIC_ADDRESS_NAME,
  RELAY_BODY_MAX,
  WIREGUARD_PORT,
} from "@/host/protocol/cloudnet";
import { SERVICE_PORTS } from "@/host/protocol/cluster";
import { isVersion } from "@/host/protocol/messages";
import { MANIFEST_NAME, SIGNATURE_NAME } from "@/host/protocol/release";
import { CONSOLE_LINE_MAX } from "@/lib/networks/console-text";
import {
  ADOPTIUM_KEY,
  ADOPTIUM_REPOSITORY,
  BASE_PACKAGES,
  CLOUDNET_FILES,
  CLOUDNET_FREE_GIB,
  CLOUDNET_VERSION,
  JAVA_PACKAGES,
  NODE_JAVA_PACKAGE,
} from "./cloudnet-pins";
import { LOCAL_NODE_FUNCTIONS, LOCAL_PACKAGES, LOCAL_PROXY_DEFAULT } from "./install-cloudnet-local";
import { CLOUDNET_FILES_FUNCTIONS } from "./install-cloudnet-files";
import { CLOUDNET_REMOVE_FUNCTIONS } from "./install-cloudnet-remove";

/**
 * The install script's CloudNet part (`--role cloudnet`): one command turns a
 * fresh Debian 12+ or Ubuntu 22.04+ VM into a CloudNet node. Same escaping as
 * the install script's TEMPLATE. It is put in after the firewall's part and
 * uses its paths (UNIT_DIR, UFW_DIR, UFW_DEFAULTS, KERNEL_IPV6) and its
 * functions (fw_ssh_ports, fw_ufw_active, fw_ipv6_yes, fw_put_ipv6).
 *
 * - cn_check refuses, before anything changes, a machine that is not one:
 *   not root, not Debian or Ubuntu, not amd64 or arm64, no systemd, the
 *   panel's machine, a servers node, Docker (its published ports bypass
 *   ufw; on PATH, as a unit, by its socket or as a snap), CloudNet or a
 *   part of it there already (all of it in one message), another firewall,
 *   ufw with rules (a removed ufw's too) or rules files that are not its
 *   package's, too little room, SSH it cannot keep open.
 * - cn_eula asks the only question: the Minecraft EULA.
 * - cn_install installs in nine steps; each notes its number (cn_step)
 *   first. Its first change, the install's folder, is a lock: a second
 *   install beside it stops with nothing to undo. A failure after that runs
 *   cn_undo, which takes away what the steps made, puts ufw's files back as
 *   they were once ufw is off, and says what it could not undo.
 *
 * - cn_files_units and cn_files_add (install-cloudnet-files.ts) are the
 *   files helper and the backups' folder, at the install and for a node from
 *   before there were any.
 * - cn_update (--role cloudnet --update) replaces the runner of a CloudNet
 *   node with this panel's, by hand; cn_update_undo puts the one before
 *   back. The panel orders the same of the node (host/cloudnet/update.ts),
 *   where the root helper does it (host/cloudnet/helper/update.ts): the two
 *   keep apart by one lock, update.lock in the helper's folder.
 *
 * - cn_uninstall (--role cloudnet --uninstall) takes the node off the machine
 *   again (install-cloudnet-remove.ts).
 *
 * - With --force-local the node is the one on the panel's own machine: the
 *   steps that differ there ($CL_HERE) are in install-cloudnet-local.ts. What
 *   is not behind $CL_HERE runs on every machine.
 *
 * What it installs is pinned: the runner by the release's signed manifest
 * and the panel's own pin of its SHA-256s (cloudnetInstall), CloudNet's
 * files by SHA-256 and Temurin by Adoptium's key (cloudnet-pins.ts).
 */

/** What the panel's build pins of the CloudNet runner, for its install. */
export interface CloudnetInstall {
  /** The runner's version, as its release names it. */
  version: string;
  /** The SHA-256 of each architecture's executable. */
  sha256: { amd64: string; arm64: string };
  /** Where the release's assets are: `${base}/<asset>`, https. */
  base: string;
  /** The key the release's manifest is signed with (Ed25519, SPKI PEM). */
  releaseKeyPem: string;
}

const SHA256 = /^[0-9a-f]{64}$/;
/** An https address of plain parts: it stands in single quotes in the script, and never holds "__". */
const BASE = /^https:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?(\/[A-Za-z0-9.~-]+)*$/;
/** One public key in PEM, nothing around it: it stands in a quoted heredoc. */
const PUBLIC_KEY_PEM = /^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/=]{1,64}\n){1,20}-----END PUBLIC KEY-----\n?$/;

/** The values of `cloudnet` for the script, checked; all empty when the build has none. */
function values(cloudnet: CloudnetInstall | null): Record<string, string> {
  if (!cloudnet) return { CN_RUNNER_VERSION: "", CN_RUNNER_SHA256_AMD64: "", CN_RUNNER_SHA256_ARM64: "", CN_RUNNER_BASE: "", CN_RELEASE_KEY: "" };
  const { version, sha256, base, releaseKeyPem } = cloudnet;
  if (!isVersion(version) || !SHA256.test(sha256.amd64) || !SHA256.test(sha256.arm64)) {
    throw new Error("Not a CloudNet runner for the install script");
  }
  if (!BASE.test(base) || base.includes("__")) throw new Error("Not an address of the CloudNet runner's release");
  if (!PUBLIC_KEY_PEM.test(releaseKeyPem)) throw new Error("Not a release key for the install script");
  return {
    CN_RUNNER_VERSION: version,
    CN_RUNNER_SHA256_AMD64: sha256.amd64,
    CN_RUNNER_SHA256_ARM64: sha256.arm64,
    CN_RUNNER_BASE: base,
    CN_RELEASE_KEY: releaseKeyPem.replace(/\n$/, ""),
  };
}

/** CLOUDNET_FUNCTIONS with this panel's CloudNet runner in it (or none). */
export function cloudnetFunctions(cloudnet: CloudnetInstall | null): string {
  const v = values(cloudnet);
  // One pass: no value can stand in for another's token.
  return CLOUDNET_FUNCTIONS.replace(/__(CN_[A-Z0-9_]+)__/g, (token, name: string) => v[name] ?? token);
}

// Every file name, address and place of the pins stands in the script as it is.
for (const f of CLOUDNET_FILES) {
  if (!/^[A-Za-z0-9._-]+$/.test(f.name) || !/^https:\/\/[A-Za-z0-9./_-]+$/.test(f.url) || !SHA256.test(f.sha256)) {
    throw new Error(`Not a CloudNet file for the install script: ${f.name}`);
  }
  if (!/^(zip:)?[A-Za-z0-9_-][A-Za-z0-9._/-]*$/.test(f.to) || f.to.includes("..")) throw new Error(`Not a place in CloudNet's folder: ${f.to}`);
}
if (CLOUDNET_FILES.filter((f) => f.to.startsWith("zip:")).length !== 1) throw new Error("CloudNet's launcher comes out of one zip");

const FETCH_FILES = CLOUDNET_FILES.map((f) => `  cn_fetch '${f.url}' "$CN_TMP/${f.name}" 200M`).join("\n");
const SUMS = CLOUDNET_FILES.map((f) => `${f.sha256}  ${f.name}`).join("\n");
const PLACE_FILES = CLOUDNET_FILES.map((f) =>
  f.to.startsWith("zip:")
    ? `  unzip -p "$CN_TMP/${f.name}" '${f.to.slice(4)}' > "$CN_DIR/${f.to.slice(4)}" ||\n    fail "${f.to.slice(4)} could not be taken out of ${f.name}."`
    : `  install -m 0644 -o root -g root "$CN_TMP/${f.name}" "$CN_DIR/${f.to}" || fail "$CN_FAILED"`,
).join("\n");

/** CloudNet's launcher settings: dev mode (its own jar, no updates), no setup, as the spike ran it. */
export const LAUNCHER_CNL = `var cloudnet.dev true
var cloudnet.debug.port -1
var cloudnet.auto.update false
var cloudnet.updateRepo CloudNetService/launchermeta
var cloudnet.updateBranch beta
var cloudnet.log.level INFO
var cloudnet.node.memory 256
var cloudnet.installation.skip true
var cloudnet.net.leak-detection-enabled false
`;

/**
 * How long CloudNet waits for a service it stops, before it kills it. Its own
 * default, 5 s, can cut off a server that still writes its world.
 */
export const SERVICE_STOP_SECONDS = 60;
/**
 * How long systemd waits for what is left of CloudNet's unit, before it kills
 * it. A stop asks CloudNet and every service at once (the unit's processes
 * all get the signal), so the worlds are saved side by side. CloudNet itself
 * is gone after 30 s at the latest (its launcher kills it then), with its
 * services still at work or not: from there this counts for them, five
 * times what one gets alone, as they share a disk. Not more: a Paper server
 * that gets the signal while it boots never ends, and a restart of CloudNet
 * waits for it this long.
 */
export const CLOUDNET_STOP_SECONDS = 5 * SERVICE_STOP_SECONDS;
/**
 * The last lines of a service's console that CloudNet keeps: what its log
 * and its console in the panel start with. CloudNet's own number, 65, is
 * less than a server writes while it starts. They come in one answer, every
 * second while somebody watches: as many as fit into the relay's
 * (RELAY_BODY_MAX) with each as long as a line is ever shown
 * (CONSOLE_LINE_MAX).
 */
export const SERVICE_LOG_LINES = Math.floor(RELAY_BODY_MAX / CONSOLE_LINE_MAX);

/**
 * How long a node of a cluster may say nothing before the others take it for
 * gone; CloudNet's own is 30 s. When a machine is lost without a word, each
 * CloudNet that writes to it soon waits until the kernel gives the connection
 * up, and sends nobody anything meanwhile. With 30 s the first one to go on
 * would throw out all the others that still wait, though only one is lost.
 * So this is longer than any kernel takes for that (17 minutes, by default).
 */
const NODE_SILENT_MS = 20 * 60_000;

export const CLOUDNET_FUNCTIONS = `# ── A CloudNet node (--role cloudnet) ───────────────────────────────────────

# Every path of the system the CloudNet install touches is in one of these,
# besides the firewall's (UNIT_DIR, UFW_DIR, UFW_DEFAULTS, KERNEL_IPV6).
CN_ETC=/etc/aethera-runner
CN_BIN=/usr/local/bin
CN_STATE=/var/lib/aethera-runner
CN_HELPER_STATE=/var/lib/aethera/cloudnet-helper
CN_DIR=/opt/cloudnet
CN_CONSOLE=/run/cloudnet/console
CN_HELPER_SOCKET=/run/aethera-cloudnet-helper.sock
APT_KEYRINGS=/etc/apt/keyrings
APT_SOURCES=/etc/apt/sources.list.d
OS_RELEASE=/etc/os-release
SYSTEMD_RUN=/run/systemd/system
# ufw's rules files as its package ships them.
UFW_SHARE=/usr/share/ufw/iptables
# Docker's socket (its name under var/run is a link to it on every machine
# the install takes), and where a snap's commands are, which sudo's PATH
# leaves out on Debian.
DOCKER_SOCKET=/run/docker.sock
SNAP_BIN=/snap/bin

# The CloudNet runner this panel installs: the version and each
# architecture's SHA-256 its release's signed manifest must name, where the
# release is, and the key that signs it. Empty in a build that has none.
CN_RUNNER_VERSION='__CN_RUNNER_VERSION__'
CN_RUNNER_SHA256_AMD64='__CN_RUNNER_SHA256_AMD64__'
CN_RUNNER_SHA256_ARM64='__CN_RUNNER_SHA256_ARM64__'
CN_RUNNER_BASE='__CN_RUNNER_BASE__'

CLOUDNET_VERSION=${CLOUDNET_VERSION}
CN_FREE_GIB=${CLOUDNET_FREE_GIB}
CN_PROXY_DEFAULT=${PROXY_PORT_DEFAULT}
CN_NODE_PORT=${CLOUDNET_NODE_PORT}
CN_REST_PORT=${CLOUDNET_REST_PORT}
CN_WIREGUARD_PORT=${WIREGUARD_PORT}
CN_REST_USER=aethera
# The address CloudNet's name "${PUBLIC_ADDRESS_NAME}" stands for: where a proxy listens that has
# it as its hostAddress, the port of which is the one the firewall opens. The
# node's own hostAddress stays 127.0.0.1: a server behind the proxy believes
# the proxy who a player is, so nobody else may reach one.
CN_PUBLIC_ADDRESS=0.0.0.0

cn_step=
cn_stopped=
cn_replaced=
cn_locked=
CN_TMP=
CN_USERS=
CN_ENROLLED=
CN_UFW_SAVED=
CN_UFW_ON=
CN_FAILED="The CloudNet install did not finish (see above)."

# The servers install refuses a CloudNet node: its runner is a service of
# the machine's, not a container. Its other modes say they are a servers
# node's.
cn_refuse_servers() {
  # Next to the panel a servers runner may have been there before: it is still
  # looked after. A new one is not taken.
  if cn_marked_local; then
    case "$MODE" in update | uninstall | firewall-off) return 0 ;; esac
  fi
  if grep -qsx cloudnet "$CN_ETC/role" || [ -f "$UNIT_DIR/aethera-runner.service" ]; then
    cn_mode=
    if [ "$MODE" != install ]; then
      cn_mode=--$MODE
    elif [ -n "$FIREWALL" ] && [ -z "$INSTALL_OPTION" ]; then
      cn_mode=--firewall
    fi
    [ "$cn_mode" != --update ] ||
      fail "This machine is a CloudNet node. --update is for servers nodes. Here it is --role cloudnet --update."
    [ "$cn_mode" != --uninstall ] ||
      fail "This machine is a CloudNet node. --uninstall is for servers nodes. Here it is --role cloudnet --uninstall."
    [ -z "$cn_mode" ] || fail "This machine is a CloudNet node. $cn_mode is for servers nodes."
    fail "This machine is a CloudNet node. A servers node needs a machine of its own."
  fi
}

# What an install makes, and its undo takes away again, that is on the
# machine: its paths (a link too) and users, in cn_left, one list ("" for
# none). Paths given are left out.
cn_leftovers() {
  cn_left=
  for cn_path in "$CN_ETC" "$CN_STATE" "$CN_HELPER_STATE" "$CN_DIR" "$CN_BIN/aethera-runner" \\
    "$UNIT_DIR/cloudnet.service" "$UNIT_DIR/aethera-runner.service" \\
    "$UNIT_DIR/aethera-cloudnet-files.socket" "$UNIT_DIR/aethera-cloudnet-files@.service" "$CN_BACKUPS" \\
    "$UNIT_DIR/aethera-cloudnet-helper.socket" "$UNIT_DIR/aethera-cloudnet-helper@.service" \\
    "$UNIT_DIR/aethera-cloudnet-net.service" "$UNIT_DIR/aethera-cloudnet-walls.service" "$UNIT_DIR/aethera-cloudnet-walls.timer" "$UNIT_DIR/$CL_SLICE" \\
    "$UNIT_DIR/aethera-cloudnet-update.service" "$UNIT_DIR/aethera-wireguard.service" "$CN_SCRIPT"; do
    case " $* " in *" $cn_path "*) continue ;; esac
    if [ -e "$cn_path" ] || [ -L "$cn_path" ]; then cn_left="$cn_left, $cn_path"; fi
  done
  for cn_user in aethera-runner cloudnet; do
    if getent passwd "$cn_user" >/dev/null 2>&1 || getent group "$cn_user" >/dev/null 2>&1; then
      cn_left="$cn_left, the user or group $cn_user"
    fi
  done
  cn_left=\${cn_left#, }
}

# ufw's rules files an owner can add rules to, each as ufw's package ships
# it, where the package is there: what they hold is live once ufw is on.
cn_ufw_own() {
  [ -d "$UFW_SHARE" ] || return 0
  for cn_rules in before.rules after.rules before6.rules after6.rules; do
    [ -e "$UFW_DIR/$cn_rules" ] || continue
    cmp -s "$UFW_DIR/$cn_rules" "$UFW_SHARE/$cn_rules" ||
      fail "$UFW_DIR/$cn_rules is not ufw's own ($UFW_SHARE/$cn_rules): its rules would be live once the install turns the firewall on. The CloudNet install sets the firewall up on a fresh machine."
  done
}

# ufw's rules: none, also in the files of a ufw that was removed but not
# purged, which its package takes again.
cn_ufw_none() {
  if command -v ufw >/dev/null 2>&1; then
    if fw_ufw_active || LC_ALL=C LANGUAGE=C ufw show added 2>/dev/null | grep -q '^ufw '; then
      fail "ufw has rules already. The CloudNet install sets the firewall up on a fresh machine."
    fi
  fi
  if grep -qs '^### tuple' "$UFW_DIR/user.rules" "$UFW_DIR/user6.rules" || grep -qs '^ENABLED=yes' "$UFW_DIR/ufw.conf"; then
    fail "ufw has rules already. The CloudNet install sets the firewall up on a fresh machine."
  fi
  cn_ufw_own
}

# A value of $OS_RELEASE ($1), read, never sourced, without its quotes.
cn_os_value() {
  awk -v key="$1" 'index($0, key "=") == 1 {
    value = substr($0, length(key) + 2)
    gsub(/^["\\047]|["\\047]$/, "", value)
    print value
    exit
  }' "$OS_RELEASE" 2>/dev/null
}

# Debian 12 or later, or Ubuntu 22.04 or later.
cn_os_supported() {
  cn_id=$(cn_os_value ID)
  cn_version=$(cn_os_value VERSION_ID)
  case "$cn_id" in
    debian)
      case "$cn_version" in "" | *[!0-9]* | ????*) return 1 ;; esac
      [ "$cn_version" -ge 12 ]
      ;;
    ubuntu)
      case "$cn_version" in [0-9][0-9].[0-9][0-9]) ;; *) return 1 ;; esac
      cn_major=\${cn_version%%.*}
      cn_minor=\${cn_version#*.}
      [ "$cn_major" -gt 22 ] || { [ "$cn_major" -eq 22 ] && [ "\${cn_minor#0}" -ge 4 ]; }
      ;;
    *) return 1 ;;
  esac
}

# A proxy port: digits, 1024 to 65535, none of CloudNet's or WireGuard's.
cn_proxy_port_ok() {
  case "$1" in "" | *[!0-9]* | 0*) return 1 ;; esac
  [ "\${#1}" -le 5 ] && [ "$1" -ge ${PORT_MIN} ] && [ "$1" -le 65535 ] &&
    [ "$1" != "$CN_NODE_PORT" ] && [ "$1" != "$CN_REST_PORT" ] && [ "$1" != "$CN_WIREGUARD_PORT" ]
}

# Adoptium's apt source, as the install writes it.
cn_adoptium_line() {
  printf 'deb [signed-by=%s] ${ADOPTIUM_REPOSITORY} %s main' "$APT_KEYRINGS/adoptium.asc" "$CN_CODENAME"
}

# What the CloudNet runner needs of the machine: root, the system, the
# architecture, systemd.
cn_machine() {
  [ "$(id -u)" = 0 ] || fail "Run this as root (sudo)."
  cn_os_supported || fail "A CloudNet node needs Debian 12+ or Ubuntu 22.04+."
  CN_CODENAME=$(cn_os_value VERSION_CODENAME)
  case "$CN_CODENAME" in
    "" | *[!a-z]*) fail "A CloudNet node needs Debian 12+ or Ubuntu 22.04+: $OS_RELEASE names no codename." ;;
  esac
  CN_ARCH=$(dpkg --print-architecture 2>/dev/null) || CN_ARCH=
  case "$CN_ARCH" in
    amd64) CN_RUNNER_SHA256=$CN_RUNNER_SHA256_AMD64 ;;
    arm64) CN_RUNNER_SHA256=$CN_RUNNER_SHA256_ARM64 ;;
    *) fail "A CloudNet node needs amd64 or arm64." ;;
  esac
  [ -d "$SYSTEMD_RUN" ] || fail "A CloudNet node needs systemd."
}

# A machine of its own: no panel, no servers node, no Docker.
cn_check_own() {
  # Docker's own machines first, with their own words: the panel's, and a
  # servers node's.
  if command -v docker >/dev/null 2>&1; then
    if panel_machine; then
      fail "This is the panel's machine. A CloudNet node needs a machine of its own. If you have none, --force-local puts it here, walled off from the panel: add the node in the panel with 'On the panel's machine' and run the command it shows."
    fi
    if docker ps -a --format '{{.Names}} {{.Image}}' 2>/dev/null | grep -Eq '^aethera-runner( |$)'; then
      fail "This machine runs a servers node's runner. A CloudNet node needs a machine of its own."
    fi
  fi
  # Docker also by its socket, and as a snap, which sudo's PATH does not
  # find on Debian.
  if command -v docker >/dev/null 2>&1 || systemctl cat docker.service >/dev/null 2>&1 ||
    [ -e "$DOCKER_SOCKET" ] || [ -L "$DOCKER_SOCKET" ] || [ -e "$SNAP_BIN/docker" ] ||
    systemctl list-unit-files --no-legend 'snap.docker*' 2>/dev/null | grep -q '^snap\\.docker'; then
    fail "Docker is installed: its published ports bypass the firewall. A CloudNet node runs on a machine without Docker."
  fi
}

# No CloudNet node, and nothing of one, is here already.
cn_check_free() {
  [ ! -e "$CN_ETC/cloudnet.json" ] ||
    fail "CloudNet is installed here already. To install it again, remove it first: run this command with --role cloudnet --uninstall and no other option, as the panel shows it."
  # What the install makes, and its undo takes away again: none of it may
  # be there before, or the undo would take what is not its own.
  cn_leftovers
  [ -z "$cn_left" ] ||
    fail "Already on this machine: $cn_left. A CloudNet install that was cut short left this, or something else uses it, and the install's undo would remove it. Nothing was changed. --role cloudnet --uninstall removes what an install left (with --purge also the data an uninstall kept); else remove it yourself. Then run this again."
}

# No firewall but a ufw the install can set up.
cn_check_firewall() {
  # Another firewall, or what installing ufw would remove.
  if systemctl is-active --quiet firewalld 2>/dev/null; then
    fail "firewalld is active. The CloudNet install uses ufw and does not run beside another firewall."
  fi
  if systemctl is-enabled --quiet firewalld 2>/dev/null; then
    fail "firewalld is enabled: it would start at the next boot. The CloudNet install uses ufw and does not run beside another firewall."
  fi
  if systemctl is-enabled --quiet nftables.service 2>/dev/null; then
    fail "nftables.service is enabled: at boot it loads rules of its own, which may flush ufw's. The CloudNet install does not run beside it: disable it first (systemctl disable nftables)."
  fi
  for cn_package in netfilter-persistent iptables-persistent; do
    if [ "$(dpkg-query -W -f='\${db:Status-Status}' "$cn_package" 2>/dev/null)" = installed ]; then
      fail "$cn_package is installed, which ufw's package breaks: installing ufw would remove it, and the rules it loads at boot. The CloudNet install does not run beside it: remove it first (apt-get remove $cn_package)."
    fi
  done
  cn_ufw_none
}

# Where Java comes from, and room for it and CloudNet.
cn_check_room() {
  # Adoptium's repository: the install adds its own source for it, which
  # apt refuses beside another one with another key.
  cn_line=$(cn_adoptium_line)
  for cn_file in "$APT_SOURCES"/*.list "$APT_SOURCES"/*.sources; do
    [ -f "$cn_file" ] && grep -q 'packages\\.adoptium\\.net' "$cn_file" || continue
    if [ "$cn_file" = "$APT_SOURCES/adoptium.list" ] && [ "$(cat "$cn_file")" = "$cn_line" ]; then continue; fi
    fail "$cn_file names Adoptium's repository already. The CloudNet install adds its own source for it: remove that file, then run this again."
  done

  # Room for Java and CloudNet, before SSH's ports: asking sshd makes its folder.
  cn_where=\${CN_DIR%/*}
  [ -d "$cn_where" ] || cn_where=/
  cn_free=$(df -Pk "$cn_where" 2>/dev/null | awk 'NR == 2 { print $4 }')
  case "$cn_free" in
    "" | *[!0-9]*) fail "CloudNet needs $CN_FREE_GIB GiB free on $cn_where, and df does not say how much is." ;;
  esac
  [ "$cn_free" -ge $((CN_FREE_GIB * 1024 * 1024)) ] || fail "CloudNet needs $CN_FREE_GIB GiB free on $cn_where."
}

# What a CloudNet node needs of the machine, asked before anything changes.
cn_check() {
  cn_machine
  if [ -n "$CL_HERE" ]; then
    cl_panel
    cn_check_free
    cl_nftables_off
    cl_links
    cn_check_room
    cl_machine
    return 0
  fi
  cn_check_own
  cn_check_free
  cn_check_firewall
  cn_check_room
  fw_ssh_ports "The CloudNet install" "The CloudNet install changes nothing."
  case " $SSH_PORTS " in
    *" $PROXY_PORT "*) fail "The proxy port $PROXY_PORT is SSH's. Give the proxy another port (--proxy-port)." ;;
  esac
  say "SSH listens on port(s) $SSH_PORTS: they stay open, and the proxy's port $PROXY_PORT/tcp."
}

# The only question: the Minecraft EULA, which CloudNet's services accept for
# the owner. When the owner accepted it goes into cloudnet.json.
cn_eula() {
  if [ -n "$ACCEPT_EULA" ]; then
    say "EULA accepted (--accept-eula)"
  else
    set +e
    ask_yes "Do you accept the Minecraft EULA (https://aka.ms/MinecraftEULA)?"
    cn_asked=$?
    set -e
    case $cn_asked in
      0) ;;
      2) fail "Accept the Minecraft EULA: run again with --accept-eula, or in a terminal." ;;
      *) fail "The EULA was not accepted. Nothing was changed." ;;
    esac
  fi
  CN_EULA_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
}

# Downloads $1 (https only) to $2, at most $3 large.
cn_fetch() {
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --max-filesize "$3" -o "$2" "$1" || fail "Could not download $1"
}

# Runs "$@" until it succeeds, for $1 seconds by the clock: no try starts
# after that, however long the tries took.
cn_wait() {
  cn_deadline=$(($(date +%s) + $1 / CN_WAIT_SCALE))
  shift
  until "$@"; do
    [ "$(date +%s)" -lt "$cn_deadline" ] || return 1
    sleep 1
  done
}

# Whether something listens on port $1 of 127.0.0.1 (Java's IPv4-mapped form too).
cn_listening() {
  ss -Hltn 2>/dev/null | awk '{ print $4 }' | grep -Eq "^(127\\.0\\.0\\.1|\\[::ffff:127\\.0\\.0\\.1\\]):$1\\$"
}

# A line typed into CloudNet's console, as CloudNet's own user: what it
# opens is CloudNet's, not root's. The line comes on stdin, never in an argv.
cn_type() {
  printf '%s\\n' "$1" | runuser -u cloudnet -- timeout 10 sh -c 'cat >> "$0"' "$CN_CONSOLE"
}

# Whether CloudNet's REST API gives the install's user a token; it is in
# $CN_TMP/auth.json then. The credentials go to curl on stdin.
cn_auth() {
  rm -f "$CN_TMP/auth.json"
  cn_code=$(printf 'user = "%s:%s"\\n' "$CN_REST_USER" "$cn_password" |
    curl -sS --max-time 5 -o "$CN_TMP/auth.json" -w '%{http_code}' -K - -X POST -H 'Content-Type: application/json' \\
      --data '{"scopes":[]}' "http://127.0.0.1:$CN_REST_PORT/api/v3/auth" 2>/dev/null) || cn_code=
  [ "$cn_code" = 200 ]
}

# Whether the install's user may read the node: an auth alone proves no
# scope. What it saw last is in cn_seen.
cn_rest_ok() {
  if ! cn_auth; then
    cn_seen="the auth answered \${cn_code:-nothing}"
    return 1
  fi
  cn_token=$(sed -n 's/.*"accessToken":{[^}]*"token":"\\([^"]*\\)".*/\\1/p' "$CN_TMP/auth.json" | head -n 1)
  # A JWT, as the runner takes it: it goes into a quoted line of curl's config.
  case "$cn_token" in
    "")
      cn_seen="the auth's answer holds no token"
      return 1
      ;;
    *[!A-Za-z0-9._-]*)
      cn_seen="the auth's token is not a JWT"
      return 1
      ;;
  esac
  cn_code=$(printf 'header = "Authorization: Bearer %s"\\n' "$cn_token" |
    curl -sS --max-time 5 -o /dev/null -w '%{http_code}' -K - "http://127.0.0.1:$CN_REST_PORT/api/v3/node" 2>/dev/null) || cn_code=
  cn_seen="GET /api/v3/node answered \${cn_code:-nothing}"
  [ "$cn_code" = 200 ]
}

# Whether the runner has had a session with the panel: session-ok, a plain
# file, holds its version.
cn_session_ok() {
  [ -f "$CN_STATE/session-ok" ] && [ ! -L "$CN_STATE/session-ok" ] &&
    [ "$(head -c 100 "$CN_STATE/session-ok")" = "$CN_RUNNER_VERSION" ]
}

# The run of CloudNet's unit, as systemd names it: another one at each start.
cn_unit_run() {
  systemctl show -p InvocationID --value cloudnet.service 2>/dev/null
}

# CloudNet's journal of the run the install types its lines into ($cn_run),
# whatever the clock did meanwhile, and nothing when there is none.
cn_journal() {
  journalctl -a "_SYSTEMD_INVOCATION_ID=$cn_run" -o cat --no-pager -q 2>/dev/null
}

# Whether CloudNet's journal says its start is done: its REST port listens a
# second sooner, and a line typed then finds no rest command yet ("Command
# could not be found!").
cn_started() {
  cn_journal | grep -q 'Startup done'
}

# Whether CloudNet's journal, now in $CN_TMP/journal, names the REST user in
# an answer to one of the install's lines: it reaches past the first one.
cn_answered() {
  cn_journal > "$CN_TMP/journal" && grep -q "rest user $CN_REST_USER" "$CN_TMP/journal"
}

# Stops the install, whose check for the password came to no answer: why is $1.
cn_unsure() {
  fail "CloudNet's journal $1, so the install cannot tell its REST user's password is not in it. The install stops."
}

# Fails unless CloudNet's journal is free of the line with the REST user's
# password, and shows that it would hold it. A line CloudNet's console is
# still reading when CloudNet logs comes back in its journal (JLine shows it
# again); the undo then removes CloudNet, its database and the user with it,
# so what the journal holds opens nothing. The password's first characters
# go to grep on stdin, never in an argv.
cn_no_echo() {
  cn_wait 10 cn_answered || true
  cn_journal > "$CN_TMP/journal" || cn_unsure "could not be read"
  cn_head=$(printf '%s' "$cn_password" | cut -c1-12)
  cn_found=0
  printf 'user create %s [0-9a-f]\\n%s\\n' "$CN_REST_USER" "$cn_head" | grep -Eq -f - "$CN_TMP/journal" || cn_found=$?
  case $cn_found in
    0) fail "CloudNet wrote the line with its REST user's password into its journal. The install stops, and its undo removes CloudNet with that user, so the password opens nothing. This command's install token is spent: the next install needs a new command from the panel." ;;
    1) ;;
    *) cn_unsure "could not be searched" ;;
  esac
  grep -q "rest user $CN_REST_USER" "$CN_TMP/journal" ||
    cn_unsure "shows no answer to the install's lines (does journald keep a journal? See Storage= in journald.conf)"
  [ "$(cn_unit_run)" = "$cn_run" ] || cn_unsure "is not of one start (CloudNet was started again meanwhile)"
  rm -f "$CN_TMP/journal"
}

# Types the line $1 into CloudNet's console until the check $2 holds: a
# round of 10 s for each, three rounds at most, since CloudNet may drop a
# line (S3; the first line once came before its rest command, 9 installs of
# 10, until the install waited for its start to be done). After a round
# that failed, CloudNet's journal is shown, any password in it hidden, and
# a retype is said.
cn_type_until() {
  cn_round=1
  while :; do
    cn_type "$1" || fail "Could not write to CloudNet's console. $CN_FAILED"
    if cn_wait 10 "$2"; then return 0; fi
    journalctl -a -u cloudnet -n 30 --no-pager | sed "s/user create $CN_REST_USER [0-9a-f]*/user create $CN_REST_USER (password hidden)/g" >&2 || true
    [ "$cn_round" -lt 3 ] || return 1
    cn_round=$((cn_round + 1))
    say "CloudNet did not take the line; typing it again (round $cn_round)"
  done
}

# CloudNet's REST user, typed into its console (it keeps users in its own
# database): created, then given its scope, each its own command, since a
# second command typed at once runs before the first has finished. Each
# typed again is harmless, as a real CloudNet 4.0.0-RC17 showed: a create
# for a user that is there changes nothing ("already exists"), a scope added
# twice is added again, and the user's auth and read go on. The space before
# the create keeps that line, and the password in it, out of the history
# CloudNet's console writes to its folder (JLine's HISTORY_IGNORE_SPACE);
# CloudNet trims a line.
cn_rest_user() {
  cn_password=$(openssl rand -hex 24) || fail "$CN_FAILED"
  case "$cn_password" in
    "" | *[!0-9a-f]*) fail "openssl gave no password: $CN_FAILED" ;;
  esac
  cn_type_until " rest user create $CN_REST_USER $cn_password" cn_auth ||
    fail "CloudNet's REST API does not take the user the install created (the auth answered \${cn_code:-nothing}; see above). $CN_FAILED"
  cn_type_until "rest user $CN_REST_USER add scope global:admin" cn_rest_ok ||
    fail "CloudNet's REST API does not let the install's user read the node ($cn_seen; see above). $CN_FAILED"
  cn_no_echo
  (umask 077 && printf '{"user":"%s","password":"%s"}\\n' "$CN_REST_USER" "$cn_password" > "$CN_TMP/cloudnet-rest.json") || fail "$CN_FAILED"
  install -m 0600 -o aethera-runner -g aethera-runner "$CN_TMP/cloudnet-rest.json" "$CN_STATE/cloudnet-rest.json" || fail "$CN_FAILED"
  rm -f "$CN_TMP/cloudnet-rest.json" "$CN_TMP/auth.json"
}

# Fails when CloudNet's node or REST port listens anywhere but on 127.0.0.1.
cn_loopback_only() {
  cn_wide=$(ss -Hltn 2>/dev/null | awk '{ print $4 }' | grep -E ":($CN_NODE_PORT|$CN_REST_PORT)\\$" |
    grep -Ev '^(127\\.0\\.0\\.1|\\[::ffff:127\\.0\\.0\\.1\\]):' | head -n 1)
  [ -z "$cn_wide" ] || fail "CloudNet listens on $cn_wide, which other machines could reach: the install stops."
}

# Fails unless the rules ufw has live in the chain $2 of $1 (iptables or
# ip6tables) are the install's alone: SSH's ports and the proxy's, tcp.
cn_live_only() {
  cn_live=$("$1" -S "$2" 2>/dev/null) || fail "$1 does not show ufw's live rules ($2). $CN_FAILED"
  cn_want=$(for cn_port in $SSH_PORTS $PROXY_PORT; do printf '%s %s -p tcp -m tcp --dport %s -j ACCEPT\\n' -A "$2" "$cn_port"; done | sort)
  cn_have=$(printf '%s\\n' "$cn_live" | grep '^-A ' | sort)
  if [ "$cn_have" != "$cn_want" ]; then
    printf '%s\\n' "$cn_live" >&2
    fail "ufw's live rules ($1 -S $2) let in more than SSH and the proxy: rules the install did not write, which an earlier ufw left. The install stops. $CN_FAILED"
  fi
}

# The runner, from the release this panel pins, as $CN_TMP/runner: its
# manifest signed with the release key, naming the pinned version and
# SHA-256s, and the file that SHA-256.
cn_fetch_runner() {
  CN_TMP=$(mktemp -d) || fail "$CN_FAILED"
  say "Fetching the CloudNet runner $CN_RUNNER_VERSION ($CN_ARCH)..."
  cn_fetch "$CN_RUNNER_BASE/aethera-runner-cloudnet-linux-$CN_ARCH" "$CN_TMP/runner" 400M
  cn_fetch "$CN_RUNNER_BASE/${MANIFEST_NAME}" "$CN_TMP/manifest" 4K
  cn_fetch "$CN_RUNNER_BASE/${SIGNATURE_NAME}" "$CN_TMP/manifest.sig" 1K
  cat > "$CN_TMP/release.pem" <<'AETHERA_RELEASE_KEY'
__CN_RELEASE_KEY__
AETHERA_RELEASE_KEY
  openssl pkeyutl -verify -pubin -inkey "$CN_TMP/release.pem" -rawin -in "$CN_TMP/manifest" -sigfile "$CN_TMP/manifest.sig" >/dev/null 2>&1 ||
    fail "The runner's manifest is not signed with the release key: nothing of it is installed. $CN_FAILED"
  cn_said=$(sed -n '2s/^version //p' "$CN_TMP/manifest")
  [ "$cn_said" = "$CN_RUNNER_VERSION" ] ||
    fail "The release's manifest names the runner \${cn_said:-of no version}, but this panel installs $CN_RUNNER_VERSION: nothing of it is installed. $CN_FAILED"
  printf 'aethera-runner-cloudnet 1\\nversion %s\\nsha256 amd64 %s\\nsha256 arm64 %s\\n' \\
    "$CN_RUNNER_VERSION" "$CN_RUNNER_SHA256_AMD64" "$CN_RUNNER_SHA256_ARM64" > "$CN_TMP/manifest.pinned"
  cmp -s "$CN_TMP/manifest" "$CN_TMP/manifest.pinned" ||
    fail "The release's manifest does not name the SHA-256s this panel pins: nothing of it is installed. $CN_FAILED"
  cn_sha=$(sha256sum "$CN_TMP/runner" | cut -d' ' -f1)
  [ "$cn_sha" = "$CN_RUNNER_SHA256" ] ||
    fail "The runner downloaded is not the one its manifest names (its SHA-256 is $cn_sha): nothing of it is installed. $CN_FAILED"
}

# A unit file ($1) from stdin, root's, 0644.
cn_unit() {
  cat > "$UNIT_DIR/$1" && chmod 0644 "$UNIT_DIR/$1" || fail "$CN_FAILED"
}

# Whether CloudNet's unit is from before it had Restart=always and OOMPolicy
# (see step 7). What its owner chose instead of them stays as it is.
cn_restart_old() {
  grep -qsx 'Restart=on-failure' "$UNIT_DIR/cloudnet.service"
}
cn_oom_old() {
  [ -f "$UNIT_DIR/cloudnet.service" ] && ! grep -q '^OOMPolicy=' "$UNIT_DIR/cloudnet.service"
}

# Gives it them. systemd reads it with the next daemon-reload, and CloudNet
# keeps running.
cn_cloudnet_renew() {
  cn_again=
  cn_oom=
  if cn_restart_old; then cn_again=1; fi
  if cn_oom_old; then cn_oom=1; fi
  [ -n "$cn_again$cn_oom" ] || return 0
  awk -v again="$cn_again" -v oom="$cn_oom" '
    again && $0 == "Restart=on-failure" { $0 = "Restart=always" }
    { print }
    again && /^Description=/ { print "StartLimitIntervalSec=0" }
    oom && $0 == "[Service]" { print "OOMPolicy=continue" }
  ' "$UNIT_DIR/cloudnet.service" > "$CN_TMP/unit" && cn_unit cloudnet.service < "$CN_TMP/unit" || fail "$CN_FAILED"
}

${CLOUDNET_FILES_FUNCTIONS}
cn_install() {
  umask 022

  # 1: the machine is marked as a CloudNet node. Its folder, made first, is
  # the lock: a second install that passed the checks beside this one stops
  # here, with nothing to undo. From here on, a failure undoes.
  mkdir -m 0755 "$CN_ETC" 2>/dev/null ||
    fail "Another CloudNet install runs here, or one was cut short: $CN_ETC is there. Nothing was changed."
  cn_step=1
  trap 'cn_undo' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  trap 'exit 141' PIPE
  chown root:root "$CN_ETC" || fail "$CN_FAILED"
  { printf 'cloudnet\\n' && [ -z "$CL_HERE" ] || printf 'local\\n'; } > "$CN_ETC/role" && chmod 0644 "$CN_ETC/role" || fail "$CN_FAILED"
  cn_packages='${BASE_PACKAGES.join(" ")}'
  if [ -n "$CL_HERE" ]; then
    cn_packages='${LOCAL_PACKAGES.join(" ")}'
    # needrestart restarts none of the owner's services for a package of ours.
    NEEDRESTART_SUSPEND=1
    export NEEDRESTART_SUSPEND
  fi
  say "Installing $(printf '%s' "$cn_packages" | sed 's| |, |g')..."
  DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null || fail "apt-get update failed (see above). $CN_FAILED"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $cn_packages >/dev/null ||
    fail "The system's packages could not be installed (see above). $CN_FAILED"
  # ufw as its package installed it: no rule, and its files the package's
  # (a removed ufw's stay, and its package takes them again).
  if [ -n "$CL_HERE" ]; then cl_nftables_off; else cn_ufw_none; fi

  # 2: the runner, checked.
  cn_step=2
  cn_fetch_runner
  install -m 0755 -o root -g root "$CN_TMP/runner" "$CN_BIN/aethera-runner" || fail "$CN_FAILED"
  rm -f "$CN_TMP/runner"

  # 3: the two users, each in no group but its own, and their folders. Each
  # is noted for the undo before it is made: a signal may come right after.
  cn_step=3
  cl_uid=
  CN_USERS=aethera-runner
  [ -z "$CL_HERE" ] || cl_uid=$(cl_free_uid) || exit 1
  useradd --system --user-group \${cl_uid:+--uid "$cl_uid"} --shell /usr/sbin/nologin --home-dir "$CN_STATE" --no-create-home aethera-runner || fail "$CN_FAILED"
  CN_USERS="$CN_USERS cloudnet"
  [ -z "$CL_HERE" ] || cl_uid=$(cl_free_uid) || exit 1
  useradd --system --user-group \${cl_uid:+--uid "$cl_uid"} --shell /usr/sbin/nologin --home-dir "$CN_DIR" --no-create-home cloudnet || fail "$CN_FAILED"
  install -d -m 0700 -o aethera-runner -g aethera-runner "$CN_STATE" || fail "$CN_FAILED"
  mkdir -p "\${CN_HELPER_STATE%/*}" && install -d -m 0755 -o root -g root "$CN_HELPER_STATE" || fail "$CN_FAILED"
  install -d -m 0750 -o cloudnet -g cloudnet "$CN_DIR" || fail "$CN_FAILED"
  # What the helper tells CloudNet of its cluster: root writes it, and
  # CloudNet's user may read it (its group, by the folder's set-group bit).
  install -d -m 2750 -o root -g cloudnet "$CN_HELPER_STATE/cluster" || fail "$CN_FAILED"
  [ -z "$CL_HERE" ] || cl_users
  # The panel's CA: its certificates alone, which openssl reads. A CA is
  # public: root's, readable by all.
  if [ -n "$CA_CERT" ]; then
    awk '/^-----BEGIN CERTIFICATE-----/ { keep = 1 } keep { print } /^-----END CERTIFICATE-----/ { keep = 0 }' "$CA_CERT" > "$CN_TMP/panel-ca.pem" &&
      openssl x509 -noout -in "$CN_TMP/panel-ca.pem" >/dev/null 2>&1 ||
      fail "The CA certificate $CA_CERT is not one openssl can read. $CN_FAILED"
    install -m 0644 -o root -g root "$CN_TMP/panel-ca.pem" "$CN_ETC/panel-ca.pem" || fail "$CN_FAILED"
  fi

  # 4: enrolled as the runner's user, the token in its environment only.
  cn_step=4
  say "Enrolling with the panel at $PANEL_URL..."
  AETHERA_INSTALL_TOKEN=$TOKEN
  AETHERA_RUNNER_STATE=$CN_STATE
  export AETHERA_INSTALL_TOKEN AETHERA_RUNNER_STATE
  if [ -n "$CA_CERT" ]; then
    NODE_EXTRA_CA_CERTS=$CN_ETC/panel-ca.pem
    export NODE_EXTRA_CA_CERTS
  fi
  [ -z "$CL_HERE" ] || cl_proof
  if ! cn_enrolled=$(runuser -u aethera-runner -w AETHERA_INSTALL_TOKEN,AETHERA_RUNNER_STATE,NODE_EXTRA_CA_CERTS\${CL_HERE:+,AETHERA_LOCAL_NODE} -- \\
    "$CN_BIN/aethera-runner" enroll --panel "$PANEL_URL" 2>&1); then
    unset AETHERA_INSTALL_TOKEN
    [ -z "$cn_enrolled" ] || printf '%s\\n' "$cn_enrolled" >&2
    fail "The node could not enroll (see above). Make a new command in the panel and run it again."
  fi
  unset AETHERA_INSTALL_TOKEN
  [ -z "$CL_HERE" ] || cl_proof_gone
  CN_ENROLLED=1
  printf '%s\\n' "$cn_enrolled"

  # 5: Java from Adoptium's repository, its key embedded.
  cn_step=5
  say "Installing Java (${JAVA_PACKAGES.join(", ")}), a few minutes..."
  mkdir -p "$APT_KEYRINGS" "$APT_SOURCES" || fail "$CN_FAILED"
  cat > "$APT_KEYRINGS/adoptium.asc" <<'AETHERA_ADOPTIUM_KEY' && chmod 0644 "$APT_KEYRINGS/adoptium.asc" || fail "$CN_FAILED"
${ADOPTIUM_KEY}
AETHERA_ADOPTIUM_KEY
  cn_adoptium_line > "$APT_SOURCES/adoptium.list" && printf '\\n' >> "$APT_SOURCES/adoptium.list" &&
    chmod 0644 "$APT_SOURCES/adoptium.list" || fail "$CN_FAILED"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null || fail "apt-get update failed with Adoptium's repository (see above). $CN_FAILED"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ${JAVA_PACKAGES.join(" ")} >/dev/null ||
    fail "Java could not be installed (see above). $CN_FAILED"
  JAVA25=$(dpkg -L ${NODE_JAVA_PACKAGE} 2>/dev/null | grep '/bin/java$' | head -n 1)
  printf '%s' "$JAVA25" | grep -Eq '^/[A-Za-z0-9._/-]+$' && [ -x "$JAVA25" ] ||
    fail "${NODE_JAVA_PACKAGE} is installed, but dpkg names no java of it. $CN_FAILED"

  # 6: CloudNet's files, each the one its SHA-256 pins.
  cn_step=6
  say "Fetching CloudNet $CLOUDNET_VERSION..."
${FETCH_FILES}
  cat > "$CN_TMP/SHA256SUMS" <<'AETHERA_SHA256SUMS'
${SUMS}
AETHERA_SHA256SUMS
  (cd "$CN_TMP" && sha256sum --quiet --strict -c SHA256SUMS) ||
    fail "A CloudNet file is not the one this panel pins (see above): CloudNet is not installed. $CN_FAILED"
  mkdir -p "$CN_DIR/modules" || fail "$CN_FAILED"
${PLACE_FILES}
  cat > "$CN_DIR/launcher.cnl" <<'AETHERA_LAUNCHER_CNL' || fail "$CN_FAILED"
${LAUNCHER_CNL.replace(/\n$/, "")}
AETHERA_LAUNCHER_CNL
  chown -R cloudnet:cloudnet "$CN_DIR" || fail "$CN_FAILED"

  # 7: the units. CloudNet first, until its REST API answers on 127.0.0.1;
  # then its REST user, for the runner alone. CloudNet writes the settings
  # of its unit's environment into its config.json at its first start; from
  # then on it reads one of them only if the file does not have it any more,
  # so what the owner changes there stays.
  # The unit for WireGuard does nothing on a node that is alone in its
  # network: the helper's state, its condition, is there from the second node
  # on. Then it sets the interface up before CloudNet starts, which listens
  # at its address, and CloudNet's config takes its cluster at each start
  # (aethera-runner cloudnet-config).
  # Restart=always: when the kernel ends CloudNet's own process, its launcher
  # says all went well. Whoever means to stop CloudNet stops the unit. It is
  # started again without a limit: past one, systemd refuses every start, the
  # panel's, and the one that puts the CloudNet before an update back, too.
  # OOMPolicy=continue: a service of CloudNet's the kernel ends as memory ran
  # out is one service less, which CloudNet sees; systemd's own choice would
  # be to stop all of them.
  # temp/services: the folders of services that are not static. CloudNet takes
  # them away when it stops, but not when its launcher ends it after 30 s, and
  # looks at none of them again: hundreds of MB of each server, every time.
  cn_step=7
  cn_unit cloudnet.service <<AETHERA_UNIT
[Unit]
Description=CloudNet node (Aethera)
StartLimitIntervalSec=0
After=network-online.target aethera-wireguard.service
Wants=network-online.target aethera-wireguard.service

[Service]
OOMPolicy=continue
Type=simple
User=cloudnet
Group=cloudnet
WorkingDirectory=$CN_DIR
RuntimeDirectory=cloudnet
RuntimeDirectoryMode=0700
Environment=CLOUDNET_CONFIG_LISTENERS=127.0.0.1%%$CN_NODE_PORT CLOUDNET_CONFIG_HOSTADDRESS=127.0.0.1 CLOUDNET_CONFIG_IPWHITELIST=127.0.0.1 CLOUDNET_CONFIG_JVMCOMMAND=$JAVA25
Environment=CLOUDNET_CONFIG_IPALIASES=${PUBLIC_ADDRESS_NAME};$CN_PUBLIC_ADDRESS CLOUDNET_CONFIG_PROCESSTERMINATIONTIMEOUTSECONDS=${SERVICE_STOP_SECONDS}
Environment=CLOUDNET_CONFIG_MAXSERVICECONSOLELOGCACHESIZE=${SERVICE_LOG_LINES - 1}
ExecStartPre=-/bin/rm -rf $CN_DIR/temp/services
ExecStartPre=/usr/bin/mkfifo -m 0600 $CN_CONSOLE
ExecStartPre=/bin/sh -c '[ ! -e $CN_HELPER_STATE/cluster/cluster.json ] || exec $CN_BIN/aethera-runner cloudnet-config'
ExecStart=/bin/sh -c 'exec 3<>$CN_CONSOLE; exec "\\$0" -Xms128M -Xmx128M -XX:+UseZGC -XX:+PerfDisableSharedMem -XX:+ExitOnOutOfMemoryError -Dcloudnet.max.node.idle.millis=${NODE_SILENT_MS} -jar launcher.jar <&3 3<&-' $JAVA25
Restart=always
RestartSec=10
SuccessExitStatus=143
TimeoutStopSec=${CLOUDNET_STOP_SECONDS}
LimitNOFILE=65535
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$CN_DIR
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
InaccessiblePaths=-/var/run/docker.sock -$DOCKER_SOCKET -$CN_STATE -$CN_BACKUPS

[Install]
WantedBy=multi-user.target
AETHERA_UNIT
  cn_ca_line=
  [ -z "$CA_CERT" ] || cn_ca_line="
Environment=NODE_EXTRA_CA_CERTS=$CN_ETC/panel-ca.pem"
  cn_unit aethera-runner.service <<AETHERA_UNIT
[Unit]
Description=Aethera runner (CloudNet node)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=aethera-runner
Group=aethera-runner
Environment=AETHERA_RUNNER_STATE=$CN_STATE$cn_ca_line
ExecStart=$CN_BIN/aethera-runner run
Restart=always
RestartSec=5
UMask=0077
MemoryMax=256M
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$CN_STATE -$CN_BACKUPS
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
InaccessiblePaths=-/var/run/docker.sock -$DOCKER_SOCKET -/run/containerd

[Install]
WantedBy=multi-user.target
AETHERA_UNIT
  cn_unit aethera-cloudnet-helper.socket <<AETHERA_UNIT
[Unit]
Description=Aethera CloudNet helper socket

[Socket]
ListenStream=$CN_HELPER_SOCKET
SocketUser=root
SocketGroup=aethera-runner
SocketMode=0660
Accept=yes
MaxConnections=2

[Install]
WantedBy=sockets.target
AETHERA_UNIT
  cn_unit aethera-cloudnet-helper@.service <<AETHERA_UNIT
[Unit]
Description=Aethera CloudNet helper

[Service]
Type=simple
ExecStart=$CN_BIN/aethera-runner helper %i
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=300
TimeoutStopSec=90
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$CN_HELPER_STATE $UFW_DIR $CN_BIN /run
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
AETHERA_UNIT
  # An update of CloudNet: it runs while its folder is there, at boot too, so
  # one the machine's stop or a lost power cut short is taken back.
  cn_unit aethera-cloudnet-update.service <<AETHERA_UNIT
[Unit]
Description=Aethera update of CloudNet
After=network-online.target cloudnet.service
Wants=network-online.target
ConditionPathExists=$CN_HELPER_STATE/cloudnet-update/work.json

[Service]
Type=exec
ExecStart=$CN_BIN/aethera-runner cloudnet-update
RuntimeMaxSec=5400
TimeoutStopSec=1200
KillMode=mixed
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$CN_HELPER_STATE $CN_ETC $CN_DIR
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
InaccessiblePaths=-/var/run/docker.sock -$DOCKER_SOCKET

[Install]
WantedBy=multi-user.target
AETHERA_UNIT
  cn_unit aethera-wireguard.service <<AETHERA_UNIT
[Unit]
Description=Aethera WireGuard between the nodes of a CloudNet network
After=network-pre.target
Before=cloudnet.service
ConditionPathExists=$CN_HELPER_STATE/wireguard/state.json

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$CN_BIN/aethera-runner wireguard
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$CN_HELPER_STATE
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
AETHERA_UNIT
  cn_files_units
  # Next to the panel: after every unit is there, each gets its walls.
  [ -z "$CL_HERE" ] || cl_units
  systemctl daemon-reload || fail "$CN_FAILED"
  [ -z "$CL_HERE" ] || cl_net_on
  systemctl enable aethera-cloudnet-update.service >/dev/null 2>&1 || fail "$CN_FAILED"
  systemctl enable aethera-wireguard.service >/dev/null 2>&1 || fail "$CN_FAILED"
  systemctl enable --now aethera-cloudnet-files.socket >/dev/null 2>&1 ||
    fail "The files helper's socket did not start (journalctl -u aethera-cloudnet-files.socket). $CN_FAILED"
  systemctl enable --now cloudnet.service aethera-cloudnet-helper.socket >/dev/null 2>&1 ||
    fail "CloudNet did not start (journalctl -a -u cloudnet). $CN_FAILED"
  say "CloudNet starts for the first time and fetches its libraries (up to 5 minutes)..."
  if ! cn_wait 300 cn_listening "$CN_REST_PORT"; then
    journalctl -a -u cloudnet -n 30 --no-pager >&2 || true
    fail "CloudNet's REST API did not come up on 127.0.0.1:$CN_REST_PORT within 5 minutes (see above). $CN_FAILED"
  fi
  cn_run=$(cn_unit_run) || cn_run=
  case "$cn_run" in
    "" | *[!0-9a-f]*) fail "systemd does not name CloudNet's run (InvocationID). $CN_FAILED" ;;
  esac
  cn_wait 60 cn_started || say "CloudNet did not say within a minute that its start is done; the install types its lines now."
  cn_rest_user
  cn_loopback_only
  [ -z "$CL_HERE" ] || cl_confined
  cn_install_firewall
  cn_install_end
}

# 8: the firewall: nothing comes in but SSH and the proxy. First ufw's
# files as they are, kept for the undo and the uninstall to put back;
# last what is live then: the install's rules alone.
cn_install_firewall() {
  cn_step=8
  if [ -n "$CL_HERE" ]; then
    cl_firewall
    return 0
  fi
  cn_saved=$CN_HELPER_STATE/ufw-before
  mkdir -m 0700 "$cn_saved" && cp -p "$UFW_DIR"/*.rules "$cn_saved/" && cp -p "$UFW_DEFAULTS" "$cn_saved/defaults" ||
    fail "ufw's files could not be kept for an undo. $CN_FAILED"
  CN_UFW_SAVED=$cn_saved
  say "Turning the firewall on: only SSH ($SSH_PORTS) and the proxy ($PROXY_PORT/tcp) are open..."
  if fw_ipv6_to_set; then
    fw_put_ipv6 IPV6=yes || fail "$CN_FAILED"
    fw_ipv6_yes || fail "ufw does not read IPV6=yes from $UFW_DEFAULTS, and without it the node would be open over IPv6. $CN_FAILED"
  fi
  ufw default deny incoming >/dev/null || fail "$CN_FAILED"
  ufw default allow outgoing >/dev/null || fail "$CN_FAILED"
  # As the install leaves them: the uninstall puts back only what nobody changed since.
  cp -p "$UFW_DEFAULTS" "$cn_saved/defaults.after" || fail "$CN_FAILED"
  for cn_port in $SSH_PORTS; do
    ufw allow "$cn_port/tcp" comment aethera-ssh >/dev/null || fail "$CN_FAILED"
  done
  ufw allow "$PROXY_PORT/tcp" comment aethera-proxy >/dev/null || fail "$CN_FAILED"
  CN_UFW_ON=yes
  ufw --force enable >/dev/null || fail "$CN_FAILED"
  cn_live_only iptables ufw-user-input
  [ ! -d "$KERNEL_IPV6" ] || cn_live_only ip6tables ufw6-user-input
}

# 9: cloudnet.json, last: the install is complete; then the runner, until
# it has had a session with the panel.
cn_install_end() {
  cn_step=9
  cn_more_json=
  [ -z "$CL_HERE" ] || cn_more_json=$(cl_config)
  cn_ssh_json=$(printf '%s' "$SSH_PORTS" | tr ' ' ',')
  cn_services="${SERVICE_PORTS.join(",")}"
  [ -z "$CL_HERE" ] || cn_services="$CL_FROM,$CL_TO"
  (umask 077 && printf '{"cloudnetDir":"%s","restUrl":"http://127.0.0.1:%s","cloudnetVersion":"%s","proxyPort":%s,"sshPorts":[%s],"nodePort":%s,"restPort":%s,"wireguardPort":%s,"servicePorts":[%s],"eulaAcceptedAt":"%s"%s}\\n' \\
    "$CN_DIR" "$CN_REST_PORT" "$CLOUDNET_VERSION" "$PROXY_PORT" "$cn_ssh_json" "$CN_NODE_PORT" "$CN_REST_PORT" "$CN_WIREGUARD_PORT" "$cn_services" "$CN_EULA_AT" "$cn_more_json" > "$CN_TMP/cloudnet.json") ||
    fail "$CN_FAILED"
  install -m 0644 -o root -g root "$CN_TMP/cloudnet.json" "$CN_ETC/cloudnet.json" || fail "$CN_FAILED"
  systemctl enable --now aethera-runner.service >/dev/null 2>&1 || fail "The runner did not start (journalctl -u aethera-runner). $CN_FAILED"
  if ! cn_wait 60 cn_session_ok; then
    journalctl -u aethera-runner -n 20 --no-pager >&2 || true
    fail "The runner did not reach the panel within a minute (see above). $CN_FAILED"
  fi
  [ -z "$CL_HERE" ] || cl_isolated_unit aethera-runner.service
  trap - EXIT INT TERM HUP PIPE
  rm -rf "$CN_TMP"
  cn_keep_script
  [ -z "$CL_HERE" ] || cl_done
  say "Done: this node shows as online in the panel."
}

# Whether ufw is off, now and at the next boot, as it says itself.
cn_ufw_off() {
  LC_ALL=C LANGUAGE=C ufw status 2>/dev/null | grep -qx 'Status: inactive' || return 1
  ! grep -Eqis '^ENABLED="?yes' "$UFW_DIR/ufw.conf"
}

# What a failed install made, taken away again: the units, the runner, its
# and CloudNet's folders and users, and from step 8 on the firewall: off,
# and only then ufw's files as they were. Those have no rule for SSH: under
# a ufw that stays on they would lock the owner out, so then the install's
# rules stay. What apt installed stays, and Adoptium's source. Then the same
# list cn_check asks: what is still there is said, and what ufw is.
cn_undo() {
  set +e
  # A dropped SSH session must not cut the undo short: no hangup, and no
  # broken pipe when it says something then.
  trap '' HUP PIPE
  trap - EXIT INT TERM
  [ -n "$cn_step" ] || return 0
  say "The install stopped at step $cn_step of 9. Undoing what it did..."
  for cn_unit_name in aethera-runner.service aethera-cloudnet-update.service cloudnet.service aethera-cloudnet-helper.socket aethera-wireguard.service; do
    systemctl disable --now "$cn_unit_name" >/dev/null 2>&1
  done
  systemctl disable --now aethera-cloudnet-files.socket >/dev/null 2>&1
  systemctl stop 'aethera-cloudnet-helper@*.service' 'aethera-cloudnet-files@*.service' >/dev/null 2>&1
  rm -f "$UNIT_DIR/aethera-cloudnet-files.socket" "$UNIT_DIR/aethera-cloudnet-files@.service"
  rm -f "$CN_HELPER_SOCKET" "$CN_FILES_SOCKET"
  # Nothing is in it: the install found no such folder (cn_check), and this node took no order yet.
  rm -rf "$CN_BACKUPS"
  rm -f "$UNIT_DIR/aethera-runner.service" "$UNIT_DIR/cloudnet.service" \\
    "$UNIT_DIR/aethera-cloudnet-helper.socket" "$UNIT_DIR/aethera-cloudnet-helper@.service" \\
    "$UNIT_DIR/aethera-cloudnet-update.service" "$UNIT_DIR/aethera-wireguard.service"
  systemctl daemon-reload >/dev/null 2>&1
  cn_ufw_undone=
  cn_ufw_left=
  if [ -n "$CL_HERE" ]; then
    cn_is_local=1
    cn_ufw_back
    cl_undo
  elif [ "$cn_step" -ge 8 ]; then
    # ufw had no rule and was off before (cn_check), and is until the
    # install turns it on: off again, and its files (the rules, the
    # defaults) as they were.
    ufw --force disable >/dev/null 2>&1
    if [ -n "$CN_UFW_ON" ] && ! cn_ufw_off; then
      cn_ufw_left="ufw is still on, or does not say that it is off: its rules stay as the install wrote them, SSH ($SSH_PORTS) and the proxy's port ($PROXY_PORT/tcp) open, the rest closed. Turn it off and take them away (ufw reset) before you install again."
    elif [ -z "$CN_UFW_SAVED" ] || { cp -p "$CN_UFW_SAVED"/*.rules "$UFW_DIR/" && cp -p "$CN_UFW_SAVED/defaults" "$UFW_DEFAULTS"; }; then
      cn_ufw_undone=" ufw is off again, with its files as they were."
    else
      cn_ufw_left="ufw is off, but its files ($UFW_DIR, $UFW_DEFAULTS) could not all be put back as they were. Put its package's there (ufw reset) before you install again."
    fi
  fi
  rm -f "$CN_BIN/aethera-runner"
  rm -rf "$CN_STATE" "$CN_HELPER_STATE" "$CN_DIR" "$CN_ETC/cloudnet.json" "$CN_ETC/panel-ca.pem"
  rmdir "\${CN_HELPER_STATE%/*}" 2>/dev/null
  for cn_user in $CN_USERS; do
    userdel "$cn_user" >/dev/null 2>&1
  done
  [ -z "$CN_TMP" ] || rm -rf "$CN_TMP"
  # The mark goes last, and only with nothing else left: the uninstall goes by it.
  cn_leftovers "$CN_ETC"
  [ -n "$cn_left" ] || rm -rf "$CN_ETC"
  cn_stays="What apt installed stays (Java, ufw and the rest), and Adoptium's apt source."
  [ -z "$CL_HERE" ] || cn_stays="What apt installed stays (Java and the rest), and Adoptium's apt source. The panel, its containers and your firewall are as they were."
  if [ -n "$cn_left" ]; then
    say "Not everything could be removed: $cn_left. Remove it with --role cloudnet --uninstall, then run this again. $cn_stays"
  elif [ -n "$cn_ufw_left" ]; then
    say "The rest is undone. $cn_stays"
  else
    say "Undone.$cn_ufw_undone $cn_stays"
  fi
  [ -z "$cn_ufw_left" ] || say "$cn_ufw_left"
  [ -z "$CN_ENROLLED" ] || say "The node was enrolled. Remove it in the panel, add it again, and run the new command."
}

# One update of the runner at a time: a file holding this shell's pid, made
# only where there is none, the same the root helper takes for an update the
# panel ordered. One whose process is gone was left behind, and so was one
# older than any update runs (7 minutes; the helper has 6.5): its number may
# be another process's by now.
cn_update_lock() {
  cn_stale=
  cn_pid=$(head -c 20 "$CN_HELPER_STATE/update.lock" 2>/dev/null) || cn_pid=
  case "$cn_pid" in
    "" | *[!0-9]*) ;;
    *) kill -0 "$cn_pid" 2>/dev/null || cn_stale=1 ;;
  esac
  [ -z "$(find "$CN_HELPER_STATE/update.lock" -prune -type f -mmin +7 2>/dev/null)" ] || cn_stale=1
  if [ -n "$cn_stale" ]; then
    rm -f "$CN_HELPER_STATE/update.lock"
    # Killed after it replaced the runner and before it wrote how that ended.
    if [ -f "$CN_BIN/aethera-runner.old" ] && [ ! -e "$CN_HELPER_STATE/last-update.json" ]; then
      say "An update before this one was cut short (as by a power cut): nobody saw whether the runner it put in place works. The one before that is $CN_BIN/aethera-runner.old, until this update replaces it."
    fi
  fi
  (umask 077 && set -C && printf '%s\\n' "$$" > "$CN_HELPER_STATE/update.lock") 2>/dev/null ||
    fail "An update of this runner is under way ($CN_HELPER_STATE/update.lock): try again in a few minutes. If it stays so, stop the runner (systemctl stop aethera-runner) and run this command again. $CN_FAILED"
  cn_locked=1
}

# --role cloudnet --update: this panel's runner in place of the node's, by
# hand. Nothing else of the node changes, and CloudNet keeps running. Unlike
# the update the panel orders, it takes an older version too: root decides.
cn_update() {
  CN_FAILED="The runner was not updated."
  cn_machine
  [ -f "$CN_ETC/cloudnet.json" ] ||
    fail "This machine is not a CloudNet node: $CN_ETC/cloudnet.json is not there. To make it one, run the command the panel shows when you add a node."
  [ -f "$CN_BIN/aethera-runner" ] && [ ! -L "$CN_BIN/aethera-runner" ] && [ -d "$CN_HELPER_STATE" ] ||
    fail "The runner of this CloudNet node is not as the install left it ($CN_BIN/aethera-runner, $CN_HELPER_STATE). $CN_FAILED"
  # The walls first: the runner that comes may need them as this panel has them.
  if cn_marked_local; then
    cl_update_check
    cl_refresh
  fi
  if [ "$(sha256sum "$CN_BIN/aethera-runner" | cut -d' ' -f1)" = "$CN_RUNNER_SHA256" ]; then
    if cn_files_missing || cn_restart_old || cn_oom_old; then
      cn_units_update
      return 0
    fi
    say "The runner is this panel's already ($CN_RUNNER_VERSION): nothing to update."
    return 0
  fi
  umask 022
  trap 'cn_update_undo' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  cn_fetch_runner
  cn_update_lock
  install -m 0755 -o root -g root "$CN_TMP/runner" "$CN_BIN/aethera-runner.new" || fail "$CN_FAILED"
  say "Replacing the runner. CloudNet and its services keep running..."
  cn_stopped=1
  systemctl stop aethera-runner.service || fail "The runner did not stop. $CN_FAILED"
  # What the new runner needs of the machine, where the node is from before
  # it. The runner before runs with it too, should it come back.
  cn_cloudnet_renew
  cn_files_add
  # The runner before gets its second name first; the new one then takes the
  # first in one step.
  rm -f "$CN_BIN/aethera-runner.old" && ln "$CN_BIN/aethera-runner" "$CN_BIN/aethera-runner.old" || fail "$CN_FAILED"
  cn_replaced=1
  mv -f "$CN_BIN/aethera-runner.new" "$CN_BIN/aethera-runner" || fail "$CN_FAILED"
  # How an update before this one ended says nothing of this runner. There is
  # none now until this one has ended (cn_update_lock tells by it).
  rm -f "$CN_HELPER_STATE/last-update.json" || fail "$CN_FAILED"
  # A session the new runner had before, if it ran here once, is none of now.
  # The folder is the runner's own: whatever it put there goes, a folder too
  # (a link alone, never what it leads to).
  rm -rf "$CN_STATE/session-ok" || fail "$CN_FAILED"
  systemctl start aethera-runner.service || fail "The new runner did not start (journalctl -u aethera-runner). $CN_FAILED"
  if ! cn_wait 60 cn_session_ok; then
    journalctl -u aethera-runner -n 20 --no-pager >&2 || true
    fail "The new runner did not reach the panel within a minute (see above). $CN_FAILED"
  fi
  trap - EXIT INT TERM HUP
  # As the helper writes it (helper/update.ts, LastUpdate).
  printf '{"version":"%s","ok":true,"at":"%s"}\\n' "$CN_RUNNER_VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$CN_HELPER_STATE/last-update.json" || :
  rm -f "$CN_HELPER_STATE/update.lock"
  rm -rf "$CN_TMP"
  say "Done: the runner is $CN_RUNNER_VERSION. The one before is kept as $CN_BIN/aethera-runner.old."
}

# An update by hand that failed: the runner before is back and runs.
cn_update_undo() {
  set +e
  # Nothing cuts it short: no hangup, no broken pipe, no second Ctrl-C.
  trap '' HUP PIPE INT TERM
  trap - EXIT
  rm -f "$CN_BIN/aethera-runner.new"
  if [ -n "$cn_replaced" ] && ! mv -f "$CN_BIN/aethera-runner.old" "$CN_BIN/aethera-runner"; then
    say "The runner before could not be put back. It is $CN_BIN/aethera-runner.old: put it back as $CN_BIN/aethera-runner, then systemctl restart aethera-runner."
  elif [ -n "$cn_stopped" ]; then
    if systemctl restart aethera-runner.service; then
      say "The runner before is back and runs."
    else
      say "The runner before is back, but did not start (journalctl -u aethera-runner)."
    fi
  fi
  [ -z "$cn_locked" ] || rm -f "$CN_HELPER_STATE/update.lock"
  [ -z "$CN_TMP" ] || rm -rf "$CN_TMP"
}

${CLOUDNET_REMOVE_FUNCTIONS}
${LOCAL_NODE_FUNCTIONS}
# --role cloudnet: the options a CloudNet node takes, the checks, the EULA,
# the install; or with --update or --uninstall, that alone.
cn_main() {
  cl_docker_here
  # Before the build's runner is asked for: a build without one removes a node too.
  if [ "$MODE" = uninstall ]; then
    for cn_option in $OPTIONS; do
      case "$cn_option" in
        --role | --uninstall | --purge | --yes | -y) ;;
        *) fail "$cn_option does not go with --role cloudnet --uninstall, which takes only --purge and --yes." ;;
      esac
    done
    cn_uninstall
    return 0
  fi
  [ -n "$CN_RUNNER_VERSION" ] || fail "This panel build cannot install CloudNet nodes."
  # The longest waits, cut by this much: only the tests set it.
  CN_WAIT_SCALE=\${CN_WAIT_SCALE:-1}
  case "$CN_WAIT_SCALE" in
    [1-9] | [1-9][0-9] | [1-9][0-9][0-9]) ;;
    *) CN_WAIT_SCALE=1 ;;
  esac
  if [ "$MODE" = update ]; then
    for cn_option in $OPTIONS; do
      case "$cn_option" in
        --role | --update) ;;
        *) fail "$cn_option does not go with --role cloudnet --update, which takes no other option." ;;
      esac
    done
    cn_update
    return 0
  fi
  for cn_option in $OPTIONS; do
    case "$cn_option" in
      --role | --token | --accept-eula | --proxy-port | --ca-cert | --force-local | --memory | --service-ports) ;;
      *) fail "$cn_option is not for a CloudNet node." ;;
    esac
  done
  printf '%s' "$TOKEN" | grep -Eq '^[A-Za-z0-9_-]{43}$' ||
    fail "No install token given, or not one the panel makes. Copy the command from the panel again."
  if [ -n "$FORCE_LOCAL" ]; then
    CL_HERE=1
    CN_PROXY_DEFAULT=${LOCAL_PROXY_DEFAULT}
    # Until cl_bridge knows better.
    CN_PUBLIC_ADDRESS=127.0.0.1
    CN_FREE_GIB=$CL_FREE_GIB
  elif [ -n "$MEMORY$SERVICE_PORTS" ]; then
    fail "--memory and --service-ports go with --force-local, on the panel's own machine."
  fi
  [ -n "$PROXY_PORT" ] || PROXY_PORT=$CN_PROXY_DEFAULT
  cn_proxy_port_ok "$PROXY_PORT" || fail "The proxy port must be from ${PORT_MIN} to 65535 and not $CN_NODE_PORT, $CN_REST_PORT or $CN_WIREGUARD_PORT."
  [ -z "$CL_HERE" ] || cl_service_ports
  # The panel's CA: the file itself, at the path its folder really has, and
  # certificates alone; it is copied readable by all.
  if [ -n "$CA_CERT" ]; then
    [ ! -L "$CA_CERT" ] || fail "The CA certificate $CA_CERT is a symlink: give the file itself."
    [ -f "$CA_CERT" ] && [ -r "$CA_CERT" ] || fail "Cannot read the CA certificate $CA_CERT"
    cn_ca_dir=$(cd "$(dirname "$CA_CERT")" && pwd -P) || fail "Cannot read the CA certificate $CA_CERT"
    CA_CERT=$cn_ca_dir/$(basename "$CA_CERT")
    check_path "The CA certificate" "$CA_CERT"
    if grep '^-----BEGIN ' "$CA_CERT" | grep -qv '^-----BEGIN CERTIFICATE-----'; then
      fail "The CA certificate $CA_CERT holds more than certificates: give the panel's CA certificate alone."
    fi
    grep -q '^-----BEGIN CERTIFICATE-----' "$CA_CERT" || fail "The CA certificate $CA_CERT holds no certificate (PEM)."
  fi
  cn_check
  cn_eula
  cn_install
}`;
