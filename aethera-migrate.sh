#!/usr/bin/env bash
set -euo pipefail
umask 077

# ─────────────────────────────────────────────
# Aethera — move the panel to another machine
#
#   sudo bash aethera-migrate.sh export [--include-local-servers] [--out FILE]
#       On the old machine, after the move was prepared in
#       Admin → System → Move this panel. Stops the panel, its database, its
#       modules and its tunnel, and writes one bundle, encrypted with a
#       passphrase it asks for. Nothing is deleted; the old panel stays
#       stopped. Servers on nodes keep running.
#
#   sudo bash install.sh --restore BUNDLE      (runs: aethera-migrate.sh restore BUNDLE)
#       On the new machine. Installs the same panel version at the same paths
#       with the bundle's .env, database, module volumes and files, raises the
#       panel's generation, and starts it in maintenance. The report is in
#       Admin → System → Move this panel; only an admin ends maintenance there.
#
#   sudo bash aethera-migrate.sh resume [--above N]
#       On the old machine, to go back: the new panel must be stopped first.
#       Starts the old panel again with a generation above the new one's, so
#       the nodes come back to it.
#
# The passphrase is asked at a prompt. It is never an argument, never in a
# file and never in a log. For automation only, AETHERA_PASSPHRASE_FD names
# an open file descriptor to read it from, and --yes answers the question.
#
# Needs: docker with compose v2, gpg (package gnupg), curl. The files are
# packed and checked in a container of the panel's own MongoDB image.
# ─────────────────────────────────────────────

BUNDLE_FORMAT=1
COMPOSE_FILE="docker-compose.prod.yml"
TUNNEL_FILE="docker-compose.tunnel.yml"
WORK_NAME=".aethera-migrate"
INTERNAL_PANEL_URL="http://aethera-app:3000"
DEFAULT_IMAGE_REPO="ghcr.io/jaameypr/aethera-next"
RUNNER_CONTAINER="aethera-runner"
MIN_PASSPHRASE=12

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
  local __a=""
  ask __a "$1 [y/N] " || true
  case "$__a" in [Yy]|[Yy][Ee][Ss]) return 0 ;; *) return 1 ;; esac
}

# The passphrase: asked at the prompt (twice when a bundle is written), or
# read from the descriptor AETHERA_PASSPHRASE_FD. Kept in this shell only.
PASSPHRASE=""
read_passphrase() { # read_passphrase new(0|1)
  local new="$1" a="" b=""
  if [ -n "${AETHERA_PASSPHRASE_FD:-}" ]; then
    case "$AETHERA_PASSPHRASE_FD" in *[!0-9]*) die "AETHERA_PASSPHRASE_FD must be a file descriptor number" ;; esac
    IFS= read -r -u "$AETHERA_PASSPHRASE_FD" a || true
  else
    have_tty || die "The passphrase is asked at a prompt: run this on a terminal"
    ask_secret a "  Passphrase of the bundle: " || true
    if [ "$new" = 1 ]; then
      ask_secret b "  The same passphrase again: " || true
      [ "$a" = "$b" ] || die "The two passphrases differ"
    fi
  fi
  [ -n "$a" ] || die "No passphrase given"
  if [ "$new" = 1 ] && [ "${#a}" -lt "$MIN_PASSPHRASE" ]; then
    die "The passphrase must have at least ${MIN_PASSPHRASE} characters"
  fi
  PASSPHRASE="$a"
}

# ── Temporary files ─────────────────────────

TMP_DIRS=()
GPG_HOME=""
cleanup() {
  if [ -n "$GPG_HOME" ]; then
    gpgconf --homedir "$GPG_HOME" --kill all >/dev/null 2>&1 || true
  fi
  local d
  for d in "${TMP_DIRS[@]+"${TMP_DIRS[@]}"}"; do rm -rf "$d"; done
  PASSPHRASE=""
}
trap cleanup EXIT
new_tmp() { local d; d="$(mktemp -d)"; TMP_DIRS+=("$d"); printf '%s' "$d"; }

# ── Encryption: gpg, symmetric AES-256 with integrity protection ──
# The passphrase goes to gpg through a pipe (descriptor 3): never an
# argument, never in a file, never cached (--no-symkey-cache).

