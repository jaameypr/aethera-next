#!/usr/bin/env bash
set -euo pipefail
umask 077

# ─────────────────────────────────────────────
# Aethera — move the panel to another machine
#
#   sudo bash aethera-migrate.sh export [--include-local-servers] [--out FILE] [--generate-passphrase]
#       On the old machine, after the move was prepared in
#       Admin → System → Move this panel. Checks that everything can travel
#       before it stops anything; then stops the panel, its database, its
#       modules and its tunnel, and writes one bundle, encrypted with a
#       passphrase it asks for. Enter at that prompt, or --generate-passphrase,
#       makes one instead: shown once, on the terminal, to be written down.
#       Nothing is deleted; the old panel stays stopped. Servers on nodes keep
#       running.
#
#   sudo bash install.sh --restore BUNDLE      (runs: aethera-migrate.sh restore BUNDLE)
#       On the new machine. install.sh runs only the aethera-migrate.sh that
#       wrote the bundle (its SHA-256 is in the bundle). Installs the same
#       panel version at the same paths with the bundle's .env, database,
#       module volumes and images and files, raises the panel's generation,
#       and starts it in maintenance. The report is in Admin → System → Move
#       this panel; only an admin ends maintenance there.
#
#   sudo bash aethera-migrate.sh resume [--above N]
#       On the old machine, to go back: the whole new installation must be
#       stopped first. Starts the old panel again with a generation above the
#       new one's, so the nodes come back to it.
#
# Runs as root only. The passphrase is asked at a prompt. It is never an
# argument, never in a file and never in a log. For automation only,
# AETHERA_PASSPHRASE_FD names an open file descriptor to read it from, and
# --yes answers the question.
#
# Needs: docker with compose v2, gpg (package gnupg), GNU coreutils. The
# files are packed and checked in a container of the panel's own MongoDB
# image.
# ─────────────────────────────────────────────

BUNDLE_FORMAT=1
COMPOSE_FILE="docker-compose.prod.yml"
TUNNEL_FILE="docker-compose.tunnel.yml"
WORK_NAME=".aethera-migrate"
INTERNAL_PANEL_URL="http://aethera-app:3000"
RUNNER_CONTAINER="aethera-runner"
MIN_PASSPHRASE=12
# Room the bundle needs beyond what it holds (tar headers, the listing).
SPARE_BYTES=$((64 * 1024 * 1024))

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
NC='\033[0m'

info()  { echo -e "${GREEN}[aethera]${NC} $*"; }
warn()  { echo -e "${YELLOW}[aethera]${NC} $*"; }
err()   { echo -e "${RED}[aethera]${NC} $*" >&2; }
step()  { echo -e "${BLUE}»${NC} $*"; }
die()   { err "❌  $*"; exit 1; }

require_root() { # require_root "the command as root runs it"
  [ "$(id -u)" = 0 ] || die "This must run as root: $1"
}

have_tty() { (exec </dev/tty) 2>/dev/null; }
ask() { # ask VAR "prompt"
  local __v="$1" __p="$2" __a=""
  have_tty || return 1
  printf '%b' "$__p" >/dev/tty
  IFS= read -r __a </dev/tty || true
  printf -v "$__v" '%s' "$__a"
}
ask_secret() { # ask_secret VAR "prompt"
  local __v="$1" __p="$2" __a=""
  have_tty || return 1
  printf '%b' "$__p" >/dev/tty
  IFS= read -rs __a </dev/tty || true
  printf '\n' >/dev/tty
  printf -v "$__v" '%s' "$__a"
}

ASSUME_YES=0
confirm() { # confirm "question" → 0 = yes
  [ "$ASSUME_YES" = 1 ] && return 0
  have_tty || die "This asks before it goes on: run it on a terminal"
  # Not named __a: ask writes into the variable it is given by name, and its
  # own local __a would take the answer instead.
  local answer=""
  ask answer "$1 [y/N] " || true
  case "$answer" in [Yy]|[Yy][Ee][Ss]) return 0 ;; *) return 1 ;; esac
}

# A passphrase made here: 32 characters of base32 (A-Z, 2-7), 160 bits from
# /dev/urandom. 256 is a multiple of 32, so each byte gives each character
# the same chance. Plain POSIX tools.
generate_passphrase() {
  od -An -N32 -tu1 /dev/urandom |
    awk '{ for (i = 1; i <= NF; i++) printf "%s", substr("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", $i % 32 + 1, 1) }'
}

NO_TERMINAL_FOR_GENERATED="A passphrase made here is shown on the terminal only: run this on a terminal"

# Makes the passphrase of a new bundle and shows it once. On the terminal
# only, not on the output, which may be written into a log.
make_passphrase() {
  local p
  have_tty || die "$NO_TERMINAL_FOR_GENERATED"
  p="$(generate_passphrase)" || die "Could not make a passphrase"
  [[ "$p" =~ ^[A-Z2-7]{32}$ ]] || die "Could not make a passphrase"
  printf '\n  The passphrase of the bundle:\n\n      %s\n\n  Write it down now: it is shown only this once, and the restore asks for it.\n\n' "$p" >/dev/tty
  confirm "Written it down?" || die "Nothing was changed"
  PASSPHRASE="$p"
}

# The passphrase: asked at the prompt (twice when a bundle is written), or
# read from the descriptor AETHERA_PASSPHRASE_FD. Kept in this shell only.
# For a new bundle, Enter at the prompt or --generate-passphrase makes one.
PASSPHRASE=""
GENERATE_PASSPHRASE=0
read_passphrase() { # read_passphrase new(0|1)
  local new="$1" a="" b=""
  if [ "$new" = 1 ] && [ "$GENERATE_PASSPHRASE" = 1 ]; then
    make_passphrase
    return
  fi
  if [ -n "${AETHERA_PASSPHRASE_FD:-}" ]; then
    case "$AETHERA_PASSPHRASE_FD" in *[!0-9]*) die "AETHERA_PASSPHRASE_FD must be a file descriptor number" ;; esac
    IFS= read -r -u "$AETHERA_PASSPHRASE_FD" a || true
  else
    have_tty || die "The passphrase is asked at a prompt: run this on a terminal"
    if [ "$new" = 1 ]; then
      ask_secret a "  Passphrase of the bundle (Enter: one is made for you): " || true
      if [ -z "$a" ]; then
        make_passphrase
        return
      fi
      ask_secret b "  The same passphrase again: " || true
      [ "$a" = "$b" ] || die "The two passphrases differ"
    else
      ask_secret a "  Passphrase of the bundle: " || true
    fi
  fi
  [ -n "$a" ] || die "No passphrase given"
  if [ "$new" = 1 ] && [ "${#a}" -lt "$MIN_PASSPHRASE" ]; then
    die "The passphrase must have at least ${MIN_PASSPHRASE} characters"
  fi
  PASSPHRASE="$a"
}

# ── Temporary files, and what a failure says ─

