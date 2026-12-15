#!/usr/bin/env bash
set -euo pipefail

# ─────────────────────────────────────────────
# Aethera — One-Command Installer
#
#   curl -fsSL https://raw.githubusercontent.com/jaameypr/aethera-next/master/install.sh | bash
#
# Interactive when run on a terminal (even via curl | bash): asks for an
# optional CurseForge API key and how to reach the panel — published on the
# host port, bound to localhost only (for a local reverse proxy like Caddy),
# or exposed through a Cloudflare tunnel. Falls back to a non-interactive
# install when there is no terminal (CI), honouring env vars instead.
#
# Environment overrides:
#   AETHERA_DIR        Target directory      (default: ./aethera)
#   AETHERA_TAG        Image tag to deploy   (default: latest)
#   AETHERA_REF        Git ref to fetch companion files from (default: master).
#                      MUST match the branch/tag this installer came from, e.g.
#                      AETHERA_REF=experimental when fetched from experimental.
#   CURSEFORGE_API_KEY Preset CurseForge key (skips the prompt)
#   TUNNEL_TOKEN +     Preset Cloudflare tunnel token and...
#   APP_PUBLIC_URL     ...public URL → enables the tunnel non-interactively
#   AETHERA_BIND       loopback|public — bind the panel to 127.0.0.1 (for a
#                      local reverse proxy like Caddy) instead of publishing it.
#                      Honoured non-interactively; ignored when a tunnel is set.
#                      With loopback, set APP_PUBLIC_URL too for correct links.
#   AETHERA_RAW_BASE   Where the companion files come from, in place of the
#                      GitHub ref (a mirror, or a local copy in tests).
#   AETHERA_SERVER_HARDENING
#                      on|off, as the options below (an option wins).
#
# Server hardening (AETHERA_SERVER_HARDENING in .env): servers' containers get
# no new privileges and only the capabilities a Minecraft server needs. On for
# a new installation; one from before keeps what it had (off when its .env
# does not name it). An existing server gets it at its next start or restart
# from the panel; Docker's own restarts (after a crash or a reboot) keep its
# old container until then. The image's autopause (ENABLE_AUTOPAUSE) does not
# work with it: a server that turns it on is refused while it is on.
#
#   bash install.sh --no-server-hardening   a new installation without it, or
#                                           turn it off
#   bash install.sh --server-hardening      turn it on (refused, before
#                                           anything changes, while a server's
#                                           container has ENABLE_AUTOPAUSE)
#
# Restore a panel moved from another machine (Admin → System → Move this
# panel), with the bundle `aethera-migrate.sh export` wrote there:
#
#   sudo bash install.sh --restore <bundle-file>
# ─────────────────────────────────────────────

# Companion files (compose, env template, cloudflared script) are pulled from
# the SAME ref this installer was fetched from — otherwise a new installer can
# drag in stale siblings from master. Override with AETHERA_REF.
AETHERA_REF="${AETHERA_REF:-master}"
RAW_BASE="${AETHERA_RAW_BASE:-https://raw.githubusercontent.com/jaameypr/aethera-next/${AETHERA_REF}}"
COMPOSE_FILE="docker-compose.prod.yml"
CF_SETUP="cloudflared-setup.sh"

# Colours
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
NC='\033[0m'

info()  { echo -e "${GREEN}[aethera]${NC} $*"; }
warn()  { echo -e "${YELLOW}[aethera]${NC} $*"; }
err()   { echo -e "${RED}[aethera]${NC} $*" >&2; }
step()  { echo -e "${BLUE}»${NC} $*"; }

