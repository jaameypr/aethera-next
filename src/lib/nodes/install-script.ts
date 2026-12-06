/**
 * The script that turns a Linux machine into a node, served by the panel at
 * /api/nodes/install.sh. It holds no secret: the install token comes from the
 * command the panel shows once. POSIX sh, since it is piped into `sh`.
 */

const SAFE = /^[A-Za-z0-9.:/@_-]+$/;

export function installScript({ panelUrl, runnerImage }: { panelUrl: string; runnerImage: string }): string {
  // Both stand in single quotes as they are: nothing in them may end the quote.
  if (!SAFE.test(panelUrl) || !SAFE.test(runnerImage)) throw new Error("Not a value for the install script");
  return TEMPLATE.replace("__PANEL_URL__", panelUrl).replace("__RUNNER_IMAGE__", runnerImage);
}

const TEMPLATE = `#!/bin/sh
# Aethera node installer. Served by the panel; it holds no secret: the
# install token comes from the command the panel shows once.
#
#   curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --token <token>
#
# Options:
#   --token <token>     the install token (required)
#   --data-dir <dir>    where servers' files live  (default /home/.aethera/run)
#   --backup-dir <dir>  where backups are kept     (default /home/.aethera/backup)
#   --yes               install Docker without asking, if it is missing
#   --ca-cert <file>    trust this CA for the panel (a test setup with its own CA)
#   --allowed-images <repositories>
#                       images servers on this node may run besides
#                       itzg/minecraft-server, comma-separated (for example
#                       ghcr.io/me/mc); the runner refuses every other image
#
# It checks that this is Linux on amd64 or arm64, run as root, and not the
# panel's own machine; installs Docker if it is missing (after asking);
# creates the two directories; enrolls the runner with the token; and starts
# the runner container: the Docker socket and the two directories mounted at
# the same paths, no published port, restarted unless stopped.
# It changes no firewall rule.
set -eu

PANEL_URL='__PANEL_URL__'
RUNNER_IMAGE='__RUNNER_IMAGE__'
RUNNER_NAME=aethera-runner
STATE_VOLUME=aethera-runner

DATA_DIR=/home/.aethera/run
BACKUP_DIR=/home/.aethera/backup
TOKEN=
CA_CERT=
ASSUME_YES=
ALLOWED_IMAGES=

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

# Everything runs from here, after the whole script was read: a download
# that was cut short runs nothing.
main() {
while [ $# -gt 0 ]; do
  case "$1" in
    --token) need_value "$@"; TOKEN=$2; shift 2 ;;
    --data-dir) need_value "$@"; DATA_DIR=$2; shift 2 ;;
    --backup-dir) need_value "$@"; BACKUP_DIR=$2; shift 2 ;;
    --ca-cert) need_value "$@"; CA_CERT=$2; shift 2 ;;
    --allowed-images) need_value "$@"; ALLOWED_IMAGES=$2; shift 2 ;;
    --yes | -y) ASSUME_YES=1; shift ;;
    *) fail "Unknown option: $1" ;;
  esac
done

# ── This machine ────────────────────────────────────────────────────────────

[ "$(uname -s)" = Linux ] || fail "A node runs Linux. This machine runs $(uname -s)."
case "$(uname -m)" in
  x86_64 | amd64 | aarch64 | arm64) ;;
  *) fail "A node is amd64 or arm64. This machine is $(uname -m)." ;;
esac
[ "$(id -u)" = 0 ] || fail "Run this as root: ... | sudo sh -s -- --token <token>"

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

if [ -n "$CA_CERT" ]; then
  [ -f "$CA_CERT" ] && [ -r "$CA_CERT" ] || fail "Cannot read the CA certificate $CA_CERT"
  CA_CERT=$(cd "$(dirname "$CA_CERT")" && pwd)/$(basename "$CA_CERT")
  check_path "The CA certificate" "$CA_CERT"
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

if docker ps -a --format '{{.Names}} {{.Image}}' | grep -Eq '^aethera-app |ghcr\\.io/jaameypr/aethera-next'; then
  fail "This machine runs the Aethera panel. A node is a machine of its own: run this command on that machine."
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
}

main "$@"
`;
