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
- **Mods of a server reached by hostname** — for Fabric and NeoForge the panel adds the mod that reads the router's PROXY header itself, and drops it from `MODRINTH_PROJECTS` if it is listed there too. It does not read a file given to the image with `@` (`MODRINTH_PROJECTS=@/path`): do not list that mod in such a file, or it is installed twice and the server does not start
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
- **All backups in one list** — download or delete any backup you may use, also those of a server that was deleted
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

### 🌐 Nodes
- Run servers on other Linux machines through a small runner, added with one command (see [Nodes](#nodes-servers-on-other-machines))
- Move a server, or empty a whole host, with its backups; checked before the switch, the old copy kept until you confirm
- Update runners from the panel, remove nodes cleanly, and move the panel itself to another machine

### 🕸️ Networks (CloudNet)
- Run a whole Minecraft network, with a proxy, lobbies and game modes whose servers come and go by themselves, on machines of its own (see [Networks](#networks-cloudnet-on-other-machines))
- Live diagrams of who plays where and what runs on which machine; console, logs, files and backups of its servers, and the templates they are made from
- Several machines as one network, joined over WireGuard; CloudNet is updated from the panel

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
- Generate a fresh `.env` with random `JWT_SECRET` and `MONGO_PASS`, and server hardening on (`AETHERA_SERVER_HARDENING=true`; `... | bash -s -- --no-server-hardening`, or `AETHERA_SERVER_HARDENING=off` on the `bash`, leaves it off)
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
#    Server hardening, on for a new installation (.env.example names it
#    commented out only; unset is off):
echo "AETHERA_SERVER_HARDENING=true" >> .env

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
| `APP_PUBLIC_URL` | *(Optional)* The panel's public address. Nodes need it, as an `https://` address: their runners talk to the panel there |
| `JWT_SECRET` | Secret used to sign all JWTs. It also seals the panel's key that nodes pin (Admin → Nodes): keep it when the panel moves, since with another one no node can connect |
| `AETHERA_DATA_DIR` | Host path for server data volumes |
| `AETHERA_BACKUP_DIR` | Host path for backup storage |
| `AETHERA_MAX_UPLOAD_BYTES` | *(Optional)* Most one upload in pieces (a server's file or world, a backup import, a modpack, a file of the personal directory) may hold, in bytes (default: 20 GiB). Uploads not finished within a day are removed. How much each user may import in all (default: 50 GiB) is set under Admin → Users. |
| `AETHERA_USER_FILES_MAX_BYTES` | *(Optional)* Most the files of one user's personal directory (Verzeichnis → Upload) may take together, in bytes (default: 10 GiB); each counts at least 1 MiB. A file is removed after 48 hours |
| `AETHERA_MINECRAFT_IMAGE` | Docker image for Minecraft servers (default: `itzg/minecraft-server`). A claimed blueprint gets it too, if it is allowed |
| `AETHERA_ALLOWED_IMAGES` | *(Optional)* Images a new server, or a server's new image, may use besides `itzg/minecraft-server`: comma-separated repositories in lowercase, any tag or digest (e.g. `ghcr.io/me/mc`). Any other image is refused; existing servers keep theirs. A node checks its own list, given at install with `--allowed-images`. A server is stopped as Docker would, with its image's stop signal (SIGTERM unless the image sets another), except that the signal is sent again while the container runs, less often each time (after 2, 4, then every 8 s), until it ends or the stop's timeout has passed and it is killed: an allowed image must take a repeated stop signal as the same stop |
| `AETHERA_SERVER_HARDENING` | *(On for a new installation)* `true`: a server's container is created with `no-new-privileges` and only the capabilities the itzg image needs (CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL; all others dropped), and with a limit on its processes and threads (`AETHERA_SERVER_PIDS_LIMIT`). `false`, or unset (an installation from before it was the default), creates containers as Docker does by default. Applies to containers created while it is on: an existing server gets it at its next start or restart from the panel; Docker's own restarts (after a crash or a reboot) keep its old container until then, and its page says so. The panel and each runner log the setting in effect when they start (`Server hardening: on|off (AETHERA_SERVER_HARDENING=<value>)`), with a warning when it is unset or a word they do not know (taken as on); Admin → Nodes shows it for each host, Admin → System for the panel's machine. The image's autopause (`ENABLE_AUTOPAUSE` in a server's environment) does not work with it, since its knockd needs privileges this takes away: while it is on, a server that turns autopause on is refused (its create, the save of its environment, its start, a move to such a host), with a message that says to remove `ENABLE_AUTOPAUSE`; its page says why it does not start. A node reads its own, which its install command sets (on unless `--no-server-hardening`) |
| `AETHERA_SERVER_PIDS_LIMIT` | *(Optional)* The most processes and threads a hardened server's container may have (Docker's `--pids-limit`), so that a fork bomb in a plugin stops there instead of using up the machine's (default: `4096`). Every Java thread counts: a large modpack on a machine with many cores runs some hundreds to a thousand or so, and the default leaves room for several times that. A whole number from 256 to 4194304; any other value is not taken, and the default applies (the panel and each runner warn of it when they start). Applies only while `AETHERA_SERVER_HARDENING` is on, to containers created from then on. A node's runner reads its own, which its install command sets with `--pids-limit` (the default without it) |
| `AETHERA_NETWORK` | *(Optional)* Further Docker networks the panel is in, comma-separated, besides `aethera-net` (the shipped compose files' network, always counted). The DNS check of a players' domain never looks up a name under one of them: Docker's DNS answers `<container>.<network>` there |
| `DISCORD_BOT_TOKEN` | *(Optional)* Enable Discord integration |
| `CURSEFORGE_API_KEY` | *(Optional)* Enable CurseForge pack support |
| `MODULE_REGISTRY_URL` | *(Optional)* Hub base URL for the module registry (panel appends `/{version}`). Legacy Paperview `/shares/{id}` URLs still work. |

See `.env.example` for the full list.

### One panel process per database

The panel is **one process** per MongoDB database: its runner sessions, the order queue, which nodes are online and the locks for folder names and ports live in that process's memory, so two panel processes on one database would split them. This is enforced at the start: a panel takes a lease in the database (renewed every 10 seconds, 30 seconds long) before it starts anything. A second panel process that finds it held waits up to 45 seconds (a restart or a self-update, where the old and the new process overlap for a moment, passes), then exits with a message that names the process that holds it. A panel that crashed frees its lease by itself within 30 seconds; a clean stop gives it back at once. Do not run several replicas of the panel container, and do not point two panels at one database (give each its own). The backup worker and the scripts (`aethera-migrate.sh`, `install.sh`) are not a second panel and are not refused.

A node that was revoked in **Admin → Nodes** is told so (signed by the panel), says so in its log and stops asking the panel; enroll it anew (remove the runner container and its volume as the runner's log says, add a node in the panel and run its install command) to use the machine again. A network error, a 5xx or an answer of a proxy in front of the panel is never read as a revocation: the runner keeps trying.

### Nodes: servers on other machines

A node is another Linux machine with Docker whose servers the panel runs through a small program on it, the runner (`aethera-runner`). Servers keep running when the panel is down; the panel talks to a runner only over https. A machine without nodes works exactly as before.

**Adding a node.** The panel needs an https address first (`APP_PUBLIC_URL`). Then **Admin → Nodes → Add node**: give it a name, and run the command the page shows on the new machine, as root. The command holds a token that works once and for 15 minutes. It installs Docker if it is missing (it asks first), starts the runner with no published port, and the node comes online on the page. The runner gets the machine's Docker socket, which is root on that machine: use a machine meant only for Aethera servers. Options of the install command: `--data-dir`, `--backup-dir`, `--allowed-images` (images its servers may run besides `itzg/minecraft-server`), `--no-server-hardening` (servers' containers without hardening; by default they get it, see `AETHERA_SERVER_HARDENING`), `--pids-limit` (the most processes and threads such a container may have, see `AETHERA_SERVER_PIDS_LIMIT`; kept when the runner is updated), `--routing-subnet` (the IPv4 range, /16 to /22, that the networks of servers reached by hostname are cut from; default `10.213.0.0/16`. If the machine's own network uses that range, give another one: a Docker network over it can cut the machine off from that network, SSH included).

**A server that shows "stopping" while its node connects.** When a node's runner connects, the panel removes each stopped server's kept container that it would not make the same way now (settings changed while the node was away, or a container made before server hardening). For the few seconds that takes, that server shows "stopping" and its actions are refused; then it is "stopped" again, and its next start makes the container anew. Nothing is lost.

**Moving a server.** On the server's page, **Move to another host → Move to…**. A running server is stopped, copied with its backups, checked against the source, and started on the new host; it is down only while it is copied. If anything fails, it stays on (or goes back to) its source, running again if it ran before. The copy on the old host stays until you **Confirm move** at the top of the server's page.

**Emptying a host.** **Admin → Nodes → Empty this host** moves the servers of a node, or of this machine, one after another to the hosts you choose, and ends with one confirmation for all of them. A server that fails or is skipped does not stop the run.

**Updating runners.** Runner and panel carry the same version. The panel serves runners of its own version and the release before it; any other runner stays connected, its servers keep running, and it is shown as "Update needed" (or "Newer than this panel": then update the panel). Always update the panel first, then the runners: **Admin → Nodes → Update** on a node, or **Update all runners**. The runner pulls the panel's runner image by its digest and replaces its own container through a short-lived helper; no server stops, and if the new runner does not reach the panel, the old one runs again and the page says why. A runner is updated only while no backup, restore, move or run of "empty this host" touches its node: replacing it would cut them off. **Update all runners** leaves such nodes out and says why. By hand on the node, as root: the install command with `--update` instead of `--token` (`curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --update`). The panel never takes a runner back to an older version, nor to another build of the version it has; that is done by hand, if at all. If an update was cut off half-way and the node shows a stopped container `aethera-runner-old` (or none named `aethera-runner`), run that `--update` command on the node: it finds the runner under either name and puts it right.

**Removing a node.** **Admin → Nodes → Remove**. While servers or backups are on the node, move them first (Empty this host), or tick "leave their data on that machine": they then stay in the panel, marked as on a removed node, and can only be deleted. The node's key is revoked, and the page shows two commands to run on the machine as root: `--uninstall` removes the runner, its key and its servers' containers (their files and backups stay), `--uninstall --purge` also deletes the data and backup folders the runner was given. Both ask before they remove anything (`--yes` skips the question). **Revoke** alone cuts a node off at once and for good, without removing it from the list.

### Networks: CloudNet on other machines

A network is one Minecraft network run by [CloudNet](https://cloudnetservice.eu/) 4: a proxy that players join, and services behind it, which are *static* (they keep their world) or *rotating* (made from a template, gone when they stop). CloudNet runs on Linux machines of its own (one node may run [on the panel's machine](#cloudnet-on-the-panels-machine)); the panel installs it there, watches it and works with it through a runner in its CloudNet role. Docker has no part in it, and such a machine runs no Docker servers.

**What it needs.** The panel's https address (`APP_PUBLIC_URL`), and per node a fresh 64-bit Debian 12 or newer, or Ubuntu 22.04 or newer, with systemd and at least 4 GB of free disk space. CloudNet 4 runs its services on Java 25, which the install brings, so game versions that need an older Java do not run in a network.

**Creating one.** **Networks → New network**: a name, its first node, and one command to run on that machine as root. The command holds a token that works once and for 15 minutes. It checks the machine first and changes nothing when it refuses; what it does is undone when it fails. It installs CloudNet and the runner, each as a user of its own, asks for the Minecraft EULA, and turns ufw on with two ports open: SSH and the proxy's (25565, or `--proxy-port`). Adding a node needs the global permission `nodes.manage`. The page of a new network then shows the console commands that make a first proxy and a first lobby.

**Who may do what.** A network has its own members, apart from projects: its owner, admins, managers (services, console, files, templates, backups, players) and viewers (look only). A global admin who is no member has no way in. **Files, templates and the node console are as good as running programs on the network's machines**: whoever may place a plugin there can do all that CloudNet's user can. Give these rights only to people you trust with those machines.

**Ports.** Only SSH and the proxy's port are open. CloudNet's own ports and its servers are not: a server behind the proxy believes what the proxy says about a player, so anyone who reached it directly could be anyone. Further ports can be opened and closed on the **Nodes** tab, with `nodes.manage`, and each change is logged.

**Templates, files, backups.** What you change in a template applies to services made from it afterwards. Static services have their files and backups on their page; a backup is made while the service runs, and a restore stops it, puts the files in place and starts it again. Backups lie on the node that has the service, where CloudNet itself cannot read them, and the network's **Backups** tab can limit how many of each service are kept. Download the ones you must not lose: they are gone with their machine.

**Several nodes.** Add a second node on the **Nodes** tab, run its command, then **Connect**. The nodes get private addresses and talk over WireGuard. Before you connect:

- UDP port 51820 must get through from node to node. The install's own firewall is taken care of, but a provider's firewall in front of the machines is yours to open.
- CloudNet restarts on the nodes that take part, which ends their services and disconnects their players. Pick a quiet moment.
- CloudNet does not copy templates or static services between nodes. **Copy to the other nodes** in the Templates tab sends a template there. A static service has to stay on the node that has its files: the panel ties loose static tasks to the first node when the second one joins, and names those that are tied to none.
- A node that was cut off for longer stays apart when it is back. The Nodes tab says so, and **Connect** joins it again.

**Updating.** Always the panel first, then the runners (**Update runner** on the Nodes tab or on Admin → Nodes), then CloudNet (**Update CloudNet** on the Nodes tab). A panel supports the CloudNet versions it names there and installs no other. An update of CloudNet goes from node to node and stops every service on each; worlds are saved first, and a node whose new version does not answer goes back to the one before. By hand on a node, as root: the install command with `--role cloudnet --update` instead of the token.

**Removing.** A node of several is removed on the network's **Nodes** tab: it takes no new services, its services end, the others let it in no more, and then its key is revoked. The last one is removed there or on Admin → Nodes. Then run the uninstall command the page shows on the machine, as root: `--role cloudnet --uninstall` takes off CloudNet, the runner, their users and their firewall rules, and keeps CloudNet's data and the backups, readable by root only; with `--purge` those go as well. A network can be deleted once it has no nodes any more. If a machine was taken over, **Revoke** it: the other nodes drop it at once. Then look through tasks, groups and templates on the others, since a node of a cluster can change them.

### CloudNet on the panel's machine

A CloudNet network's node usually has a machine of its own. One CloudNet node, and only one, may run on the panel's own machine instead. **CloudNet runs plugins and server files that others wrote, here right next to the panel and its database.** The install walls it off (below), but a machine of its own is still the safer place.

**Installing it.** On the network's **Nodes** tab, **Add node**, turn on **On the panel's machine**, and run the command as root on that machine. It is the usual command with `--force-local`, which the install takes only where that panel really runs. It needs 64-bit Debian 12 or newer or Ubuntu 22.04 or newer with systemd, 20 GB of free disk space, at least 1.5 GB of memory left over for CloudNet, and `nftables.service` turned off. No network bridge of your own may have a name that starts with `br-`, and the default route may not leave through one: the install tells Docker's bridges from your network by that name. Nothing is changed when a check fails, and a failure later on is undone.

**Ports.** They stay clear of the panel's Docker servers, also of stopped ones; a server that has one of them keeps it, and the install says so. From then on the panel gives no server one of these:

| Port | Used by | Reachable from |
|------|---------|----------------|
| 44950/tcp (`--proxy-port`) | CloudNet's proxy | the panel's router, on this machine |
| 44955 to 45954 (`--service-ports <from>-<to>`) | CloudNet's services, such as lobbies | this machine, and the network's other nodes once they are connected |
| 1410/tcp | CloudNet itself | the same |
| 2812/tcp | CloudNet's REST API | this machine only |

The firewall is never turned on or off, and its defaults stay. Where ufw is on, one rule is added, so that the panel's router reaches the proxy: for the router's own Docker network, and no other. No port is opened to the internet, and none can be opened from the panel: players come through the panel's router on 25565. A node that is revoked keeps its ports until it is removed, as CloudNet may still run.

**Memory.** CloudNet and all its services together get a limit the kernel holds: what is left after the limits of the panel, its database and all servers and 1 GB for the system, at most half of the machine's memory. `--memory <MB>` sets another one. When the machine runs out of memory, CloudNet's services end first.

**What CloudNet cannot reach.** It runs as a user of its own, without Docker's socket and with no right to the panel's data, backup and compose folders, its database or the servers' files. Rules of nftables refuse its connections to everything else on this machine, such as the database, the panel and the servers' RCON, and to a cloud provider's address for the machine's own keys; the internet stays open to it. A plugin that needs a port of this machine (say, MySQL) needs a line in `/etc/aethera-runner/own.nft`, which explains it. The rules are loaded again every half minute, as another program's `nft flush ruleset` would take them away, and the network's **Nodes** tab says whether they stand. The install tries all this as CloudNet's own users, and stops if one of them gets at something. After the panel gets a new data folder, or Docker a network whose bridge you named yourself, run the `--role cloudnet --update` command once more, so that it is shut off too.

**Players.** Give the panel's machine a players' domain (**Admin → Nodes**). Then set a hostname on the network's **Nodes** tab, and tell the proxy to listen where the router reaches it, in CloudNet's console, with your proxy task's name for `Proxy`:

```
tasks task Proxy set startPort 44950
tasks task Proxy set hostAddress public
```

Stop the proxy's service afterwards: the next one CloudNet starts listens there. `public` is this machine's address on Docker's bridge here, not the one the internet sees. Services need Java 25, which the install brings.

**With nodes on other machines.** It can be connected with them like any other node. **Whoever takes over another node of the network can then run code on the panel's machine too, as CloudNet's user.** What keeps that user away from the panel stays, so connect only machines you trust as much as this one. Set the machine's public IP address with **Address** first. The panel does not touch this machine's firewall: if one is on, **Connect** names the commands that let the other nodes in. The nodes share their tasks, so give the proxy on this machine a task of its own that only this node runs.

**Removing it.** Remove the node in the panel, or run `sudo sh /usr/local/lib/aethera/cloudnet-node.sh --role cloudnet --uninstall` on the machine. CloudNet, its users, its rules and its limit go; Docker, the panel, its folders and the rest of the firewall stay as they are.

**After the panel moves to another machine** the node stays where it is and becomes a node on another machine; its hostname on the router is gone. For players to reach its proxy directly, set `public` in `ipAliases` of `/opt/cloudnet/config.json` to `0.0.0.0`, have CloudNet read it again (`POST /api/v3/node/reload?type=config` of its REST API, or a restart), stop the proxy's service, and open the proxy's port in the machine's firewall.

### Upgrading to 1.4.2

1.4.2 closes known security holes in the packages the panel is built on, Next.js first of all, and changes no settings. Install it soon if your panel can be reached from the internet. Update the panel first, then the runners, with **Update all runners** (Admin → Nodes). It contains the fixes of 1.4.1: from 1.4.0 you can update straight to it; then read the notes of 1.4.1 below as well.

- **Next.js 16.1.6** could be kept busy with crafted requests until the panel no longer answered. Game servers that were running did not depend on that.
- **Moving a server reached by name:** "Move to…" stayed available when the new name turned out to be taken. The panel refused the move; now the button says so first.

### Upgrading to 1.4.1

1.4.1 fixes errors of 1.4.0 and changes no settings. Update the panel first, then the runners, with **Update all runners** (Admin → Nodes).

- **NeoForge servers reached by name.** With 1.4.0 nobody could join them, and they were missing from the players' server list: the settings of the mod that reads the router's PROXY header were written where the mod does not look. After the update (on a node, its runner's), restart such a server once from the panel, which writes them right. Nothing has to be changed by hand; a `config/haproxycompat-common.toml` corrected by hand is written anew.
- **Moving the panel.** A bundle with 2 GiB or more in one piece, usually the backups, was refused by the restore as damaged. A bundle written by 1.4.0 stays refused: go back on the old machine with `aethera-migrate.sh resume`, update the panel there, and export again. `aethera-migrate.sh` of 1.4.0 also left its temporary folders behind, on the new machine with a copy of the `.env` in them: delete `.aethera-migrate.*` in `/tmp` and next to the bundle, on both machines, once no move is running.
- **Backups of deleted servers** can now be deleted in the list of all backups.

### Upgrading to 1.4.0

1.4.0 brings CloudNet networks; they are optional. An installation without them keeps working as before, with the changes below. Update the panel first (the self-update, or by hand with `AETHERA_TAG=1.4.0` in `.env`, as described for 1.3.0), then the runners, with **Update all runners** (Admin → Nodes).

**The personal directory** takes large files now, in pieces. A user's files may have 10 GiB together (`AETHERA_USER_FILES_MAX_BYTES`). `POST /api/files` with a form is gone: a script that used it sends pieces to `/api/files/chunk` and then calls `/api/files/finish`. Files whose 48 hours are over are now deleted from the disk too; those uploaded by versions before 1.3.0 have other names and stay in the upload directory until you delete them.

**Server hardening** (`AETHERA_SERVER_HARDENING`) is now on for new installations and new nodes. An installation from before keeps what it had: off, its containers created as before. The installer writes `AETHERA_SERVER_HARDENING=false` into its `.env` and says so; its runners keep their setting across updates.

Update the panel to 1.4.0 first, then turn hardening on: 1.3.0 does not refuse a server whose autopause does not work hardened (below). To turn it on:

- the panel's own servers: set `AETHERA_SERVER_HARDENING=true` in the installation's `.env`, then `docker compose -f docker-compose.prod.yml up -d` in its folder. The installer does the same after checking the servers first: `curl -fsSL https://raw.githubusercontent.com/jaameypr/aethera-next/master/install.sh | AETHERA_DIR=<the installation's folder> AETHERA_TAG=1.4.0 bash -s -- --server-hardening` (without `AETHERA_TAG` it moves the panel to `latest`, as any run of the installer does);
- a node: on the node, as root, `curl -fsSL <panel>/api/nodes/install.sh | sudo sh -s -- --update --server-hardening` (`--no-server-hardening` turns it off). The runner is replaced with the setting changed; its servers keep running.

Existing servers keep their containers until their next start or restart from the panel, which makes them anew, hardened. Docker's own restarts, after a crash or a reboot, start the old container as it is until then; each such server's page says so and offers the restart.

A hardened container now also has a limit on its processes and threads (`AETHERA_SERVER_PIDS_LIMIT`, 4096 unless set), against a fork bomb in a plugin. The panel counts a container as hardened by the settings it really has (capabilities dropped, no new privileges, that limit), not by its label alone, which an image could carry too. So every container without them, one 1.3.0 made hardened included, is made anew, with the limit, at its next start or restart from the panel; its page says so while it runs. A Docker without the pids controller (an old kernel, some LXC guests, rootless Docker on cgroup v1) cannot set the limit and discards it: there a container counts as hardened without one, and the log says so each time one is made. On a node this needs a runner of 1.4.0.

**The `.env`** holds the panel's secrets, so the installer now keeps it readable by its owner only (mode 0600). If you ran the installer as root and use `docker compose` as another user, that user can no longer read it: use `sudo docker compose`, or `sudo chown <user> .env`.

What it refuses: a server whose environment turns the image's autopause on (`ENABLE_AUTOPAUSE` set to `true`, `yes`, `on` or `1`, in any case), since autopause does not work in a hardened container. Both commands above refuse to turn hardening on while such a server's container is there, and name it. While hardening is on, the panel refuses to create such a server, to save that key into its environment, to start, restart or rebuild it, and to move it to a host that hardens; its page says why, and that removing `ENABLE_AUTOPAUSE` from its environment lets it start. The host refuses to make such a container as well, also when the key comes from the image. To remove the key without the page, send `PATCH /api/servers/<id>` with the server's environment without it, as `{"env": {…its other keys…}}` (`{"env": {}}` when it was the only one): `env` replaces the whole environment. `GET /api/servers/<id>` leaves the environment out, as it can hold secrets; the answer of a `PATCH` holds it as saved. To read it before you change it, send `PATCH /api/servers/<id>` with `{"name": "<its name, as GET gives it>"}`, which leaves its settings as they are: the answer's `env` is the server's environment. A `PATCH` needs the permission `server.settings` on the server.

- **Env keys that run code as root.** A server's env can no longer set the keys that the image's start, which runs as root, would read (`LD_*`, `BASH_ENV`, `PATH`, `HOME`, `UID` and others): such a key stored before is left out of the server's next container. A running container made before can still hold one; the server's page says so until its next start or restart, which makes the container anew. A stopped server's container that holds one is removed at its stop, and when its node's runner connects, so that a node's boot does not start it as it is.
- **On a node, that notice needs a runner of 1.4.0.** The page reads a running container's env through a runner order that 1.3.0 runners do not have: on their nodes the notice stays off, also for a container made before. Update the runners after the panel, with **Update all runners** (Admin → Nodes); a 1.3.0 runner updates itself on that order. The removal of a stopped server's container does not wait for the update: it works with a 1.3.0 runner too.

### Upgrading to 1.3.0

1.3.0 brings nodes; they are optional. An installation without them keeps working as before, with these changes:

- **Allowed images.** A new server, or a server's new image, must be `itzg/minecraft-server` (any tag) or a repository listed in `AETHERA_ALLOWED_IMAGES`. Existing servers keep the image they have.
- **Folders of deleted servers.** A new server never starts in a folder a deleted server left behind: that folder is moved aside to `.orphaned-<folder>-<time>` in the data directory and logged. Nothing is deleted.
- **Folders of the older naming.** A server that still uses a folder named only after its identifier, where another server could claim that folder too, is not started: the message says to rename the folder to `<project>-<identifier>` if it is this server's, or to make an empty folder of that name if not. Before, it would have started with a new, empty world.
- **Backups.** Backups can be downloaded from the server's backup tab. Backups made from now on carry a checksum that every copy and restore checks; older backups have none and work as before. Backups that 1.2 and earlier made without the async-backups module were never marked finished (they showed as in progress, or as failed after a restart): at the first start of 1.3.0 each one whose job ended and whose archive is in the backup folder is marked completed, so it can be restored and downloaded again. A backup that was not completed is no longer restored, not even through the API. A backup whose recorded file lies outside the backup folder (because the folder was moved) can no longer be restored, downloaded or shared: its record and file are kept, and the panel lists such backups in its log at start.
- **Server hardening** (`AETHERA_SERVER_HARDENING`) is new and off by default: containers are created as before.
- **Maintenance.** While the panel is being moved to another machine (Admin → System → Move this panel), it is in maintenance: pages can be read, nothing can be changed, and planned restarts wait (one that ends up more than five minutes behind its time is dropped, with a line in the log).
- **Database.** The changes to the database are made at startup. A problem with one is logged and left as it is; it never stops the panel from starting. From 1.3.0 the database keeps one folder name per host: servers that already share one from before are named in the log and listed on Admin → System, nothing is renamed, and once all but one of them are moved or deleted the name is kept unique from the next start.

To update:

1. Update the panel as before: the self-update, or by hand. By hand, first set `AETHERA_TAG=1.3.0` in `.env` (the installer pins the tag there; without the change `pull` fetches the old version again), then `docker compose -f docker-compose.prod.yml pull` and `docker compose -f docker-compose.prod.yml up -d`.
2. Before the first node is added: the runner image `ghcr.io/jaameypr/aethera-runner` must be public, since a node pulls it without logging in.
3. If you ran nodes on a pre-release build, their runners are older than the protocol of 1.3.0 and are shown as "Update needed". They cannot update themselves yet: run the `--update` command the page shows on each node, once. From 1.3.0 on, **Update all runners** does it from the panel.
4. Always the panel first, then the runners. A runner newer than its panel waits (its log says "Update the panel first") until the panel is updated.

### Moving the panel to another machine

1. **Admin → System → Move this panel**: choose whether the address stays (a Cloudflare tunnel) or changes, and how the servers of this machine travel (on nodes already, or packed with `--include-local-servers`). Preparing puts the panel in maintenance: nothing can be changed, nodes stay connected and learn a new address, servers on nodes keep running.
2. On the old machine, run the export command that page shows (`sudo bash aethera-migrate.sh export`, as root). It first checks that everything can travel and that the disk has room; only then does it stop the panel, its database, modules and tunnel, and write one bundle encrypted with a passphrase it asks for (never an argument). Press Enter at that prompt, or add `--generate-passphrase`, to have a strong one made: it is shown once, on the terminal only, and the export goes on only after you say you wrote it down. Nothing is deleted. If it fails after the stop, it says how to go back.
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

### Updating the pinned base image and actions

The images and workflows are built from pinned inputs: `node:26-slim` by its digest in `Dockerfile` and `Dockerfile.runner`, and every GitHub Action by its commit (`uses: owner/action@<sha> # vX.Y.Z`). A tag can be moved to other content; a digest or a commit cannot. `src/__tests__/build/pinned.test.ts` fails for anything unpinned.

Dependabot asks for each newer pin once a week (`.github/dependabot.yml`), one pull request per image or action. Check each on its own: read the release notes of a new major version, and let CI run on it before you merge it.

- **Base image:** run `docker buildx imagetools inspect node:26-slim` and take the `Digest:` at the top (the multi-platform index, not one platform's manifest). Put it into every `FROM` of both Dockerfiles; all of them carry the same one.
- **Another Node release line:** stay on a Node LTS line that is supported ([release schedule](https://github.com/nodejs/release#release-schedule)). Moving to another one changes more than the `FROM` lines a Dependabot request touches: the `node-version` of the jobs in `.github/workflows/ci.yml`, the `target` in `scripts/build-runtime.mjs` and `@types/node` in `package.json` take the same major version. `pinned.test.ts` fails while one of them differs.
- **An action:** pick the release (e.g. `v4.5.0`) and run `gh api repos/<owner>/<action>/git/ref/tags/<tag> --jq '.object.type + " " + .object.sha'`. If the type is `tag` (an annotated tag), resolve it to its commit with `gh api repos/<owner>/<action>/git/tags/<sha> --jq .object.sha`. Write `uses: <owner>/<action>@<commit> # <tag>` on every line that uses it, in both workflows.
- Run `npx vitest run src/__tests__/build/pinned.test.ts src/__tests__/nodes/workflows.test.ts`, then let CI build both images.