# ── tty-aware prompts (work even when this script is piped via curl|bash) ──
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
ask_yn() { # ask_yn "prompt" DEFAULT(Y|N) -> 0 = yes
  local __p="$1" __d="${2:-N}" __a=""
  if ! have_tty; then [ "$__d" = "Y" ]; return; fi
  printf '%b' "$__p" >/dev/tty
  IFS= read -r __a </dev/tty || true
  __a="${__a:-$__d}"
  case "$__a" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

# .env as Compose reads it (compose-go's dotenv): a line that sets a key may
# start with blanks and "export ", the key ends at "=" or ":" (blanks before
# it allowed), the blanks after that are not part of the value, and of several
# lines that set a key the last one wins. read_env, has_env and set_env all
# read it through this one awk function: defines(line) says whether the line
# sets `key`, and leaves its value in `value`.
ENV_AWK='
function defines(line,   s, c) {
  s = line
  sub(/^[ \t]+/, "", s)
  if (s ~ /^export[ \t]/) sub(/^export[ \t]+/, "", s)
  if (substr(s, 1, length(key)) != key) return 0
  s = substr(s, length(key) + 1)
  sub(/^[ \t]+/, "", s)
  c = substr(s, 1, 1)
  if (c != "=" && c != ":") return 0
  value = substr(s, 2)
  sub(/^[ \t]+/, "", value)
  return 1
}
'

# read_env KEY — its value in .env, as Compose reads it: the last line that sets it.
read_env() {
  [ -f .env ] || return 0
  awk -v key="$1" "$ENV_AWK"'defines($0) { last = value; found = 1 } END { if (found) print last }' .env
}

# has_env KEY — whether .env sets KEY, in any form Compose reads.
has_env() {
  [ -f .env ] || return 1
  awk -v key="$1" "$ENV_AWK"'defines($0) { found = 1 } END { exit !found }' .env
}

# add_env_line LINE — append a line to .env, on a line of its own.
add_env_line() {
  if [ -s .env ] && [ -n "$(tail -c1 .env)" ]; then printf '\n' >> .env; fi
  printf '%s\n' "$1" >> .env
  chmod 600 .env
}

# set_env KEY VALUE — upsert a key in .env. Writes the value verbatim (no sed
# replacement metacharacters). Every line that sets the key, in any form
# Compose reads, gives way to one KEY=VALUE where the first of them was: none
# left behind wins over it.
set_env() {
  local k="$1" v="$2" tmp
  if has_env "$k"; then
    tmp="$(mktemp)"
    VAL="$v" awk -v key="$k" "$ENV_AWK"'defines($0) { if (!done) print key "=" ENVIRON["VAL"]; done = 1; next } { print }' .env > "$tmp"
    chmod 600 "$tmp"
    mv "$tmp" .env
  else
    add_env_line "${k}=${v}"
  fi
}

# sync_env_keys — additive .env migration. Appends any KEY present in
# .env.example but MISSING from .env (verbatim default value); never touches an
# existing value. Records the added keys in ENV_KEYS_ADDED so the admin can be
# told to review them. This is how new config (e.g. AETHERA_CHANNEL,
# AETHERA_HUB_URL) reaches an .env created by an older installer.
ENV_KEYS_ADDED=""
sync_env_keys() {
  [ -f .env.example ] || return 0
  local added=""
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|\#*) continue ;; esac   # skip blanks + comments
    case "$line" in *=*) : ;; *) continue ;; esac
    local key="${line%%=*}"
    if ! has_env "$key"; then
      add_env_line "$line"
      added="${added:+$added }${key}"
    fi
  done < .env.example
  ENV_KEYS_ADDED="$added"
  if [ -n "$added" ]; then
    warn "Added new key(s) from .env.example to your .env — review them:"
    for k in $added; do warn "    + ${k}=$(read_env "$k")"; done
  fi
}

# Generate the cloudflared overlay and bring the stack up with the tunnel.
# Done INLINE (no child-script handoff) so it works reliably under curl|bash.
# Expects TUNNEL_TOKEN + APP_PUBLIC_URL already in .env.
setup_tunnel_inline() {
  local host ver maj rest min close_block
  host="$(read_env APP_PUBLIC_URL)"; host="${host#https://}"; host="${host#http://}"; host="${host%/}"
  ver="$(docker compose version --short 2>/dev/null | tr -d 'v ' || echo '0.0.0')"
  maj="${ver%%.*}"; rest="${ver#*.}"; min="${rest%%.*}"
  if { [ "${maj:-0}" -gt 2 ]; } 2>/dev/null || { [ "${maj:-0}" -eq 2 ] && [ "${min:-0}" -ge 24 ]; } 2>/dev/null; then
    close_block='    ports: !reset []          # panel host port fully closed'
    set_env APP_BIND 0.0.0.0
  else
    close_block='    # compose < 2.24: panel bound to loopback via APP_BIND=127.0.0.1'
    set_env APP_BIND 127.0.0.1
  fi
  cat > docker-compose.tunnel.yml <<YAML
# GENERATED by install.sh — remove with ./cloudflared-setup.sh --remove
services:
  app:
${close_block}

  cloudflared:
    image: cloudflare/cloudflared:latest
    container_name: aethera-cloudflared
    restart: unless-stopped
    profiles: [tunnel]
    command: tunnel --no-autoupdate run --token \${TUNNEL_TOKEN}
    networks:
      - aethera-net
    depends_on:
      - app
YAML
  info "Wrote docker-compose.tunnel.yml"
  info "Starting app + mongo + cloudflared..."
  docker compose -f "$COMPOSE_FILE" -f docker-compose.tunnel.yml --profile tunnel up -d </dev/null
  info "Tunnel route to finish in Cloudflare: Public Hostname → Type HTTP → URL app:3000"
}

