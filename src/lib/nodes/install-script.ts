/**
 * The script that turns a Linux machine into a node, served by the panel at
 * /api/nodes/install.sh. It holds no secret: the install token comes from the
 * command the panel shows once. POSIX sh, since it is piped into `sh`.
 */

import { LOCAL_PROXY_PORT_DEFAULT, LOCAL_SERVICE_PORTS_DEFAULT } from "@/host/rules/local-node";
import { FIREWALL_SYNC } from "./firewall-sync";
import { cloudnetFunctions, type CloudnetInstall } from "./install-cloudnet";
import { FIREWALL_COMMAND } from "./install-firewall-command";
import { FIREWALL_FUNCTIONS } from "./install-firewall-sh";

export type { CloudnetInstall } from "./install-cloudnet";

const SAFE = /^[A-Za-z0-9.:/@_-]+$/;

/** A script as the body of a heredoc: the line that ends the heredoc follows its last line. */
const heredoc = (text: string) => text.replace(/\n$/, "");

/**
 * The script, with the panel's address, the servers runner's image and, when
 * this build pins one, the CloudNet runner a CloudNet node installs
 * (cloudnet; without it, --role cloudnet is refused).
 */
export function installScript({
  panelUrl,
  runnerImage,
  cloudnet = null,
}: {
  panelUrl: string;
  runnerImage: string;
  cloudnet?: CloudnetInstall | null;
}): string {
  // Both stand in single quotes as they are: nothing in them may end the quote.
  if (!SAFE.test(panelUrl) || !SAFE.test(runnerImage)) throw new Error("Not a value for the install script");
  // The firewall's and CloudNet's parts first, so that no value can stand in for their tokens.
  return TEMPLATE.replace("__FIREWALL_FUNCTIONS__", () => FIREWALL_FUNCTIONS)
    .replace("__CLOUDNET_FUNCTIONS__", () => cloudnetFunctions(cloudnet))
    .replace("__FIREWALL_COMMAND__", () => heredoc(FIREWALL_COMMAND))
    .replace("__FIREWALL_SYNC__", () => heredoc(FIREWALL_SYNC))
    .replace("__PANEL_URL__", panelUrl)
    .replace("__RUNNER_IMAGE__", runnerImage);
}