TMP_DIRS=()
GPG_HOME=""
# Said when the script ends with an error: how to go back, or what to remove.
ON_FAIL=""
# A file that is removed when the script ends with an error.
PARTIAL=""
cleanup() {
  local status=$?
  if [ "$status" != 0 ]; then
    if [ -n "$PARTIAL" ]; then rm -f "$PARTIAL"; fi
    if [ -n "$ON_FAIL" ]; then printf '%b\n' "$ON_FAIL" >&2; fi
  fi
  if [ -n "$GPG_HOME" ]; then
    gpgconf --homedir "$GPG_HOME" --kill all >/dev/null 2>&1 || true
  fi
  local d
  for d in "${TMP_DIRS[@]+"${TMP_DIRS[@]}"}"; do rm -rf "$d"; done
  PASSPHRASE=""
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
# new_tmp VARIABLE [FOLDER]: a folder of its own, removed when the script ends.
# Its name goes into VARIABLE, never to stdout: called in $(...) it would be
# remembered in that subshell only, and stay behind (with the panel's .env in it).
new_tmp() {
  local made
  made="$(mktemp -d "${2:-${TMPDIR:-/tmp}}/.aethera-migrate.XXXXXX")" || die "Could not make a temporary folder in ${2:-${TMPDIR:-/tmp}}"
  TMP_DIRS+=("$made")
  printf -v "$1" '%s' "$made"
}

# ── Encryption: gpg, symmetric AES-256 with integrity protection ──
# The passphrase goes to gpg through a pipe (descriptor 3): never an
# argument, never in a file, never cached (--no-symkey-cache).

gpg_setup() {
  command -v gpg >/dev/null 2>&1 || die "gpg is required (install the package gnupg)"
  new_tmp GPG_HOME
  chmod 700 "$GPG_HOME"
}
gpg_base() {
  gpg --homedir "$GPG_HOME" --batch --quiet --no-tty --no-symkey-cache --pinentry-mode loopback --passphrase-fd 3 "$@"
}
encrypt_to() { # stdin → $1
  gpg_base --yes --symmetric --cipher-algo AES256 --s2k-mode 3 --s2k-digest-algo SHA512 \
    --s2k-count 65011712 --compress-algo none -o "$1" 3< <(printf '%s' "$PASSPHRASE")
}
decrypt_from() { # $1 → stdout; fails for a wrong passphrase or a changed bundle
  gpg_base --decrypt "$1" 3< <(printf '%s' "$PASSPHRASE")
}

# ── .env ────────────────────────────────────

read_env_file() { grep -E "^$2=" "$1" 2>/dev/null | head -n1 | cut -d= -f2- || true; }
set_env_file() { # set_env_file FILE KEY VALUE
  local f="$1" k="$2" v="$3" tmp
  tmp="$(mktemp "${f}.XXXXXX")"
  if grep -q "^${k}=" "$f" 2>/dev/null; then
    VAL="$v" awk -v key="$k" 'index($0, key "=")==1 { print key "=" ENVIRON["VAL"]; next } { print }' "$f" > "$tmp"
  else
    cat "$f" > "$tmp"
    printf '%s=%s\n' "$k" "$v" >> "$tmp"
  fi
  chmod 600 "$tmp"
  mv -f "$tmp" "$f"
}

SAFE_PATH='^/[A-Za-z0-9._/-]+$'
is_safe_path() { [[ "$1" =~ $SAFE_PATH ]] && [[ "$1" != *"/../"* ]] && [[ "$1" != *"/.." ]] && [[ "$1" != *"/./"* ]]; }

# The system's own folders, and the ones that hold others: nothing of the
# panel is put there.
is_system_path() {
  case "${1%/}" in
    ""|/bin|/bin/*|/boot|/boot/*|/dev|/dev/*|/etc|/etc/*|/lib|/lib/*|/lib32|/lib32/*|/lib64|/lib64/*|/libx32|/libx32/*) return 0 ;;
    /proc|/proc/*|/run|/run/*|/sbin|/sbin/*|/sys|/sys/*|/usr|/usr/*|/snap|/snap/*) return 0 ;;
    /var|/var/lib|/var/lib/docker|/var/lib/docker/*|/var/lib/containerd|/var/lib/containerd/*) return 0 ;;
    /home|/root|/opt|/srv|/mnt|/media|/tmp|/var/tmp|/app) return 0 ;;
  esac
  return 1
}

# Only root can change PATH, or move it away: it and every folder above it
# belong to root and no one else may write there (a sticky folder like /tmp
# keeps others from replacing what root owns).
root_only() {
  local p="$1" owner mode
  while :; do
    owner="$(stat -c %u "$p")" || return 1
    mode="$(stat -c %a "$p")" || return 1
    [ "$owner" = 0 ] || return 1
    if [ -d "$p" ] && [ $(( 8#$mode & 01000 )) -ne 0 ]; then
      :
    elif [ $(( 8#$mode & 022 )) -ne 0 ]; then
      return 1
    fi
    [ "$p" = / ] && return 0
    p="$(dirname "$p")"
  done
}

# ── Docker ──────────────────────────────────

need_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed"
  docker info >/dev/null 2>&1 || die "Docker is not reachable"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required"
}
container_exists() { docker inspect "$1" >/dev/null 2>&1; }
container_running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || echo false)" = "true" ]; }
volume_exists() { docker volume inspect "$1" >/dev/null 2>&1; }

COMPOSE=()
compose_setup() { # in the install folder
  COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE")
  if [ -f "$TUNNEL_FILE" ]; then COMPOSE+=(-f "$TUNNEL_FILE" --profile tunnel); fi
}
compose_line() { # the compose command as the owner types it
  local line="docker compose -p $PROJECT -f $INSTALL_DIR/$COMPOSE_FILE"
  if [ -f "$INSTALL_DIR/$TUNNEL_FILE" ]; then line+=" -f $INSTALL_DIR/$TUNNEL_FILE --profile tunnel"; fi
  printf '%s' "$line"
}

wait_mongo() {
  local i status
  for i in $(seq 1 90); do
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' aethera-mongo 2>/dev/null || true)"
    [ "$status" = "healthy" ] && return 0
    sleep 2
  done
  die "The database did not become ready"
}

# Runs JavaScript in the panel's database. Values go in through the
# environment (AETHERA_*), never into the script text. So does the login: in
# the arguments every user of the machine could read it.
mongo_eval() { # mongo_eval JS [VAR=VALUE ...]
  local js="$1"; shift
  local envs=(-e "AETHERA_JS=$js") kv
  for kv in "$@"; do envs+=(-e "$kv"); done
  docker exec "${envs[@]}" aethera-mongo sh -c \
    'exec mongosh --quiet aethera --eval "void db.getSiblingDB(\"admin\").auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD)" --eval "$AETHERA_JS"'
}

# Stops the database, and checks it stopped cleanly.
stop_mongo_cleanly() {
  "${COMPOSE[@]}" stop -t 60 mongo >/dev/null 2>&1 || true
  container_running aethera-mongo && die "The database did not stop"
  local code; code="$(docker inspect -f '{{.State.ExitCode}}' aethera-mongo 2>/dev/null || echo unknown)"
  [ "$code" = 0 ] || die "The database did not stop cleanly (exit code $code): see docker logs aethera-mongo"
}

# ── The install folder ──────────────────────

INSTALL_DIR=""
PROJECT=""
locate_install() {
  if [ -n "${AETHERA_DIR:-}" ]; then
    INSTALL_DIR="$(cd "$AETHERA_DIR" && pwd)"
  elif container_exists aethera-app; then
    INSTALL_DIR="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' aethera-app)"
    PROJECT="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' aethera-app)"
  elif [ -f ".env" ] && [ -f "$COMPOSE_FILE" ]; then
    INSTALL_DIR="$(pwd)"
  fi
  [ -n "$INSTALL_DIR" ] && [ -f "$INSTALL_DIR/.env" ] && [ -f "$INSTALL_DIR/$COMPOSE_FILE" ] ||
    die "No Aethera installation found: run this in its folder, or set AETHERA_DIR"
  is_safe_path "$INSTALL_DIR" || die "The install folder is not a path this tool can work with: $INSTALL_DIR"
  if [ -z "$PROJECT" ]; then
    PROJECT="$(basename "$INSTALL_DIR" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
  fi
  [[ "$PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "Not a compose project name: $PROJECT"
}

# The folder of this machine the panel's container has at what KEY says in
# its environment (compose's default when not set): read from the
# container, not guessed.
app_folder() { # app_folder KEY DEFAULT
  local inside src
  inside="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' aethera-app | sed -n "s/^$1=//p" | head -n1)"
  inside="${inside:-$2}"
  inside="${inside%/}"
  src="$(docker inspect -f '{{range .Mounts}}{{.Destination}}|{{.Source}}{{println}}{{end}}' aethera-app |
    awk -F'|' -v d="$inside" '$1 == d { print $2; exit }')"
  [ -n "$src" ] || die "The panel's container has no folder at $inside ($1): cannot tell where it keeps it. Nothing was stopped."
  is_safe_path "$src" || die "$1 is a folder this tool cannot work with: $src. Nothing was stopped."
  printf '%s' "${src%/}"
}

# ── The helper container (GNU tar and coreutils of the MongoDB image) ──
# No network, no capabilities beyond reading every file (and, to unpack,
# setting owners): no device files, no raw sockets.

HELPER_IMAGE=""
helper() { # helper [docker run options...] -- SCRIPT
  local opts=()
  while [ "$1" != "--" ]; do opts+=("$1"); shift; done
  shift
  docker run --rm -i --network none --security-opt no-new-privileges \
    --cap-drop ALL --cap-add DAC_OVERRIDE --cap-add DAC_READ_SEARCH \
    --entrypoint /bin/sh "${opts[@]}" "$HELPER_IMAGE" -c "$1"
}

# What the helper runs for every file of a bundle it reads: files of meta/
# and install/ are kept in /out, every other file is only checksummed.
ONE_FILE='#!/bin/sh
case "$TAR_FILENAME" in
  meta/*|install/*)
    mkdir -p "/out/$(dirname "$TAR_FILENAME")"
    cat > "/out/$TAR_FILENAME"
    printf "%s  %s\n" "$(sha256sum "/out/$TAR_FILENAME" | cut -c1-64)" "$TAR_FILENAME" >> /tmp/sums ;;
  *)
    printf "%s  %s\n" "$(sha256sum | cut -c1-64)" "$TAR_FILENAME" >> /tmp/sums ;;
esac'

# Reads a whole bundle from stdin: every member is a file, folder or link
# where a bundle puts them (no devices, pipes, setuid files, "..", absolute
# names), and every file is checked against meta/SHA256SUMS, nothing more
# and nothing less. Leaves meta/ and install/ in /out.
VERIFY_SCRIPT='set -eu
printf "%s\n" "$ONE_FILE" > /tmp/one-file && chmod +x /tmp/one-file
: > /tmp/sums
mkfifo /tmp/listing.pipe
{ tar -tvf - > /tmp/listing; cat > /dev/null; } < /tmp/listing.pipe &
lister=$!
tee /tmp/listing.pipe | tar -xf - --to-command=/tmp/one-file
wait "$lister"
if grep -v "^[-dl]" /tmp/listing | grep -q .; then
  echo "The bundle holds special files (devices, pipes or hard links): refused" >&2; exit 6
fi
if grep -E "^-(..[sS]|.....[sS])" /tmp/listing | grep -q .; then
  echo "The bundle holds setuid or setgid files: refused" >&2; exit 6
fi
sed -E "s/^[^ ]+ +[^ ]+ +[0-9]+ +[^ ]+ +[^ ]+ //; s/ (->|link to) .*$//" /tmp/listing > /tmp/names
if grep -Ev "^(meta/(MANIFEST|SHA256SUMS|PIECES|counts\.json)|install/[^/]+|vol/[A-Za-z0-9][A-Za-z0-9_.-]+(/.*)?|data(/.*)?|backup(/.*)?|upload(/.*)?|image/?|image/[a-z0-9][a-z0-9_-]*\.tar)$" /tmp/names | grep -q . ||
  grep -E "(^|/)\.\.(/|$)" /tmp/names | grep -q .; then
  echo "The bundle holds files outside the places a bundle has: refused" >&2; exit 7
fi
[ -f /out/meta/SHA256SUMS ] && [ -f /out/meta/MANIFEST ] && [ -f /out/meta/PIECES ] || { echo "The bundle has no list of its contents" >&2; exit 3; }
grep -v "  meta/" /tmp/sums | LC_ALL=C sort > /tmp/got
LC_ALL=C sort /out/meta/SHA256SUMS > /tmp/want
if ! cmp -s /tmp/got /tmp/want; then
  echo "The bundle does not match its list of contents:" >&2
  diff /tmp/want /tmp/got | grep "^[<>]" | head -n 10 >&2 || true
  exit 4
fi
echo "VERIFIED $(wc -l < /tmp/want)"'

verify_stream() { # verify_stream BUNDLE OUTDIR → decrypts and checks; meta/ and install/ in OUTDIR
  local out
  if ! out="$(decrypt_from "$1" | helper -e "ONE_FILE=$ONE_FILE" -v "$2:/out" -- "$VERIFY_SCRIPT")"; then
    return 1
  fi
  printf '%s\n' "$out"
}

# ══════════════════════════════════════════════
# export
# ══════════════════════════════════════════════

# In the helper, before anything stops: a name that cannot travel (a line
# break), a special file, a setuid file in what travels; and its size.
CHECK_SCRIPT=$(cat <<'EOF'
set -eu
cd /src
nl='
'
xargs -d '\n' -a /work/select sh -c 'find "$@" \( -name "*$0*" -o -type b -o -type c -o -type p -o \( -type f -perm /6000 \) \) -print0' "$nl" |
  tr '\0\n' '\n?' | head -n 20 | sed 's/^/BAD /'
printf 'BYTES %s\n' "$(xargs -d '\n' -a /work/select du -scb --apparent-size | awk -F '\t' '$2 == "total" { s += $1 } END { printf "%.0f", s }')"
EOF
)

# In the helper, after everything stopped: the list of what travels
# (/src/meta/.list), the checksum of every file (SHA256SUMS: the names as
# they are, unescaped) and the files and bytes of each piece (PIECES; whole
# numbers by %.0f: a plain print gives 2 GiB and more as 2.71489e+10). The
# install folder travels with its own files, not its folders, and not the
# scripts, which are fetched anew.
LIST_SCRIPT=$(cat <<'EOF'
set -eu
cd /src
find install -maxdepth 1 -type f ! -name '*.aeb' ! -name '*.partial' \
  ! -name install.sh ! -name aethera-migrate.sh > /src/meta/.list
cat /work/select >> /src/meta/.list
xargs -d '\n' -a /src/meta/.list sh -c 'find "$@" -type f -print0' sh | xargs -0 -r sha256sum |
  sed -e '/^\\/{' -e 's/^\\//' -e 's/\\\\/\\/g' -e '}' > /src/meta/SHA256SUMS
xargs -d '\n' -a /src/meta/.list sh -c 'find "$@" -type f -printf "%s %p\n"' sh |
  awk '{
    split($2, a, "/"); piece = a[1]
    if (piece == "vol") piece = "volume:" a[2]
    else if (piece == "image") { sub(/\.tar$/, "", a[2]); piece = "image:" a[2] }
    files[piece]++; bytes[piece] += $1
  } END { for (p in files) printf "%s %.0f %.0f\n", p, files[p], bytes[p] }' | sort > /src/meta/PIECES
EOF
)

SURVEY_JS='
const local = { host: { $in: [null, "local"] } };
// A name with a control character (a line break above all) cannot travel.
const plain = (t) => !/[\u0000-\u001f\u007f]/.test(t);
const move = db.panelmoves.findOne({ key: "panel" }) || {};
const p = move.prepared;
print("PREPARED " + (p ? p.servers + " " + p.address.mode : "none"));
print("PANELVERSION " + (p && p.panelVersion ? p.panelVersion : "-"));
if (p) (p.leftovers || []).forEach((l) => { if (l.travels) print((plain(String(l.name)) ? "LEFTOVER " : "LEFTOVERBAD ") + JSON.stringify(String(l.name))); });
print("LOCALSERVERS " + db.servers.countDocuments(local));
db.servers.find(local, { projectKey: 1, identifier: 1, containerId: 1 }).forEach((s) => {
  if (typeof s.containerId === "string") print("CONTAINER " + s.containerId);
  print("SERVERFOLDER " + JSON.stringify(s.projectKey + "-" + s.identifier) + " " + JSON.stringify(String(s.identifier)));
});
db.backups.find(Object.assign({ status: "completed" }, local), { path: 1 }).forEach((b) => print((plain(String(b.path)) ? "BACKUP " : "BACKUPBAD ") + JSON.stringify(String(b.path))));
db.installedmodules.find({ type: "docker" }).forEach((m) => {
  const man = m.manifest || {}; const d = man.docker || {}; const id = man.id || m.moduleId;
  // The ref the panel makes the container from (module-manager resolveModuleImage).
  const ref = d.image ? (d.image.includes(":") ? d.image.split(":")[0] : d.image) + ":latest"
    : d.build ? "aethera-mod-" + id + ":" + man.version : "-";
  print("MODULE " + m.moduleId + " " + ref);
  Object.keys(d.volumes || {}).forEach((v) => print("VOLUME aethera-mod-" + id + "-" + v));
});
const ident = db.panelidentities.findOne({}, { generation: 1 });
print("GENERATION " + (ident ? ident.generation : 0));
print("JOBS " + (db.asyncjobs.countDocuments({ status: { $in: ["pending", "running"] } }) +
  db.installedmodules.countDocuments({ status: { $in: ["installing", "updating", "uninstalling"] } })));
// Server moves (server-move.service activeMoveCount, movesAwaitingConfirmation).
// The filter below is MOVES_IN_FLIGHT (db/models/server-move): the same, test-pinned.
const revoked = db.nodes.find({ state: "revoked" }, { _id: 1 }).toArray().map((n) => n._id.toString());
print("MOVES " +
  (db.servermoves.countDocuments({ $or: [{ state: { $in: ["moving", "reverting", "confirming"] }, waitingFor: null, error: null }, { targetBackupsMoving: { $exists: true } }] }) +
   db.hostemptyruns.countDocuments({ state: { $in: ["running", "stopping", "confirming"] } })) + " " +
  (db.servermoves.countDocuments({ $or: [{ state: "confirming" }, { state: { $in: ["moved", "reverted"] } },
    { state: "failed", asideOnTarget: true }, { pending: { $ne: [] } }] }) +
   db.hostemptyruns.countDocuments({ from: { $nin: revoked }, state: { $in: ["stopped", "done", "interrupted", "confirming"] },
     items: { $elemMatch: { kind: "backup", state: "moved", removed: { $ne: true } } } })));
const now = new Date();
const expiries = db.userfiles.find({ expiresAt: { $gt: now } }, { expiresAt: 1 }).toArray().map((f) => f.expiresAt.getTime());
print("UPLOADS " + expiries.length);
print("COUNTS " + JSON.stringify({
  users: db.users.countDocuments(), roles: db.roles.countDocuments(), projects: db.projects.countDocuments(),
  servers: db.servers.countDocuments(), blueprints: db.blueprints.countDocuments(), backups: db.backups.countDocuments(),
  userFiles: expiries.length, nodes: db.nodes.countDocuments({ state: "active" }),
  modules: db.installedmodules.countDocuments(), userFileExpiries: expiries,
}));
'

MARK_JS='
const r = db.panelmoves.updateOne({ key: "panel" }, { $set: { exported: { bundleId: process.env.AETHERA_BUNDLE_ID, at: new Date() } } });
print(r.matchedCount === 1 ? "MARKED" : "NOTMARKED");
'

# A JSON string as the survey prints it, back to text. The survey prints
# only names without control characters here, so the only escapes are \" and \\.
json_text() {
  local s="$1"
  [[ "$s" =~ ^\"(([^\"\\]|\\[\"\\])*)\"$ ]] || return 1
  s="${BASH_REMATCH[1]}"
  s="${s//\\\"/\"}"; s="${s//\\\\/\\}"
  printf '%s' "$s"
}

# Survey results
PREPARED_SERVERS=""; PREPARED_ADDRESS=""; PANEL_VERSION=""; LOCAL_SERVERS=0; GENERATION=0; JOBS=0; UPLOADS=0; COUNTS_JSON=""
MOVES_ACTIVE=0; MOVES_WAITING=0
LEFTOVERS=(); SERVER_CONTAINERS=(); SERVER_FOLDERS=(); BACKUP_PATHS=(); MODULES=(); MODULE_REFS=(); MODULE_VOLUMES=()
SURVEY_PROBLEMS=()

survey() {
  local out line word rest name a b
  out="$(mongo_eval "$SURVEY_JS")" || die "Could not read the panel's database"
  LEFTOVERS=(); SERVER_CONTAINERS=(); SERVER_FOLDERS=(); BACKUP_PATHS=(); MODULES=(); MODULE_REFS=(); MODULE_VOLUMES=()
  SURVEY_PROBLEMS=()
  while IFS= read -r line; do
    word="${line%% *}"; rest="${line#* }"
    case "$word" in
      PREPARED)
        if [ "$rest" = "none" ]; then PREPARED_SERVERS=""; PREPARED_ADDRESS=""
        else PREPARED_SERVERS="${rest%% *}"; PREPARED_ADDRESS="${rest#* }"; fi ;;
      PANELVERSION) [[ "$rest" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] && PANEL_VERSION="$rest" ;;
      LEFTOVER)
        if name="$(json_text "$rest")" && [[ "$name" != */* ]] && [ "$name" != "." ] && [ "$name" != ".." ] && [ -n "$name" ]; then
          LEFTOVERS+=("$name")
        else
          SURVEY_PROBLEMS+=("A folder chosen to travel has a name that cannot travel: $rest")
        fi ;;
      LEFTOVERBAD) SURVEY_PROBLEMS+=("A folder chosen to travel has a control character (a line break?) in its name: $rest") ;;
      BACKUPBAD) SURVEY_PROBLEMS+=("A recorded backup has a control character (a line break?) in its path: $rest") ;;
      LOCALSERVERS) [[ "$rest" =~ ^[0-9]+$ ]] && LOCAL_SERVERS="$rest" ;;
      CONTAINER) [[ "$rest" =~ ^[a-f0-9]{12,64}$ ]] && SERVER_CONTAINERS+=("$rest") ;;
      SERVERFOLDER)
        a="$(json_text "${rest%% *}" || true)"; b="$(json_text "${rest#* }" || true)"
        SERVER_FOLDERS+=("$a|$b") ;;
      BACKUP)
        if name="$(json_text "$rest")"; then BACKUP_PATHS+=("$name")
        else SURVEY_PROBLEMS+=("A recorded backup has a path that cannot be read: $rest"); fi ;;
      MODULE)
        local id="${rest%% *}" ref="${rest#* }"
        [[ "$id" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || die "Not a module id: $id"
        [ "$ref" = "-" ] || { [[ "$ref" =~ ^[A-Za-z0-9][A-Za-z0-9._/:@-]*$ ]] && [[ "$ref" != *..* ]]; } || die "Not a module image: $ref"
        MODULES+=("$id"); MODULE_REFS+=("$ref") ;;
      VOLUME)
        [[ "$rest" =~ ^aethera-mod-[A-Za-z0-9_.-]+$ ]] || die "Not a module volume: $rest"
        MODULE_VOLUMES+=("$rest") ;;
      GENERATION) [[ "$rest" =~ ^[0-9]+$ ]] && GENERATION="$rest" ;;
      JOBS) [[ "$rest" =~ ^[0-9]+$ ]] && JOBS="$rest" ;;
      MOVES)
        read -r a b <<< "$rest"
        [[ "$a" =~ ^[0-9]+$ ]] && [[ "$b" =~ ^[0-9]+$ ]] || die "Could not read the server moves"
        MOVES_ACTIVE="$a"; MOVES_WAITING="$b" ;;
      UPLOADS) [[ "$rest" =~ ^[0-9]+$ ]] && UPLOADS="$rest" ;;
      COUNTS) COUNTS_JSON="$rest" ;;
    esac
  done <<< "$out"
  [ -n "$COUNTS_JSON" ] || die "Could not count what is in the panel's database"
}