# ── Pre-flight checks ───────────────────────

if ! command -v docker &>/dev/null; then
  err "❌  Docker is not installed. Please install Docker first: https://docs.docker.com/engine/install/"
  exit 1
fi

if ! docker compose version &>/dev/null; then
  err "❌  Docker Compose v2 is required. Please update Docker."
  exit 1
fi

if ! command -v curl &>/dev/null; then
  err "❌  curl is required to download the deployment files."
  exit 1
fi

# CloudNet runs plugins from the internet. Beside a panel that is safe only
# with the walls of a node that was installed there for it (its role names it
# "local"). Any other CloudNet of this machine's could reach the panel and its
# database.
open_cloudnet_here() {
  local role=/etc/aethera-runner/role unit=/etc/systemd/system/cloudnet.service
  if [ -e "$role" ] && grep -qx local "$role"; then return 1; fi
  { [ -e "$role" ] && grep -qx cloudnet "$role"; } || [ -e "$unit" ]
}
if open_cloudnet_here; then
  if docker container inspect aethera-app >/dev/null 2>&1; then
    warn "⚠  CloudNet runs on this machine, and nothing keeps it away from the panel and its database."
    warn "   Remove it (a node of a panel: on its page there, Remove), and add it again from this panel, which installs it next to itself with walls around it."
  else
    err "❌  CloudNet runs on this machine, and nothing would keep it away from the panel and its database."
    err "   Put the panel on another machine. Or remove CloudNet first (a node of a panel: on its page there, Remove), install the panel, and add CloudNet again from the panel, which installs it next to itself with walls around it. Nothing was changed."
    exit 1
  fi
fi

# ── Restore a moved panel ────────────────────
# Same version, same paths, the bundle's settings and data: done by
# aethera-migrate.sh of this installer's ref.

# Runs only the aethera-migrate.sh that wrote the bundle: the bundle names its
# SHA-256, and the one fetched here must match before it runs as root.

if [ "${1:-}" = "--restore" ]; then
  shift
  if [ "$(id -u)" != 0 ]; then
    err "❌  This must run as root: sudo bash install.sh --restore <bundle-file>"
    exit 1
  fi
  RESTORE_BUNDLE=""
  for a in "$@"; do
    case "$a" in -*) ;; *) RESTORE_BUNDLE="$a"; break ;; esac
  done
  [ -n "$RESTORE_BUNDLE" ] || { err "Usage: sudo bash install.sh --restore <bundle-file>"; exit 1; }
  [ -f "$RESTORE_BUNDLE" ] || { err "❌  No such file: $RESTORE_BUNDLE"; exit 1; }
  command -v gpg &>/dev/null || { err "❌  gpg is required to read the bundle (install the package gnupg)"; exit 1; }
  if [ -n "${AETHERA_RAW_BASE:-}" ]; then
    warn "⚠  AETHERA_RAW_BASE is set: aethera-migrate.sh comes from ${AETHERA_RAW_BASE}, not from GitHub."
    warn "   It runs only if it is the one that wrote the bundle."
  elif [ "$AETHERA_REF" = "master" ]; then
    warn "⚠  AETHERA_REF is not set: aethera-migrate.sh comes from master. Use the restore command the panel showed (with AETHERA_REF)."
  fi

  RESTORE_WORK="$(mktemp -d)"
  chmod 700 "$RESTORE_WORK"
  restore_cleanup() {
    gpgconf --homedir "$RESTORE_WORK/gpg" --kill all >/dev/null 2>&1 || true
    rm -rf "$RESTORE_WORK"
  }
  trap restore_cleanup EXIT
  curl -fsSL "${RAW_BASE}/aethera-migrate.sh" -o "$RESTORE_WORK/aethera-migrate.sh"

  # The passphrase, once: asked at the prompt, or read from AETHERA_PASSPHRASE_FD.
  # It goes on to gpg and to aethera-migrate.sh through pipes only.
  RESTORE_PASS=""
  if [ -n "${AETHERA_PASSPHRASE_FD:-}" ]; then
    case "$AETHERA_PASSPHRASE_FD" in *[!0-9]*) err "❌  AETHERA_PASSPHRASE_FD must be a file descriptor number"; exit 1 ;; esac
    IFS= read -r -u "$AETHERA_PASSPHRASE_FD" RESTORE_PASS || true
  elif have_tty; then
    printf '  Passphrase of the bundle: ' >/dev/tty
    IFS= read -rs RESTORE_PASS </dev/tty || true
    printf '\n' >/dev/tty
  else
    err "❌  The passphrase is asked at a prompt: run this on a terminal"
    exit 1
  fi
  [ -n "$RESTORE_PASS" ] || { err "❌  No passphrase given"; exit 1; }

  # Only the bundle's first file (meta/MANIFEST) is decrypted here.
  mkdir -m 700 "$RESTORE_WORK/gpg"
  WANT_SUM="$(gpg --homedir "$RESTORE_WORK/gpg" --batch --quiet --no-tty --no-symkey-cache --pinentry-mode loopback \
      --passphrase-fd 3 --decrypt "$RESTORE_BUNDLE" 3< <(printf '%s' "$RESTORE_PASS") 2>/dev/null |
    tar -xOf - --occurrence=1 meta/MANIFEST 2>/dev/null | sed -n 's/^migrate_sha256=\([a-f0-9]\{64\}\)$/\1/p' | head -n1 || true)"
  if [ -z "$WANT_SUM" ]; then
    err "❌  The bundle is refused: the passphrase is wrong, or the bundle was changed or is damaged, or it names no aethera-migrate.sh. Nothing was changed."
    exit 1
  fi
  HAVE_SUM="$(sha256sum "$RESTORE_WORK/aethera-migrate.sh" | cut -c1-64)"
  if [ "$HAVE_SUM" != "$WANT_SUM" ]; then
    err "❌  The aethera-migrate.sh from ${RAW_BASE} is not the one that wrote this bundle (SHA-256 ${HAVE_SUM}; the bundle names ${WANT_SUM})."
    err "   Use the restore command the panel showed: it names the panel's version (AETHERA_REF). Nothing was changed."
    exit 1
  fi
  info "aethera-migrate.sh is the one that wrote the bundle (SHA-256 ${HAVE_SUM})."

  set +e
  AETHERA_PASSPHRASE_FD=3 bash "$RESTORE_WORK/aethera-migrate.sh" restore "$@" 3< <(printf '%s\n' "$RESTORE_PASS")
  RESTORE_STATUS=$?
  RESTORE_PASS=""
  exit "$RESTORE_STATUS"
