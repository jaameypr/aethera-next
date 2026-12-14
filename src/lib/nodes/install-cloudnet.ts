import { CLOUDNET_NODE_PORT, CLOUDNET_REST_PORT, PORT_MIN, PROXY_PORT_DEFAULT, WIREGUARD_PORT } from "@/host/protocol/cloudnet";
import { isVersion } from "@/host/protocol/messages";
import { ADOPTIUM_REPOSITORY, CLOUDNET_FILES, CLOUDNET_FREE_GIB, CLOUDNET_VERSION } from "./cloudnet-pins";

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
 *   ufw), CloudNet or a part of it there already, another firewall, ufw
 *   with rules, too little room, SSH it cannot keep open.
 * - cn_eula asks the only question: the Minecraft EULA.
 * - cn_install installs in nine steps; each notes its number (cn_step)
 *   first, and a failure after the first runs cn_undo, which takes away
 *   what the steps made.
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

export const CLOUDNET_FUNCTIONS = `# ── A CloudNet node (--role cloudnet) ───────────────────────────────────────

# Every path of the system the CloudNet install touches is in one of these,
# besides the firewall's (UNIT_DIR, UFW_DIR, UFW_DEFAULTS, KERNEL_IPV6).
CN_ETC=/etc/aethera-runner
CN_BIN=/usr/local/bin
CN_STATE=/var/lib/aethera-runner
CN_HELPER_STATE=/var/lib/aethera/cloudnet-helper
CN_DIR=/opt/cloudnet
CN_CONSOLE=/run/cloudnet/console
APT_KEYRINGS=/etc/apt/keyrings
APT_SOURCES=/etc/apt/sources.list.d
OS_RELEASE=/etc/os-release
SYSTEMD_RUN=/run/systemd/system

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

# The servers install refuses a CloudNet node: its runner is a service of
# the machine's, not a container.
cn_refuse_servers() {
  if grep -qsx cloudnet "$CN_ETC/role" || [ -f "$UNIT_DIR/aethera-runner.service" ]; then
    fail "This machine is a CloudNet node. A servers node needs a machine of its own."
  fi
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

# What a CloudNet node needs of the machine, asked before anything changes.
cn_check() {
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

  # Docker's own machines first, with their own words: the panel's, and a
  # servers node's.
  if command -v docker >/dev/null 2>&1; then
    if panel_machine; then
      fail "This is the panel's machine. A CloudNet node needs a machine of its own."
    fi
    if docker ps -a --format '{{.Names}} {{.Image}}' 2>/dev/null | grep -Eq '^aethera-runner( |$)'; then
      fail "This machine runs a servers node's runner. A CloudNet node needs a machine of its own."
    fi
  fi
  if command -v docker >/dev/null 2>&1 || systemctl cat docker.service >/dev/null 2>&1; then
    fail "Docker is installed: its published ports bypass the firewall. A CloudNet node runs on a machine without Docker."
  fi

  [ ! -e "$CN_ETC/cloudnet.json" ] || fail "CloudNet is installed here already."
  # What the install makes, and its undo takes away again: none of it may
  # be there before, or the undo would take what is not its own.
  for cn_path in "$CN_ETC" "$CN_STATE" "$CN_HELPER_STATE" "$CN_DIR" "$CN_BIN/aethera-runner" \\
    "$UNIT_DIR/cloudnet.service" "$UNIT_DIR/aethera-runner.service" \\
    "$UNIT_DIR/aethera-cloudnet-helper.socket" "$UNIT_DIR/aethera-cloudnet-helper@.service"; do
    if [ -e "$cn_path" ] || [ -L "$cn_path" ]; then
      fail "$cn_path is there already: an install of CloudNet that was cut short left it, or something else uses it. Nothing was changed: remove it, then run this again."
    fi
  done
  for cn_user in aethera-runner cloudnet; do
    if getent passwd "$cn_user" >/dev/null 2>&1 || getent group "$cn_user" >/dev/null 2>&1; then
      fail "The user or group $cn_user is there already. The CloudNet install makes it, and its undo would remove it: nothing was changed."
    fi
  done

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
  if command -v ufw >/dev/null 2>&1; then
    if fw_ufw_active || LC_ALL=C LANGUAGE=C ufw show added 2>/dev/null | grep -q '^ufw '; then
      fail "ufw has rules already. The CloudNet install sets the firewall up on a fresh machine."
    fi
  fi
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

# --role cloudnet: the options a CloudNet node takes, the checks, the EULA,
# the install.
cn_main() {
  [ -n "$CN_RUNNER_VERSION" ] || fail "This panel build cannot install CloudNet nodes."
  # The longest waits, cut by this much: only the tests set it.
  CN_WAIT_SCALE=\${CN_WAIT_SCALE:-1}
  case "$CN_WAIT_SCALE" in
    [1-9] | [1-9][0-9] | [1-9][0-9][0-9]) ;;
    *) CN_WAIT_SCALE=1 ;;
  esac
  for cn_option in $OPTIONS; do
    case "$cn_option" in
      --role | --token | --accept-eula | --proxy-port | --ca-cert) ;;
      *) fail "$cn_option is not for a CloudNet node." ;;
    esac
  done
  printf '%s' "$TOKEN" | grep -Eq '^[A-Za-z0-9_-]{43}$' ||
    fail "No install token given, or not one the panel makes. Copy the command from the panel again."
  [ -n "$PROXY_PORT" ] || PROXY_PORT=$CN_PROXY_DEFAULT
  cn_proxy_port_ok "$PROXY_PORT" || fail "The proxy port must be from ${PORT_MIN} to 65535 and not $CN_NODE_PORT, $CN_REST_PORT or $CN_WIREGUARD_PORT."
  if [ -n "$CA_CERT" ]; then
    [ -f "$CA_CERT" ] && [ -r "$CA_CERT" ] || fail "Cannot read the CA certificate $CA_CERT"
    CA_CERT=$(cd "$(dirname "$CA_CERT")" && pwd)/$(basename "$CA_CERT")
    check_path "The CA certificate" "$CA_CERT"
  fi
  cn_check
  cn_eula
}`;