# Server moves between hosts: none under way, none waiting for a confirmation.
check_moves() {
  [ "$MOVES_ACTIVE" = 0 ] ||
    die "Servers are moving between hosts, or a host is being emptied: wait until that has finished (Admin → Nodes)"
  [ "$MOVES_WAITING" = 0 ] ||
    die "$MOVES_WAITING server move(s) wait for their confirmation: confirm or cancel them first (Admin → Nodes)"
}

# What travels, decided from the survey: the volumes, the list of places
# (SELECT), the helper's mounts (MOUNTS), the module images (IMG_*), and
# every reason something cannot travel (PROBLEMS).
VOLUMES=(); MOUNTS=(); PROBLEMS=(); IMG_IDS=(); IMG_IMAGEIDS=(); IMG_REFS=(); IMG_BYTES=0
plan() { # plan SELECT_FILE INCLUDE_LOCAL MONGO_VOLUME
  local select="$1" include_local="$2" v p rel i ref iid size pair a b
  VOLUMES=("$3"); MOUNTS=(); PROBLEMS=("${SURVEY_PROBLEMS[@]+"${SURVEY_PROBLEMS[@]}"}")
  IMG_IDS=(); IMG_IMAGEIDS=(); IMG_REFS=(); IMG_BYTES=0
  : > "$select"
  for v in "${MODULE_VOLUMES[@]+"${MODULE_VOLUMES[@]}"}"; do
    if volume_exists "$v"; then VOLUMES+=("$v"); else warn "The module volume $v does not exist: nothing to take along"; fi
  done
  MOUNTS+=(-v "$INSTALL_DIR:/src/install:ro")
  for v in "${VOLUMES[@]}"; do MOUNTS+=(-v "$v:/src/vol/$v:ro"); echo "vol/$v" >> "$select"; done
  if [ -d "$DATA_DIR" ]; then MOUNTS+=(-v "$DATA_DIR:/src/data:ro"); fi
  if [ -d "$BACKUP_DIR" ]; then MOUNTS+=(-v "$BACKUP_DIR:/src/backup:ro"); fi
  if [ -d "$UPLOAD_DIR" ]; then
    MOUNTS+=(-v "$UPLOAD_DIR:/src/upload:ro"); echo "upload" >> "$select"
  elif [ "$UPLOADS" -gt 0 ]; then
    PROBLEMS+=("The upload folder $UPLOAD_DIR is missing, and $UPLOADS upload(s) are recorded")
  fi
  if [ "$include_local" = 1 ]; then
    if [ -d "$DATA_DIR" ]; then echo "data" >> "$select"; else PROBLEMS+=("The data folder $DATA_DIR is missing"); fi
    if [ -d "$BACKUP_DIR" ]; then echo "backup" >> "$select"
    elif [ "${#BACKUP_PATHS[@]}" -gt 0 ]; then PROBLEMS+=("The backup folder $BACKUP_DIR is missing, and backups are recorded"); fi
    for pair in "${SERVER_FOLDERS[@]+"${SERVER_FOLDERS[@]}"}"; do
      a="${pair%%|*}"; b="${pair#*|}"
      if ! { [ -n "$a" ] && [ -d "$DATA_DIR/$a" ]; } && ! { [ -n "$b" ] && [ -d "$DATA_DIR/$b" ]; }; then
        warn "The server folder $a is not in $DATA_DIR (a server that never ran?)"
      fi
    done
  else
    for p in "${LEFTOVERS[@]+"${LEFTOVERS[@]}"}"; do
      if [ -d "$DATA_DIR/$p" ]; then echo "data/$p" >> "$select"
      else PROBLEMS+=("The folder $p, chosen to travel, is not in $DATA_DIR"); fi
    done
    for p in "${BACKUP_PATHS[@]+"${BACKUP_PATHS[@]}"}"; do
      case "$p" in
        "$BACKUP_DIR"/*) rel="${p#"$BACKUP_DIR"/}" ;;
        *) PROBLEMS+=("A recorded backup is outside the backup folder $BACKUP_DIR: $p"); continue ;;
      esac
      if [[ "/$rel/" == *"/../"* ]] || [[ "/$rel/" == *"/./"* ]]; then
        PROBLEMS+=("A recorded backup has a path that cannot travel: $p"); continue
      fi
      if [ -f "$BACKUP_DIR/$rel" ]; then echo "backup/$rel" >> "$select"
      else PROBLEMS+=("A recorded backup file is missing: $p"); fi
    done
  fi
  # The module images: the one each module's container runs, under the ref
  # it was made from (without a container: the one the panel's ref points
  # to), saved by its id.
  local cref
  for i in "${!MODULES[@]}"; do
    ref="${MODULE_REFS[$i]}"
    [ "$ref" = "-" ] && continue
    iid="$(docker inspect -f '{{.Image}}' "aethera-mod-${MODULES[$i]}" 2>/dev/null || true)"
    cref="$(docker inspect -f '{{.Config.Image}}' "aethera-mod-${MODULES[$i]}" 2>/dev/null || true)"
    if [ -n "$iid" ] && [[ "$cref" =~ ^[a-z0-9][a-z0-9._/:-]*:[A-Za-z0-9._-]+$ ]] && [[ "$cref" != *..* ]]; then ref="$cref"; fi
    [ -n "$iid" ] || iid="$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null || true)"
    if [[ "$iid" =~ ^sha256:[a-f0-9]{64}$ ]] && size="$(docker image inspect -f '{{.Size}}' "$iid" 2>/dev/null)"; then
      IMG_IDS+=("${MODULES[$i]}"); IMG_IMAGEIDS+=("$iid"); IMG_REFS+=("$ref")
      IMG_BYTES=$(( IMG_BYTES + size ))
    else
      warn "The image of module ${MODULES[$i]} ($ref) is not on this machine: the restore pulls or rebuilds it, and its version may change."
    fi
  done
  sort -u -o "$select" "$select"
}

free_bytes() { df -PB1 "$1" | awk 'NR == 2 { print $4 }'; }

cmd_export() {
  local include_local=0 out="" a
  while [ $# -gt 0 ]; do
    a="$1"; shift
    case "$a" in
      --include-local-servers) include_local=1 ;;
      --out) out="${1:-}"; shift || true ;;
      --yes) ASSUME_YES=1 ;;
      --generate-passphrase) GENERATE_PASSPHRASE=1 ;;
      *) die "Unknown option: $a" ;;
    esac
  done
  if [ "$GENERATE_PASSPHRASE" = 1 ]; then
    # Said now, before anything is checked or stopped.
    [ -z "${AETHERA_PASSPHRASE_FD:-}" ] ||
      die "--generate-passphrase makes the passphrase: do not give one through AETHERA_PASSPHRASE_FD as well"
    have_tty || die "$NO_TERMINAL_FOR_GENERATED"
  fi
  require_root "sudo bash aethera-migrate.sh export"
  local self; self="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || true)"
  [ -n "$self" ] && [ -f "$self" ] || die "Run this script from its file: sudo bash aethera-migrate.sh export"
  local self_sum; self_sum="$(sha256sum "$self" | cut -c1-64)"
  local start_dir; start_dir="$(pwd)"
  need_docker
  gpg_setup
  locate_install
  cd "$INSTALL_DIR"
  compose_setup
  container_exists aethera-app || die "The panel's container aethera-app is not on this machine"
  container_running aethera-mongo || die "The panel's database (aethera-mongo) must be running"
  HELPER_IMAGE="$(docker inspect -f '{{.Image}}' aethera-mongo)"

  local DATA_DIR BACKUP_DIR UPLOAD_DIR
  DATA_DIR="$(app_folder AETHERA_DATA_DIR /app/.aethera/run)"
  BACKUP_DIR="$(app_folder AETHERA_BACKUP_DIR /app/.aethera/backup)"
  UPLOAD_DIR="$(app_folder AETHERA_WORLD_UPLOAD_DIR /app/.aethera/world_upload)"

  step "Reading what the move takes along..."
  survey
  [ -n "$PREPARED_SERVERS" ] || die "The move is not prepared: open Admin → System → Move this panel first"
  if [ "$LOCAL_SERVERS" -gt 0 ] && [ "$include_local" = 0 ]; then
    die "$LOCAL_SERVERS server(s) are on this machine: move them to a node first, or run with --include-local-servers"
  fi
  if [ "$PREPARED_SERVERS" = "include-local" ] && [ "$include_local" = 0 ]; then
    die "The move was prepared to take this machine's servers along: run with --include-local-servers"
  fi
  [ "$JOBS" = 0 ] || die "$JOBS job(s) are running: wait until they have finished"
  check_moves

  [ -n "$out" ] || out="${start_dir}/aethera-bundle-$(date -u +%Y%m%d-%H%M%S).aeb"
  case "$out" in /*) : ;; *) out="${start_dir}/${out}" ;; esac
  is_safe_path "$out" || die "Not a path this tool can write the bundle to: $out"
  [ ! -e "$out" ] && [ ! -e "${out}.partial" ] || die "$out exists already"
  local out_dir; out_dir="$(dirname "$out")"
  [ -d "$out_dir" ] || die "The folder $out_dir does not exist"
  local d
  for d in "$DATA_DIR" "$BACKUP_DIR" "$UPLOAD_DIR"; do
    case "$out" in "$d"/*) die "The bundle cannot be written into $d, which it packs" ;; esac
  done

  local mongo_volume
  mongo_volume="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data/db"}}{{.Name}}{{end}}{{end}}' aethera-mongo)"
  [[ "$mongo_volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]+$ ]] || die "The database is not in a named volume"

  # Everything that travels is checked now, before anything stops.
  local plan_dir select
  new_tmp plan_dir; select="$plan_dir/select"
  plan "$select" "$include_local" "$mongo_volume"
  local check line bytes=0
  check="$(helper "${MOUNTS[@]}" -v "$select:/work/select:ro" -- "$CHECK_SCRIPT")" || die "Could not look through what travels. Nothing was stopped."
  while IFS= read -r line; do
    case "$line" in
      BAD\ *) PROBLEMS+=("Cannot travel (a line break in its name, a device, a pipe, or a setuid file): ${line#BAD }") ;;
      BYTES\ *) [[ "${line#BYTES }" =~ ^[0-9]+$ ]] && bytes="${line#BYTES }" ;;
    esac
  done <<< "$check"
  if [ "${#PROBLEMS[@]}" -gt 0 ]; then
    err "These cannot travel:"
    local p; for p in "${PROBLEMS[@]}"; do err "  • $p"; done
    die "Nothing was stopped. Fix the above (or prepare the move again without it), then run the export again."
  fi
  local need=$(( bytes + 2 * IMG_BYTES + SPARE_BYTES )) free
  free="$(free_bytes "$out_dir")"
  [ "$free" -ge "$need" ] ||
    die "Not enough free space in $out_dir for the bundle: about $(( need / 1048576 )) MB needed, $(( free / 1048576 )) MB free. Nothing was stopped."

  echo ""
  step "The export"
  echo "  • stops the panel, its database, its modules$( [ -f "$TUNNEL_FILE" ] && printf ', its tunnel')$( [ "$include_local" = 1 ] && printf ' and the servers of this machine')"
  if [ "$GENERATE_PASSPHRASE" = 1 ]; then
    echo "  • writes one bundle, encrypted with a passphrase made for you (shown once, write it down): $out"
  else
    echo "  • writes one bundle, encrypted with a passphrase you choose (or Enter: one is made for you): $out"
  fi
  echo "  • deletes nothing; this panel stays stopped (to go back: sudo bash aethera-migrate.sh resume)"
  echo "  • servers on nodes keep running"
  confirm "Go on?" || die "Nothing was changed"
  read_passphrase 1

  local work; new_tmp work "$out_dir"
  local stopped_list="$INSTALL_DIR/$WORK_NAME/stopped"
  mkdir -p "$INSTALL_DIR/$WORK_NAME" "$work/meta" "$work/images"
  touch "$stopped_list"

  # From here a failure says how to go back.
  ON_FAIL="❌  The export stopped half way. Nothing was deleted and no bundle was written.
    To start this panel again: cd $INSTALL_DIR && $(compose_line) up -d"
  step "Stopping the panel..."
  docker stop aethera-app >/dev/null 2>&1 || true
  local bundle_id; bundle_id="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  [ "$(mongo_eval "$MARK_JS" "AETHERA_BUNDLE_ID=$bundle_id")" = "MARKED" ] || die "Could not mark the database for the bundle"
  ON_FAIL="❌  The export stopped half way. Nothing was deleted and no bundle was written.
    To go back to this panel: sudo bash aethera-migrate.sh resume   (in $INSTALL_DIR)"

  # Again, now that nothing changes any more.
  survey
  [ "$JOBS" = 0 ] || die "$JOBS job(s) are running: they started after the check. Go back (below), wait until they have finished, then export again."
  check_moves
  plan "$select" "$include_local" "$mongo_volume"
  if [ "${#PROBLEMS[@]}" -gt 0 ]; then
    for p in "${PROBLEMS[@]}"; do err "  • $p"; done
    die "These cannot travel any more"
  fi

  local mongo_version mongo_image
  mongo_version="$(docker exec aethera-mongo mongod --version 2>/dev/null | sed -n 's/^db version v\([0-9.]*\).*/\1/p' | head -n1)"
  [[ "$mongo_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Could not tell the database's version"
  mongo_image="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$HELPER_IMAGE" | grep -m1 '^mongo@' || true)"
  [ -n "$mongo_image" ] || mongo_image="mongo:${mongo_version}"

  local panel_ref panel_repo panel_image app_image_id
  panel_ref="$(docker inspect -f '{{.Config.Image}}' aethera-app)"
  panel_repo="${panel_ref%:*}"
  app_image_id="$(docker inspect -f '{{.Image}}' aethera-app)"
  panel_image="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$app_image_id" | grep -m1 "^${panel_repo}@" || true)"
  [ -n "$panel_image" ] || { warn "The panel's image has no digest: the restore pulls ${panel_ref}"; panel_image="$panel_ref"; }

  step "Stopping the modules$( [ "$include_local" = 1 ] && printf ' and the servers of this machine'), the database and the tunnel..."
  # Added to, never emptied: resume starts what any export stopped.
  local id
  for id in $(docker ps -q --filter label=aethera.type=module); do
    docker stop "$id" >/dev/null
    grep -qx "$id" "$stopped_list" || echo "$id" >> "$stopped_list"
  done
  if [ "$include_local" = 1 ]; then
    for id in "${SERVER_CONTAINERS[@]+"${SERVER_CONTAINERS[@]}"}"; do
      if container_running "$id"; then
        docker stop "$id" >/dev/null
        grep -qx "$id" "$stopped_list" || echo "$id" >> "$stopped_list"
      fi
    done
  fi
  "${COMPOSE[@]}" stop -t 60 >/dev/null 2>&1 || true
  container_running aethera-mongo && die "The database did not stop"
  local code; code="$(docker inspect -f '{{.State.ExitCode}}' aethera-mongo 2>/dev/null || echo unknown)"
  [ "$code" = 0 ] || die "The database did not stop cleanly (exit code $code): see docker logs aethera-mongo"

  # The module images travel in the bundle, saved by id: they carry no names.
  local i
  for i in "${!IMG_IDS[@]}"; do
    step "Saving the image of module ${IMG_IDS[$i]} (${IMG_REFS[$i]})..."
    docker save -o "$work/images/${IMG_IDS[$i]}.tar" "${IMG_IMAGEIDS[$i]}" || die "Could not save the image of module ${IMG_IDS[$i]}"
  done
  if [ "${#IMG_IDS[@]}" -gt 0 ]; then MOUNTS+=(-v "$work/images:/src/image:ro"); echo "image" >> "$select"; fi

  step "Listing what the bundle holds..."
  helper "${MOUNTS[@]}" -v "$work/meta:/src/meta" -v "$select:/work/select:ro" -- "$LIST_SCRIPT" || die "Could not list the files to take along"
  local total files
  total="$(awk '{ s += $3 } END { printf "%.0f", s }' "$work/meta/PIECES")"
  files="$(awk '{ s += $2 } END { printf "%.0f", s }' "$work/meta/PIECES")"
  need=$(( total + files * 1024 + SPARE_BYTES ))
  free="$(free_bytes "$out_dir")"
  [ "$free" -ge "$need" ] ||
    die "Not enough free space in $out_dir for the bundle: about $(( need / 1048576 )) MB needed, $(( free / 1048576 )) MB free."

  local created; created="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '%s\n' "$COUNTS_JSON" > "$work/meta/counts.json"
  {
    echo "format=$BUNDLE_FORMAT"
    echo "created=$created"
    echo "bundle_id=$bundle_id"
    echo "migrate_sha256=$self_sum"
    echo "panel_version=${PANEL_VERSION:--}"
    echo "panel_image=$panel_image"
    echo "panel_ref=$panel_ref"
    echo "generation=$GENERATION"
    echo "install_dir=$INSTALL_DIR"
    echo "compose_project=$PROJECT"
    echo "data_dir=$DATA_DIR"
    echo "backup_dir=$BACKUP_DIR"
    echo "upload_dir=$UPLOAD_DIR"
    echo "mongo_version=$mongo_version"
    echo "mongo_image=$mongo_image"
    echo "mongo_volume=$mongo_volume"
    echo "include_local_servers=$include_local"
    echo "tunnel=$( [ -f "$TUNNEL_FILE" ] && echo 1 || echo 0)"
    echo "volumes=${VOLUMES[*]}"
    echo "module_images=${IMG_IDS[*]+"${IMG_IDS[*]}"}"
    for i in "${!IMG_IDS[@]}"; do echo "module_image.${IMG_IDS[$i]}=${IMG_IMAGEIDS[$i]} ${IMG_REFS[$i]}"; done
    echo "pieces=$(awk '{ printf "%s%s", (NR > 1 ? " " : ""), $1 }' "$work/meta/PIECES")"
  } > "$work/meta/MANIFEST"

  step "Writing the bundle..."
  PARTIAL="${out}.partial"
  helper "${MOUNTS[@]}" -v "$work/meta:/src/meta:ro" -- '
set -eu
cd /src
tar --numeric-owner --format=posix --hard-dereference --no-unquote --verbatim-files-from \
  -cf - meta/MANIFEST meta/SHA256SUMS meta/PIECES meta/counts.json -T /src/meta/.list
' | encrypt_to "$PARTIAL" || die "Could not write the bundle"
  mv -T "$PARTIAL" "$out" || die "Could not put the bundle at $out"
  PARTIAL="$out"

  step "Reading the bundle back to check it..."
  local readback; new_tmp readback
  verify_stream "$out" "$readback" >/dev/null || die "The bundle does not read back as written"
  PARTIAL=""
  ON_FAIL=""
  rm -rf "$work"

  echo ""
  info "✅  The bundle is written and checked: $out ($(du -h "$out" | cut -f1))"
  info "    SHA-256 of the file (to check the copy): $(sha256sum "$out" | cut -c1-64)"
  info "    This panel stays stopped. Nothing was deleted."
  echo ""
  step "Next"
  echo "  1. Copy the bundle to the new machine, by your own means, into a folder only root can write (e.g. /root)."
  echo "  2. There, run the restore command Admin → System → Move this panel showed (install.sh of version ${PANEL_VERSION:-this}, with --restore <bundle>)."
  echo "     The installation is restored to the same path as here: $INSTALL_DIR"
  echo "  3. To go back instead (only while the whole new installation is stopped): sudo bash aethera-migrate.sh resume"
  echo "  4. Delete the bundle, or keep it offline, once the move is done or given up: restored again later, it would take the nodes (its generation comes from the clock)."
}