fi

# ── Options ──────────────────────────────────

# on, off or nothing (word): the way AETHERA_SERVER_HARDENING reads, "?" for a
# word it does not know (the panel takes that as on). Read as Compose reads it
# from .env for the panel: a quoted value is what its quotes hold, and anything
# after the closing one is dropped; an unquoted one ends where a comment begins
# (" #": a space, then "#"). A quote that is not closed reads "?".
hardening_word() {
  local w="${1:-}" q
  w="${w#"${w%%[![:space:]]*}"}"
  case "$w" in
    \"*|\'*)
      q="${w:0:1}"
      w="${w:1}"
      case "$w" in
        *"$q"*) w="${w%%"$q"*}" ;;
        *) echo "?"; return ;;
      esac
      ;;
    *) w="${w%% #*}" ;;
  esac
  # Blanks around the word go, as the panel trims them; blanks inside it stay.
  w="${w#"${w%%[![:space:]]*}"}"
  w="${w%"${w##*[![:space:]]}"}"
  w="$(printf '%s' "$w" | tr '[:upper:]' '[:lower:]')"
  case "$w" in
    '') echo "" ;;
    true|1|on|yes|enabled|enable) echo on ;;
    false|0|off|no|disabled|disable) echo off ;;
    *) echo "?" ;;
  esac
}

# What was asked for: on, off, or nothing (a new installation: on; one from
# before: as it is).
WANT_HARDENING="$(hardening_word "${AETHERA_SERVER_HARDENING:-}")"
if [ "$WANT_HARDENING" = "?" ]; then
  err "❌  AETHERA_SERVER_HARDENING is on or off, not \"${AETHERA_SERVER_HARDENING}\". Nothing was changed."
  exit 1
fi
HARDENING_OPTION=""
for a in "$@"; do
  case "$a" in
    --server-hardening|--no-server-hardening)
      if [ -n "$HARDENING_OPTION" ]; then
        err "❌  Give one of --server-hardening and --no-server-hardening. Nothing was changed."
        exit 1
      fi
      HARDENING_OPTION="$a"
      ;;
    *)
      err "❌  Unknown option: $a. Nothing was changed."
      exit 1
      ;;
  esac
done
case "$HARDENING_OPTION" in
  --server-hardening) WANT_HARDENING=on ;;
  --no-server-hardening) WANT_HARDENING=off ;;
esac

# The servers' containers on this machine whose env turns the image's
# autopause on (ENABLE_AUTOPAUSE, any value the image takes as true), by name.
# Fails when Docker cannot list or read them: no answer is no "none".
autopause_servers() {
  local names name env_out
  names="$(docker ps -a --filter label=aethera.type=minecraft --format '{{.Names}}')" || return 1
  for name in $names; do
    env_out="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$name")" || return 1
    if [ "$(printf '%s\n' "$env_out" | grep -Eic '^ENABLE_AUTOPAUSE=[[:space:]]*(true|yes|on|1)[[:space:]]*$' || true)" -gt 0 ]; then
      printf '%s ' "$name"
    fi
  done
}