const TEMPLATE = `#!/bin/sh
# Aethera node installer. Served by the panel; it holds no secret: the
# install token comes from the command the panel shows once.
#
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --token <token> [--firewall]
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --update [--server-hardening | --no-server-hardening]
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --uninstall [--purge]
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --firewall
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --firewall-off
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --token <token> --role cloudnet [--accept-eula] [--proxy-port <port>]
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --token <token> --role cloudnet --force-local [--memory <MB>] [--service-ports <from>-<to>]
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --role cloudnet --update
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --role cloudnet --uninstall [--purge] [--yes]
#
# Options:
#   --token <token>     the install token (required)
#   --data-dir <dir>    where servers' files live  (default /home/.aethera/run)
#   --backup-dir <dir>  where backups are kept     (default /home/.aethera/backup)
#   --yes               do not ask: install Docker if it is missing, or uninstall
#   --ca-cert <file>    trust this CA for the panel (a test setup with its own CA)
#   --allowed-images <repositories>
#                       images servers on this node may run besides
#                       itzg/minecraft-server, comma-separated (for example
#                       ghcr.io/me/mc); the runner refuses every other image
#   --no-server-hardening
#                       create the servers' containers as Docker does by
#                       default. Without it they get fewer rights
#                       (no-new-privileges, only the capabilities a Minecraft
#                       server needs; see AETHERA_SERVER_HARDENING), and a
#                       server whose environment turns the image's autopause
#                       on (ENABLE_AUTOPAUSE) is refused: it does not work so
#   --server-hardening  the default; with --update: turn it on for a runner
#                       installed without it (refused while a server's
#                       container has ENABLE_AUTOPAUSE)
#   --pids-limit <n>    how many processes and threads a hardened server's
#                       container may have, 256 to 4194304 (default 4096; see
#                       AETHERA_SERVER_PIDS_LIMIT). A value outside that range
#                       is not used and the default stays, with a warning.
#                       Kept across --update
#   --routing-subnet <range>
#                       the IPv4 range, /16 to /22, that the networks of servers
#                       reached by hostname are cut from (default 10.213.0.0/16);
#                       a LAN that uses 10.213.0.0/16 needs another range here
#   --update            replace the runner with the panel's runner image; it keeps
#                       its key, its settings and its networks, the servers keep
#                       running (the panel does the same from Admin > Nodes).
#                       With --server-hardening or --no-server-hardening it
#                       changes that setting too, on the image it runs already
#   --uninstall         remove the runner, its key, the servers' containers, the
#                       hostname router with its networks, and Aethera's firewall
#                       (after the node was removed in the panel); the servers'
#                       files and the backups stay
#   --purge             with --uninstall: delete the data and the backup
#                       directory too, with every server's files and backup
#   --firewall          turn on Aethera's firewall (ufw; Debian and Ubuntu):
#                       only SSH and the ports of Aethera's servers stay open,
#                       and it follows them as servers come and go. With
#                       --token after the runner is installed; alone on a node
#                       installed before. Confirm it from a new SSH session
#                       within 2 minutes (sudo aethera-firewall confirm), or it
#                       turns itself off again
#   --firewall-off      turn Aethera's firewall off: the machine's firewall is
#                       as it was before --firewall
#   --role cloudnet     make this machine a CloudNet node, not a servers node:
#                       Java, CloudNet and the CloudNet runner as services of
#                       the machine (Debian 12+ or Ubuntu 22.04+, no Docker),
#                       and ufw with only SSH and the proxy's port open. It
#                       takes --token, --accept-eula, --proxy-port and
#                       --ca-cert, and no other option. With --update alone,
#                       on a CloudNet node: replace its runner with this
#                       panel's; the one before comes back when the new one
#                       does not reach the panel within a minute. With
#                       --uninstall: take CloudNet, the runner, their units and
#                       users and the install's firewall rules off the machine
#                       again; CloudNet's data and its backups stay, readable by
#                       root only. --purge deletes those too (type DELETE, or
#                       give --yes)
#   --accept-eula       with --role cloudnet: accept the Minecraft EULA
#                       (https://aka.ms/MinecraftEULA) without being asked
#   --proxy-port <port> with --role cloudnet: the proxy's port, open over tcp
#                       (default 25565)
#   --force-local       with --role cloudnet, on the panel's own machine and no
#                       other: put the CloudNet node next to the panel, kept out
#                       of its folders, its database and Docker, and with a limit
#                       on its memory. One such node at most. The firewall and
#                       Docker stay as they are; the proxy's port is ${LOCAL_PROXY_PORT_DEFAULT} then,
#                       which only the panel's router uses
#   --memory <MB>       with --force-local: the most memory CloudNet may take (by
#                       default what the panel and its servers leave, half of the
#                       machine's at most)
#   --service-ports <from>-<to>  with --force-local: the ports CloudNet's
#                       services get (default ${LOCAL_SERVICE_PORTS_DEFAULT.join("-")})
#
# It checks that this is Linux on amd64 or arm64, run as root, and not the
# panel's own machine; installs Docker if it is missing (after asking);
# creates the two directories; enrolls the runner with the token; and starts
# the runner container: the Docker socket and the two directories mounted at
# the same paths, no published port, restarted unless stopped.
# It changes no firewall rule unless --firewall is given. With it, it first
# checks for systemd and apt, no firewalld, no default route through a Docker
# bridge, an SSH server that names its ports, Docker's firewall on iptables
# and no rule of the owner's in DOCKER-USER, and changes no rule if one fails.
# With --role cloudnet, it checks the machine before it changes anything (a
# fresh Debian or Ubuntu with systemd, no Docker, no other firewall, no ufw
# rule, room on /opt, an SSH server that names its ports), asks only for the
# EULA, and undoes what it did when a step fails. The servers install refuses
# a CloudNet node, and the CloudNet install a servers node.
set -eu

PANEL_URL='__PANEL_URL__'
RUNNER_IMAGE='__RUNNER_IMAGE__'
RUNNER_NAME=aethera-runner
HELPER_NAME=aethera-runner-update
STATE_VOLUME=aethera-runner
ROUTER_NAME=aethera-router

DATA_DIR=/home/.aethera/run
BACKUP_DIR=/home/.aethera/backup
TOKEN=
CA_CERT=
ASSUME_YES=
ALLOWED_IMAGES=
SERVER_HARDENING=
ROUTING_SUBNET=
PIDS_LIMIT=
MODE=install
PURGE=
INSTALL_OPTION=
FIREWALL=
SSH_PORTS=
ROLE=
OPTIONS=
ACCEPT_EULA=
PROXY_PORT=
FORCE_LOCAL=
MEMORY=
SERVICE_PORTS=

warn() { printf '[aethera] %s\\n' "$*" >&2; }
say() { printf '[aethera] %s\\n' "$*"; }
fail() {
  printf '[aethera] %s\\n' "$*" >&2
  exit 1
}

need_value() {
  [ $# -ge 2 ] && [ -n "$2" ] || fail "Option $1 needs a value"
}

check_path() {
  case "$2" in
    /*) ;;
    *) fail "$1 must be an absolute path: $2" ;;
  esac
  printf '%s' "$2" | grep -Eq '^/[A-Za-z0-9._/-]+$' ||
    fail "$1 may hold letters, digits, '.', '_', '-' and '/' only: $2"
  case "$2/" in
    */../* | */./* | //*) fail "$1 is not a plain path: $2" ;;
  esac
  case "$2" in
    / | /proc | /proc/* | /sys | /sys/* | /dev | /dev/* | /etc | /etc/* | /run | /run/* | /var/run | /var/run/* | /boot | /boot/*)
      fail "$1 cannot be $2" ;;
  esac
}

# Folders of the system, of Docker and of the runner itself. A data or backup
# directory is never in one of them, nor one of their parents.
SYSTEM_DIRS="/bin /boot /dev /etc /lib /lib32 /lib64 /libx32 /opt /proc /root /run /sbin /snap /sys /usr /var/lib/aethera-runner /var/lib/containerd /var/lib/docker /var/run"

check_dir() {
  check_path "$1" "$2"
  [ "$2" != /home ] || fail "$1 cannot be /home itself. Choose a folder in it, such as /home/.aethera."
  for system in $SYSTEM_DIRS; do
    case "$2/" in
      "$system"/*) fail "$1 cannot be in $system: $2" ;;
    esac
    case "$system/" in
      "$2"/*) fail "$1 cannot be $2, which holds $system" ;;
    esac
  done
}

# Whether an IPv4 range a.b.c.d/n (digits checked before) is one line, each
# part at most 255, and starts on its boundary, as the runner takes it.
on_boundary() {
  [ "$(printf '%s' "$1" | wc -l | tr -d ' ')" = 0 ] || return 1
  range_addr=\${1%/*}
  range_bits=\${1#*/}
  range_rest=$range_addr
  range_number=0
  for range_i in 1 2 3 4; do
    range_part=\${range_rest%%.*}
    range_rest=\${range_rest#*.}
    [ "$range_part" -le 255 ] || return 1
    range_number=$((range_number * 256 + range_part))
  done
  [ $((range_number % (1 << (32 - range_bits)))) -eq 0 ]
}

# 0: yes; 1: no; 2: nobody to ask.
ask_yes() {
  [ -n "$ASSUME_YES" ] && return 0
  (: </dev/tty) 2>/dev/null || return 2
  printf '%s [y/N] ' "$1" >/dev/tty
  answer=
  read -r answer </dev/tty || answer=
  case "$answer" in
    y | Y | yes | Yes | YES | j | J | ja | Ja) return 0 ;;
    *) return 1 ;;
  esac
}

panel_machine() {
  docker ps -a --format '{{.Names}} {{.Image}}' | grep -Eq '^aethera-app |ghcr\\.io/jaameypr/aethera-next'
}

# ── Updating the runner ─────────────────────────────────────────────────────

# The runner's own helper replaces its container (the same the panel orders):
# the new one gets the old one's mounts, settings and networks, and the old
# one runs again if the new one does not reach the panel.
update_runner() {
  if ! docker inspect "$RUNNER_NAME" >/dev/null 2>&1 && ! docker inspect "$RUNNER_NAME-old" >/dev/null 2>&1; then
    fail "There is no runner on this machine to update. Install it with the command the panel shows."
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$HELPER_NAME" 2>/dev/null || true)" = true ]; then
    fail "An update of the runner is under way. Wait a few minutes, then look again (docker ps)."
  fi
  # On already: nothing to turn on, nothing to check (the panel and the
  # runner refuse autopause at a server's start).
  hardened_already=
  if [ "$SERVER_HARDENING" = on ] && [ "$(runner_hardening)" = on ]; then
    hardened_already=1
  elif [ "$SERVER_HARDENING" = on ]; then
    paused=$(autopause_servers) ||
      fail "The servers' containers could not be read from Docker, so server hardening is not turned on. Nothing was changed."
    if [ -n "$paused" ]; then
      fail "Server hardening is not turned on: the image's autopause (ENABLE_AUTOPAUSE) does not work with it, and these servers' containers turn it on: $paused. Remove ENABLE_AUTOPAUSE from each one's environment variables in the panel and start or restart it once (its container is made anew without it), then run this again."
    fi
  fi
  current=$(docker inspect -f '{{.Config.Image}}' "$RUNNER_NAME" 2>/dev/null || true)
  case "$current" in
    *"@\${RUNNER_IMAGE##*@}")
      if [ -z "$SERVER_HARDENING" ]; then
        say "The runner runs $RUNNER_IMAGE already."
        return 0
      fi
      if [ -n "$hardened_already" ]; then
        say "The runner runs $RUNNER_IMAGE already, with server hardening on."
        return 0
      fi
      ;;
  esac
  docker rm -f "$HELPER_NAME" >/dev/null 2>&1 || true
  say "Fetching the runner ($RUNNER_IMAGE)..."
  docker pull "$RUNNER_IMAGE" >/dev/null || fail "Could not fetch the runner image $RUNNER_IMAGE"
  say "Replacing the runner. The servers keep running."
  docker run --rm --name "$HELPER_NAME" --label aethera.type=runner-update --network none \\
    -v /var/run/docker.sock:/var/run/docker.sock -v "$STATE_VOLUME:/var/lib/aethera-runner" \\
    "$RUNNER_IMAGE" update-helper --container "$RUNNER_NAME" --image "$RUNNER_IMAGE" \
    \${SERVER_HARDENING:+--server-hardening "$SERVER_HARDENING"} ||
    fail "The runner could not be updated (see above). The runner from before runs again."
  say "The runner runs $RUNNER_IMAGE. The panel shows the node's new version within a minute."
  case "$SERVER_HARDENING" in
    on) say "Server hardening is on: servers' containers made from now on have fewer rights. An existing server gets it at its next start or restart from the panel; Docker's own restarts (after a crash or a reboot) keep its old container until then." ;;
    off) say "Server hardening is off: servers' containers made from now on are made as Docker does by default." ;;
  esac
}

# The servers' containers whose env turns the image's autopause on
# (ENABLE_AUTOPAUSE, any value the image takes as true), by name. Fails when
# Docker cannot list or read them: no answer is no "none".
autopause_servers() {
  names=$(docker ps -a --filter label=aethera.type=minecraft --format '{{.Names}}') || return 1
  for name in $names; do
    env_out=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$name") || return 1
    if printf '%s\n' "$env_out" | grep -Eiq '^ENABLE_AUTOPAUSE=[[:space:]]*(true|yes|on|1)[[:space:]]*$'; then
      printf '%s ' "$name"
    fi
  done
}

# Whether the runner hardens its servers' containers now, as it reads its
# AETHERA_SERVER_HARDENING: unset is off, a word it does not know is on.
runner_hardening() {
  case "$(runner_env AETHERA_SERVER_HARDENING | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" in
    ''|false|0|off|no|disabled|disable) echo off ;;
    *) echo on ;;
  esac
}

# ── Removing the runner ─────────────────────────────────────────────────────

# A setting the runner's container was started with.
runner_env() {
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$RUNNER_NAME" 2>/dev/null | sed -n "s/^$1=//p" | head -n 1
}

uninstall_runner() {
  if panel_machine; then
    fail "This machine runs the Aethera panel; its servers' containers are the panel's. Remove only the runner: docker rm -f $RUNNER_NAME; docker volume rm $STATE_VOLUME"
  fi
  has_runner=
  docker inspect "$RUNNER_NAME" >/dev/null 2>&1 && has_runner=1
  DATA=
  BACKUP=
  if [ -n "$has_runner" ]; then
    DATA=$(runner_env AETHERA_DATA_DIR)
    BACKUP=$(runner_env AETHERA_BACKUP_DIR)
  fi
  SERVERS=$(docker ps -aq --filter label=aethera.type=minecraft | tr '\\n' ' ')
  if [ -z "$has_runner" ] && [ -z "$SERVERS" ] && ! docker volume inspect "$STATE_VOLUME" >/dev/null 2>&1; then
    [ -z "$PURGE" ] || fail "There is no runner on this machine to say which folders are its own: nothing is deleted."
    say "There is no runner on this machine."
    firewall_uninstall ""
    return 0
  fi
  count=$(printf '%s' "$SERVERS" | wc -w | tr -d ' ')
  with_firewall=
  [ ! -f "$SBIN_DIR/aethera-firewall" ] || with_firewall=", Aethera's firewall"
  if [ -n "$PURGE" ]; then
    [ -n "$DATA" ] && [ -n "$BACKUP" ] ||
      fail "The runner does not say its data and backup directories: nothing is removed. Run --uninstall without --purge, and delete them by hand."
    check_dir "The data directory" "$DATA"
    check_dir "The backup directory" "$BACKUP"
    question="Remove the runner, its key, the containers of $count servers and Aethera's hostname router with its networks$with_firewall, and DELETE $DATA and $BACKUP with every server's files and every backup in them?"
  else
    question="Remove the runner, its key, the containers of $count servers and Aethera's hostname router with its networks$with_firewall? The servers' files and the backups stay\${DATA:+ (in $DATA and $BACKUP)}."
  fi
  set +e
  ask_yes "$question"
  asked=$?
  set -e
  case $asked in
    0) ;;
    2) fail "There is nobody to ask. Add --yes to remove it without asking." ;;
    *) fail "Nothing was removed." ;;
  esac
  for name in "$HELPER_NAME" "$HELPER_NAME-version" "$RUNNER_NAME" "$RUNNER_NAME-old"; do
    docker rm -f "$name" >/dev/null 2>&1 || true
  done
  for id in $SERVERS; do
    docker rm -f "$id" >/dev/null || fail "Could not remove the server container $id"
  done
  # The hostname router, if it carries Aethera's label: a container of that
  # name without it is someone else's and stays. Then the routing networks,
  # each found by its label.
  router=$(docker inspect --type container -f 'found {{index .Config.Labels "aethera.type"}}' "$ROUTER_NAME" 2>/dev/null || true)
  case "$router" in
    "found router") docker rm -f "$ROUTER_NAME" >/dev/null || fail "Could not remove the hostname router $ROUTER_NAME" ;;
    found*) say "The container $ROUTER_NAME is not Aethera's router: it is left alone." ;;
  esac
  for network in $(docker network ls --filter label=aethera.type=route-net --format '{{.Name}}') \\
    $(docker network ls --filter label=aethera.type=router-net --format '{{.Name}}'); do
    docker network rm "$network" >/dev/null || fail "Could not remove the routing network $network"
  done
  firewall_uninstall "$DATA"
  if docker volume inspect "$STATE_VOLUME" >/dev/null 2>&1; then
    docker volume rm "$STATE_VOLUME" >/dev/null || fail "Could not remove the runner's key: docker volume rm $STATE_VOLUME"
  fi
  if [ -n "$PURGE" ]; then
    rm -rf -- "$DATA" "$BACKUP"
    say "Deleted $DATA and $BACKUP."
  elif [ -n "$DATA" ]; then
    say "The servers' files stay in $DATA, the backups in $BACKUP."
  fi
  say "The runner and its key are removed from this machine."
}

__FIREWALL_FUNCTIONS__

__CLOUDNET_FUNCTIONS__

# Everything runs from here, after the whole script was read: a download
# that was cut short runs nothing.
main() {
while [ $# -gt 0 ]; do
  OPTIONS="$OPTIONS $1"
  case "$1" in
    --token) need_value "$@"; TOKEN=$2; INSTALL_OPTION=$1; shift 2 ;;
    --data-dir) need_value "$@"; DATA_DIR=$2; INSTALL_OPTION=$1; shift 2 ;;
    --backup-dir) need_value "$@"; BACKUP_DIR=$2; INSTALL_OPTION=$1; shift 2 ;;
    --ca-cert) need_value "$@"; CA_CERT=$2; INSTALL_OPTION=$1; shift 2 ;;
    --allowed-images) need_value "$@"; ALLOWED_IMAGES=$2; INSTALL_OPTION=$1; shift 2 ;;
    --server-hardening | --no-server-hardening)
      [ -z "$SERVER_HARDENING" ] || fail "Give one of --server-hardening and --no-server-hardening"
      case "$1" in --server-hardening) SERVER_HARDENING=on ;; *) SERVER_HARDENING=off ;; esac
      shift
      ;;
    --pids-limit) need_value "$@"; PIDS_LIMIT=$2; INSTALL_OPTION=$1; shift 2 ;;
    --routing-subnet) need_value "$@"; ROUTING_SUBNET=$2; INSTALL_OPTION=$1; shift 2 ;;
    --yes | -y) ASSUME_YES=1; shift ;;
    --update) [ "$MODE" = install ] || fail "Give one of --update, --uninstall and --firewall-off"; MODE=update; shift ;;
    --uninstall) [ "$MODE" = install ] || fail "Give one of --update, --uninstall and --firewall-off"; MODE=uninstall; shift ;;
    --firewall-off) [ "$MODE" = install ] || fail "Give one of --update, --uninstall and --firewall-off"; MODE=firewall-off; shift ;;
    --firewall) FIREWALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    --role) need_value "$@"; ROLE=$2; shift 2 ;;
    --accept-eula) ACCEPT_EULA=1; shift ;;
    --proxy-port) need_value "$@"; PROXY_PORT=$2; shift 2 ;;
    --force-local) FORCE_LOCAL=1; shift ;;
    --memory) need_value "$@"; MEMORY=$2; shift 2 ;;
    --service-ports) need_value "$@"; SERVICE_PORTS=$2; shift 2 ;;
    *) fail "Unknown option: $1" ;;
  esac
done

# A CloudNet node is a machine of its own, and so is a servers node.
case "$ROLE" in
  cloudnet)
    cn_main
    return 0
    ;;
  "") cn_refuse_servers ;;
  *) fail "--role takes cloudnet, for a CloudNet node; a servers node takes no --role." ;;
esac
[ -z "$ACCEPT_EULA" ] || fail "--accept-eula is for a CloudNet node (--role cloudnet)."
[ -z "$PROXY_PORT" ] || fail "--proxy-port is for a CloudNet node (--role cloudnet)."
[ -z "$FORCE_LOCAL$MEMORY$SERVICE_PORTS" ] || fail "--force-local, --memory and --service-ports are for a CloudNet node (--role cloudnet)."

# ── This machine ────────────────────────────────────────────────────────────

[ "$(uname -s)" = Linux ] || fail "A node runs Linux. This machine runs $(uname -s)."
case "$(uname -m)" in
  x86_64 | amd64 | aarch64 | arm64) ;;
  *) fail "A node is amd64 or arm64. This machine is $(uname -m)." ;;
esac
[ "$(id -u)" = 0 ] || fail "Run this as root: ... | sudo sh -s -- --token <token>"

[ -z "$PURGE" ] || [ "$MODE" = uninstall ] || fail "--purge goes with --uninstall only."
# --firewall with an option of the install: install, then the firewall.
# Alone: the firewall, on a node installed before.
if [ -n "$FIREWALL" ]; then
  [ "$MODE" = install ] || fail "--firewall goes with an install, or alone."
  [ -n "$INSTALL_OPTION" ] || MODE=firewall
fi
if [ -n "$SERVER_HARDENING" ] && [ "$MODE" != install ] && [ "$MODE" != update ]; then
  fail "--server-hardening and --no-server-hardening go with an install or --update."
fi
if [ "$MODE" != install ]; then
  [ -z "$INSTALL_OPTION" ] || fail "$INSTALL_OPTION is for installing a runner, not with --$MODE."
  # Turning the firewall off asks nothing of Docker: it works when Docker does not.
  if [ "$MODE" = firewall-off ]; then
    firewall_off
    return 0
  fi
  command -v docker >/dev/null 2>&1 || fail "Docker is not installed: there is no runner on this machine."
  docker info >/dev/null 2>&1 || fail "Docker does not answer. Is it running? (systemctl start docker)"
  case "$MODE" in
    update) update_runner ;;
    uninstall) uninstall_runner ;;
    firewall)
      if panel_machine; then
        fail "This machine runs the Aethera panel. The firewall is for nodes only."
      fi
      firewall_runner_data
      firewall_check_machine
      firewall_check_docker
      firewall_on
      ;;
  esac
  return 0
fi

printf '%s' "$TOKEN" | grep -Eq '^[A-Za-z0-9_-]{43}$' ||
  fail "No install token given, or not one the panel makes. Copy the command from the panel again."

DATA_DIR=\${DATA_DIR%/}
BACKUP_DIR=\${BACKUP_DIR%/}
check_dir "The data directory" "$DATA_DIR"
check_dir "The backup directory" "$BACKUP_DIR"
[ "$DATA_DIR" != "$BACKUP_DIR" ] || fail "The data and the backup directory must differ."
case "$BACKUP_DIR/" in
  "$DATA_DIR"/*) fail "The backup directory cannot be inside the data directory." ;;
esac
case "$DATA_DIR/" in
  "$BACKUP_DIR"/*) fail "The data directory cannot be inside the backup directory." ;;
esac

if [ -n "$ALLOWED_IMAGES" ]; then
  printf '%s' "$ALLOWED_IMAGES" | grep -Eq '^[a-z0-9][a-z0-9._:/-]*(,[a-z0-9][a-z0-9._:/-]*)*$' ||
    fail "--allowed-images takes image repositories separated by commas, such as ghcr.io/me/mc: $ALLOWED_IMAGES"
fi

# Checked as the runner reads AETHERA_SERVER_PIDS_LIMIT: a whole number from
# 256 to 4194304; anything else is not used (the default stays), and said.
if [ -n "$PIDS_LIMIT" ]; then
  if printf '%s' "$PIDS_LIMIT" | grep -Eq '^[0-9]{1,7}$' && [ "$PIDS_LIMIT" -ge 256 ] && [ "$PIDS_LIMIT" -le 4194304 ]; then
    :
  else
    warn "--pids-limit $PIDS_LIMIT is not a whole number from 256 to 4194304: the default, 4096, is used."
    PIDS_LIMIT=
  fi
fi

if [ -n "$ROUTING_SUBNET" ]; then
  { printf '%s' "$ROUTING_SUBNET" | grep -Eq '^(0|[1-9][0-9]{0,2})(\\.(0|[1-9][0-9]{0,2})){3}/(1[6-9]|2[0-2])$' &&
    on_boundary "$ROUTING_SUBNET"; } ||
    fail "--routing-subnet takes an IPv4 range from /16 to /22 that starts on its boundary, such as 10.213.0.0/16: $ROUTING_SUBNET"
fi

if [ -n "$CA_CERT" ]; then
  [ -f "$CA_CERT" ] && [ -r "$CA_CERT" ] || fail "Cannot read the CA certificate $CA_CERT"
  CA_CERT=$(cd "$(dirname "$CA_CERT")" && pwd)/$(basename "$CA_CERT")
  check_path "The CA certificate" "$CA_CERT"
fi

# With --firewall, a machine it cannot go on is refused before Docker is installed.
if [ -n "$FIREWALL" ]; then
  firewall_check_machine
fi

# ── Docker ──────────────────────────────────────────────────────────────────


if ! command -v docker >/dev/null 2>&1; then
  say "Docker is not installed."
  set +e
  ask_yes "Install Docker now, with the script from get.docker.com?"
  asked=$?
  set -e
  case $asked in
    0)
      say "Installing Docker..."
      curl -fsSL https://get.docker.com | sh || fail "Docker could not be installed."
      if command -v systemctl >/dev/null 2>&1; then
        systemctl enable --now docker >/dev/null 2>&1 || true
      elif command -v service >/dev/null 2>&1; then
        service docker start >/dev/null 2>&1 || true
      fi
      ;;
    2) fail "Docker is not installed, and there is nobody to ask. Install Docker first, or add --yes to let this script install it." ;;
    *) fail "A node needs Docker. Install it, then run this command again." ;;
  esac
fi
# A Docker that was just started takes a moment before it answers.
tries=0
until docker info >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || fail "Docker does not answer. Is it running? (systemctl start docker)"
  sleep 1
done

if panel_machine; then
  fail "This machine runs the Aethera panel. A node is a machine of its own: run this command on that machine."
fi
if [ -n "$FIREWALL" ]; then
  firewall_check_docker
fi
if docker ps -a --format '{{.Names}}' | grep -qx "$RUNNER_NAME" ||
  docker volume inspect "$STATE_VOLUME" >/dev/null 2>&1; then
  fail "A runner was installed on this machine before. To enroll it as a new node, remove it first: docker rm -f $RUNNER_NAME; docker volume rm $STATE_VOLUME"
fi

# ── The runner ──────────────────────────────────────────────────────────────

mkdir -p "$DATA_DIR" "$BACKUP_DIR"

say "Fetching the runner ($RUNNER_IMAGE)..."
docker pull "$RUNNER_IMAGE" >/dev/null || fail "Could not fetch the runner image $RUNNER_IMAGE"

set -- -v "$STATE_VOLUME:/var/lib/aethera-runner"
if [ -n "$CA_CERT" ]; then
  set -- "$@" -v "$CA_CERT:/etc/aethera/panel-ca.pem:ro" -e NODE_EXTRA_CA_CERTS=/etc/aethera/panel-ca.pem
fi

# The machine's name, for the panel's list; left out when it is not a plain one.
HOST_NAME=$(uname -n 2>/dev/null || true)
printf '%s' "$HOST_NAME" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]{0,61}[A-Za-z0-9])?$' || HOST_NAME=

say "Enrolling with the panel at $PANEL_URL..."
if ! enrolled=$(AETHERA_INSTALL_TOKEN=$TOKEN docker run --rm \${HOST_NAME:+"--hostname=$HOST_NAME"} "$@" \\
  -e AETHERA_INSTALL_TOKEN "$RUNNER_IMAGE" enroll --panel "$PANEL_URL"); then
  [ -z "$enrolled" ] || printf '%s\\n' "$enrolled"
  docker volume rm "$STATE_VOLUME" >/dev/null 2>&1 || true
  fail "The node could not enroll (see above). Make a new command in the panel and run it again."
fi
printf '%s\\n' "$enrolled"
# "Key fingerprint: SHA256:<43 characters>", from the runner's enroll.
FINGERPRINT=\${enrolled##*Key fingerprint: }
FINGERPRINT=\${FINGERPRINT%%[!A-Za-z0-9:_-]*}
case "$FINGERPRINT" in
  SHA256:?*) ;;
  *) FINGERPRINT= ;;
esac

say "Starting the runner..."
if [ -n "$ALLOWED_IMAGES" ]; then
  set -- "$@" -e "AETHERA_ALLOWED_IMAGES=$ALLOWED_IMAGES"
fi
# Hardened unless told not to: written out either way, so the setting stays
# with the runner across updates.
if [ "$SERVER_HARDENING" = off ]; then
  set -- "$@" -e AETHERA_SERVER_HARDENING=false
else
  set -- "$@" -e AETHERA_SERVER_HARDENING=true
fi
if [ -n "$PIDS_LIMIT" ]; then
  set -- "$@" -e "AETHERA_SERVER_PIDS_LIMIT=$PIDS_LIMIT"
fi
if [ -n "$ROUTING_SUBNET" ]; then
  set -- "$@" -e "AETHERA_ROUTING_SUBNET=$ROUTING_SUBNET"
fi
docker run -d --name "$RUNNER_NAME" --restart unless-stopped \\
  --label aethera.type=runner \\
  --log-opt max-size=10m --log-opt max-file=3 \\
  "$@" \\
  -v /var/run/docker.sock:/var/run/docker.sock \\
  -v "$DATA_DIR:$DATA_DIR" -v "$BACKUP_DIR:$BACKUP_DIR" \\
  -e "AETHERA_DATA_DIR=$DATA_DIR" -e "AETHERA_BACKUP_DIR=$BACKUP_DIR" \\
  "$RUNNER_IMAGE" run >/dev/null || fail "Could not start the runner."

sleep 3
state=$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$RUNNER_NAME" 2>/dev/null || echo "gone 0")
if [ "$state" != "running 0" ]; then
  docker logs --tail 30 "$RUNNER_NAME" >&2 2>&1 || true
  fail "The runner did not keep running ($state)."
fi

say "The runner runs. The panel shows this node as online within a few seconds."
say "Server files: $DATA_DIR   Backups: $BACKUP_DIR"
if [ -n "$FINGERPRINT" ]; then
  say "This node's key has the fingerprint $FINGERPRINT. Admin > Nodes in the panel shows the same for this node."
fi
if [ -n "$FIREWALL" ]; then
  firewall_on
fi
}

main "$@"
`;