# ══════════════════════════════════════════════
# restore
# ══════════════════════════════════════════════

manifest_get() { grep -E "^$2=" "$1" | head -n1 | cut -d= -f2- || true; }

RESTORE_JS='
const env = process.env;
const move = db.panelmoves.findOne({ key: "panel" }) || {};
if (!move.exported || move.exported.bundleId !== env.AETHERA_BUNDLE_ID) {
  print("NOTBUNDLE"); quit(3);
}
const counts = JSON.parse(env.AETHERA_COUNTS);
const now = {
  users: db.users.countDocuments(), roles: db.roles.countDocuments(), projects: db.projects.countDocuments(),
  servers: db.servers.countDocuments(), blueprints: db.blueprints.countDocuments(), backups: db.backups.countDocuments(),
  nodes: db.nodes.countDocuments({ state: "active" }), modules: db.installedmodules.countDocuments(),
};
const differ = Object.keys(now).filter((k) => now[k] !== counts[k]);
if (differ.length) { print("COUNTSDIFFER " + differ.join(",")); quit(4); }
// The newest restore is always above every copy before it: the generation is
// at least the time in seconds, so a second restore of the same bundle wins.
const ident = db.panelidentities.findOne({}, { generation: 1 });
const from = ident ? ident.generation : 1;
const to = ident ? Math.max(from + 1, Math.floor(Date.now() / 1000)) : 1;
if (ident) db.panelidentities.updateOne({ _id: ident._id, generation: from }, { $set: { generation: to } });
const p = move.prepared;
const address = p && p.address && p.address.mode === "new" && typeof p.address.url === "string" ? p.address.url : "";
const pieces = env.AETHERA_PIECES.split("\n").filter((l) => l.trim()).map((l) => {
  const [piece, files, bytes, missing] = l.trim().split(/\s+/);
  return { piece, files: Number(files), bytes: Number(bytes), missing: Number(missing) };
});
const at = new Date();
db.panelmoves.updateOne({ key: "panel" }, { $set: {
  restore: {
    at, bundleId: env.AETHERA_BUNDLE_ID, bundleCreatedAt: new Date(env.AETHERA_CREATED),
    panelVersion: env.AETHERA_PANEL_VERSION, fromGeneration: from, generation: to,
    includeLocalServers: env.AETHERA_INCLUDE_LOCAL === "1", localHostOff: env.AETHERA_LOCAL_OFF === "1",
    counts, pieces, images: env.AETHERA_IMAGES ? env.AETHERA_IMAGES.split(" ") : [],
    repairs: null, endedAt: null, endedBy: null,
  },
  maintenance: { since: at, reason: "restored", by: null },
  // The old move is over here: nothing of it is offered or announced again.
  prepared: null,
  exported: null,
} });
print("ADDRESS " + (address || "-"));
print("GENERATION " + from + " " + to);
'