# ── Target directory ─────────────────────────

AETHERA_DIR="${AETHERA_DIR:-./aethera}"
mkdir -p "$AETHERA_DIR"
cd "$AETHERA_DIR"
info "Installing into $(pwd)"

# Turning server hardening on for an installation from before: not while a
# server's container turns autopause on. Checked before anything is changed,
# unless its .env says on already; over a word this installer does not know
# too, which Compose may read otherwise than it does, as off.
HAS_HARDENING=""
[ -f .env ] && HAS_HARDENING="$(hardening_word "$(read_env AETHERA_SERVER_HARDENING)")"
if [ -f .env ] && [ "$WANT_HARDENING" = on ] && [ "$HAS_HARDENING" != on ]; then
  if ! docker info >/dev/null 2>&1; then
    err "❌  Docker does not answer (is it running, and may this user use it?): the servers' containers cannot be checked for ENABLE_AUTOPAUSE, so server hardening is not turned on. Nothing was changed."
    exit 1
  fi
  if ! PAUSED="$(autopause_servers)"; then
    err "❌  The servers' containers could not be read from Docker, so server hardening is not turned on. Nothing was changed."
    exit 1
  fi
  if [ -n "$PAUSED" ]; then
    err "❌  Server hardening is not turned on: the image's autopause (ENABLE_AUTOPAUSE) does not work with it, and these servers' containers turn it on: ${PAUSED}"
    err "   Remove ENABLE_AUTOPAUSE from each one's environment variables in the panel and start or restart it once (its container is made anew without it), then run this again. Nothing was changed."
    exit 1
  fi
fi

# ── Download deployment files ────────────────

info "Downloading $COMPOSE_FILE ..."
curl -fsSL "${RAW_BASE}/${COMPOSE_FILE}" -o "$COMPOSE_FILE"

info "Downloading .env.example ..."
curl -fsSL "${RAW_BASE}/.env.example" -o .env.example

info "Downloading $CF_SETUP ..."
curl -fsSL "${RAW_BASE}/${CF_SETUP}" -o "$CF_SETUP" && chmod +x "$CF_SETUP"

# ── .env setup ───────────────────────────────

NEW_ENV=0
if [ ! -f .env ]; then
  warn ".env not found — creating from .env.example"
  # The panel's secrets: the owner reads it, nobody else on the machine.
  (umask 077; cp .env.example .env)
  chmod 600 .env
  NEW_ENV=1

  # Generate a random JWT secret (matches run.sh)
  JWT_SECRET=$(openssl rand -hex 32 2>/dev/null || head -c 64 /dev/urandom | xxd -p | tr -d '\n' | head -c 64)
  sed -i "s|<random-64-char-hex>|${JWT_SECRET}|" .env

  # Generate a random MongoDB password (matches run.sh)
  MONGO_PASS=$(openssl rand -hex 16 2>/dev/null || head -c 32 /dev/urandom | xxd -p | tr -d '\n' | head -c 32)
  sed -i "s|<random-32-char-hex>|${MONGO_PASS}|" .env

  info "Generated JWT_SECRET and MONGO_PASS in .env"
  warn "Review .env and set ADMIN_PASSWORD before exposing the panel!"
else
  # One an older installer left readable by others is closed now.
  chmod 600 .env
  info ".env already exists — keeping your existing configuration"
fi

# ── Server hardening ─────────────────────────
# A new installation: on unless asked otherwise. One from before: as it was
# (off when its .env does not name it, never on by the .env.example below),
# unless asked otherwise.
HARDENING_NOTE=""
if [ "$NEW_ENV" = 1 ]; then
  if [ "$WANT_HARDENING" = off ]; then set_env AETHERA_SERVER_HARDENING false; else set_env AETHERA_SERVER_HARDENING true; fi
elif [ "$WANT_HARDENING" = on ]; then
  # A word it does not know is written over too: asked for, it ends on.
  case "$(hardening_word "$(read_env AETHERA_SERVER_HARDENING)")" in
    on) ;;
    *)
      set_env AETHERA_SERVER_HARDENING true
      info "Server hardening turned on (AETHERA_SERVER_HARDENING=true). An existing server gets it at its next start or restart from the panel; Docker's own restarts (after a crash or a reboot) keep its old container until then."
      ;;
  esac
