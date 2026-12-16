#!/usr/bin/env bash
set -euo pipefail

# ─────────────────────────────────────────────
# Aethera — Quick Start
# ─────────────────────────────────────────────

COMPOSE_FILE="docker-compose.yml"

# Colours
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[aethera]${NC} $*"; }
warn()  { echo -e "${YELLOW}[aethera]${NC} $*"; }

# ── Pre-flight checks ───────────────────────

if ! command -v docker &>/dev/null; then
  echo "❌  Docker is not installed. Please install Docker first."
  exit 1
fi

if ! docker compose version &>/dev/null; then
  echo "❌  Docker Compose v2 is required. Please update Docker."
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
case "${1:-up}" in
  up|start|restart|rebuild)
    if open_cloudnet_here; then
      if docker container inspect aethera-app >/dev/null 2>&1; then
        warn "⚠  CloudNet runs on this machine, and nothing keeps it away from the panel and its database."
      else
        echo "❌  CloudNet runs on this machine, and nothing would keep it away from the panel and its database."
        echo "    Put the panel on another machine, or remove CloudNet first and add it again from the panel. Nothing was changed."
        exit 1
      fi
    fi
    ;;
esac

# ── .env setup ───────────────────────────────

if [ ! -f .env ]; then
  warn ".env not found — copying from .env.example"
  (umask 077; cp .env.example .env)
  chmod 600 .env

  # Generate a random JWT secret
  JWT_SECRET=$(openssl rand -hex 32 2>/dev/null || head -c 64 /dev/urandom | xxd -p | tr -d '\n' | head -c 64)
  sed -i "s|<random-64-char-hex>|${JWT_SECRET}|" .env

  # Generate a random MongoDB password
  MONGO_PASS=$(openssl rand -hex 16 2>/dev/null || head -c 32 /dev/urandom | xxd -p | tr -d '\n' | head -c 32)
  sed -i "s|<random-32-char-hex>|${MONGO_PASS}|" .env

  info "Generated JWT_SECRET and MONGO_PASS in .env"

  # Server hardening, on for a new installation. .env.example names it only
  # commented out, so that no installer from before copies it into an older .env.
  sed -i 's/^# AETHERA_SERVER_HARDENING=true$/AETHERA_SERVER_HARDENING=true/' .env
  grep -q "^AETHERA_SERVER_HARDENING=" .env || printf '\nAETHERA_SERVER_HARDENING=true\n' >> .env
  info "Server hardening is on (AETHERA_SERVER_HARDENING=true in .env)"
  warn "Review .env and set ADMIN_PASSWORD before first run!"
fi

# An .env an older version left readable by others is closed.
chmod 600 .env

# Migrate: ensure MONGO_PASS exists in older .env files
if ! grep -q "^MONGO_PASS=" .env 2>/dev/null; then
  MONGO_PASS=$(openssl rand -hex 16 2>/dev/null || head -c 32 /dev/urandom | xxd -p | tr -d '\n' | head -c 32)
  echo "" >> .env
  echo "# MongoDB auth (auto-generated)" >> .env
  echo "MONGO_USER=aethera" >> .env
  echo "MONGO_PASS=${MONGO_PASS}" >> .env
  # Remove legacy MONGODB_URI if present (now built by docker-compose)
  sed -i '/^MONGODB_URI=/d' .env
  warn "Migrated .env — added MONGO_USER/MONGO_PASS, removed legacy MONGODB_URI"
  warn "⚠  Run 'docker compose down -v && ./run.sh up' to re-init MongoDB with auth"
fi

# ── Data directories ─────────────────────────

source .env 2>/dev/null || true

# ── Compose topology (managed by cloudflared-setup.sh) ──
# .aethera.profile may define COMPOSE_FILES / COMPOSE_PROFILES to layer in
# docker-compose.tunnel.yml. Absent = default single-file published topology.
[ -f .aethera.profile ] && source .aethera.profile
COMPOSE_FILES="${COMPOSE_FILES:--f $COMPOSE_FILE}"
export COMPOSE_PROFILES="${COMPOSE_PROFILES:-}"

DATA_DIR="${AETHERA_DATA_DIR:-./.aethera/run}"
BACKUP_DIR="${AETHERA_BACKUP_DIR:-./.aethera/backup}"
UPLOAD_DIR="${AETHERA_WORLD_UPLOAD_DIR:-./.aethera/world_upload}"