gpg_setup() {
  command -v gpg >/dev/null 2>&1 || die "gpg is required (install the package gnupg)"
  GPG_HOME="$(new_tmp)"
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
    cp "$f" "$tmp"
    printf '%s=%s\n' "$k" "$v" >> "$tmp"
  fi
  chmod --reference="$f" "$tmp" 2>/dev/null || chmod 600 "$tmp"
  mv "$tmp" "$f"
}

SAFE_PATH='^/[A-Za-z0-9._/-]+$'
is_safe_path() { [[ "$1" =~ $SAFE_PATH ]] && [[ "$1" != *"/../"* ]] && [[ "$1" != *"/.." ]] && [[ "$1" != *"/./"* ]]; }

# A directory of .env as an absolute path: relative ones are below the install folder.
env_dir() { # env_dir ENVFILE KEY DEFAULT INSTALL_DIR
  local v
  v="$(read_env_file "$1" "$2")"; v="${v:-$3}"
  case "$v" in /*) : ;; *) v="$4/${v#./}" ;; esac
  v="${v%/}"
  is_safe_path "$v" || die "$2 is not a path this tool can work with: $v"
  printf '%s' "$v"
}

# ── Docker ──────────────────────────────────

need_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed"
  docker info >/dev/null 2>&1 || die "Docker is not reachable (run this with sudo)"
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
# environment (AETHERA_*), never into the script text.
mongo_eval() { # mongo_eval JS [VAR=VALUE ...]
  local js="$1"; shift
  local envs=(-e "AETHERA_JS=$js") kv
  for kv in "$@"; do envs+=(-e "$kv"); done
  docker exec "${envs[@]}" aethera-mongo sh -c \
    'exec mongosh -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --quiet aethera --eval "$AETHERA_JS"'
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

# ── The helper container (GNU tar and coreutils of the MongoDB image) ──

HELPER_IMAGE=""
helper() { # helper [docker run options...] -- SCRIPT
  local opts=()
  while [ "$1" != "--" ]; do opts+=("$1"); shift; done
  shift
  docker run --rm -i --network none --entrypoint /bin/sh "${opts[@]}" "$HELPER_IMAGE" -c "$1"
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

# Reads a whole bundle from stdin: every file is checked against
# meta/SHA256SUMS, nothing more and nothing less. Leaves meta/ and install/
# in /out.
VERIFY_SCRIPT='set -eu
printf "%s\n" "$ONE_FILE" > /tmp/one-file && chmod +x /tmp/one-file
: > /tmp/sums
tar -xf - --to-command=/tmp/one-file
[ -f /out/meta/SHA256SUMS ] && [ -f /out/meta/MANIFEST ] || { echo "The bundle has no list of its contents" >&2; exit 3; }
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

# In the helper: the list of what travels (/src/meta/.list), the checksum of
# every file (SHA256SUMS) and the files and bytes of each piece (PIECES).
# The install folder travels with its own files, not its folders, and not
# the scripts, which are fetched anew.
LIST_SCRIPT=$(cat <<'EOF'
set -eu
cd /src
find install -maxdepth 1 -type f ! -name '*.aeb' ! -name '*.aeb.partial' \
  ! -name install.sh ! -name aethera-migrate.sh > /src/meta/.list
cat /work/select >> /src/meta/.list
nl='
'
# A name with a line break or a backslash would break the lists.
bad=$(xargs -d '\n' -a /src/meta/.list sh -c 'find "$@" \( -name "*$0*" -o -name "*\\\\*" \) -print' "$nl" | head -n 3)
if [ -n "$bad" ]; then
  echo "File names with a line break or a backslash cannot travel: $bad" >&2
  exit 5
fi
xargs -d '\n' -a /src/meta/.list sh -c 'find "$@" -type f -print0' sh | xargs -0 -r sha256sum > /src/meta/SHA256SUMS
xargs -d '\n' -a /src/meta/.list sh -c 'find "$@" -type f -printf "%s %p\n"' sh |
  awk '{
    split($2, a, "/"); piece = a[1]
    if (piece == "vol") piece = "volume:" a[2]
    else if (piece == "image") { sub(/\.tar$/, "", a[2]); piece = "image:" a[2] }
    files[piece]++; bytes[piece] += $1
  } END { for (p in files) print p, files[p], bytes[p] }' | sort > /src/meta/PIECES
EOF
)

SURVEY_JS='
const local = { host: { $in: [null, "local"] } };
const move = db.panelmoves.findOne({ key: "panel" }) || {};
const p = move.prepared;
print("PREPARED " + (p ? p.servers + " " + p.address.mode : "none"));
print("PANELVERSION " + (p && p.panelVersion ? p.panelVersion : "-"));
if (p) (p.leftovers || []).forEach((l) => { if (l.travels) print("LEFTOVER " + l.name); });
print("LOCALSERVERS " + db.servers.countDocuments(local));
db.servers.find(Object.assign({ containerId: { $type: "string" } }, local), { containerId: 1 }).forEach((s) => print("CONTAINER " + s.containerId));
db.backups.find(Object.assign({ status: "completed" }, local), { path: 1 }).forEach((b) => print("BACKUP " + b.path));
db.installedmodules.find({ type: "docker" }).forEach((m) => {
  const man = m.manifest || {}; const d = man.docker || {}; const id = man.id || m.moduleId;
  print("MODULE " + m.moduleId + " " + (!d.image && d.build ? "aethera-mod-" + id + ":" + man.version : "-"));
  Object.keys(d.volumes || {}).forEach((v) => print("VOLUME aethera-mod-" + id + "-" + v));
});
const ident = db.panelidentities.findOne({}, { generation: 1 });
print("GENERATION " + (ident ? ident.generation : 0));
print("JOBS " + (db.asyncjobs.countDocuments({ status: { $in: ["pending", "running"] } }) +
  db.installedmodules.countDocuments({ status: { $in: ["installing", "updating", "uninstalling"] } })));
const now = new Date();
const expiries = db.userfiles.find({ expiresAt: { $gt: now } }, { expiresAt: 1 }).toArray().map((f) => f.expiresAt.getTime());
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

# Survey results
PREPARED_SERVERS=""; PREPARED_ADDRESS=""; PANEL_VERSION=""; LOCAL_SERVERS=0; GENERATION=0; JOBS=0; COUNTS_JSON=""
LEFTOVERS=(); SERVER_CONTAINERS=(); BACKUP_PATHS=(); MODULES=(); MODULE_IMAGES=(); MODULE_VOLUMES=()

survey() {
  local out line word rest
  out="$(mongo_eval "$SURVEY_JS")" || die "Could not read the panel's database"
  LEFTOVERS=(); SERVER_CONTAINERS=(); BACKUP_PATHS=(); MODULES=(); MODULE_IMAGES=(); MODULE_VOLUMES=()
  while IFS= read -r line; do
    word="${line%% *}"; rest="${line#* }"
    case "$word" in
      PREPARED)
        if [ "$rest" = "none" ]; then PREPARED_SERVERS=""; PREPARED_ADDRESS=""
        else PREPARED_SERVERS="${rest%% *}"; PREPARED_ADDRESS="${rest#* }"; fi ;;
      PANELVERSION) [[ "$rest" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] && PANEL_VERSION="$rest" ;;
      LEFTOVER)
        [[ "$rest" =~ ^[A-Za-z0-9._-]+$ ]] && [ "$rest" != "." ] && [ "$rest" != ".." ] ||
          die "Not a folder name: $rest"
        LEFTOVERS+=("$rest") ;;
      LOCALSERVERS) [[ "$rest" =~ ^[0-9]+$ ]] && LOCAL_SERVERS="$rest" ;;
      CONTAINER) [[ "$rest" =~ ^[a-f0-9]{12,64}$ ]] && SERVER_CONTAINERS+=("$rest") ;;
      BACKUP) BACKUP_PATHS+=("$rest") ;;
      MODULE)
        local id="${rest%% *}" image="${rest#* }"
        [[ "$id" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || die "Not a module id: $id"
        [ "$image" = "-" ] || [[ "$image" =~ ^aethera-mod-[a-z0-9_-]+:[A-Za-z0-9._-]+$ ]] || die "Not a module image: $image"
        MODULES+=("$id"); MODULE_IMAGES+=("$image") ;;
      VOLUME)
        [[ "$rest" =~ ^aethera-mod-[A-Za-z0-9_.-]+$ ]] || die "Not a module volume: $rest"
        MODULE_VOLUMES+=("$rest") ;;
      GENERATION) [[ "$rest" =~ ^[0-9]+$ ]] && GENERATION="$rest" ;;
      JOBS) [[ "$rest" =~ ^[0-9]+$ ]] && JOBS="$rest" ;;
      COUNTS) COUNTS_JSON="$rest" ;;
    esac
  done <<< "$out"
  [ -n "$COUNTS_JSON" ] || die "Could not count what is in the panel's database"
}

cmd_export() {
  local include_local=0 out="" a
  while [ $# -gt 0 ]; do
    a="$1"; shift
    case "$a" in
      --include-local-servers) include_local=1 ;;
      --out) out="${1:-}"; shift || true ;;
      --yes) ASSUME_YES=1 ;;
      *) die "Unknown option: $a" ;;
    esac
  done
  local start_dir; start_dir="$(pwd)"
  need_docker
  gpg_setup
  locate_install
  cd "$INSTALL_DIR"
  compose_setup
  container_running aethera-mongo || die "The panel's database (aethera-mongo) must be running"

  local DATA_DIR BACKUP_DIR UPLOAD_DIR
  DATA_DIR="$(env_dir .env AETHERA_DATA_DIR ./.aethera/run "$INSTALL_DIR")"
  BACKUP_DIR="$(env_dir .env AETHERA_BACKUP_DIR ./.aethera/backup "$INSTALL_DIR")"
  UPLOAD_DIR="$(env_dir .env AETHERA_WORLD_UPLOAD_DIR ./.aethera/world_upload "$INSTALL_DIR")"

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

  [ -n "$out" ] || out="${start_dir}/aethera-bundle-$(date -u +%Y%m%d-%H%M%S).aeb"
  case "$out" in /*) : ;; *) out="${start_dir}/${out}" ;; esac
  is_safe_path "$out" || die "Not a path this tool can write the bundle to: $out"
  [ ! -e "$out" ] || die "$out exists already"
  local d
  for d in "$DATA_DIR" "$BACKUP_DIR" "$UPLOAD_DIR"; do
    case "$out" in "$d"/*) die "The bundle cannot be written into $d, which it packs" ;; esac
  done

  local mongo_volume
  mongo_volume="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data/db"}}{{.Name}}{{end}}{{end}}' aethera-mongo)"
  [[ "$mongo_volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]+$ ]] || die "The database is not in a named volume"

  echo ""
  step "The export"
  echo "  • stops the panel, its database, its modules$( [ -f "$TUNNEL_FILE" ] && printf ', its tunnel')$( [ "$include_local" = 1 ] && printf ' and the servers of this machine')"
  echo "  • writes one bundle, encrypted with a passphrase you choose: $out"
  echo "  • deletes nothing; this panel stays stopped (to go back: sudo bash aethera-migrate.sh resume)"
  echo "  • servers on nodes keep running"
  confirm "Go on?" || die "Nothing was changed"
  read_passphrase 1

  local work; work="$(new_tmp)"
  local stopped_list="$INSTALL_DIR/$WORK_NAME/stopped"
  mkdir -p "$INSTALL_DIR/$WORK_NAME" "$work/meta" "$work/images"

  # From here nothing changes in the database.
  step "Stopping the panel..."
  docker stop aethera-app >/dev/null 2>&1 || true
  survey
  local bundle_id; bundle_id="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  [ "$(mongo_eval "$MARK_JS" "AETHERA_BUNDLE_ID=$bundle_id")" = "MARKED" ] || die "Could not mark the database for the bundle"
  local mongo_version mongo_image helper_id
  mongo_version="$(docker exec aethera-mongo mongod --version 2>/dev/null | sed -n 's/^db version v\([0-9.]*\).*/\1/p' | head -n1)"
  [[ "$mongo_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Could not tell the database's version"
  helper_id="$(docker inspect -f '{{.Image}}' aethera-mongo)"
  HELPER_IMAGE="$helper_id"
  mongo_image="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$helper_id" | grep -m1 '^mongo@' || true)"
  [ -n "$mongo_image" ] || mongo_image="mongo:${mongo_version}"

  local panel_ref panel_repo panel_image app_image_id
  panel_ref="$(docker inspect -f '{{.Config.Image}}' aethera-app)"
  panel_repo="${panel_ref%:*}"
  app_image_id="$(docker inspect -f '{{.Image}}' aethera-app)"
  panel_image="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$app_image_id" | grep -m1 "^${panel_repo}@" || true)"
  [ -n "$panel_image" ] || { warn "The panel's image has no digest: the restore pulls ${panel_ref}"; panel_image="$panel_ref"; }

  step "Stopping the modules$( [ "$include_local" = 1 ] && printf ' and the servers of this machine'), the database and the tunnel..."
  : > "$stopped_list"
  local id
  for id in $(docker ps -q --filter label=aethera.type=module); do
    docker stop "$id" >/dev/null && echo "$id" >> "$stopped_list"
  done
  if [ "$include_local" = 1 ]; then
    for id in "${SERVER_CONTAINERS[@]+"${SERVER_CONTAINERS[@]}"}"; do
      if container_running "$id"; then docker stop "$id" >/dev/null && echo "$id" >> "$stopped_list"; fi
    done
  fi
  "${COMPOSE[@]}" stop >/dev/null 2>&1 || true
  container_running aethera-mongo && die "The database did not stop"

  # The module images built here travel in the bundle.
  local i image_ids=() img
  for i in "${!MODULES[@]}"; do
    img="${MODULE_IMAGES[$i]}"
    [ "$img" = "-" ] && continue
    if docker image inspect "$img" >/dev/null 2>&1; then
      step "Saving the image of module ${MODULES[$i]} ($img)..."
      docker save -o "$work/images/${MODULES[$i]}.tar" "$img"
      image_ids+=("${MODULES[$i]}")
    else
      warn "The image $img of module ${MODULES[$i]} is not here: the restore rebuilds it, and its version may change."
    fi
  done

  # What is packed: the install folder's own files, the database and every
  # module volume, the chosen folders, every backup file a record points to,
  # the uploads.
  local volumes=("$mongo_volume") v
  for v in "${MODULE_VOLUMES[@]+"${MODULE_VOLUMES[@]}"}"; do
    if volume_exists "$v"; then volumes+=("$v"); else warn "The module volume $v does not exist: nothing to take along"; fi
  done
  local select="$work/select" mounts=() p rel
  : > "$select"
  mounts+=(-v "$INSTALL_DIR:/src/install:ro")
  for v in "${volumes[@]}"; do mounts+=(-v "$v:/src/vol/$v:ro"); echo "vol/$v" >> "$select"; done
  if [ -d "$DATA_DIR" ]; then mounts+=(-v "$DATA_DIR:/src/data:ro"); fi
  if [ -d "$BACKUP_DIR" ]; then mounts+=(-v "$BACKUP_DIR:/src/backup:ro"); fi
  if [ -d "$UPLOAD_DIR" ]; then mounts+=(-v "$UPLOAD_DIR:/src/upload:ro"); echo "upload" >> "$select"; fi
  if [ "$include_local" = 1 ]; then
    [ -d "$DATA_DIR" ] && echo "data" >> "$select"
    [ -d "$BACKUP_DIR" ] && echo "backup" >> "$select"
  else
    for p in "${LEFTOVERS[@]+"${LEFTOVERS[@]}"}"; do
      if [ -d "$DATA_DIR/$p" ]; then echo "data/$p" >> "$select"; else warn "The folder $p is not there any more"; fi
    done
    for p in "${BACKUP_PATHS[@]+"${BACKUP_PATHS[@]}"}"; do
      case "$p" in "$BACKUP_DIR"/*) rel="${p#"$BACKUP_DIR"/}" ;; *) warn "A backup outside the backup folder stays: $p"; continue ;; esac
      [[ "$rel" =~ ^[A-Za-z0-9._@+-][A-Za-z0-9._/@+-]*$ ]] && [[ "$rel" != *"/../"* ]] && [[ "$rel" != "../"* ]] ||
        { warn "A backup with a name this tool cannot take stays: $p"; continue; }
      if [ -f "$BACKUP_DIR/$rel" ]; then echo "backup/$rel" >> "$select"; else warn "A backup file is missing: $p"; fi
    done
  fi
  if [ "${#image_ids[@]}" -gt 0 ]; then mounts+=(-v "$work/images:/src/image:ro"); echo "image" >> "$select"; fi
  sort -u -o "$select" "$select"

  # The list of contents with checksums, and what each piece holds.
  step "Listing what the bundle holds..."
  helper "${mounts[@]}" -v "$work/meta:/src/meta" -v "$select:/work/select:ro" -- "$LIST_SCRIPT" || die "Could not list the files to take along"

  local created; created="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '%s\n' "$COUNTS_JSON" > "$work/meta/counts.json"
  {
    echo "format=$BUNDLE_FORMAT"
    echo "created=$created"
    echo "bundle_id=$bundle_id"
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
    echo "volumes=${volumes[*]}"
    echo "module_images=${image_ids[*]+"${image_ids[*]}"}"
    echo "pieces=$(awk '{ printf "%s%s", (NR > 1 ? " " : ""), $1 }' "$work/meta/PIECES")"
  } > "$work/meta/MANIFEST"
  rm -f "$work/meta/.install"

  step "Writing the bundle..."
  local partial="${out}.partial"
  helper "${mounts[@]}" -v "$work/meta:/src/meta:ro" -- '
set -eu
cd /src
tar --numeric-owner --format=posix -cf - meta/MANIFEST meta/SHA256SUMS meta/PIECES meta/counts.json -T /src/meta/.list
' | encrypt_to "$partial" || die "Could not write the bundle"
  mv "$partial" "$out"

  step "Reading the bundle back to check it..."
  local check; check="$(new_tmp)"
  verify_stream "$out" "$check" >/dev/null || die "The bundle does not read back as written: do not use it"

  echo ""
  info "✅  The bundle is written and checked: $out ($(du -h "$out" | cut -f1))"
  info "    SHA-256 of the file (to check the copy): $(sha256sum "$out" | cut -c1-64)"
  info "    This panel stays stopped. Nothing was deleted."
  echo ""
  step "Next"
  echo "  1. Copy the bundle to the new machine, by your own means."
  echo "  2. There, in the same folder as here ($INSTALL_DIR is restored to the same path):"
  echo "       curl -fsSL <install.sh of version ${PANEL_VERSION:-this}> -o install.sh && sudo bash install.sh --restore <bundle>"
  echo "     (Admin → System → Move this panel showed the exact command.)"
  echo "  3. To go back instead (only while the new panel is stopped): sudo bash aethera-migrate.sh resume"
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
const ident = db.panelidentities.findOne({}, { generation: 1 });
const from = ident ? ident.generation : 1;
const to = ident ? from + 1 : 1;
if (ident) db.panelidentities.updateOne({ _id: ident._id, generation: from }, { $set: { generation: to } });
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
} });
print("GENERATION " + from + " " + to);
'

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
  [ -n "$bundle" ] || die "Usage: install.sh --restore <bundle-file>"
  [ -f "$bundle" ] || die "No such file: $bundle"
  bundle="$(cd "$(dirname "$bundle")" && pwd)/$(basename "$bundle")"
  need_docker
  gpg_setup
  command -v curl >/dev/null 2>&1 || die "curl is required"

  # The helper first: the MongoDB image the panel uses.
  step "Getting the database image..."
  docker pull -q mongo:7 >/dev/null || die "Could not pull mongo:7"
  HELPER_IMAGE="mongo:7"

  read_passphrase 0

  step "Reading the bundle and checking every file in it..."
  local staged; staged="$(new_tmp)"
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
  for a in "$install_dir" "$data_dir" "$backup_dir" "$upload_dir"; do is_safe_path "$a" || die "The bundle names a path this restore does not take: $a"; done
  [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "The bundle names no compose project"
  [[ "$mongo_volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]+$ ]] || die "The bundle names no database volume"
  [[ "$panel_image" =~ ^[A-Za-z0-9./:_@-]+$ ]] && [[ "$panel_ref" =~ ^[A-Za-z0-9./:_-]+$ ]] || die "The bundle names no panel image"
  [[ "$mongo_image" =~ ^[A-Za-z0-9./:_@-]+$ ]] || die "The bundle names no database image"

  # The same database series: a MongoDB of another one does not open these files.
  step "Getting the database version of the bundle ($mongo_version)..."
  if [[ "$mongo_image" == mongo@sha256:* ]] && docker pull -q "$mongo_image" >/dev/null 2>&1; then
    docker tag "$mongo_image" mongo:7
  fi
  local have_mongo
  have_mongo="$(docker run --rm --entrypoint mongod mongo:7 --version 2>/dev/null | sed -n 's/^db version v\([0-9.]*\).*/\1/p' | head -n1)"
  [ "${have_mongo%.*}" = "${mongo_version%.*}" ] ||
    die "The bundle's database is MongoDB ${mongo_version}; mongo:7 here is ${have_mongo:-unknown}. This restore cannot run it."

  # Nothing that is here already is replaced.
  [ ! -e "$install_dir/.env" ] || die "$install_dir/.env exists: this machine has an installation there already"
  container_exists aethera-app && die "A container aethera-app exists on this machine already"
  container_exists aethera-mongo && die "A container aethera-mongo exists on this machine already"
  for a in $volumes; do
    [[ "$a" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]+$ ]] || die "The bundle names a volume this restore does not take: $a"
    volume_exists "$a" && die "The volume $a exists on this machine already"
  done
  local runner_here=0
  container_exists "$RUNNER_CONTAINER" && runner_here=1
  if [ "$runner_here" = 1 ] && [ "$include_local" = 1 ]; then
    die "A runner runs on this machine, and the bundle carries the old machine's servers: move the panel to a machine without one, or move the servers to nodes first"
  fi
  local clash
  clash="$(awk '{ print $2 }' "$staged/meta/SHA256SUMS" | while IFS= read -r p; do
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

  echo ""
  step "The restore"
  echo "  • installs Aethera ${panel_version} in $install_dir, with the bundle's settings, database and files"
  echo "  • starts the panel in maintenance; its report is in Admin → System → Move this panel"
  [ "$runner_here" = 1 ] && echo "  • a runner runs on this machine: the panel's own host is switched off, and the runner talks to the panel inside Docker"
  [ "$tunnel" = 1 ] && echo "  • starts the tunnel: the panel keeps its address"
  confirm "Go on?" || die "Nothing was changed"

  step "Getting the panel's image (${panel_version})..."
  docker pull -q "$panel_image" >/dev/null || die "Could not get the panel's image $panel_image"
  [ "$panel_image" = "$panel_ref" ] || docker tag "$panel_image" "$panel_ref"

  step "Putting the settings in place..."
  mkdir -p "$install_dir"
  for a in "$staged"/install/* "$staged"/install/.[!.]*; do
    [ -f "$a" ] || continue
    cp -p "$a" "$install_dir/"
  done
  chmod 600 "$install_dir/.env"
  cd "$install_dir"
  PROJECT="$project"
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
  scratch="$(new_tmp)"; images="$(new_tmp)"
  local mounts=(-v "$scratch:/dst/meta-tmp" -v "$images:/dst/image" -v "$data_dir:/dst/data" -v "$backup_dir:/dst/backup" -v "$upload_dir:/dst/upload")
  for a in $volumes; do mounts+=(-v "$a:/dst/vol/$a"); done
  local result
  result="$(decrypt_from "$bundle" | helper "${mounts[@]}" -- '
set -eu
mkdir -p /dst/meta-tmp/x && cd /dst
tar -xpf - --numeric-owner --keep-old-files --transform="s,^meta/,meta-tmp/x/meta/," --transform="s,^install/,meta-tmp/x/install/,"
sed -e "s,  meta/,  meta-tmp/x/meta/," -e "s,  install/,  meta-tmp/x/install/," /dst/meta-tmp/x/meta/SHA256SUMS > /tmp/sums
sha256sum -c /tmp/sums 2>/dev/null | awk -F": " "\$2 != \"OK\" { print \$1 }" > /tmp/bad || true
while read -r piece files bytes; do
  case "$piece" in
    volume:*) prefix="vol/${piece#volume:}/" ;;
    image:*) prefix="image/${piece#image:}.tar" ;;
    install) prefix="meta-tmp/x/install/" ;;
    *) prefix="$piece/" ;;
  esac
  missing=$(grep -c "^$prefix" /tmp/bad || true)
  echo "PIECE $piece $files $bytes $missing"
done < /dst/meta-tmp/x/meta/PIECES
')" || die "Unpacking the bundle failed. The new installation is incomplete: remove $install_dir/.env and the containers and volumes named above before trying again."
  local pieces="" line missing_total=0
  while IFS= read -r line; do
    case "$line" in PIECE\ *)
      pieces+="${line#PIECE }"$'\n'
      set -- ${line#PIECE }
      missing_total=$(( missing_total + $4 )) ;;
    esac
  done <<< "$result"
  [ "$missing_total" = 0 ] || warn "$missing_total file(s) of the bundle are not in place as they were: see the report"

  for a in $module_images; do
    [[ "$a" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || continue
    if [ -f "$images/$a.tar" ]; then
      step "Loading the image of module $a..."
      docker load -q -i "$images/$a.tar" >/dev/null || warn "The image of module $a did not load: it is rebuilt, and its version may change"
    fi
  done

  step "Starting the database and checking it is the bundle's..."
  "${COMPOSE[@]}" up -d mongo >/dev/null 2>&1 || die "The database did not start"
  wait_mongo
  local images_list=""
  for a in $module_images; do [ -f "$images/$a.tar" ] && images_list="${images_list:+$images_list }$a"; done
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
  local gens="${proof##*GENERATION }"
  info "The database is the bundle's. Generation ${gens% *} → ${gens#* } (nodes that see this panel refuse the old one)."

  step "Starting the panel..."
  "${COMPOSE[@]}" up -d >/dev/null 2>&1 || die "The panel did not start: docker compose -p $project logs app"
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
  info "    Only an admin ends maintenance there. Nodes come over on their own once the old panel stopped answering."
  [ "$tunnel" = 1 ] || warn "    The panel's address changed with the machine: nodes that missed it are pointed with the command on that page."
}

# ══════════════════════════════════════════════
# resume
# ══════════════════════════════════════════════

RESUME_JS='
const above = Number(process.env.AETHERA_ABOVE || 0);
const ident = db.panelidentities.findOne({}, { generation: 1 });
let to = 0;
if (ident) {
  to = Math.max(ident.generation + 2, above + 1);
  db.panelidentities.updateOne({ _id: ident._id }, { $set: { generation: to } });
}
db.panelmoves.updateOne({ key: "panel" }, { $set: { maintenance: { since: new Date(), reason: "resumed", by: null } } }, { upsert: true });
print("GENERATION " + to);
'

cmd_resume() {
  local above=0 a
  while [ $# -gt 0 ]; do
    a="$1"; shift
    case "$a" in
      --above) above="${1:-}"; shift || true; [[ "$above" =~ ^[0-9]{1,9}$ ]] || die "--above takes the new panel's generation" ;;
      --yes) ASSUME_YES=1 ;;
      *) die "Unknown option: $a" ;;
    esac
  done
  need_docker
  locate_install
  cd "$INSTALL_DIR"
  compose_setup
  container_running aethera-app && die "The panel runs here already"

  echo ""
  step "Going back to this panel"
  echo "  • the new panel must be stopped first: nodes come back here only once it no longer answers"
  echo "  • this panel starts with a generation above the new one's, in maintenance; end it in Admin → System"
  confirm "Is the new panel stopped, and go on?" || die "Nothing was changed"

  "${COMPOSE[@]}" up -d mongo >/dev/null 2>&1 || die "The database did not start"
  wait_mongo
  local out; out="$(mongo_eval "$RESUME_JS" "AETHERA_ABOVE=$above")" || die "Could not raise the generation"
  "${COMPOSE[@]}" up -d >/dev/null 2>&1 || die "The panel did not start"
  local list="$INSTALL_DIR/$WORK_NAME/stopped" id
  if [ -f "$list" ]; then
    while IFS= read -r id; do
      [[ "$id" =~ ^[a-f0-9]{12,64}$ ]] || continue
      docker start "$id" >/dev/null 2>&1 || warn "Could not start container $id"
    done < "$list"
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
    echo "Usage: sudo bash aethera-migrate.sh export [--include-local-servers] [--out FILE]"
    echo "       sudo bash install.sh --restore BUNDLE"
    echo "       sudo bash aethera-migrate.sh resume [--above N]"
    exit 1 ;;
esac