elif [ "$WANT_HARDENING" = off ]; then
  case "$(hardening_word "$(read_env AETHERA_SERVER_HARDENING)")" in
    off) has_env AETHERA_SERVER_HARDENING || set_env AETHERA_SERVER_HARDENING false ;;
    *) set_env AETHERA_SERVER_HARDENING false; info "Server hardening turned off (AETHERA_SERVER_HARDENING=false)." ;;
  esac
elif ! has_env AETHERA_SERVER_HARDENING; then
  set_env AETHERA_SERVER_HARDENING false
  HARDENING_NOTE="Server hardening stays off on this installation, as before (AETHERA_SERVER_HARDENING=false). To turn it on, run this installer again with --server-hardening (it refuses while a server's container has ENABLE_AUTOPAUSE), or set AETHERA_SERVER_HARDENING=true in .env and run: docker compose -f ${COMPOSE_FILE} up -d"
  warn "$HARDENING_NOTE"
fi

# A word the panel does not know: it takes it as on. Said, so it is not a surprise.
HAS_WORD="$(read_env AETHERA_SERVER_HARDENING)"
if [ "$(hardening_word "$HAS_WORD")" = "?" ]; then
  warn "AETHERA_SERVER_HARDENING=${HAS_WORD} in .env is not a word it knows: taken as on. Set it to true or false."
fi

# ── Migrate: pull any new keys from .env.example into the existing .env ──
# Additive only (existing values untouched), so upgrades gain new config.
sync_env_keys

# ── Module registry sanity check ─────────────
# The existing .env is intentionally kept on upgrades. But warn loudly if the
# module registry isn't the Aethera Hub — a stale Paperview /shares URL or an
# empty value means the module catalog won't load.
REGISTRY_WARN=""
REG_URL="$(read_env MODULE_REGISTRY_URL)"
if [ -z "$REG_URL" ]; then
  REGISTRY_WARN="MODULE_REGISTRY_URL is empty — the module catalog will be unavailable."
elif ! printf '%s' "$REG_URL" | grep -q "modules\.getaethera\.de"; then
  REGISTRY_WARN="MODULE_REGISTRY_URL does not point at the Aethera Hub (modules.getaethera.de) — modules may not load."
fi
if [ -n "$REGISTRY_WARN" ]; then
  warn "⚠  $REGISTRY_WARN"
  warn "     current:  ${REG_URL:-<unset>}"
  warn "     expected: MODULE_REGISTRY_URL=https://modules.getaethera.de/api/registry"
fi

# Pin the chosen image tag into .env so compose + cloudflared-setup.sh agree.
export AETHERA_TAG="${AETHERA_TAG:-latest}"
set_env AETHERA_TAG "$AETHERA_TAG"

# ── Optional configuration ───────────────────
# Interactive when a terminal is available; otherwise honour env vars.

WANT_TUNNEL=0

if have_tty; then
  echo ""
  step "Optional configuration (press Enter to skip)"

  # CurseForge API key — only ask if not already set.
  if [ -z "$(read_env CURSEFORGE_API_KEY)" ]; then
    echo ""
    info "CurseForge API key — only needed to deploy CurseForge modpacks."
    echo "  Get one at https://console.curseforge.com/  →  API Keys."
    ask CF_KEY "  CurseForge API key (blank to skip): " || true
    if [ -n "${CF_KEY:-}" ]; then
      set_env CURSEFORGE_API_KEY "$CF_KEY"
      info "Saved CURSEFORGE_API_KEY to .env"
    fi
  fi

  # Panel exposure — published (default), localhost-only (for a local reverse
  # proxy like Caddy), or a Cloudflare tunnel. Tunnel token + hostname are
  # collected HERE (visible prompts on /dev/tty) and the tunnel is brought up
  # inline later — no child-script handoff, so it can't dead-end under curl|bash.
  # A saved token / existing overlay means "bring it up", never "silently skip".
  if [ -f docker-compose.tunnel.yml ] || [ -n "$(read_env TUNNEL_TOKEN)" ]; then
    info "Cloudflare tunnel already configured — it will be (re)started with the stack."
    WANT_TUNNEL=1
  else
    EXPOSE_PORT="$(read_env APP_PORT)"; EXPOSE_PORT="${EXPOSE_PORT:-3000}"
    echo ""
    info "How do you want to reach the panel?"
    echo "    1) Published on this host  (http://host:${EXPOSE_PORT})        [default]"
    echo "    2) Localhost only          (127.0.0.1 — behind Caddy/nginx)"
    echo "    3) Cloudflare Tunnel       (HTTPS, no open port)"
    ask EXPOSE_CHOICE "  Choice [1]: " || true
    case "${EXPOSE_CHOICE:-1}" in
      2)
        set_env APP_BIND 127.0.0.1
        info "Panel will bind to 127.0.0.1 — front it with your own reverse proxy."
        echo "  Optional: the public URL your proxy will serve (for correct links/cookies)."
        ask RP_URL "  Public URL (e.g. https://panel.example.com, blank to skip): " || true
        if [ -n "${RP_URL:-}" ]; then
          RP_URL="${RP_URL#https://}"; RP_URL="${RP_URL#http://}"; RP_URL="${RP_URL%/}"
          set_env APP_PUBLIC_URL "https://${RP_URL}"
          info "Saved APP_PUBLIC_URL=https://${RP_URL}"
        fi
        ;;
      3)
        echo "  Cloudflare dashboard: Zero Trust → Networks → Tunnels → Create → Cloudflared."
        echo "  Copy the long token after '--token' in the install command it shows."
        ask CF_TOKEN "  Paste tunnel token: " || true
        ask CF_HOST  "  Public panel hostname (e.g. panel.example.com): " || true
        if [ -n "${CF_TOKEN:-}" ] && [ -n "${CF_HOST:-}" ]; then
          CF_HOST="${CF_HOST#https://}"; CF_HOST="${CF_HOST#http://}"; CF_HOST="${CF_HOST%/}"
          set_env TUNNEL_TOKEN "$CF_TOKEN"
          set_env APP_PUBLIC_URL "https://${CF_HOST}"
          WANT_TUNNEL=1
          info "Saved tunnel token + public URL to .env"
        else
          warn "Token or hostname blank — skipping the tunnel (starting with the published port)."
        fi
        ;;
      *)
        # Published (default). Reset APP_BIND in case a prior run set loopback.
        set_env APP_BIND 0.0.0.0
        info "Panel will be published on the host port."
        ;;
    esac
  fi