# An image tar of the bundle, before it is loaded: plain member names, each
# once; a manifest.json with exactly one image and no names; an index.json
# with one image (and maybe artifacts about it) and no names; no names in
# repositories. Prints OK, NAMED, or what else is wrong. Loading it must then
# say exactly the one image id: that is the check that stops any name.
IMAGE_CHECK_SCRIPT='set -eu
t="/img/$AETHERA_IMAGE_FILE"
tar -tf "$t" > /tmp/names
if grep -Ev "^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*/?$" /tmp/names | grep -q .; then echo BADNAME; exit 0; fi
if LC_ALL=C sort /tmp/names | uniq -d | grep -q .; then echo DUPLICATE; exit 0; fi
grep -qx manifest.json /tmp/names || { echo NOMANIFEST; exit 0; }
tar -xOf "$t" manifest.json > /tmp/manifest.json
if grep -qx index.json /tmp/names; then tar -xOf "$t" index.json > /tmp/index.json; fi
if grep -qx repositories /tmp/names; then tar -xOf "$t" repositories > /tmp/repositories; fi
exec mongosh --nodb --quiet --norc --eval "$AETHERA_JS"'

IMAGE_CHECK_JS='
const fs = require("fs");
const read = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
const named = (tags) => tags !== undefined && tags !== null && !(Array.isArray(tags) && tags.length === 0);
let verdict = "OK";
try {
  const m = read("/tmp/manifest.json");
  if (!Array.isArray(m) || m.length !== 1) verdict = "NOTONE";
  for (const e of Array.isArray(m) ? m : []) if (named(e && e.RepoTags)) verdict = "NAMED";
  const ix = read("/tmp/index.json");
  if (ix !== null) {
    const list = ix && Array.isArray(ix.manifests) ? ix.manifests : null;
    // Besides the image, Docker may write artifacts about it (a build
    // attestation, marked by artifactType): they are no image of their own.
    const images = (list || []).filter((d) => !(d && typeof d.artifactType === "string" && d.artifactType !== ""));
    if (!list || images.length !== 1) { if (verdict === "OK") verdict = "NOTONE"; }
    for (const d of list || []) {
      const a = (d && d.annotations) || {};
      if (a["io.containerd.image.name"] || a["org.opencontainers.image.ref.name"]) verdict = "NAMED";
    }
  }
  const r = read("/tmp/repositories");
  if (r !== null && (typeof r !== "object" || Object.keys(r).length > 0)) verdict = "NAMED";
} catch (e) {
  verdict = "BROKEN";
}
print(verdict);
'

