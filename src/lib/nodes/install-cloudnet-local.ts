import {
  LOCAL_MEMORY_MIN_MB,
  LOCAL_PROOF_LABEL,
  LOCAL_PROOF_VOLUME,
  LOCAL_PROXY_PORT_DEFAULT,
  LOCAL_SERVICE_PORT_MIN,
  LOCAL_SERVICE_PORTS_DEFAULT,
  LOCAL_SERVICE_PORTS_LEAST,
  LOCAL_SERVICE_PORTS_MOST,
} from "@/host/rules/local-node";
import { ROUTER_BRIDGE } from "@/host/rules/routing";
import { BASE_PACKAGES } from "./cloudnet-pins";

/**
 * The install script's `--role cloudnet --force-local`: the one CloudNet node
 * that may run on the panel's own machine (#64). Same escaping as the install
 * script's TEMPLATE; it stands in CLOUDNET_FUNCTIONS (install-cloudnet.ts),
 * whose steps call it where such a machine differs, and uses its paths and
 * functions.
 *
 * CloudNet runs code the owner did not write, here right next to the panel and
 * its database. So, besides what keeps it in on any node:
 *
 * - Before anything changes: this is the machine the panel runs on (its own
 *   container, with the address this script is from), its ports are free, also
 *   of servers that are stopped, and there is memory left for it.
 * - Its two users have numbers no container's process has, and are shut out of
 *   every folder of the panel's, by an ACL and in their units. Both are tried,
 *   as the users themselves, and the install stops when one lets them in.
 * - nftables keeps CloudNet's user from everything that listens on the machine
 *   but CloudNet's own ports, the runner's from all but the REST API and the
 *   panel, and everybody else from CloudNet's ports. The rules are loaded with
 *   each start of CloudNet, and again every half minute (walls.sh).
 * - Another node of its network reaches CloudNet's ports and nothing else, and
 *   no container of the panel's reaches another node.
 * - One limit on the memory of all its work, and first to end when the machine
 *   runs out.
 *
 * What it never touches: Docker but for the volume of its proof, the panel and
 * its containers, and the firewall's on, off and defaults. It adds one rule to
 * a ufw that is on (cl_firewall).
 *
 * The steps of the install are the same; a failure undoes them (cn_undo), and
 * with them what is made here (cl_undo). An update writes all of it again and
 * looks the folders up once more (cl_refresh).
 */

/** What the install needs of apt here: no ufw, since the firewall is its owner's. */
export const LOCAL_PACKAGES = [...BASE_PACKAGES.filter((name) => name !== "ufw"), "nftables", "acl"];
/** Where the proxy listens unless --proxy-port says another: 25565 is the panel's router's here. */
export const LOCAL_PROXY_DEFAULT = LOCAL_PROXY_PORT_DEFAULT;
/** Free space it wants: the disk is the panel's and its database's too, and nothing limits CloudNet's part of it. */
const LOCAL_FREE_GIB = 20;
const [LOCAL_FROM, LOCAL_TO] = LOCAL_SERVICE_PORTS_DEFAULT;
const LOCAL_PORT_MIN = LOCAL_SERVICE_PORT_MIN;
const LOCAL_PORTS_LEAST = LOCAL_SERVICE_PORTS_LEAST;
const LOCAL_PORTS_MOST = LOCAL_SERVICE_PORTS_MOST;
const LOCAL_MEMORY_MIN = LOCAL_MEMORY_MIN_MB;
const PROOF_VOLUME = LOCAL_PROOF_VOLUME;
const PROOF_LABEL = LOCAL_PROOF_LABEL;