else
  # Non-interactive: honour preset env vars / existing config.
  [ -n "${CURSEFORGE_API_KEY:-}" ] && set_env CURSEFORGE_API_KEY "$CURSEFORGE_API_KEY"
  if [ -n "${TUNNEL_TOKEN:-}" ] && [ -n "${APP_PUBLIC_URL:-}" ]; then
    set_env TUNNEL_TOKEN "$TUNNEL_TOKEN"
    set_env APP_PUBLIC_URL "$APP_PUBLIC_URL"
    WANT_TUNNEL=1
    info "Cloudflare tunnel configured from environment."
  elif [ -f docker-compose.tunnel.yml ] || [ -n "$(read_env TUNNEL_TOKEN)" ]; then
    WANT_TUNNEL=1
  else
    # No tunnel — honour AETHERA_BIND for headless loopback selection.
    case "${AETHERA_BIND:-}" in
      loopback|127.0.0.1)
        set_env APP_BIND 127.0.0.1
        [ -n "${APP_PUBLIC_URL:-}" ] && set_env APP_PUBLIC_URL "$APP_PUBLIC_URL"
        info "AETHERA_BIND=${AETHERA_BIND} — panel bound to 127.0.0.1 (front it with a reverse proxy)."
        ;;
      public|0.0.0.0)
        set_env APP_BIND 0.0.0.0
        ;;
    esac
  fi
fi

# ── Load config for data dirs + port ─────────
# NEVER `source .env`: values like the CurseForge key contain `$` sequences
# which, under `set -u`, expand as unbound variables and fatally kill the
# script (not catchable by `|| true`). Read only the keys we need, verbatim.

DATA_DIR="$(read_env AETHERA_DATA_DIR)";          DATA_DIR="${DATA_DIR:-./.aethera/run}"
BACKUP_DIR="$(read_env AETHERA_BACKUP_DIR)";      BACKUP_DIR="${BACKUP_DIR:-./.aethera/backup}"
UPLOAD_DIR="$(read_env AETHERA_WORLD_UPLOAD_DIR)"; UPLOAD_DIR="${UPLOAD_DIR:-./.aethera/world_upload}"
APP_PORT="$(read_env APP_PORT)";                  APP_PORT="${APP_PORT:-3000}"

mkdir -p "$DATA_DIR" "$BACKUP_DIR" "$UPLOAD_DIR"
info "Data directories ready"

# ── Pull + start ─────────────────────────────

info "Using image tag: ghcr.io/jaameypr/aethera-next:${AETHERA_TAG}"
info "Pulling images..."
docker compose -f "$COMPOSE_FILE" pull </dev/null

