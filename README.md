<div align="center">
  <h1>⚡ Aethera</h1>
  <p>Self-hosted game server management panel — built with Next.js, MongoDB, and Docker.</p>
</div>

---

## Overview

Aethera is a full-featured, self-hosted control panel for managing game servers. It organises servers into **projects**, enforces fine-grained **role-based permissions**, and talks directly to the Docker daemon to spin up, monitor, and control containers — no SSH required.

---

## Features

### 🗂️ Projects
- Group any number of servers under a named project with a unique short key
- Invite team members and assign project-level roles
- Per-project audit log tracking every significant action

### 👥 Role-Based Access Control
| Role | Project management | Server control | Blueprints | View only |
|------|--------------------|----------------|------------|-----------|
| **Owner** | ✅ Full | ✅ Full | ✅ | ✅ |
| **Admin** | ✅ | ✅ Full | ✅ | ✅ |
| **Manager** | ❌ | ✅ start/stop/console/files/backups | ✅ initialize | ✅ |
| **Viewer** | ❌ | ❌ | ❌ | ✅ |

Server-level permissions (`server.start`, `server.stop`, `server.console`, `server.files`, `server.backups`, `server.settings`) are auto-provisioned on member invite and can be fine-tuned individually.

### 🖥️ Server Management
- **Full lifecycle control** — create, start, stop (keep the container) or hard stop (remove it), restart or hard restart (rebuild the container, e.g. for a new Minecraft version or a modpack update), delete
- **Real-time console** — send commands and stream live log output
- **Live metrics** — CPU and memory usage streamed from Docker stats
- **Server status polling** — stopped / starting / running / stopping / error
- **Start with the host** — flag a server to be started when the host boots, even if it was stopped before
- **Custom Java args** — pass arbitrary JVM flags per server
- **`server.properties` editor** — edit all Minecraft server properties in-panel
- **Environment variable overrides** — set any Docker env var directly

### 🎮 Server Types
| Type | Category | Pack-driven |
|------|----------|-------------|
| Vanilla | Vanilla-like | — |
| Paper | Vanilla-like | — |
| Spigot | Vanilla-like | — |
| Purpur | Vanilla-like | — |
| Forge | Modded | — |
| Fabric | Modded | — |
| CurseForge | Pack | ✅ |
| Modrinth | Pack | ✅ |

Pack-driven servers resolve Minecraft version, loader, and loader version automatically from pack metadata.

### 📦 Mod & Content Management
- **Additional mods** — add mods from Modrinth or CurseForge on top of any pack server; they are injected via `MODRINTH_PROJECTS` / `CURSEFORGE_FILES` on every start
- **Exclude pack mods** — suppress specific mods bundled with a modpack without modifying the pack itself
- **Plugins** — dedicated endpoint for Bukkit/Spigot/Paper plugin management
- **Datapacks** — upload and manage vanilla datapacks per-world
- **.mrpack upload** — upload a Modrinth modpack file directly without needing a hosted URL