mkdir -p "$DATA_DIR" "$BACKUP_DIR" "$UPLOAD_DIR"
info "Data directories ready"

# ── Parse command ────────────────────────────

CMD="${1:-up}"
shift || true

case "$CMD" in
  up|start)
    info "Starting Aethera (app + mongo)..."
    docker compose $COMPOSE_FILES up -d --build
    echo ""
    info "✅  Aethera is running at http://localhost:${APP_PORT:-3000}"
    ;;

  down|stop)
    info "Stopping Aethera..."
    docker compose $COMPOSE_FILES down
    info "Stopped."
    ;;

  restart)
    info "Restarting Aethera..."
    docker compose $COMPOSE_FILES restart
    info "Restarted."
    ;;

  logs)
    docker compose $COMPOSE_FILES logs -f --tail=100
    ;;

  rebuild)
    # Pull latest changes, discarding local modifications
    OLD_HASH=$(md5sum "$0" 2>/dev/null | cut -d' ' -f1)
    info "Pulling latest changes..."
    git reset --hard HEAD
    git pull
    chmod +x "$0"

    # Re-exec if run.sh itself was updated (forward all args)
    NEW_HASH=$(md5sum "$0" 2>/dev/null | cut -d' ' -f1)
    if [ "$OLD_HASH" != "$NEW_HASH" ]; then
      warn "run.sh was updated — re-executing..."
      exec "$0" rebuild "$@"
    fi

    # Optional: wipe game-server containers and data
    if [[ " $* " == *" --wipe-servers "* ]]; then
      warn "Wiping all game-server containers and data..."
      CONTAINERS=$(docker ps -a --filter "name=aethera-mc-" --filter "name=aethera-hyt-" -q)
      if [ -n "$CONTAINERS" ]; then
        info "Removing game-server containers..."
        docker rm -f $CONTAINERS
      else
        info "No game-server containers found."
      fi
      if [ -d "$DATA_DIR" ]; then
        info "Deleting server data ($DATA_DIR)..."
        rm -rf "$DATA_DIR"
        mkdir -p "$DATA_DIR"
      fi
      info "✅  Game-server wipe complete."
    fi

    info "Rebuilding and restarting app (keeping database intact)..."
    docker compose $COMPOSE_FILES up -d --build --force-recreate app
    info "✅  Rebuilt and running."
    ;;

  wipe-servers)
    warn "This will destroy ALL managed game-server containers and their data!"
    read -rp "Are you sure? [y/N] " confirm
    if [[ ! "$confirm" =~ ^[Yy]$ ]]; then
      info "Aborted."
      exit 0
    fi

    # Stop and remove all aethera-mc-* and aethera-hyt-* containers
    CONTAINERS=$(docker ps -a --filter "name=aethera-mc-" --filter "name=aethera-hyt-" -q)
    if [ -n "$CONTAINERS" ]; then
      info "Removing game-server containers..."
      docker rm -f $CONTAINERS
    else
      info "No game-server containers found."
    fi

    # Wipe server data directories
    if [ -d "$DATA_DIR" ]; then
      info "Deleting server data ($DATA_DIR)..."
      rm -rf "$DATA_DIR"
      mkdir -p "$DATA_DIR"
    fi

    info "✅  All game-server containers and data wiped."
    ;;

  status)
    docker compose $COMPOSE_FILES ps
    ;;

  seed)
    info "Running seed script..."
    docker compose $COMPOSE_FILES exec app node -e "
      import('./scripts/seed.mjs').catch(console.error)
    " 2>/dev/null || \
    docker compose $COMPOSE_FILES exec app npx tsx scripts/seed.ts
    ;;

  *)
    echo "Usage: ./run.sh [up|down|restart|logs|rebuild|status|seed]"
    echo ""
    echo "  up / start     Build and start all services"
    echo "  down / stop    Stop all services"
    echo "  restart        Restart services"
    echo "  logs           Tail container logs"
    echo "  rebuild        Force rebuild and restart (--wipe-servers to clean MC data)"
    echo "  wipe-servers   Remove all game-server containers and data"
    echo "  status         Show container status"
    echo "  seed           Run the admin seed script"
    exit 1
    ;;
esac