# Safety net: if the tunnel was requested but the token/URL aren't in .env yet
# (e.g. an overlay flag from a prior partial run), collect them now.
if [ "$WANT_TUNNEL" = "1" ] && { [ -z "$(read_env TUNNEL_TOKEN)" ] || [ -z "$(read_env APP_PUBLIC_URL)" ]; }; then
  if have_tty; then
    echo ""
    info "Cloudflare tunnel needs a token + hostname:"
    ask CF_TOKEN "  Paste tunnel token: " || true
    ask CF_HOST  "  Public panel hostname (e.g. panel.example.com): " || true
    if [ -n "${CF_TOKEN:-}" ] && [ -n "${CF_HOST:-}" ]; then
      CF_HOST="${CF_HOST#https://}"; CF_HOST="${CF_HOST#http://}"; CF_HOST="${CF_HOST%/}"
      set_env TUNNEL_TOKEN "$CF_TOKEN"; set_env APP_PUBLIC_URL "https://${CF_HOST}"
    else
      warn "Token/hostname missing — starting without the tunnel."
      WANT_TUNNEL=0
    fi
  else
    warn "Tunnel requested but TUNNEL_TOKEN/APP_PUBLIC_URL not set — starting without it."
    WANT_TUNNEL=0
  fi
fi

if [ "$WANT_TUNNEL" = "1" ]; then
  echo ""
  step "Setting up the Cloudflare tunnel..."
  setup_tunnel_inline
else
  info "Starting Aethera (app + mongo)..."
  docker compose -f "$COMPOSE_FILE" up -d </dev/null
fi

# ── Done ─────────────────────────────────────

echo ""
APP_BIND_NOW="$(read_env APP_BIND)"
if [ "$WANT_TUNNEL" = "1" ]; then
  info "✅  Aethera is running behind your Cloudflare tunnel."
  info "    Public URL:  $(read_env APP_PUBLIC_URL)"
  warn "    Finish the route in the Cloudflare dashboard (see the steps above)."
elif [ "$APP_BIND_NOW" = "127.0.0.1" ]; then
  info "✅  Aethera is running on http://127.0.0.1:${APP_PORT:-3000} (localhost only)."
  info "    Point your reverse proxy (Caddy/nginx) at 127.0.0.1:${APP_PORT:-3000}."
  PUB_URL="$(read_env APP_PUBLIC_URL)"
  if [ -n "$PUB_URL" ]; then
    info "    Public URL:  ${PUB_URL}"
  else
    warn "    Tip: set APP_PUBLIC_URL in .env to the address your proxy serves (correct links/cookies)."
  fi
  warn "First run: set ADMIN_PASSWORD in .env, or complete the /setup wizard via your proxy."
else
  info "✅  Aethera is running at http://localhost:${APP_PORT:-3000}"
  warn "First run: set ADMIN_PASSWORD in .env, or complete the /setup wizard:"
  warn "    http://localhost:${APP_PORT:-3000}/setup"
fi

echo ""
if [ -z "$(read_env CURSEFORGE_API_KEY)" ]; then
  step "CurseForge modpacks need an API key. To add one later:"
  echo "    1. Edit $(pwd)/.env  →  set  CURSEFORGE_API_KEY=<your key>"
  echo "    2. Apply it:  docker compose -f ${COMPOSE_FILE} up -d   (recreates the app with the new key)"
  echo ""
fi

if grep -qsx local /etc/aethera-runner/role; then
  step "CloudNet runs next to this panel. So that the walls around it fit this installation, run the update of its node once:"
  echo "    curl -fsSL <this panel's address>/api/nodes/install.sh | sudo sh -s -- --role cloudnet --update"
  echo ""
fi

info "Manage with:  docker compose -f ${COMPOSE_FILE} [logs -f | down | pull]"
if [ "$WANT_TUNNEL" = "1" ] || [ -f docker-compose.tunnel.yml ]; then
  info "Tunnel:       ./${CF_SETUP} --remove   (reopen the host port + drop the tunnel)"
fi

# Re-surface migration + registry notices at the very end — under curl | bash
# the early output scrolls past, so repeat where the admin will actually see it.
if [ -n "$ENV_KEYS_ADDED" ]; then
  echo ""
  warn "New .env keys were added from .env.example — review their values:"
  for k in $ENV_KEYS_ADDED; do warn "    + ${k}=$(read_env "$k")"; done
  warn "     (e.g. on a preview install set AETHERA_CHANNEL=experimental, then 'up -d')"
fi
if [ -n "$HARDENING_NOTE" ]; then
  echo ""
  warn "$HARDENING_NOTE"
fi
if [ -n "$REGISTRY_WARN" ]; then
  echo ""
  warn "⚠  Module registry: $REGISTRY_WARN"
  warn "     Edit .env → MODULE_REGISTRY_URL=https://modules.getaethera.de/api/registry, then:"
  warn "       docker compose -f ${COMPOSE_FILE} up -d"
fi