# A module image name the restore takes: the module's own built name, or a
# pulled one that is none of the images this installation runs on.
valid_module_ref() { # valid_module_ref MODULE REF PANEL_REF
  local module="$1" ref="$2" repo
  [[ "$ref" =~ ^[a-z0-9][a-z0-9._/:-]*:[A-Za-z0-9._-]+$ ]] && [[ "$ref" != *..* ]] || return 1
  repo="${ref%:*}"
  case "$repo" in
    aethera-mod-"$module") return 0 ;;
    aethera-mod-*) return 1 ;;
    mongo|*/mongo|*/mongo/*|*cloudflared*|*aethera-runner*|*aethera-next*) return 1 ;;
  esac
  [ "$repo" != "${3%:*}" ] || return 1
  return 0
}

# CloudNet runs plugins from the internet. Beside a panel that is safe only
# with the walls of a node that was installed there for it (its role names it
# "local"). Any other CloudNet of this machine's could reach the panel and its
# database.
open_cloudnet_here() {
  local role=/etc/aethera-runner/role unit=/etc/systemd/system/cloudnet.service
  if [ -e "$role" ] && grep -qx local "$role"; then return 1; fi
  { [ -e "$role" ] && grep -qx cloudnet "$role"; } || [ -e "$unit" ]
}

cmd_restore() {
  local bundle="" a
  while [ $# -gt 0 ]; do
    a="$1"; shift
    case "$a" in
      --yes) ASSUME_YES=1 ;;
      -*) die "Unknown option: $a" ;;
      *) [ -z "$bundle" ] || die "One bundle only"; bundle="$a" ;;
    esac
  done
  require_root "sudo bash install.sh --restore <bundle-file>"
  [ -n "$bundle" ] || die "Usage: sudo bash install.sh --restore <bundle-file>"
  [ -f "$bundle" ] || die "No such file: $bundle"
  bundle="$(readlink -f "$bundle")"
  # The bundle is read twice (checked, then unpacked): no one but root may change it in between.
  root_only "$bundle" ||
    die "The bundle $bundle, or a folder above it, can be changed by a user other than root: only root can change a bundle that is restored. Move it, e.g.: sudo mv $bundle /root/"
  need_docker
  ! open_cloudnet_here ||
    die "CloudNet runs on this machine, and nothing would keep it away from the panel and its database. Move the panel to another machine, or remove CloudNet first (a node of a panel: on its page there, Remove) and add it again from the panel. Nothing was changed."
  gpg_setup

  # The helper first: the MongoDB image the panel uses.
  step "Getting the database image..."
  docker pull -q mongo:7 >/dev/null || die "Could not pull mongo:7"
  HELPER_IMAGE="mongo:7"

  read_passphrase 0

  step "Reading the bundle and checking every file in it..."
  local staged; new_tmp staged
  local verified
  verified="$(verify_stream "$bundle" "$staged")" ||
    die "The bundle is refused: the passphrase is wrong, or the bundle was changed or is damaged. Nothing was changed."
  info "${verified#VERIFIED } files checked."

  local M="$staged/meta/MANIFEST"
  local format; format="$(manifest_get "$M" format)"
  [ "$format" = "$BUNDLE_FORMAT" ] ||
    die "This bundle is of format ${format:-unknown}, this restore reads format ${BUNDLE_FORMAT}: use install.sh of the panel's version"
  local bundle_id created panel_version panel_image panel_ref install_dir project data_dir backup_dir upload_dir
  local mongo_version mongo_image mongo_volume include_local tunnel volumes module_images generation
  bundle_id="$(manifest_get "$M" bundle_id)";      created="$(manifest_get "$M" created)"
  panel_version="$(manifest_get "$M" panel_version)"; panel_image="$(manifest_get "$M" panel_image)"
  panel_ref="$(manifest_get "$M" panel_ref)";       install_dir="$(manifest_get "$M" install_dir)"
  project="$(manifest_get "$M" compose_project)";  data_dir="$(manifest_get "$M" data_dir)"
  backup_dir="$(manifest_get "$M" backup_dir)";    upload_dir="$(manifest_get "$M" upload_dir)"
  mongo_version="$(manifest_get "$M" mongo_version)"; mongo_image="$(manifest_get "$M" mongo_image)"
  mongo_volume="$(manifest_get "$M" mongo_volume)"; include_local="$(manifest_get "$M" include_local_servers)"
  tunnel="$(manifest_get "$M" tunnel)";            volumes="$(manifest_get "$M" volumes)"
  module_images="$(manifest_get "$M" module_images)"; generation="$(manifest_get "$M" generation)"

  [[ "$bundle_id" =~ ^[a-f0-9]{32}$ ]] || die "The bundle names no id"
  [[ "$created" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || die "The bundle names no time it was made"
  [[ "$panel_version" =~ ^([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?|-)$ ]] || die "The bundle names no panel version"
  for a in "$install_dir" "$data_dir" "$backup_dir" "$upload_dir"; do
    is_safe_path "$a" || die "The bundle names a path this restore does not take: $a"
    ! is_system_path "$a" || die "The bundle names a system folder this restore does not put anything into: $a"
  done
  [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "The bundle names no compose project"
  [[ "$mongo_volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]+$ ]] || die "The bundle names no database volume"
  [[ "$panel_image" =~ ^[A-Za-z0-9./:_@-]+$ ]] && [[ "$panel_ref" =~ ^[A-Za-z0-9./:_-]+$ ]] || die "The bundle names no panel image"
  [[ "$mongo_image" =~ ^[A-Za-z0-9./:_@-]+$ ]] || die "The bundle names no database image"
  [[ "$mongo_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "The bundle names no database version"
  [[ "$include_local" =~ ^[01]$ ]] && [[ "$tunnel" =~ ^[01]$ ]] || die "The bundle's settings are damaged"
  for a in $volumes; do
    [[ "$a" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]+$ ]] || die "The bundle names a volume this restore does not take: $a"
  done
  # Every line of the list of pieces is a name and two numbers.
  local line
  while IFS= read -r line; do
    [[ "$line" =~ ^(install|data|backup|upload|volume:[A-Za-z0-9][A-Za-z0-9_.-]+|image:[a-z0-9][a-z0-9_-]{0,62})\ [0-9]{1,15}\ [0-9]{1,18}$ ]] ||
      die "The bundle's list of pieces is damaged: refused. Nothing was changed."
  done < "$staged/meta/PIECES"
  local image_lines=() iid ref
  for a in $module_images; do
    [[ "$a" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || die "The bundle names a module image this restore does not take: $a"
    line="$(manifest_get "$M" "module_image.$a")"
    iid="${line%% *}"; ref="${line#* }"
    [[ "$iid" =~ ^sha256:[a-f0-9]{64}$ ]] || die "The bundle names no image id for module $a"
    valid_module_ref "$a" "$ref" "$panel_ref" || die "The bundle names an image for module $a that this restore does not take: $ref"
    image_lines+=("$a $iid $ref")
  done

  # Nothing that is here already is replaced.
  [ ! -e "$install_dir/.env" ] || die "$install_dir/.env exists: this machine has an installation there already"
  container_exists aethera-app && die "A container aethera-app exists on this machine already"
  container_exists aethera-mongo && die "A container aethera-mongo exists on this machine already"
  for a in $volumes; do
    volume_exists "$a" && die "The volume $a exists on this machine already"
  done
  local runner_here=0
  container_exists "$RUNNER_CONTAINER" && runner_here=1
  if [ "$runner_here" = 1 ] && [ "$include_local" = 1 ]; then
    die "A runner runs on this machine, and the bundle carries the old machine's servers: move the panel to a machine without one, or move the servers to nodes first"
  fi
  local clash
  clash="$(cut -c67- "$staged/meta/SHA256SUMS" | while IFS= read -r p; do
    case "$p" in
      install/*) t="$install_dir/${p#install/}" ;;
      data/*) t="$data_dir/${p#data/}" ;;
      backup/*) t="$backup_dir/${p#backup/}" ;;
      upload/*) t="$upload_dir/${p#upload/}" ;;
      *) continue ;;
    esac
    if [ -e "$t" ] || [ -L "$t" ]; then printf '%s\n' "$t"; fi
  done | head -n 3)"
  [ -z "$clash" ] || die "Files of the bundle exist on this machine already, for example: $clash"

  # The same database series: a MongoDB of another one does not open these files.
  step "Getting the database version of the bundle ($mongo_version)..."
  local db_image="mongo:7"
  if [[ "$mongo_image" == mongo@sha256:* ]] && docker pull -q "$mongo_image" >/dev/null 2>&1; then db_image="$mongo_image"; fi
  local have_mongo
  have_mongo="$(docker run --rm --network none --entrypoint mongod "$db_image" --version 2>/dev/null | sed -n 's/^db version v\([0-9.]*\).*/\1/p' | head -n1)"
  [ "${have_mongo%.*}" = "${mongo_version%.*}" ] ||
    die "The bundle's database is MongoDB ${mongo_version}; this machine's is ${have_mongo:-unknown}. This restore cannot run it."

  echo ""
  step "The restore"
  echo "  • installs Aethera ${panel_version} in $install_dir, with the bundle's settings, database and files"
  echo "  • starts the panel in maintenance; its report is in Admin → System → Move this panel"
  [ "$runner_here" = 1 ] && echo "  • a runner runs on this machine: the panel's own host is switched off, and the runner talks to the panel inside Docker"
  [ "$tunnel" = 1 ] && echo "  • starts the tunnel: the panel keeps its address"
  confirm "Go on?" || die "Nothing was changed"

  [ "$db_image" = "mongo:7" ] || docker tag "$db_image" mongo:7

  step "Getting the panel's image (${panel_version})..."
  docker pull -q "$panel_image" >/dev/null || die "Could not get the panel's image $panel_image"
  [ "$panel_image" = "$panel_ref" ] || docker tag "$panel_image" "$panel_ref"

  # From here a failure says exactly what to remove.
  local remove="❌  The restore did not finish. To remove what it made before trying again:
    docker compose -p $project -f $install_dir/$COMPOSE_FILE down"
  [ -n "$volumes" ] && remove+="
    docker volume rm $volumes"
  remove+="
    rm -rf $install_dir"
  local placed
  placed="$(cut -c67- "$staged/meta/SHA256SUMS" | awk -F/ -v d="$data_dir" -v b="$backup_dir" -v u="$upload_dir" '
    $1 == "data" && NF > 1 { print d "/" $2 } $1 == "backup" && NF > 1 { print b "/" $2 } $1 == "upload" && NF > 1 { print u "/" $2 }' | sort -u)"
  while IFS= read -r p; do
    [ -n "$p" ] && remove+="
    rm -rf $(printf '%q' "$p")"
  done <<< "$placed"
  ON_FAIL="$remove"

  step "Putting the settings in place..."
  mkdir -p "$install_dir"
  for a in "$staged"/install/* "$staged"/install/.[!.]*; do
    [ -f "$a" ] || continue
    case "$a" in
      *.sh) install -m 700 "$a" "$install_dir/" ;;
      *) install -m 600 "$a" "$install_dir/" ;;
    esac
  done
  [ -f "$install_dir/.env" ] || die "The bundle holds no .env"
  cd "$install_dir"
  PROJECT="$project"
  INSTALL_DIR="$install_dir"
  compose_setup
  if [ "$runner_here" = 1 ]; then set_env_file .env AETHERA_LOCAL_HOST off; fi
  mkdir -p "$data_dir" "$backup_dir" "$upload_dir"

  # The database volume as compose makes it, empty; the module volumes.
  "${COMPOSE[@]}" up --no-start mongo >/dev/null 2>&1 || die "Could not create the database container"
  volume_exists "$mongo_volume" || die "Compose did not make the volume $mongo_volume (another project name?)"
  for a in $volumes; do
    [ "$a" = "$mongo_volume" ] || docker volume create "$a" >/dev/null
  done

  step "Unpacking the bundle..."
  local scratch images
  # The module images next to the bundle: they can be large.
  new_tmp scratch; new_tmp images "$(dirname "$bundle")"
  local mounts=(-v "$scratch:/dst/meta-tmp" -v "$images:/dst/image" -v "$data_dir:/dst/data" -v "$backup_dir:/dst/backup" -v "$upload_dir:/dst/upload")
  for a in $volumes; do mounts+=(-v "$a:/dst/vol/$a"); done
  local result
  result="$(decrypt_from "$bundle" | helper --cap-add CHOWN --cap-add FOWNER --cap-add FSETID "${mounts[@]}" -- '
set -eu
mkdir -p /dst/meta-tmp/x && cd /dst
tar -xpf - --numeric-owner --keep-old-files --transform="s,^meta/,meta-tmp/x/meta/," --transform="s,^install/,meta-tmp/x/install/,"
sed -e "s,^\([0-9a-f]\{64\}  \)meta/,\1meta-tmp/x/meta/," -e "s,^\([0-9a-f]\{64\}  \)install/,\1meta-tmp/x/install/," /dst/meta-tmp/x/meta/SHA256SUMS > /tmp/sums
# Every file checksummed again and compared with the list, line by line:
# no parsing of "name: OK", so a name may hold anything but a line break.
cut -c67- /tmp/sums | tr "\n" "\0" | xargs -0 -r sha256sum -z 2>/dev/null | tr "\0" "\n" | LC_ALL=C sort > /tmp/got || true
LC_ALL=C sort /tmp/sums > /tmp/want
LC_ALL=C comm -23 /tmp/want /tmp/got | cut -c67- > /tmp/bad
while read -r piece files bytes; do
  case "$piece" in
    volume:*) prefix="vol/${piece#volume:}/" ;;
    image:*) prefix="image/${piece#image:}.tar" ;;
    install) prefix="meta-tmp/x/install/" ;;
    *) prefix="$piece/" ;;
  esac
  missing=$(awk -v p="$prefix" "index(\$0, p) == 1 { n++ } END { print n + 0 }" /tmp/bad)
  echo "PIECE $piece $files $bytes $missing"
done < /dst/meta-tmp/x/meta/PIECES
echo "BAD $(wc -l < /tmp/bad)"
')" || die "Unpacking the bundle failed."
  local pieces="" missing_total=0 piece files bytes missing bad_total=""
  while IFS= read -r line; do
    case "$line" in PIECE\ *)
      read -r piece files bytes missing <<< "${line#PIECE }"
      [[ "$files" =~ ^[0-9]+$ ]] && [[ "$bytes" =~ ^[0-9]+$ ]] && [[ "$missing" =~ ^[0-9]+$ ]] ||
        die "The unpacked bundle's list of pieces is damaged"
      pieces+="$piece $files $bytes $missing"$'\n'
      missing_total=$(( missing_total + missing )) ;;
    BAD\ *) bad_total="${line#BAD }" ;;
    esac
  done <<< "$result"
  [[ "$bad_total" =~ ^[0-9]+$ ]] || die "The unpacked bundle could not be checked"
  [ "$bad_total" -ge "$missing_total" ] || bad_total="$missing_total"
  [ "$bad_total" = 0 ] || die "$bad_total file(s) of the bundle are not in place as they were: the panel is not started."

  # Module images: saved by id at the export, so they carry no names. One
  # that carries names could replace another image of this machine: refused
  # before it is loaded.
  local images_list="" tarfile loaded
  for line in "${image_lines[@]+"${image_lines[@]}"}"; do
    read -r a iid ref <<< "$line"
    tarfile="$images/$a.tar"
    if [ ! -f "$tarfile" ]; then warn "The image of module $a is not in the bundle: the panel pulls or rebuilds it, and its version may change"; continue; fi
    local verdict
    verdict="$(helper -v "$images:/img:ro" -e "AETHERA_IMAGE_FILE=$a.tar" -e "AETHERA_JS=$IMAGE_CHECK_JS" -- "$IMAGE_CHECK_SCRIPT" 2>/dev/null | tail -n 1)" || true
    case "$verdict" in
      OK) : ;;
      NAMED) die "The image of module $a in the bundle carries names (it could replace another image on this machine): refused." ;;
      *) die "The image of module $a in the bundle is not one image without names, as an export saves it (${verdict:-unreadable}): refused." ;;
    esac
    step "Loading the image of module $a..."
    loaded="$(docker load -q -i "$tarfile" 2>&1)" || die "The image of module $a did not load: $loaded"
    if [ "$loaded" != "Loaded image ID: $iid" ] && [ "$loaded" != "Loaded image: $iid" ]; then
      die "Loading the image of module $a gave more than, or other than, the image $iid the bundle names (docker said: $(printf '%s' "$loaded" | tr '\n' ' ')): refused. Check the images named there on this machine (docker image ls)."
    fi
    docker tag "$iid" "$ref"
    images_list="${images_list:+$images_list }$a"
  done

  step "Starting the database and checking it is the bundle's..."
  "${COMPOSE[@]}" up -d mongo >/dev/null 2>&1 || die "The database did not start"
  wait_mongo
  local proof
  proof="$(mongo_eval "$RESTORE_JS" \
    "AETHERA_BUNDLE_ID=$bundle_id" "AETHERA_COUNTS=$(cat "$staged/meta/counts.json")" "AETHERA_PIECES=$pieces" \
    "AETHERA_CREATED=$created" "AETHERA_PANEL_VERSION=$panel_version" "AETHERA_INCLUDE_LOCAL=$include_local" \
    "AETHERA_LOCAL_OFF=$runner_here" "AETHERA_IMAGES=$images_list" 2>&1)" || true
  case "$proof" in
    *GENERATION*) : ;;
    *NOTBUNDLE*)
      "${COMPOSE[@]}" stop mongo >/dev/null 2>&1 || true
      die "The database that started is not the bundle's: the panel is not started. Nothing of the bundle's database is lost; the volume $mongo_volume is kept as it is." ;;
    *COUNTSDIFFER*)
      "${COMPOSE[@]}" stop mongo >/dev/null 2>&1 || true
      die "The database does not hold what the bundle counted (${proof##*COUNTSDIFFER }): the panel is not started." ;;
    *) "${COMPOSE[@]}" stop mongo >/dev/null 2>&1 || true; die "Could not check the database: $proof" ;;
  esac
  local gens="${proof##*GENERATION }" from to
  read -r from to <<< "$gens"
  [[ "$from" =~ ^[0-9]+$ ]] && [[ "$to" =~ ^[0-9]+$ ]] || die "Could not raise the generation: $proof"
  info "The database is the bundle's. Generation ${from} → ${to} (nodes that see this panel refuse the old one)."

  # A new address: the panel tells nodes and pages the new one.
  local address
  address="$(printf '%s\n' "$proof" | sed -n 's/^ADDRESS //p' | head -n1)"
  if [ -n "$address" ] && [ "$address" != "-" ]; then
    [[ "$address" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "The prepared new address is not one this restore writes: $address"
    set_env_file .env APP_PUBLIC_URL "$address"
  else
    address=""
  fi

  step "Starting the panel..."
  "${COMPOSE[@]}" up -d >/dev/null 2>&1 || die "The panel did not start: docker compose -p $project logs app"
  ON_FAIL=""
  if [ "$runner_here" = 1 ]; then
    docker network connect aethera-net "$RUNNER_CONTAINER" >/dev/null 2>&1 || true
    if docker exec "$RUNNER_CONTAINER" node /opt/aethera-runner/runner.cjs point "$INTERNAL_PANEL_URL" >/dev/null 2>&1; then
      info "The runner of this machine is pointed at the panel inside Docker ($INTERNAL_PANEL_URL)."
    else
      warn "The runner of this machine could not be pointed at the panel: docker exec $RUNNER_CONTAINER node /opt/aethera-runner/runner.cjs point $INTERNAL_PANEL_URL"
    fi
  fi

  echo ""
  info "✅  The panel is restored and runs in maintenance."
  info "    Open Admin → System → Move this panel: the report compares everything with the bundle."
  info "    Only an admin ends maintenance there."
  info "    Delete the bundle, or keep it offline, once the move is done or given up: restored again later, it would take the nodes (its generation comes from the clock)."
  if [ -n "$address" ]; then
    info "    The panel's address is now $address: point that name at this machine."
    info "    Nodes switch to it on their own once the old panel no longer answers. A node that does not:"
    info "      docker exec $RUNNER_CONTAINER node /opt/aethera-runner/runner.cjs point $address"
  elif [ "$tunnel" = 1 ]; then
    info "    The tunnel runs from this machine with the bundle's token: the panel keeps its address."
    info "    Nodes come over on their own once the old panel no longer answers."
  else
    local kept; kept="$(read_env_file .env APP_PUBLIC_URL)"
    warn "    The panel keeps its address${kept:+ ($kept)}: point it at this machine (DNS or your proxy)."
    warn "    Nodes come over on their own once it answers here and the old panel no longer does."
  fi
}

# ══════════════════════════════════════════════
# resume
# ══════════════════════════════════════════════

RESUME_CHECK_JS='
const move = db.panelmoves.findOne({ key: "panel" }) || {};
const ident = db.panelidentities.findOne({}, { generation: 1 });
print("EXPORTED " + (move.exported && move.exported.bundleId ? "yes" : "no"));
print("IDENTITY " + (ident ? ident.generation : "none"));
print("NODES " + db.nodes.countDocuments({}));
print("SERVERS " + (move.prepared && move.prepared.servers ? move.prepared.servers : "-"));
'

RESUME_JS='
const above = Number(process.env.AETHERA_ABOVE || 0);
const ident = db.panelidentities.findOne({}, { generation: 1 });
let to = 0;
if (ident) {
  to = Math.max(ident.generation + 2, above + 1, Math.floor(Date.now() / 1000));
  db.panelidentities.updateOne({ _id: ident._id }, { $set: { generation: to } });
}
db.panelmoves.updateOne({ key: "panel" }, { $set: { maintenance: { since: new Date(), reason: "resumed", by: null } } }, { upsert: true });
print("GENERATION " + to);
'

cmd_resume() {
  local above="" a
  while [ $# -gt 0 ]; do
    a="$1"; shift
    case "$a" in
      --above) above="${1:-}"; shift || true; [[ "$above" =~ ^[0-9]{1,15}$ ]] || die "--above takes the new panel's generation (its report page shows it)" ;;
      --yes) ASSUME_YES=1 ;;
      *) die "Unknown option: $a" ;;
    esac
  done
  require_root "sudo bash aethera-migrate.sh resume"
  need_docker
  locate_install
  cd "$INSTALL_DIR"
  compose_setup
  container_running aethera-app && die "The panel runs here already"

  # Only a database whose export ran here: an empty or another one is not
  # started (on an empty one the first visitor would become admin).
  "${COMPOSE[@]}" up -d mongo >/dev/null 2>&1 || die "The database did not start"
  wait_mongo
  local state; state="$(mongo_eval "$RESUME_CHECK_JS")" || die "Could not read the panel's database"
  local exported identity nodes servers
  exported="$(printf '%s\n' "$state" | sed -n 's/^EXPORTED //p')"
  identity="$(printf '%s\n' "$state" | sed -n 's/^IDENTITY //p')"
  nodes="$(printf '%s\n' "$state" | sed -n 's/^NODES //p')"
  servers="$(printf '%s\n' "$state" | sed -n 's/^SERVERS //p')"
  if [ "$exported" != yes ] || { [ "$identity" = none ] && [ "${nodes:-0}" != 0 ]; }; then
    stop_mongo_cleanly
    die "This database holds no export of a move (an empty or another database?): resume starts only the panel whose export ran here. The panel is not started."
  fi

  echo ""
  step "Going back to this panel"
  echo "  • everything changed on the new panel since the move is not on this panel: users, servers, backups and settings"
  echo "    made there are unknown here (servers and backups the new panel made on nodes too)"
  echo "  • stop the whole new installation first, including its tunnel, on the new machine:"
  echo "      docker compose -p $PROJECT -f $INSTALL_DIR/$COMPOSE_FILE -f $INSTALL_DIR/$TUNNEL_FILE --profile tunnel stop"
  echo "    (without a tunnel: leave out the tunnel file); nodes come back here only once it no longer answers"
  echo "  • after a move with --include-local-servers$( [ "$servers" = include-local ] && printf ' (this one was)'), stop the servers on the new machine too:"
  echo "    two copies of a world would differ"
  echo "  • Delete the bundle, or keep it offline: restored again later, it would take the nodes from this panel"
  echo "    (its generation comes from the clock)"
  echo "  • this panel starts with a generation above the new one's, in maintenance; end it in Admin → System"
  echo "    (--above N: the generation the new panel's report shows; without it this machine's clock decides)"
  if [ -z "$above" ] && [ "$ASSUME_YES" != 1 ] && have_tty; then
    ask above "  Generation of the new panel (its report page shows it; Enter: the clock decides): " || true
    [ -z "$above" ] || [[ "$above" =~ ^[0-9]{1,15}$ ]] || die "Not a generation: $above"
  fi
  confirm "Is the whole new installation stopped, and go on?" || { stop_mongo_cleanly; die "Nothing was changed"; }

  local out; out="$(mongo_eval "$RESUME_JS" "AETHERA_ABOVE=${above:-0}")" || die "Could not raise the generation"
  "${COMPOSE[@]}" up -d >/dev/null 2>&1 || die "The panel did not start"
  local list="$INSTALL_DIR/$WORK_NAME/stopped" id
  if [ -f "$list" ]; then
    while IFS= read -r id; do
      [[ "$id" =~ ^[a-f0-9]{12,64}$ ]] || continue
      docker start "$id" >/dev/null 2>&1 || warn "Could not start container $id"
    done < <(sort -u "$list")
    rm -f "$list"
  fi
  info "✅  This panel runs again (generation ${out##*GENERATION }), in maintenance until an admin ends it."
  info "    Nodes come back once the new panel no longer answers. One that does not:"
  info "      docker exec $RUNNER_CONTAINER node /opt/aethera-runner/runner.cjs point <this panel's address>"
}

# ══════════════════════════════════════════════

case "${1:-}" in
  export) shift; cmd_export "$@" ;;
  restore) shift; cmd_restore "$@" ;;
  resume) shift; cmd_resume "$@" ;;
  *)
    echo "Usage: sudo bash aethera-migrate.sh export [--include-local-servers] [--out FILE] [--generate-passphrase]"
    echo "       sudo bash install.sh --restore BUNDLE"
    echo "       sudo bash aethera-migrate.sh resume [--above N]"
    exit 1 ;;
esac