### 📐 Blueprints
- Create reusable **server templates** with a name and a RAM cap
- Managers and Admins can **initialize** a blueprint into a live server (capped at the blueprint's RAM limit)
- Once claimed, a blueprint links back to the created server
- Prevents unauthorized over-provisioning of resources

### 💾 Backup System
- **Selective component backups** — choose any combination of: `world`, `config`, `mods`, `plugins`, `datapacks`
- **Async jobs** — large backups run in a background worker process; the UI shows live progress
- **Download & restore** — download any backup as a `.tar.gz` archive or restore it in-place
- **Import backups** — import `.zip` or `.tar.gz` archives from external tools
- **Startup cleanup** — stuck async jobs are resolved automatically on panel restart

### 📁 File Manager
- Browse the full server data directory in-browser
- Read and write individual files without leaving the panel

### 🤝 Discord Integration
- **Admin setup** — set `DISCORD_BOT_TOKEN` in the environment and invite the bot to Discord once
- **Project linking** — a project manager generates a short-lived verification code in the panel, then uses it via the bot command in their Discord guild to link the project to that guild
- **Event notifications** — once linked, the bot posts server events (started, stopped, backup created, error) as embeds to a `#aethera` or `#server-status` channel, falling back to the first available text channel
- **Discord module** — optional Spring Boot bot that polls server logs and handles whitelist approval callbacks

### 🧩 Module System
- Install, start, stop, and remove Docker-based **add-on modules** from a remote registry
- Modules run on `aethera-net` alongside the panel and communicate internally
- **SSO** — short-lived JWTs (signed with `JWT_SECRET`) are passed to modules for authenticated callbacks
- **API key provisioning** — modules that declare `auth.strategy: api_key` receive an auto-generated key in their config
- **Paperview** — built-in integration for the Paperview file viewer module

### 🛡️ Admin Panel
- **User management** — create, enable/disable, and manage users
- **Role management** — define custom roles with granular permission sets
- **System metrics** — live host CPU and memory overview
- **Setup wizard** — first-run wizard to create the initial admin account without touching the CLI

### 🔐 Authentication
- Stateless **JWT** auth (access token 15 min, refresh token 7 days)
- Refresh tokens stored in the database and rotated on use
- Middleware-enforced route protection

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | [Next.js 16](https://nextjs.org) (App Router) |
| Language | TypeScript |
| Database | MongoDB 7 via Mongoose |
| Container orchestration | Docker (via `@pruefertit/docker-orchestrator`) |
| Styling | Tailwind CSS v4 + shadcn/ui |
| Auth | JWT (access + refresh) |
| Theming | next-themes (dark / light) |
| Testing | Vitest |

---

## Deployment

### Prerequisites
- Docker & Docker Compose v2
- A host where the panel container can reach the Docker socket

### Quick Start (one command)

The fastest way to get a panel running from the pre-built image — no clone, no source build:

```bash
curl -fsSL https://raw.githubusercontent.com/jaameypr/aethera-next/master/install.sh | bash
```

The installer will:
- Verify Docker and Docker Compose v2 are present
- Create a target directory (`./aethera` by default — override with `AETHERA_DIR`)
- Download `docker-compose.prod.yml` and `.env.example` into it
- Generate a fresh `.env` with random `JWT_SECRET` and `MONGO_PASS`
- Create the data directories, pull the image, and start the stack

When it finishes, open `http://localhost:3000` (or `APP_PORT` if overridden) and complete the `/setup` wizard. **Set `ADMIN_PASSWORD` in `.env` (or use the setup wizard) before exposing the panel.**

To install a specific channel, set `AETHERA_TAG` on the `bash` that runs the installer (defaults to `latest`):

```bash
curl -fsSL https://raw.githubusercontent.com/jaameypr/aethera-next/master/install.sh | AETHERA_TAG=0.2.0 bash
```

### Manual install (pre-built image)

Prefer to drive Compose yourself? Pull the published image and use the production compose file:

```bash
# 1. Download the production compose file and the env template
curl -fsSLO https://raw.githubusercontent.com/jaameypr/aethera-next/master/docker-compose.prod.yml
curl -fsSLO https://raw.githubusercontent.com/jaameypr/aethera-next/master/.env.example

# 2. Create your env file and fill in secrets
cp .env.example .env
openssl rand -hex 16   # → MONGO_PASS
openssl rand -hex 32   # → JWT_SECRET

# 3. (Optional) Pull the image up front
docker pull ghcr.io/jaameypr/aethera-next:latest

# 4. Start the stack
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
```

The image is published to the GitHub Container Registry as `ghcr.io/jaameypr/aethera-next`. Available tags:

| Tag | Channel | Description |
|-----|---------|-------------|
| `latest` | Stable | Most recent tagged release (also tagged `0.2.0`, `0.2`, …) |
| `edge` | Master | Latest build from the `master` branch |
| `experimental` | Experimental | Latest build from the `experimental` branch (also `experimental-<sha>`) |

Select a tag via the `AETHERA_TAG` environment variable, which `docker-compose.prod.yml` reads (defaults to `latest`):

```bash
AETHERA_TAG=edge docker compose -f docker-compose.prod.yml up -d
```

The panel is available at `http://<host>:3000` (or `APP_PORT` if overridden).  
On first run, the setup wizard will guide you through creating the admin account.

### Key Environment Variables

| Variable | Description |
|----------|-------------|
| `MONGO_PASS` | MongoDB root password |
| `JWT_SECRET` | Secret used to sign all JWTs. It also seals the panel's key that nodes pin (Admin → Nodes): keep it when the panel moves, since with another one no node can connect |
| `AETHERA_DATA_DIR` | Host path for server data volumes |
| `AETHERA_BACKUP_DIR` | Host path for backup storage |
| `AETHERA_MAX_UPLOAD_BYTES` | *(Optional)* Most one chunked upload (backup import, modpack) may hold, in bytes (default: 20 GiB). Uploads not finished within a day are removed. |
| `AETHERA_MINECRAFT_IMAGE` | Docker image for Minecraft servers (default: `itzg/minecraft-server`). A claimed blueprint gets it too, if it is allowed |
| `AETHERA_ALLOWED_IMAGES` | *(Optional)* Images a new server, or a server's new image, may use besides `itzg/minecraft-server`: comma-separated repositories in lowercase, any tag or digest (e.g. `ghcr.io/me/mc`). Any other image is refused; existing servers keep theirs. A node checks its own list, given at install with `--allowed-images` |
| `DISCORD_BOT_TOKEN` | *(Optional)* Enable Discord integration |
| `CURSEFORGE_API_KEY` | *(Optional)* Enable CurseForge pack support |
| `MODULE_REGISTRY_URL` | *(Optional)* Hub base URL for the module registry (panel appends `/{version}`). Legacy Paperview `/shares/{id}` URLs still work. |

See `.env.example` for the full list.

### Moving the panel to another machine

1. **Admin → System → Move this panel**: choose whether the address stays (a Cloudflare tunnel) or changes, and how the servers of this machine travel (on nodes already, or packed with `--include-local-servers`). Preparing puts the panel in maintenance: nothing can be changed, nodes stay connected and learn a new address, servers on nodes keep running.
2. On the old machine, run the export command that page shows (`sudo bash aethera-migrate.sh export`, as root). It first checks that everything can travel and that the disk has room; only then does it stop the panel, its database, modules and tunnel, and write one bundle encrypted with a passphrase it asks for (never an argument). Nothing is deleted. If it fails after the stop, it says how to go back.
3. Copy the bundle to the new machine yourself, into a folder only root can write (for example `/root`), then run the restore command the page showed (`sudo AETHERA_REF=<version> bash install.sh --restore <bundle>`). It runs only the `aethera-migrate.sh` that wrote the bundle, refuses a changed bundle, a wrong passphrase and a bundle it cannot run, proves the database is the bundle's before the panel starts, writes a new address into `.env`, and starts the panel in maintenance. The report on the same page compares everything with the bundle; an admin ends maintenance there.
4. Nodes move over by themselves once the old panel stops answering, and refuse the old panel from then on. Afterwards, wipe the old machine's data or keep it switched off, and rotate the tunnel token (the bundle holds it).
5. To go back instead: stop the whole new installation, its tunnel included, then run `sudo bash aethera-migrate.sh resume` on the old machine. Changes made on the new panel are not on the old one.
6. Once the move is done, or given up and the old panel resumed, delete the bundle or keep it offline. Restored again later, it would take the nodes from the panel that runs then: its generation comes from the clock.

---

## Development

Build and run from source — this path uses the existing `docker-compose.yml` (which builds the image locally) via `run.sh`:

```bash
# Clone the repo, then build and start the stack from source
./run.sh up      # builds the image and starts app + mongo
```

Or run the Next.js app directly without Docker:

```bash
npm install
npm run dev       # start dev server at http://localhost:3000
npm run build     # production build
npm test          # run Vitest test suite
```