export const LOCAL_NODE_FUNCTIONS = `# ── A CloudNet node on the panel's own machine (--force-local) ──────────────

# What the limits of systemd and of the kernel are read from, and where
# Docker and containerd keep what is theirs.
CL_CGROUP=/sys/fs/cgroup
CL_DOCKER_ROOT=/var/lib/docker
CL_CONTAINERD_ROOT=/var/lib/containerd
CL_CONTAINERD_SOCKET=/run/containerd/containerd.sock
CL_NFT_BIN=/usr/sbin/nft
CL_FREE_GIB=${LOCAL_FREE_GIB}
# Set by --force-local, and by the update of such a node.
CL_HERE=
CL_PANEL=
CL_PATHS=
CL_BRIDGE=
CL_ROUTER_LINKS=
CL_DOCKER_LINKS=
CL_FROM=
CL_TO=
CL_MAX_MB=
CL_HEAP_MB=
CL_PROVEN=
cl_unchanged="Nothing was changed."
# Every service of the node's. Each gets its walls by name (cl_units): one that
# is missing here would see all the panel has.
CL_SERVICES="cloudnet.service aethera-runner.service aethera-cloudnet-helper@.service aethera-cloudnet-files@.service aethera-cloudnet-update.service aethera-wireguard.service"
# The slice all of CloudNet's work is in, with one limit on its memory. In
# system.slice, by its name, so its weight counts against every container's.
CL_SLICE=system-aethera.slice

# Docker is asked at this machine's own socket: a context or a DOCKER_HOST of
# the owner's may lead to another machine, and its panel is not the one here.
cl_docker_here() {
  DOCKER_HOST=unix://$DOCKER_SOCKET
  export DOCKER_HOST
  unset DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
}

# The origin of the http(s) address $1 as a browser has it: lower case, no
# path, no port that is the scheme's own.
cl_origin() {
  printf '%s\\n' "$1" | tr '[:upper:]' '[:lower:]' |
    sed -n 's|^[[:space:]]*\\(https\\{0,1\\}://[^/?#[:space:]]*\\).*|\\1|p' |
    sed 's|^\\(https://.*\\):443$|\\1|; s|^\\(http://.*\\):80$|\\1|'
}

# The container of the panel this script is from, running, in CL_PANEL: the
# panel's name or image, and its address the one the script carries. Else
# what there is instead is in cl_seen ("" for no panel at all).
cl_find_panel() {
  CL_PANEL=
  cl_seen=
  cl_want=$(cl_origin "$PANEL_URL")
  for cl_id in $(docker ps -a --no-trunc --format '{{.ID}} {{.Names}} {{.Image}}' 2>/dev/null |
    awk '$2 == "aethera-app" || index($3, "ghcr.io/jaameypr/aethera-next") { print $1 }'); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$cl_id" 2>/dev/null)" != true ]; then
      cl_seen=stopped
      continue
    fi
    # Its environment holds secrets: only the one line of it is kept.
    cl_url=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$cl_id" 2>/dev/null | sed -n 's/^APP_PUBLIC_URL=//p' | head -n 1)
    if [ -n "$cl_want" ] && [ "$(cl_origin "$cl_url")" = "$cl_want" ]; then
      CL_PANEL=$cl_id
      return 0
    fi
    cl_seen=other
  done
  return 1
}

# --force-local is for the one machine the panel runs on: typed on another, it
# must not turn off the checks a machine of CloudNet's own gets.
cl_panel() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 ||
    fail "--force-local is for the machine the panel runs on, and no Docker answers here (at $DOCKER_SOCKET), in which the panel runs. On any other machine leave --force-local out."
  if cl_find_panel; then return 0; fi
  case "$cl_seen" in
    stopped) fail "The panel on this machine does not run. Start it first: the node enrolls with it." ;;
    other) fail "The panel on this machine is not the one this command is from ($PANEL_URL). --force-local is for that panel's own machine." ;;
    *) fail "--force-local is for the machine the panel runs on, and the panel is not here. On any other machine leave --force-local out." ;;
  esac
}

# nftables' own service may flush every rule at its start: Docker's, and the
# ones that keep CloudNet away from the panel.
cl_nftables_off() {
  if systemctl is-enabled --quiet nftables.service 2>/dev/null; then
    fail "nftables.service is enabled: at boot it loads rules of its own, which may flush the ones that keep CloudNet away from the panel. Turn it off first (systemctl disable nftables)."
  fi
}

# The rules tell Docker's bridges from the machine's own network by their
# names, so no name may lie: nothing of the machine's own is called br-*, and
# no default route leaves through such a bridge. Asked before an install, and
# before each update, since a machine changes.
cl_links() {
  cl_rename="Give the bridge of your own network a name that does not start with br-, such as br0, then run this again. $cl_unchanged"
  if fw_route_bridge; then
    fail "This machine's $fw_route leaves through $fw_bridge, which counts as a bridge of Docker's: your network could not be told from the containers. $cl_rename"
  fi
  # An update also runs where Docker is gone: nobody can say then whose a bridge is.
  docker info >/dev/null 2>&1 || return 0
  if fw_foreign_bridge; then
    fail "$fw_link is not the bridge of a Docker network, but is named like one: your network could not be told from the containers. $cl_rename"
  fi
  cl_link_names
}

# The bridges the rules name: the one the panel's router comes through, in
# CL_ROUTER_LINKS, and all of Docker's, in CL_DOCKER_LINKS, a word each. A
# router's network made since has the one name; one made before is named by
# its id, which it keeps.
cl_link_names() {
  cl_ids=$(docker network ls -q --no-trunc --filter driver=bridge --filter label=aethera.type=router-net 2>/dev/null) || cl_ids=
  # $cl_ids unquoted: one id per word.
  CL_ROUTER_LINKS=$(echo ${ROUTER_BRIDGE} $([ -z "$cl_ids" ] || fw_bridge_names $cl_ids) | tr ' ' '\\n' | sort -u)
  CL_DOCKER_LINKS=$(echo docker0 $(fw_docker_bridges) | tr ' ' '\\n' | sort -u)
  cl_odd=$(printf '%s\\n' "$CL_ROUTER_LINKS" "$CL_DOCKER_LINKS" | grep -Evx '[A-Za-z0-9][A-Za-z0-9._-]*' | head -n 1)
  [ -z "$cl_odd" ] ||
    fail "The bridge $cl_odd of a Docker network has more in its name than letters, digits and . _ -, so no rule can name it. Give that network another name for its bridge, then run this again. $cl_unchanged"
}

# The files the panel was composed from that are not in its compose folder $1:
# its .env may be anywhere (--env-file), and so may a compose file.
cl_compose_files() {
  docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}},{{index .Config.Labels "com.docker.compose.project.environment_file"}}' "$CL_PANEL" |
    tr ',' '\\n' | while IFS= read -r cl_file; do
    case "$cl_file" in "$1"/*) ;; /*) printf '%s\\n' "$cl_file" ;; esac
  done
}

# What CloudNet is kept out of: each folder the panel, its database or a
# servers node's runner has from the machine, what the panel was composed
# from, and Docker's own, a line each, as they really are.
cl_path_list() {
  {
    cl_binds='{{range .Mounts}}{{if eq .Type "bind"}}{{println .Source}}{{end}}{{end}}'
    # The compose folder: the panel's .env is in it.
    docker inspect -f "$cl_binds" "$CL_PANEL" &&
      cl_composed=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$CL_PANEL") &&
      printf '%s\\n' "$cl_composed" && cl_compose_files "$cl_composed" &&
      docker info -f '{{.DockerRootDir}}' || printf 'failed\\n'
    for cl_id in aethera-mongo "$RUNNER_NAME"; do
      docker inspect "$cl_id" >/dev/null || continue
      docker inspect -f "$cl_binds" "$cl_id" || printf 'failed\\n'
    done
    printf '%s\\n' "$CL_DOCKER_ROOT" "$CL_CONTAINERD_ROOT"
  } 2>/dev/null | while IFS= read -r cl_path; do
    case "$cl_path" in
      "" | "<no value>" | */docker.sock) continue ;;
      failed) fail "Docker does not say which folders the panel uses, so nothing can keep CloudNet out of them. $cl_unchanged" ;;
      # The machine's own, the same in every container, and open to everyone:
      # no data of the panel's, and CloudNet needs them itself.
      /etc/localtime | /etc/timezone | /proc | /proc/* | /sys | /sys/* | /dev | /dev/*) continue ;;
      /etc/hosts | /etc/hostname | /etc/resolv.conf | /etc/nsswitch.conf | /etc/passwd | /etc/group | /usr/share/zoneinfo | /usr/share/zoneinfo/*) continue ;;
      /etc/ssl | /etc/ssl/certs | /etc/ssl/certs/* | /etc/ca-certificates | /etc/ca-certificates/* | /usr/share/ca-certificates | /usr/share/ca-certificates/* | /usr/local/share/ca-certificates | /usr/local/share/ca-certificates/*) continue ;;
    esac
    cl_real=$(readlink -f "$cl_path") || cl_real=$cl_path
    printf '%s\\n' "$cl_real" | grep -Eq '^(/[A-Za-z0-9._@+-]+)+$' ||
      fail "The panel uses the folder $cl_path, which CloudNet has to be kept out of, and its name holds more than letters, digits and . _ @ + -, or is the whole disk. Such a folder cannot be shut off. $cl_unchanged"
    for cl_own in "$CN_DIR" "$CN_STATE" "$CN_HELPER_STATE" "$CN_BACKUPS" "$CN_BIN" "$CN_ETC" "$UNIT_DIR" "$CN_CONSOLE"; do
      case "$cl_own/" in
        "$cl_real"/*) fail "The panel uses the folder $cl_path, which CloudNet has to be kept out of, but $cl_own is in it, which CloudNet's services need. Give the panel a folder of its own. $cl_unchanged" ;;
      esac
      case "$cl_real/" in
        "$cl_own"/*) fail "The panel uses the folder $cl_path, which is in $cl_own: that is CloudNet's. $cl_unchanged" ;;
      esac
    done
    printf '%s\\n' "$cl_real"
  done
}

# The folders CloudNet is kept out of, in CL_PATHS, a line each.
cl_paths() {
  CL_PATHS=$(cl_path_list) || exit 1
  CL_PATHS=$(printf '%s\\n' "$CL_PATHS" | sort -u)
}

# The address of Docker's own bridge, at which the panel's router reaches a
# proxy, in CL_BRIDGE; empty where Docker has none or the machine lacks it.
# CloudNet's name for a proxy's address stands for it here, and for 127.0.0.1
# without it: never for every address of the panel's machine.
cl_bridge() {
  CL_BRIDGE=
  CN_PUBLIC_ADDRESS=127.0.0.1
  for cl_ip in $(docker network inspect bridge -f '{{range .IPAM.Config}}{{println .Gateway}}{{end}}' 2>/dev/null); do
    printf '%s' "$cl_ip" | grep -Eq '^[0-9]{1,3}([.][0-9]{1,3}){3}$' || continue
    if ip -4 -o addr show 2>/dev/null | awk -v want="$cl_ip" '{ sub("/.*", "", $4); if ($4 == want) found = 1 } END { exit !found }'; then
      CL_BRIDGE=$cl_ip
      CN_PUBLIC_ADDRESS=$cl_ip
      return 0
    fi
  done
  say "Docker has no bridge of its own here (docker0), so the panel's router will not reach CloudNet's proxy."
}

# The services' ports of --service-ports, or the usual ones, in CL_FROM and CL_TO.
cl_service_ports() {
  CL_FROM=${LOCAL_FROM}
  CL_TO=${LOCAL_TO}
  if [ -n "$SERVICE_PORTS" ]; then
    printf '%s\\n' "$SERVICE_PORTS" | grep -Eq '^[1-9][0-9]{0,4}-[1-9][0-9]{0,4}$' ||
      fail "--service-ports takes the first and the last port, such as ${LOCAL_FROM}-${LOCAL_TO}: $SERVICE_PORTS"
    CL_FROM=\${SERVICE_PORTS%-*}
    CL_TO=\${SERVICE_PORTS#*-}
  fi
  # CloudNet counts up from its own first port: one below it is never reached.
  [ "$CL_FROM" -ge ${LOCAL_PORT_MIN} ] && [ "$CL_TO" -le 65535 ] ||
    fail "The services' ports are from ${LOCAL_PORT_MIN} to 65535: $CL_FROM-$CL_TO"
  cl_count=$((CL_TO - CL_FROM + 1))
  [ "$cl_count" -ge ${LOCAL_PORTS_LEAST} ] && [ "$cl_count" -le ${LOCAL_PORTS_MOST} ] ||
    fail "The services get ${LOCAL_PORTS_LEAST} to ${LOCAL_PORTS_MOST} ports: $CL_FROM-$CL_TO"
  for cl_port in "$CN_NODE_PORT" "$CN_REST_PORT" "$CN_WIREGUARD_PORT"; do
    if [ "$cl_port" -ge "$CL_FROM" ] && [ "$cl_port" -le "$CL_TO" ]; then fail "The services' ports hold $cl_port, which is kept for CloudNet itself: $CL_FROM-$CL_TO"; fi
  done
  if [ "$PROXY_PORT" -ge "$CL_FROM" ] && [ "$PROXY_PORT" -le "$CL_TO" ]; then
    fail "The proxy port $PROXY_PORT is one of the services' ($CL_FROM-$CL_TO). Give the proxy another port (--proxy-port)."
  fi
}

# Each port of the machine that is taken: one a program has now, or one of a
# container, running or not. "<port inside>/<tcp or udp> <port> <who>" a line.
cl_ports_taken() {
  for cl_proto in tcp udp; do
    if [ "$cl_proto" = tcp ]; then cl_open=$(ss -Hltn) || return 1; else cl_open=$(ss -Hlun) || return 1; fi
    printf '%s\\n' "$cl_open" | awk -v proto="$cl_proto" 'NF { n = split($4, at, ":"); print "0/" proto, at[n], "a program that listens on it" }'
  done
  cl_ids=$(docker ps -aq) || return 1
  [ -n "$cl_ids" ] || return 0
  # The ids are Docker's, one word each.
  docker inspect -f '{{$name := .Name}}{{range $port, $at := .HostConfig.PortBindings}}{{range $at}}{{println $port .HostPort $name}}{{end}}{{end}}{{range $port, $at := .NetworkSettings.Ports}}{{range $at}}{{println $port .HostPort $name}}{{end}}{{end}}' $cl_ids |
    sed 's| /| the container |'
}

# The first of cl_ports_taken's lines (stdin) about a port of CloudNet's, in
# words. With $1, only WireGuard's port is looked for.
cl_port_hit() {
  awk -v only="$1" -v from="$CL_FROM" -v to="$CL_TO" -v one="$PROXY_PORT" -v two="$CN_NODE_PORT" -v three="$CN_REST_PORT" -v vpn="$CN_WIREGUARD_PORT" '
    function has(port) { return low <= port && high >= port }
    {
      udp = $1 ~ /\\/udp$/
      # A container may have a range of ports.
      n = split($2, at, "-")
      low = at[1] + 0
      high = (n > 1 ? at[2] : at[1]) + 0
      if (low == 0) next
      hit = 0
      if (only) { if (udp && has(vpn)) hit = vpn }
      else if (low <= to && high >= from) hit = low > from ? low : from
      else if (udp) next
      else if (has(one)) hit = one
      else if (has(two)) hit = two
      else if (has(three)) hit = three
      if (hit == 0) next
      sub(/^[^ ]+ [^ ]+ /, "")
      print hit (udp ? " (udp)" : "") " is taken by " $0
      exit
    }'
}

# CloudNet's ports are free: a server of the panel's keeps its port, also
# while it is stopped.
cl_ports() {
  command -v ss >/dev/null 2>&1 || fail "ss is not here (apt-get install iproute2): the install cannot tell which ports are free."
  cl_taken=$(cl_ports_taken) || fail "The machine or Docker does not say which ports are taken. Nothing was changed."
  cl_hit=$(printf '%s\\n' "$cl_taken" | cl_port_hit "")
  [ -z "$cl_hit" ] ||
    fail "Port $cl_hit. CloudNet needs $PROXY_PORT for its proxy, $CL_FROM to $CL_TO for its services, and $CN_NODE_PORT and $CN_REST_PORT. Your servers keep their ports: move the services with --service-ports <from>-<to>, or the proxy with --proxy-port. Nothing was changed."
  # A VPN of the owner's. A node that is alone in its network has no use for it.
  cl_hit=$(printf '%s\\n' "$cl_taken" | cl_port_hit 1)
  [ -z "$cl_hit" ] ||
    say "Port $cl_hit. The node runs all the same, but cannot be connected with other nodes of its network, which takes this port."
}

# The memory limit of the container $1 in MB; $2 where it sets none, 0 where there is no such container.
cl_limit_mb() {
  cl_bytes=$(docker inspect -f '{{.HostConfig.Memory}}' "$1" 2>/dev/null) || cl_bytes=
  case "$cl_bytes" in
    "") echo 0 ;;
    0 | *[!0-9]*) echo "$2" ;;
    *) echo $((cl_bytes / 1048576)) ;;
  esac
}

# The most memory all of CloudNet may have, in CL_MAX_MB, and the most its
# services' heaps may add up to, in CL_HEAP_MB: what the panel, its database
# and every server may take, and some for the system, is left to them.
cl_memory() {
  cl_total=$(awk '$1 == "MemTotal:" { print int($2 / 1024) }' "$PROC_DIR/meminfo" 2>/dev/null)
  case "$cl_total" in "" | *[!0-9]*) fail "This machine does not say how much memory it has. Nothing was changed." ;; esac
  cl_app=$(cl_limit_mb "$CL_PANEL" 1024)
  cl_db=$(cl_limit_mb aethera-mongo 512)
  cl_servers=0
  for cl_id in $(docker ps -aq --filter label=aethera.type=minecraft); do
    cl_servers=$((cl_servers + $(cl_limit_mb "$cl_id" 0)))
  done
  cl_kept=$((cl_app + cl_db + cl_servers + 1024))
  cl_best=$((cl_total - cl_kept))
  [ "$cl_best" -le $((cl_total / 2)) ] || cl_best=$((cl_total / 2))
  cl_sum="This machine has $cl_total MB of memory. $cl_kept MB are kept for the panel ($cl_app), its database ($cl_db), your servers ($cl_servers) and the system (1024)."
  if [ -n "$MEMORY" ]; then
    case "$MEMORY" in "" | *[!0-9]* | 0* | ????????*) fail "--memory takes a number of MB: $MEMORY" ;; esac
    cl_most=$((cl_total - 2560))
    [ "$MEMORY" -ge ${LOCAL_MEMORY_MIN} ] || fail "CloudNet needs at least ${LOCAL_MEMORY_MIN} MB (--memory $MEMORY)."
    [ "$MEMORY" -le "$cl_most" ] || fail "--memory $MEMORY leaves too little for the panel: $cl_sum The most is $cl_most MB."
    CL_MAX_MB=$MEMORY
    say "$cl_sum"
    [ "$MEMORY" -le "$cl_best" ] ||
      say "Warning: --memory $MEMORY is more than the $cl_best MB that are left over. When everything runs at once, the machine runs out of memory."
  else
    [ "$cl_best" -ge ${LOCAL_MEMORY_MIN} ] ||
      fail "Too little memory is left for CloudNet, which needs ${LOCAL_MEMORY_MIN} MB. $cl_sum That leaves $cl_best MB. Nothing was changed."
    CL_MAX_MB=$cl_best
    say "$cl_sum"
  fi
  cl_heap
}

# What the services' heaps may add up to: CloudNet itself and its services'
# memory beside their heaps stay below the limit too.
cl_heap() {
  CL_HEAP_MB=$(((CL_MAX_MB - 768) * 3 / 4))
}

# What a node on the panel's machine needs of it, besides what each node does.
cl_machine() {
  [ -f "$CL_CGROUP/cgroup.controllers" ] && grep -qw memory "$CL_CGROUP/cgroup.controllers" ||
    fail "systemd cannot limit CloudNet's memory here (cgroup v2 with its memory controller is needed), and without a limit CloudNet could take the panel's. Nothing was changed."
  cl_paths
  cl_bridge
  cl_ports
  cl_memory
  say "CloudNet gets at most $CL_MAX_MB MB of memory, $PROXY_PORT for its proxy and $CL_FROM to $CL_TO for its services. Your firewall stays as it is."
  say "It is kept out of the panel, its database, Docker and: $(printf '%s' "$CL_PATHS" | tr '\\n' ' ')"
}

# A uid from 899 down to 700 that nothing on the machine has, also as a gid:
# no user or group, no process (a container's count too) and no container's
# own user, also of one that is stopped. Containers have no uids of their own here: one with CloudNet's
# would be open to it, and 999, which useradd takes first, is MongoDB's.
cl_free_uid() {
  cl_had=$(
    {
      getent passwd | cut -d: -f3
      getent group | cut -d: -f3
      stat -c '%u %g' "$PROC_DIR"/[0-9]* 2>/dev/null | tr ' ' '\\n'
      cl_ids=$(docker ps -aq)
      if [ -n "$cl_ids" ]; then
        docker inspect -f '{{.Config.User}}' $cl_ids | tr ':' '\\n'
        # What an image is told to run its server as. The rest of the environment, secrets too, goes nowhere.
        docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' $cl_ids | sed -n 's/^P\\{0,1\\}[UG]ID=\\([0-9]*\\)$/\\1/p'
      fi
    } | sort -u
  )
  cl_uid=899
  while printf '%s\\n' "$cl_had" | grep -qx "$cl_uid"; do
    cl_uid=$((cl_uid - 1))
    [ "$cl_uid" -ge 700 ] || fail "No number from 700 to 899 is free for CloudNet's users. $CN_FAILED"
  done
  echo "$cl_uid"
}

# The install's two users, made: no more than themselves, and shut out of the
# panel's folders before a process of theirs runs.
cl_users() {
  for cl_user in aethera-runner cloudnet; do
    cl_uid=$(id -u "$cl_user") && [ "$cl_uid" -ge 700 ] && [ "$cl_uid" -le 899 ] && [ "$(id -G "$cl_user")" = "$(id -g "$cl_user")" ] ||
      fail "The user $cl_user did not get a number from 700 to 899 and a group of its own. $CN_FAILED"
  done
  cl_keep_paths
  cl_shut
  cl_isolated
}

# The install's ACLs say it to the kernel: whatever the mode of the panel's
# folders is, these two users are not let in. -n: the mask an ACL has stays.
cl_shut() {
  for cl_path in $CL_PATHS; do
    # Docker's own are root's alone.
    case "$cl_path" in "$CL_DOCKER_ROOT" | "$CL_CONTAINERD_ROOT") continue ;; esac
    [ -e "$cl_path" ] || continue
    setfacl -n -m u:cloudnet:---,u:aethera-runner:--- "$cl_path" 2>/dev/null ||
      say "The file system of $cl_path takes no rule for single users; its own rights decide."
  done
}

# Takes those rules off the folders $CL_PATHS again. A folder that had no
# other such rule is as it was: without a mask, which a chmod would change in
# the place of its group's rights.
cl_open() {
  for cl_path in $CL_PATHS; do
    [ -e "$cl_path" ] || continue
    for cl_user in cloudnet aethera-runner; do
      setfacl -n -x "u:$cl_user" "$cl_path" >/dev/null 2>&1
    done
    cl_acl=$(getfacl -cp "$cl_path" 2>/dev/null) || continue
    if printf '%s\\n' "$cl_acl" | grep -q '^mask::' && ! printf '%s\\n' "$cl_acl" | grep -Eqv '^((user|group|mask|other)::.*)?$'; then
      cl_mode=$(stat -c %a "$cl_path") && setfacl -b "$cl_path" && chmod "$cl_mode" "$cl_path"
    fi
  done 2>/dev/null
}

# Fails when a user of CloudNet's gets at something of the panel's: each
# folder and Docker's sockets, tried as that user. With $1, the pid of a
# unit's process, as that unit sees the machine.
cl_isolated() {
  for cl_user in cloudnet aethera-runner; do
    # That it can be tried at all: else every folder would look shut.
    \${1:+nsenter -t "$1" -m --} runuser -u "$cl_user" -- sh -c : ||
      fail "What the user $cl_user gets at on this machine could not be tried. $CN_FAILED"
    for cl_path in $CL_PATHS "$DOCKER_SOCKET" "$CL_CONTAINERD_SOCKET"; do
      [ -e "$cl_path" ] || continue
      \${1:+nsenter -t "$1" -m --} runuser -u "$cl_user" -- sh -c '[ -r "$0" ] || [ -w "$0" ] || [ -x "$0" ]' "$cl_path" 2>/dev/null || continue
      fail "The user $cl_user, whom CloudNet's plugins run as or its runner, gets at $cl_path\${1:+ from its service}. Take the rights of others away from it (chmod o-rwx $cl_path), then run this again. $CN_FAILED"
    done
  done
}

# The ports CloudNet may have, sorted, as "<from> <to>" lines: over tcp ($1 = tcp) or udp.
cl_allowed() {
  {
    [ "$1" != tcp ] || printf '%s\\n' "$CN_NODE_PORT $CN_NODE_PORT" "$CN_REST_PORT $CN_REST_PORT" "$PROXY_PORT $PROXY_PORT"
    printf '%s\\n' "$CL_FROM $CL_TO"
  } | sort -n
}

# A SocketBindDeny= line for each gap between the ports CloudNet may have. No
# line says 0, which is "any free port" and which CloudNet and Netty ask for.
cl_bind_deny() {
  for cl_proto in tcp udp; do
    cl_allowed "$cl_proto" | awk -v proto="$cl_proto" '
      BEGIN { next_port = 1 }
      { if ($1 > next_port) print "SocketBindDeny=" proto ":" next_port "-" ($1 - 1); next_port = $2 + 1 }
      END { if (next_port <= 65535) print "SocketBindDeny=" proto ":" next_port "-65535" }'
  done
}

# The drop-in file $2 of the unit $1, from stdin, root's, 0644.
cl_dropin() {
  mkdir -p "$UNIT_DIR/$1.d" && chmod 0755 "$UNIT_DIR/$1.d" || fail "$CN_FAILED"
  cn_unit "$1.d/$2"
}

# The folders no service of the node's sees, in a drop-in of its own. "-": one
# that is not there is no error.
cl_unit_paths() {
  cl_hidden=$(printf '%s\\n' "$CL_PATHS" | sed 's/^/-/' | tr '\\n' ' ')
  for cl_service in $CL_SERVICES; do
    # systemctl, which root's services run, may need the bus.
    case "$cl_service" in
      cloudnet.service | aethera-runner.service | aethera-cloudnet-files@.service) cl_bus=" -/run/dbus" ;;
      *) cl_bus= ;;
    esac
    cl_dropin "$cl_service" 60-aethera-local-paths.conf <<AETHERA_UNIT
# Aethera: what the panel on this machine has, hidden from CloudNet.
# Written again by the install script's --role cloudnet --update.
[Service]
InaccessiblePaths=$cl_hidden-/var/run/docker.sock -$DOCKER_SOCKET -/run/docker -/run/containerd$cl_bus
AETHERA_UNIT
  done
}

# The port the panel is reached at: the one of the address this script is from.
cl_panel_port() {
  cl_at=$(cl_origin "$PANEL_URL")
  cl_port=$(printf '%s\\n' "$cl_at" | sed -n 's|^https\\{0,1\\}://.*:\\([0-9]\\{1,5\\}\\)$|\\1|p')
  case "$cl_at" in
    https://*) echo "\${cl_port:-443}" ;;
    *) echo "\${cl_port:-80}" ;;
  esac
}

# The rules. What processes of CloudNet's user may reach on this machine:
# CloudNet's own ports and name service, and nothing else; the internet as on
# any machine. The panel, its database, every container and the servers' RCON
# are out of reach. A connection to a port of its own that is none of
# CloudNet's gets no answer either, which holds where systemd cannot limit its
# ports. The runner holds the panel's key and reads what CloudNet's plugins
# write, so it gets no more than its work takes: CloudNet's REST API and the
# panel.
#
# CloudNet's ports are for this machine alone, at each of its addresses: the
# proxy's for the network of the panel's router too. An address of Docker's
# bridge is the machine's, and a neighbour on its network can send for it.
#
# Another node of the network comes in over WireGuard ($CN_INTERFACE), and
# gets CloudNet's node port and its services' at this node's address there.
# No more of the machine, no container, and no container gets to it. Who it
# is, root's helper writes into sets (host/cloudnet/helper/local-firewall.ts).
cl_nft() {
  cl_number=$(id -u cloudnet) && cl_runner=$(id -u aethera-runner) || fail "$CN_FAILED"
  cl_panel_at=$(cl_panel_port)
  cl_nodes="$CN_NODE_PORT, $CL_FROM-$CL_TO"
  cl_own="$CN_NODE_PORT, $CN_REST_PORT, $PROXY_PORT, $CL_FROM-$CL_TO"
  # What a cloud tells each machine of itself, its keys too, at any of these.
  cl_cloud4="169.254.0.0/16, 100.100.100.200, 168.63.129.16"
  cl_cloud6="fe80::/10, fd00:ec2::254"
  if [ ! -e "$CN_ETC/own.nft" ]; then
    cat > "$CN_ETC/own.nft" <<AETHERA_NFT && chmod 0644 "$CN_ETC/own.nft" || fail "$CN_FAILED"
# Yours: what else on this machine CloudNet's plugins may reach. A line each,
# such as
#   ip daddr 127.0.0.1 tcp dport 3306 accept
# then run: systemctl reload aethera-cloudnet-net
AETHERA_NFT
  fi
  cat > "$CN_ETC/cloudnet.nft" <<AETHERA_NFT && chmod 0644 "$CN_ETC/cloudnet.nft" || fail "$CN_FAILED"
# Aethera: keeps CloudNet (uid $cl_number), its runner (uid $cl_runner) and the other nodes
# of its network away from what else runs on this machine. Loaded by
# aethera-cloudnet-net.service, again at each start of CloudNet, and every half
# minute (aethera-cloudnet-walls.timer). Written again by the install script's
# --role cloudnet --update: lines of your own go into own.nft.
include "$CN_ETC/bridges.nft"
table inet aethera_cloudnet
delete table inet aethera_cloudnet
table inet aethera_cloudnet {
  set cluster_port { type inet_service; }
  set cluster_from4 { type ipv4_addr; }
  set cluster_from6 { type ipv6_addr; }
  set cluster_peers { type ipv4_addr . ipv4_addr; }
  chain in {
    type filter hook input priority filter; policy accept;
    ct state established,related accept
    iifname "lo" accept
    iifname "$CN_INTERFACE" ip saddr . ip daddr @cluster_peers tcp dport { $cl_nodes } accept
    iifname "$CN_INTERFACE" drop
    udp dport @cluster_port ip saddr @cluster_from4 accept
    udp dport @cluster_port ip6 saddr @cluster_from6 accept
    udp dport @cluster_port drop
    iifname \\$router_bridges tcp dport $PROXY_PORT accept
    tcp dport { $cl_own } drop
    udp dport { $CL_FROM-$CL_TO } drop
  }
  chain forward {
    type filter hook forward priority filter; policy accept;
    iifname "$CN_INTERFACE" drop
    oifname "$CN_INTERFACE" drop
  }
  chain out {
    type filter hook output priority filter; policy accept;
    meta skuid $cl_number jump cloudnet
    meta skuid $cl_runner jump runner
  }
  chain cloudnet {
    ct direction reply tcp sport { $cl_own } accept
    ct direction reply udp sport { $CL_FROM-$CL_TO } accept
    ct direction reply drop
    ct state established,related accept
    meta l4proto { tcp, udp } ct original proto-dst 53 accept
    include "$CN_ETC/own.[n]ft"
    ct status dnat reject
    oifname "lo" tcp dport { $cl_own } accept
    oifname "lo" udp dport { $CL_FROM-$CL_TO } accept
    oifname "lo" reject
    oifname "$CN_INTERFACE" ip daddr . ip saddr @cluster_peers meta l4proto tcp accept
    oifname "$CN_INTERFACE" reject
    oifname \\$docker_bridges reject
    oifname "br-*" reject
    ip daddr { $cl_cloud4 } reject
    ip6 daddr { $cl_cloud6 } reject
  }
  chain runner {
    ct direction reply drop
    ct state established,related accept
    meta l4proto { tcp, udp } ct original proto-dst 53 accept
    ct status dnat meta l4proto tcp ct original proto-dst $cl_panel_at accept
    ct status dnat reject
    oifname "lo" tcp dport { $CN_REST_PORT, $cl_panel_at } accept
    oifname "lo" reject
    oifname "$CN_INTERFACE" reject
    oifname \\$docker_bridges reject
    oifname "br-*" reject
    ip daddr { $cl_cloud4 } reject
    ip6 daddr { $cl_cloud6 } reject
  }
}
include "$CN_HELPER_STATE/firewall/cluster.[n]ft"
AETHERA_NFT
}

# What loads the rules, and what loads them again: another program of the
# machine's can take every rule away (nft flush ruleset) and say nothing.
cl_nft_units() {
  cn_unit aethera-cloudnet-net.service <<AETHERA_UNIT
[Unit]
Description=Keeps CloudNet away from the panel on this machine (Aethera)
After=docker.service ufw.service
Before=cloudnet.service aethera-runner.service aethera-wireguard.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$CL_NFT_BIN -f $CN_ETC/cloudnet.nft
ExecReload=$CL_NFT_BIN -f $CN_ETC/cloudnet.nft
ExecStop=-$CL_NFT_BIN delete table inet aethera_cloudnet

[Install]
WantedBy=multi-user.target
AETHERA_UNIT
  cat > "$CN_ETC/walls.sh" <<AETHERA_WALLS && chmod 0755 "$CN_ETC/walls.sh" || fail "$CN_FAILED"
#!/bin/sh
# Aethera: loads the rules that keep CloudNet away from the panel again, in one
# step, and notes for the node's page whether they were still there. "<4>" is
# a warning in the journal.
state=$CN_HELPER_STATE/walls.json
rules() { $CL_NFT_BIN -t list table inet aethera_cloudnet 2>/dev/null; }
now=\\$(date +%s)
lost=\\$(sed -n 's/.*"lostAt":\\([0-9][0-9]*\\).*/\\1/p' "\\$state" 2>/dev/null)
before=\\$(rules)
ok=false
if $CL_NFT_BIN -f $CN_ETC/cloudnet.nft; then
  ok=true
  if [ "\\$before" != "\\$(rules)" ]; then
    lost=\\$now
    echo "<4>The rules that keep CloudNet away from the panel were gone or changed. They are loaded again." >&2
  fi
fi
umask 022
printf '{"ok":%s,"at":%s,"lostAt":%s}\\n' "\\$ok" "\\$now" "\\\${lost:-null}" > "\\$state.new" && mv -f "\\$state.new" "\\$state"
[ "\\$ok" = true ]
AETHERA_WALLS
  # LogLevelMax: not two lines in the journal for each run.
  cn_unit aethera-cloudnet-walls.service <<AETHERA_UNIT
[Unit]
Description=Loads the rules around CloudNet again (Aethera)
After=aethera-cloudnet-net.service

[Service]
Type=oneshot
ExecStart=/bin/sh $CN_ETC/walls.sh
TimeoutStartSec=20
SyslogLevel=warning
LogLevelMax=notice
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$CN_HELPER_STATE
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
RestrictNamespaces=yes
CapabilityBoundingSet=CAP_NET_ADMIN
RestrictAddressFamilies=AF_UNIX AF_NETLINK
SystemCallArchitectures=native
AETHERA_UNIT
  cn_unit aethera-cloudnet-walls.timer <<AETHERA_UNIT
[Unit]
Description=Looks after the rules around CloudNet every half minute (Aethera)

[Timer]
OnActiveSec=30
OnUnitActiveSec=30
AccuracySec=5

[Install]
WantedBy=timers.target
AETHERA_UNIT
}

# The bridges the rules name, in a file of their own: an update writes it again.
cl_nft_links() {
  cat > "$CN_ETC/bridges.nft" <<AETHERA_NFT && chmod 0644 "$CN_ETC/bridges.nft" || fail "$CN_FAILED"
# Aethera: the bridges of this machine's Docker, for the rules in
# cloudnet.nft. Written again by the install script's --role cloudnet --update:
# run that once you made a Docker network whose bridge has a name of its own.
define router_bridges = { $(cl_quoted $CL_ROUTER_LINKS) }
define docker_bridges = { $(cl_quoted $CL_DOCKER_LINKS) }
AETHERA_NFT
}

# The words $1... each in quotes, with commas between.
cl_quoted() {
  printf '"%s", ' "$@" | sed 's/, $//'
}

# What the units get on the panel's machine, on top of what they have
# everywhere: drop-ins, so that the units are the same on every node. An
# update writes all of it again.
# All of CloudNet's work is in one slice with one limit: its services, what
# works on their files and backups, and its own update. No MemoryHigh: without
# swap to free, one greedy service would hold all of CloudNet at that brake,
# where the kernel ends nobody.
cl_units() {
  cl_deny=
  if systemctl --version 2>/dev/null | grep -q '+BPF_FRAMEWORK'; then
    cl_deny="
$(cl_bind_deny)"
  else
    say "This systemd cannot limit the ports a service opens. A service of CloudNet's on another port gets no connection; the node's page names such a port."
  fi
  cn_unit "$CL_SLICE" <<AETHERA_UNIT
# Aethera: all of CloudNet's work next to the panel, with one limit on its
# memory. Written again by the install script's --role cloudnet --update.
[Unit]
Description=CloudNet next to the panel (Aethera)

[Slice]
MemoryAccounting=yes
MemoryMax=\${CL_MAX_MB}M
MemorySwapMax=0
CPUWeight=50
IOWeight=50
AETHERA_UNIT
  cl_head="# Written again by the install script's --role cloudnet --update: what you
# change yourself goes into a drop-in of another name."
  # The rules are loaded at each start, as root ("+"): without them it does not run.
  cl_dropin cloudnet.service 50-aethera-local.conf <<AETHERA_UNIT
# Aethera: CloudNet next to the panel, in the slice with the limit, and with
# fewer rights. When memory runs out, its services end before the panel.
$cl_head
[Unit]
After=docker.service aethera-cloudnet-net.service
Requires=aethera-cloudnet-net.service

[Service]
Slice=$CL_SLICE
ExecStartPre=+$CL_NFT_BIN -f $CN_ETC/cloudnet.nft
OOMScoreAdjust=500
TasksMax=4096
UMask=0077
KeyringMode=private
RemoveIPC=yes
ProtectProc=invisible
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM$cl_deny
Environment=CLOUDNET_CONFIG_MAXMEMORY=$CL_HEAP_MB
AETHERA_UNIT
  cl_dropin aethera-runner.service 50-aethera-local.conf <<AETHERA_UNIT
# Aethera: the runner sees no other process of the machine's, and does not run
# without the rules that keep it away from the panel's database.
$cl_head
[Unit]
After=aethera-cloudnet-net.service
Requires=aethera-cloudnet-net.service

[Service]
ProtectProc=invisible
AETHERA_UNIT
  # As CloudNet's user, on files its plugins write.
  cl_dropin aethera-cloudnet-files@.service 50-aethera-local.conf <<AETHERA_UNIT
# Aethera: work on CloudNet's files counts as CloudNet's, and sees no more.
$cl_head
[Service]
Slice=$CL_SLICE
OOMScoreAdjust=500
ProtectProc=invisible
AETHERA_UNIT
  cl_dropin aethera-cloudnet-update.service 50-aethera-local.conf <<AETHERA_UNIT
# Aethera: an update of CloudNet counts as CloudNet's work.
$cl_head
[Service]
Slice=$CL_SLICE
AETHERA_UNIT
  # The firewall is the owner's: the helper cannot write its rules.
  cl_dropin aethera-cloudnet-helper@.service 50-aethera-local.conf <<AETHERA_UNIT
# Aethera: on the panel's machine no port is opened from the panel.
$cl_head
[Service]
ReadOnlyPaths=-$UFW_DIR
AETHERA_UNIT
  cl_dropin aethera-wireguard.service 50-aethera-local.conf <<AETHERA_UNIT
# Aethera: no other node gets in here without the rules for it.
$cl_head
[Unit]
After=aethera-cloudnet-net.service
Requires=aethera-cloudnet-net.service
AETHERA_UNIT
  cl_unit_paths
  # An update where Docker does not answer keeps the names there are.
  [ -z "$CL_DOCKER_LINKS" ] || cl_nft_links
  cl_nft
  cl_nft_units
}

# The rules are loaded before CloudNet runs, and looked after from then on.
cl_net_on() {
  systemctl enable --now aethera-cloudnet-net.service >/dev/null 2>&1 ||
    fail "The rules that keep CloudNet away from the panel were not loaded (journalctl -u aethera-cloudnet-net). $CN_FAILED"
  systemctl enable --now aethera-cloudnet-walls.timer >/dev/null 2>&1 ||
    fail "What looks after the rules that keep CloudNet away from the panel did not start (systemctl status aethera-cloudnet-walls.timer). $CN_FAILED"
}

# CloudNet runs: its limit is the kernel's, not only its unit's, and its
# service sees nothing of the panel's.
cl_confined() {
  # systemd says where the unit's group is, below a container's where systemd runs in one.
  cl_group=$(systemctl show -p ControlGroup --value cloudnet.service 2>/dev/null) || cl_group=
  cl_limit=
  case "$cl_group" in */"$CL_SLICE"/*) cl_limit=$(cat "$CL_CGROUP\${cl_group%/*}/memory.max" 2>/dev/null) || cl_limit= ;; esac
  [ "$cl_limit" = $((CL_MAX_MB * 1048576)) ] ||
    fail "CloudNet runs without its memory limit (the kernel says \${cl_limit:-nothing}, not $CL_MAX_MB MB). $CN_FAILED"
  cl_isolated_unit cloudnet.service
}

# cl_isolated as the unit $1 sees the machine.
cl_isolated_unit() {
  cl_pid=$(systemctl show -p MainPID --value "$1" 2>/dev/null) || cl_pid=
  case "$cl_pid" in "" | 0 | *[!0-9]*) fail "systemd does not name the process of $1. $CN_FAILED" ;; esac
  cl_isolated "$cl_pid"
}

# The machine's firewall is its owner's. Only where ufw is on, a rule is added
# without which the panel's router does not reach CloudNet's proxy: for what
# comes in from the router's network alone.
cl_firewall() {
  [ -n "$CL_BRIDGE" ] && command -v ufw >/dev/null 2>&1 && fw_ufw_active || return 0
  cl_has=$(LC_ALL=C LANGUAGE=C ufw show added 2>/dev/null | grep -F " to $CL_BRIDGE port $PROXY_PORT ") || cl_has=
  for cl_link in $CL_ROUTER_LINKS; do
    # One of the owner's, for this interface or for any, does as well.
    if printf '%s\\n' "$cl_has" | grep -Fq -e "ufw allow to " -e "ufw allow in on $cl_link to "; then
      say "ufw has a rule for CloudNet's proxy ($CL_BRIDGE port $PROXY_PORT) already: it stays as it is."
      continue
    fi
    ufw allow in on "$cl_link" proto tcp to "$CL_BRIDGE" port "$PROXY_PORT" comment aethera-cloudnet >/dev/null || fail "ufw did not take the rule for CloudNet's proxy (see above). $CN_FAILED"
    say "ufw is on: a rule was added, so that the panel's router reaches CloudNet's proxy ($CL_BRIDGE port $PROXY_PORT/tcp, on $cl_link)."
  done
}

# What the runner is told of the machine, as cloudnet.json's last field.
cl_config() {
  cl_address=null
  [ -z "$CL_BRIDGE" ] || cl_address="\\"$CL_BRIDGE\\""
  printf ',"local":{"servicePorts":[%s,%s],"memoryMaxMb":%s,"proxyAddress":%s}' "$CL_FROM" "$CL_TO" "$CL_MAX_MB" "$cl_address"
}

# The proof that this runs on the panel's own machine: a volume in the
# panel's Docker, which only root here can make, with the hash of 32 random
# bytes and the install token as its label. The panel looks for it while the
# node enrolls; it opens nothing, and goes right after. Neither the bytes nor
# the token is in any argv. What the runner says of it is in AETHERA_LOCAL_NODE.
cl_proof() {
  cl_nonce=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\\n') || cl_nonce=
  [ "\${#cl_nonce}" -eq 43 ] || fail "openssl gave no random bytes. $CN_FAILED"
  cl_hash=$(printf 'aethera-local-node\\n%s\\n%s' "$cl_nonce" "$TOKEN" | sha256sum | cut -d' ' -f1)
  # Docker keeps an old volume of the name as it is, with its old label.
  docker volume rm ${PROOF_VOLUME} >/dev/null 2>&1 || true
  CL_PROVEN=1
  docker volume create --label "${PROOF_LABEL}=$cl_hash" ${PROOF_VOLUME} >/dev/null || fail "Docker could not make the volume that proves where this runs. $CN_FAILED"
  # Where the panel's own host is off, this machine's servers are a runner's:
  # their ports count too.
  cl_beside=
  if docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CL_PANEL" 2>/dev/null | grep -Eiqx 'AETHERA_LOCAL_HOST=[[:space:]]*off[[:space:]]*' &&
    docker inspect "$RUNNER_NAME" >/dev/null 2>&1; then
    # Its folder has the same path in its container.
    cl_beside=$(docker cp "$RUNNER_NAME:$CN_STATE/state.json" - 2>/dev/null | tar -xO 2>/dev/null |
      sed -n 's/.*"nodeId"[[:space:]]*:[[:space:]]*"\\([0-9a-f]\\{24\\}\\)".*/\\1/p' | head -n 1)
    [ -n "$cl_beside" ] ||
      fail "This machine's servers belong to the runner in the container $RUNNER_NAME, and it does not say which node it is, so its servers' ports cannot be kept clear of. $CN_FAILED"
  fi
  AETHERA_LOCAL_NODE=$(printf '{"nonce":"%s","proxyPort":%s,"servicePorts":[%s,%s],"memoryMaxMb":%s%s}' \\
    "$cl_nonce" "$PROXY_PORT" "$CL_FROM" "$CL_TO" "$CL_MAX_MB" "\${cl_beside:+,\\"serversNode\\":\\"$cl_beside\\"}")
  export AETHERA_LOCAL_NODE
}

cl_proof_gone() {
  unset AETHERA_LOCAL_NODE
  [ -n "$CL_PROVEN" ] || return 0
  docker volume rm ${PROOF_VOLUME} >/dev/null 2>&1 || true
  CL_PROVEN=
}

# What the install made on the panel's machine besides what it makes on any,
# taken away again: by its undo, and by the uninstall. The users are still
# there, and so is the list of the folders. It never touches a container, or
# what is in a folder of the panel's.
cl_undo() {
  cl_proof_gone
  # The list is there from before the first rule was set.
  if [ -f "$CN_ETC/protected" ]; then
    CL_PATHS=$(grep -E '^(/[A-Za-z0-9._@+-]+)+$' "$CN_ETC/protected")
    cl_open
  fi
  # The timer first: it would load the rules again.
  systemctl disable --now aethera-cloudnet-walls.timer >/dev/null 2>&1
  systemctl stop aethera-cloudnet-walls.service >/dev/null 2>&1
  systemctl disable --now aethera-cloudnet-net.service >/dev/null 2>&1
  [ ! -x "$CL_NFT_BIN" ] || "$CL_NFT_BIN" delete table inet aethera_cloudnet >/dev/null 2>&1
  rm -f "$UNIT_DIR/aethera-cloudnet-net.service" "$UNIT_DIR/aethera-cloudnet-walls.service" "$UNIT_DIR/aethera-cloudnet-walls.timer"
  for cl_service in $CL_SERVICES; do
    rm -f "$UNIT_DIR/$cl_service.d/50-aethera-local.conf" "$UNIT_DIR/$cl_service.d/60-aethera-local-paths.conf"
    rmdir "$UNIT_DIR/$cl_service.d" 2>/dev/null
  done
  systemctl stop "$CL_SLICE" >/dev/null 2>&1
  rm -f "$UNIT_DIR/$CL_SLICE"
  systemctl daemon-reload >/dev/null 2>&1
  return 0
}

# Keeps the list of the folders for the update and the uninstall: what was in
# it before too, since a folder the panel uses no more has the install's rule.
cl_keep_paths() {
  [ ! -f "$CN_ETC/protected" ] || CL_PATHS=$(printf '%s\\n' "$CL_PATHS" "$(grep -E '^(/[A-Za-z0-9._@+-]+)+$' "$CN_ETC/protected")" | sort -u | grep .)
  (umask 077 && printf '%s\\n' "$CL_PATHS" > "$CN_ETC/protected") || fail "$CN_FAILED"
}

# Before the update of such a node, with nothing touched yet.
cl_update_check() {
  cl_unchanged="Nothing was updated, and what runs stays as it is."
  cl_links
}

# The number of the field $1 in the install's own record of this node.
cl_number() {
  tr -d ' \\t\\r\\n' < "$CN_ETC/cloudnet.json" | sed -n "s/.*\\"$1\\":\\([0-9][0-9]*\\).*/\\1/p"
}

# The update of such a node, before its runner is replaced: everything the
# install wrote around CloudNet is written again, as this panel has it, with
# what the install noted of the node. The panel may use other folders by now,
# so they are looked up again, shut to CloudNet's users and hidden from its
# services.
cl_refresh() {
  cl_failed=$CN_FAILED
  CN_FAILED="What keeps CloudNet away from the panel is not up to date, and the runner was not updated."
  CL_HERE=1
  cl_unchanged=$CN_FAILED
  PROXY_PORT=$(cl_number proxyPort)
  CL_MAX_MB=$(cl_number memoryMaxMb)
  cl_range=$(tr -d ' \\t\\r\\n' < "$CN_ETC/cloudnet.json" | sed -n 's/.*"local":{"servicePorts":\\[\\([0-9]*\\),\\([0-9]*\\)\\].*/\\1 \\2/p')
  CL_FROM=\${cl_range% *}
  CL_TO=\${cl_range#* }
  [ -n "$PROXY_PORT" ] && [ -n "$CL_MAX_MB" ] && [ -n "$CL_FROM" ] && [ -n "$CL_TO" ] ||
    fail "$CN_ETC/cloudnet.json is not as the install wrote it. $CN_FAILED"
  cl_heap
  cl_there=
  if command -v docker >/dev/null 2>&1 && cl_find_panel; then
    cl_there=1
    cl_paths
    cl_link_names
  else
    say "The panel does not run on this machine, so the list of what CloudNet is kept out of stays as it is."
    CL_PATHS=
  fi
  cl_keep_paths
  [ -z "$cl_there" ] || cl_shut
  cl_units
  systemctl daemon-reload || fail "$CN_FAILED"
  # Not a restart, which would stop CloudNet.
  systemctl reload-or-restart aethera-cloudnet-net.service >/dev/null 2>&1 ||
    fail "The rules that keep CloudNet away from the panel were not loaded again (journalctl -u aethera-cloudnet-net). $CN_FAILED"
  cl_net_on
  if [ -n "$cl_there" ]; then
    cl_isolated
    say "CloudNet is kept out of: $(printf '%s' "$CL_PATHS" | tr '\\n' ' ')"
    say "A folder that is new in this list is shut to CloudNet's users now, and hidden from CloudNet from its next start on."
  fi
  CN_FAILED=$cl_failed
}

# What the owner has to know once it runs: how the panel's router gets to a proxy.
cl_done() {
  if [ -n "$CL_BRIDGE" ]; then
    say "For the panel's router to reach a proxy, type into CloudNet's console, with your proxy task's name for Proxy:"
    say "  tasks task Proxy set startPort $PROXY_PORT"
    say "  tasks task Proxy set hostAddress public"
  fi
}
`;
