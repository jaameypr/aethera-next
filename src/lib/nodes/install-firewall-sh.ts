import { FIREWALL_DIR, FIREWALL_SSH_PORTS_MAX, PORTS_FILE } from "@/host/rules/firewall";
import { FIREWALL_PATHS } from "./install-firewall-paths";

/**
 * The install script's firewall part. Same escaping as the install script's
 * TEMPLATE: a backslash and a dollar sign before a brace are escaped. The
 * scripts it writes out: aethera-firewall (install-firewall-command.ts) and
 * firewall-sync (firewall-sync.ts).
 */

/** Seconds after --firewall until the rollback turns it off again, unless confirmed. */
export const ROLLBACK_SECONDS = 120;

/**
 * The firewall's part of the install script, put in before its main(): the
 * system paths the firewall touches, each in one constant; the checks
 * --firewall runs before anything changes; turning the firewall on, which
 * writes out firewall-sync and aethera-firewall (__FIREWALL_SYNC__ and
 * __FIREWALL_COMMAND__, in quoted heredocs); and what --firewall-off and
 * --uninstall do with it.
 */
export const FIREWALL_FUNCTIONS = `# ── The firewall (--firewall) ───────────────────────────────────────────────

# Every path of the system the firewall touches is in one of these.
UFW_DIR=${FIREWALL_PATHS.UFW_DIR}
UFW_DEFAULTS=${FIREWALL_PATHS.UFW_DEFAULTS}
UNIT_DIR=${FIREWALL_PATHS.UNIT_DIR}
LIB_DIR=${FIREWALL_PATHS.LIB_DIR}
SBIN_DIR=${FIREWALL_PATHS.SBIN_DIR}
FW_STATE_DIR=${FIREWALL_PATHS.FW_STATE_DIR}
SSHD_RUN_DIR=${FIREWALL_PATHS.SSHD_RUN_DIR}
SSHD_FALLBACK=${FIREWALL_PATHS.SSHD_FALLBACK}
KERNEL_IPV6=${FIREWALL_PATHS.KERNEL_IPV6}
PROC_DIR=${FIREWALL_PATHS.PROC_DIR}

# SSH ports the firewall keeps open at most, as many as its status names.
SSH_PORTS_MAX=${FIREWALL_SSH_PORTS_MAX}

# Whether a default route of the machine leaves through docker0 or a br-*
# interface: fw_route says which route, fw_bridge through which.
fw_route_bridge() {
  for fw_ip in "" -6; do
    fw_route="\${fw_ip:+IPv6 }default route"
    # $fw_ip unquoted: no word for IPv4.
    fw_bridge=$(ip $fw_ip route show default 2>/dev/null | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | grep -Ex 'docker0|br-.*' | head -n 1)
    [ -z "$fw_bridge" ] || return 0
  done
  return 1
}

# The bridges of Docker's networks $1..., by name, a line each: br- and the
# first 12 of the network's id, or as its options name it.
fw_bridge_names() {
  docker network inspect --format '{{.Id}} {{index .Options "com.docker.network.bridge.name"}}' "$@" 2>/dev/null |
    awk '{ if (NF > 1 && $2 != "<no") print $2; else print "br-" substr($1, 1, 12) }'
}

# The bridges of all of Docker's networks, by name, a line each.
fw_docker_bridges() {
  fw_ids=$(docker network ls -q --no-trunc --filter driver=bridge 2>/dev/null) || fw_ids=
  # $fw_ids unquoted: one id per word.
  [ -z "$fw_ids" ] || fw_bridge_names $fw_ids
}

# Whether the machine has a br-* interface that is no bridge of Docker's: fw_link is the first.
fw_foreign_bridge() {
  fw_names=$(fw_docker_bridges) || fw_names=
  for fw_link in $(ip -o link show 2>/dev/null | awk -F': ' '{ sub(/@.*/, "", $2); print $2 }' | grep '^br-'); do
    printf '%s\\n' "$fw_names" | grep -Fqx -- "$fw_link" || return 0
  done
  return 1
}

# What --firewall needs of the machine, asked without Docker. SSH_PORTS gets
# the ports SSH listens on, which stay open (fw_ssh_ports).
firewall_check_machine() {
  systemctl show -p Version --value >/dev/null 2>&1 || fail "--firewall needs systemd."
  command -v apt-get >/dev/null 2>&1 || fail "--firewall needs a system with apt (Debian, Ubuntu)."
  if systemctl is-active --quiet firewalld; then
    fail "firewalld is active. --firewall uses ufw and does not run beside another firewall."
  fi
  # What would load rules of its own at boot, beside ufw's and Docker's, or
  # what installing ufw would remove.
  if systemctl is-enabled --quiet firewalld 2>/dev/null; then
    fail "firewalld is enabled: it would start at the next boot. --firewall uses ufw and does not run beside another firewall."
  fi
  if systemctl is-enabled --quiet nftables.service 2>/dev/null; then
    fail "nftables.service is enabled: at boot it loads rules of its own, which may flush ufw's and Docker's. --firewall does not run beside it: disable it (systemctl disable nftables), or do not use --firewall."
  fi
  for fw_package in netfilter-persistent iptables-persistent; do
    if [ "$(dpkg-query -W -f='\${db:Status-Status}' "$fw_package" 2>/dev/null)" = installed ]; then
      fail "$fw_package is installed, which ufw's package breaks: installing ufw would remove it, and the rules it loads at boot. --firewall does not run beside it: remove it (apt-get remove $fw_package), or do not use --firewall."
    fi
  done
  # Aethera's block takes what comes in on docker0 and br-* as Docker's own:
  # with a default route through one of them, the outside would be too.
  if fw_route_bridge; then
    fail "This machine's $fw_route leaves through $fw_bridge, a Docker bridge: --firewall cannot tell outside from inside."
  fi

  fw_ssh_ports "--firewall" "--firewall turns nothing on."

  # An owner's deny or reject for an SSH port, for everyone, would shut SSH
  # out once ufw is on; an allow or a limit is fine.
  if command -v ufw >/dev/null 2>&1; then
    # Whether ufw is on decides what off puts back: ufw status fails, for
    # one, while ufw's defaults say IPV6=yes and it still runs without IPv6.
    fw_said=$(LC_ALL=C LANGUAGE=C ufw status 2>&1) ||
      fail "ufw status fails ($(printf '%s' "$fw_said" | head -n 1)), so --firewall cannot tell whether ufw is on: run ufw reload, then run --firewall again."
    fw_owners=$(LC_ALL=C LANGUAGE=C ufw show added 2>/dev/null) || fw_owners=
    for fw_port in $SSH_PORTS; do
      fw_rule=$(printf '%s\\n' "$fw_owners" | grep -E "^ufw (deny|reject)( in)?( log| log-all)? ($fw_port|$fw_port/tcp)( |\\$)" | head -n 1)
      [ -z "$fw_rule" ] ||
        fail "ufw has a rule of yours that would shut SSH out: $fw_rule. Remove it first, then run --firewall again."
    done
    # ufw wrote no IPv6 twin of a rule added while its IPV6 was not yes: where
    # --firewall would set IPV6=yes, an owner's rule that lets SSH in does so
    # over IPv4 alone, and SSH over IPv6 would stay shut. Widening it would
    # let more in than the owner did.
    if fw_ipv6_to_set; then
      for fw_port in $SSH_PORTS; do
        fw_rule=$(fw_owner_rule "$fw_port" "$fw_owners")
        [ -z "$fw_rule" ] ||
          fail "ufw's IPV6 is off, so your SSH rule covers IPv4 only: $fw_rule. Set IPV6=yes in $UFW_DEFAULTS, run ufw reload, add your SSH rule again, then run --firewall again."
      done
    else
      # ufw prints a rule once whether it keeps it for IPv4, IPv6 or both: an
      # owner's rule that is why no aethera-ssh rule is added must let SSH in
      # over IPv4 (user.rules) and, where the kernel has IPv6, over IPv6
      # (user6.rules), or SSH over the other one would be shut.
      for fw_port in $SSH_PORTS; do
        fw_rule=$(fw_owner_rule "$fw_port" "$fw_owners")
        [ -n "$fw_rule" ] || continue
        fw_tuple_covers user.rules "$fw_port" ||
          fail "ufw keeps your SSH rule for IPv6 only: $fw_rule. Add one that lets SSH in over IPv4 too, then run --firewall again."
        if [ -d "$KERNEL_IPV6" ] && ! fw_tuple_covers user6.rules "$fw_port"; then
          fail "ufw keeps your SSH rule for IPv4 only: $fw_rule. Add one that lets SSH in over IPv6 too (with IPV6=yes, adding your rule again adds its IPv6 twin, unless it names IPv4 sources), then run --firewall again."
        fi
      done
    fi
  fi
  # ufw loads each of its rule files with iptables-restore -n, which empties
  # a chain the file declares: a declaration of DOCKER-USER, outside
  # Aethera's block, would take the jump to the block out at each load.
  for fw_file in "$UFW_DIR/before.rules" "$UFW_DIR/before6.rules" "$UFW_DIR/after.rules" "$UFW_DIR/after6.rules"; do
    [ -f "$fw_file" ] || continue
    if awk '
      { sub(/\\r$/, "") }
      $0 == "# BEGIN aethera" { inside = 1 }
      $0 == "# END aethera" { inside = 0; next }
      !inside && $1 == ":DOCKER-USER" { found = 1; exit }
      END { exit !found }' "$fw_file"; then
      fail "$fw_file declares DOCKER-USER: each time ufw loads its rules, that empties the chain, and Aethera's jump to its block with it. Take it out of $fw_file, or do not use --firewall."
    fi
  done
  say "SSH listens on port(s) $SSH_PORTS: they stay open."
}

# The ports SSH listens on, which stay open, into SSH_PORTS: those of sshd
# -T's port lines, and the port of each of its listenaddress lines (a
# ListenAddress with a port of its own listens on that port only), as
# [IPv6]:port or IPv4:port: a bare IPv6 address ends in a group, which is no
# port. From an SSH session, the port it came in on must be one of them. $1
# names what keeps SSH open (--firewall), $2 says what a refusal leaves
# undone.
fw_ssh_ports() {
  fw_sshd=$(command -v sshd 2>/dev/null) || fw_sshd=$SSHD_FALLBACK
  [ -x "$fw_sshd" ] || fail "No SSH server found. $1 keeps SSH open and must know its port."
  # Ubuntu's socket-activated SSH makes this folder only when a connection
  # comes in, and sshd -T fails without it.
  mkdir -p -m 0755 "$SSHD_RUN_DIR"
  fw_config=$("$fw_sshd" -T) || fail "sshd -T does not say SSH's port: $2"
  SSH_PORTS=
  fw_count=0
  for fw_port in $(printf '%s\\n' "$fw_config" | sed -n -e 's/^port \\([1-9][0-9]\\{0,4\\}\\)$/\\1/p' \\
    -e 's/^listenaddress \\[[^] ]*]:\\([1-9][0-9]\\{0,4\\}\\)\\( .*\\)\\{0,1\\}$/\\1/p' \\
    -e 's/^listenaddress [0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}:\\([1-9][0-9]\\{0,4\\}\\)\\( .*\\)\\{0,1\\}$/\\1/p'); do
    [ "$fw_port" -le 65535 ] || continue
    case " $SSH_PORTS " in
      *" $fw_port "*) continue ;;
    esac
    SSH_PORTS=\${SSH_PORTS:+$SSH_PORTS }$fw_port
    fw_count=$((fw_count + 1))
  done
  [ -n "$SSH_PORTS" ] || fail "sshd -T does not say SSH's port: $2"
  [ "$fw_count" -le "$SSH_PORTS_MAX" ] ||
    fail "SSH listens on more than $SSH_PORTS_MAX ports. $1 keeps at most $SSH_PORTS_MAX SSH ports open."
  # From an SSH session, the port it came in on must be one of them: one
  # that a socket of systemd's listens on for sshd, say, is not.
  fw_came=
  for fw_hex in $(fw_session_ports); do
    case "$fw_hex" in
      "" | *[!0-9A-F]*) continue ;;
    esac
    case " $SSH_PORTS " in
      *" $((0x$fw_hex)) "*)
        fw_came=
        break
        ;;
    esac
    [ -n "$fw_came" ] || fw_came=$((0x$fw_hex))
  done
  [ -z "$fw_came" ] || fail "This session came in on port $fw_came, which sshd -T does not list."
}

# The local ports of the SSH session --firewall runs in, if it runs in one,
# found as aethera-firewall confirm finds the session: the nearest sshd or
# sshd-session above it, and its sockets that are established on a port
# something listens on (an outgoing connection it forwards is not). In hex,
# as the kernel's tcp and tcp6 tables have them.
fw_session_ports() {
  fw_pid=$$
  fw_hops=0
  fw_session=
  while [ "$fw_hops" -lt 100 ]; do
    fw_name=$(sed -n 's/^Name:[[:space:]]*//p' "$PROC_DIR/$fw_pid/status" 2>/dev/null) || return 0
    case "$fw_name" in
      sshd | sshd-session)
        fw_session=$fw_pid
        break
        ;;
    esac
    fw_pid=$(sed -n 's/^PPid:[[:space:]]*//p' "$PROC_DIR/$fw_pid/status" 2>/dev/null) || return 0
    case "$fw_pid" in
      "" | 0 | *[!0-9]*) return 0 ;;
    esac
    fw_hops=$((fw_hops + 1))
  done
  [ -n "$fw_session" ] || return 0
  fw_inodes=
  for fw_fd in "$PROC_DIR/$fw_session/fd/"*; do
    fw_link=$(readlink "$fw_fd" 2>/dev/null) || continue
    case "$fw_link" in
      "socket:["*"]")
        fw_link=\${fw_link#socket:?}
        fw_inodes="$fw_inodes \${fw_link%?}"
        ;;
    esac
  done
  awk -v inodes="$fw_inodes" '
    BEGIN { n = split(inodes, list, " "); for (i = 1; i <= n; i++) mine[list[i]] = 1 }
    { split($2, here, ":") }
    $4 == "0A" { listening[here[2]] = 1 }
    $4 == "01" && ($10 in mine) { session[here[2]] = 1 }
    END { for (port in session) if (port in listening) print port }
  ' "$PROC_DIR/$fw_session/net/tcp" "$PROC_DIR/$fw_session/net/tcp6" 2>/dev/null || true
}

# What --firewall needs of Docker, once it answers: its rules in iptables,
# in the same iptables as ufw's, and a DOCKER-USER chain with nothing of the
# owner's, where the jump to Aethera's block goes first.
firewall_check_docker() {
  # An older Docker has no FirewallBackend: it uses iptables.
  fw_backend=$(docker info --format '{{json .FirewallBackend}}' 2>/dev/null) || fw_backend=
  case "$fw_backend" in
    "" | null | *'"Driver":"iptables"'*) ;;
    *)
      fw_driver=$(printf '%s' "$fw_backend" | sed -n 's/.*"Driver":"\\([^"]*\\)".*/\\1/p')
      fail "Docker's firewall backend is \${fw_driver:-$fw_backend}. --firewall needs iptables."
      ;;
  esac
  # iptables-nft warns of rules in iptables-legacy: Docker's may be there,
  # where the block cannot reach them.
  for fw_tool in iptables ip6tables; do
    command -v "$fw_tool" >/dev/null 2>&1 || continue
    if "$fw_tool" -S 2>&1 | grep -q -- '-legacy tables present'; then
      fail "This machine has rules in both iptables-legacy and iptables-nft: --firewall needs Docker and ufw in the same one."
    fi
  done
  { command -v iptables >/dev/null 2>&1 && iptables -S DOCKER-USER >/dev/null 2>&1; } ||
    fail "Docker keeps no DOCKER-USER chain in iptables: --firewall needs Docker's iptables rules (is iptables off in Docker's daemon.json?)."
  for fw_tool in iptables ip6tables; do
    command -v "$fw_tool" >/dev/null 2>&1 || continue
    fw_rules=$("$fw_tool" -S DOCKER-USER 2>/dev/null) || continue
    if printf '%s\\n' "$fw_rules" | grep -v '^#' |
      grep -Fvx -e '-N DOCKER-USER' -e '-A DOCKER-USER -j RETURN' -e '-A DOCKER-USER -j aethera-forward' -e '' >/dev/null; then
      fail "DOCKER-USER holds rules of your own, which --firewall does not run beside: remove them, or do not use --firewall."
    fi
  done
  # The block takes what comes in on a br-* interface for Docker's own: each
  # must be a Docker network's bridge.
  if fw_foreign_bridge; then
    fail "$fw_link is not the bridge of a Docker network, but --firewall takes every br-* interface for Docker's: rename it, or do not use --firewall."
  fi
}

# The data directory of the runner on this machine, for --firewall alone.
firewall_runner_data() {
  docker inspect --type container "$RUNNER_NAME" >/dev/null 2>&1 ||
    fail "There is no runner on this machine. Install it with the command the panel shows, adding --firewall."
  DATA_DIR=$(runner_env AETHERA_DATA_DIR)
  check_dir "The data directory" "$DATA_DIR"
}

# ── Turning it on and off ───────────────────────────────────────────────────

# Writes what comes on stdin to the file $1 at once, with the mode $2.
fw_put() {
  cat > "$1.new" && chmod "$2" "$1.new" && mv -f "$1.new" "$1"
}

# A value in one of the firewall's key=value files ($FW_STATE_DIR/$2), which
# are read, never sourced.
fw_value() {
  sed -n "s/^$1=//p" "$FW_STATE_DIR/$2" 2>/dev/null | head -n 1
}

# The policies of the built-in chains of iptables or ip6tables ($1), as
# CHAIN:POLICY words: ufw's disable sets them all to ACCEPT, Docker's DROP for
# FORWARD too, and off puts them back.
fw_policies() {
  command -v "$1" >/dev/null 2>&1 || return 0
  fw_listed=$("$1" -S 2>/dev/null | sed -n 's/^-P \\([A-Z]*\\) \\([A-Z]*\\)$/\\1:\\2/p') || fw_listed=
  printf '%s' "$(echo $fw_listed)"
}

# Hundredths of a second since boot, as /proc/uptime counts them.
fw_since_boot() {
  awk '{ split($1, t, "."); printf "%.0f\\n", t[1] * 100 + t[2] }' /proc/uptime
}

# Whether ufw is active, asked in English.
fw_ufw_active() {
  LC_ALL=C LANGUAGE=C ufw status 2>/dev/null | grep -qx 'Status: active'
}

# ufw reload, of an ufw that is on, and ufw on after it: a reload cut short
# leaves ufw's ENABLED=no, and the next reload then skips, exit code 0. Then
# ufw --force enable; where that does not turn it on, it says so and fails.
fw_reload() {
  ufw reload >/dev/null || return 1
  ! fw_ufw_active || return 0
  say "ufw was off after its reload: turning it on again."
  ufw --force enable >/dev/null && fw_ufw_active && return 0
  printf '%s\\n' "ufw is off after its reload, and ufw --force enable did not turn it on." >&2
  return 1
}

# awk: whether SSH's port (port) is among the ports spec ("any", or ports and
# ranges: 22,2200:2300) for the protocol proto ("any" or "tcp" let it in).
FW_COVERS='
  function covers(spec, proto,    n, i, part, range) {
    if (proto != "any" && proto != "tcp") return 0
    if (spec == "any") return 1
    n = split(spec, part, ",")
    for (i = 1; i <= n; i++) {
      if (split(part[i], range, ":") == 2) {
        if (port + 0 >= range[1] + 0 && port + 0 <= range[2] + 0) return 1
      } else if (part[i] + 0 == port + 0) return 1
    }
    return 0
  }'

# Whether ufw's app $2 lets SSH's port $1 in over TCP, as ufw app info lists
# its ports.
fw_app_covers() {
  LC_ALL=C LANGUAGE=C ufw app info "$2" 2>/dev/null | awk -v port="$1" "$FW_COVERS"'
    /^Ports?:/ { listed = 1; next }
    listed && /^  [^ ]/ {
      spec = $1
      proto = "any"
      at = index(spec, "/")
      if (at) { proto = substr(spec, at + 1); spec = substr(spec, 1, at - 1) }
      if (covers(spec, proto)) found = 1
    }
    END { exit !found }'
}

# The first of the owner's rules in ufw ($2, as ufw show added prints them)
# that lets SSH's port $1 in over TCP: an allow or a limit in any form, also
# one for some sources, addresses or an interface only, or an app's. Not
# Aethera's own. Nothing without one.
fw_owner_rule() {
  printf '%s\\n' "$2" | awk -v port="$1" -v q="'" "$FW_COVERS"'
    BEGIN { own = sprintf("ufw allow %s/tcp comment %saethera-ssh%s", port, q, q) }
    $1 == "ufw" && $0 != own {
      rule = $0
      c = index(rule, " comment " q)
      if (c) rule = substr(rule, 1, c - 1)
      n = split(rule, w, " ")
      if (w[2] != "allow" && w[2] != "limit") next
      i = 3
      if (w[i] == "in" && w[i + 1] == "on") i += 3
      if (w[i] == "out") next
      if (w[i] == "log" || w[i] == "log-all") i++
      spec = "any"
      proto = "any"
      app = ""
      if (i <= n && w[i] != "from" && w[i] != "to" && w[i] != "proto") {
        # The short form: ports with their protocol, or an app.
        if (w[i] ~ /^[0-9][0-9,:]*(\\/[a-z0-9]+)?$/) {
          spec = w[i]
          at = index(spec, "/")
          if (at) { proto = substr(spec, at + 1); spec = substr(spec, 1, at - 1) }
        } else {
          app = w[i]
          for (j = i + 1; j <= n; j++) app = app " " w[j]
        }
      } else {
        # The long form: [from ADDR [port P | app A]] [to ADDR [port P | app A]] [proto P].
        for (; i <= n; i++) {
          if (w[i] == "proto") proto = w[++i]
          else if (w[i] == "from" || w[i] == "to") {
            to = w[i] == "to"
            i++
            if (w[i + 1] == "port") {
              i += 2
              if (to) spec = w[i]
            } else if (w[i + 1] == "app") {
              i += 2
              name = w[i]
              if (substr(name, 1, 1) == q) while (substr(w[i], length(w[i])) != q && i < n) name = name " " w[++i]
              if (to) app = name
            }
          }
        }
      }
      if (app != "") {
        if (substr(app, 1, 1) == q) app = substr(app, 2, length(app) - 2)
        print "app|" app "|" $0
      } else if (covers(spec, proto)) print "rule||" $0
    }' | while IFS='|' read -r fw_kind fw_app fw_rule; do
    if [ "$fw_kind" = rule ] || fw_app_covers "$1" "$fw_app"; then
      printf '%s\\n' "$fw_rule"
      break
    fi
  done
}

# Whether ufw's rule file $1 in $UFW_DIR (user.rules for IPv4, user6.rules
# for IPv6) keeps an allow or a limit that lets SSH's port $2 in over TCP:
# a "### tuple ### <action> <proto> <ports> ... <direction>" line, ufw's own
# note of each rule, its direction in (on any interface), its protocol tcp
# or any. An app's tuple has its ports as well, and two fields more.
fw_tuple_covers() {
  [ -f "$UFW_DIR/$1" ] || return 1
  awk -v port="$2" "$FW_COVERS"'
    $1 == "###" && $2 == "tuple" && $3 == "###" {
      n = NF
      if ($n ~ /^comment=/) n--
      if (n != 10 && n != 12) next
      action = $4
      sub(/_log(-all)?$/, "", action)
      if (action != "allow" && action != "limit") next
      if ($n != "in" && $n !~ /^in_/) next
      if (covers($6, $5)) { found = 1; exit }
    }
    END { exit !found }' "$UFW_DIR/$1"
}

# Whether ufw reads IPV6=yes, both where ufw-init sources its defaults and
# ufw.conf (yes or YES) and where ufw's frontend, which adds the rules, parses
# them (the last ipv6 key's value up to another =, lowercased, without quotes).
fw_ipv6_yes() {
  fw_init=$( (
    set +eu
    IPV6=
    . "$UFW_DEFAULTS" >/dev/null 2>&1
    [ ! -s "$UFW_DIR/ufw.conf" ] || . "$UFW_DIR/ufw.conf" >/dev/null 2>&1
    printf '%s' "$IPV6"
  ) 2>/dev/null) || fw_init=
  case "$fw_init" in
    yes | YES) ;;
    *) return 1 ;;
  esac
  fw_frontend=$(cat "$UFW_DEFAULTS" "$UFW_DIR/ufw.conf" 2>/dev/null | awk '
    /^[A-Za-z0-9_]+="?[A-Za-z0-9_]/ {
      line = $0
      sub(/[ \\t\\r]+$/, "", line)
      split(line, part, "=")
      if (tolower(part[1]) == "ipv6") {
        value = tolower(part[2])
        gsub(/^["\\047]+|["\\047]+$/, "", value)
      }
    }
    END { print value }')
  [ "$fw_frontend" = yes ]
}

# Whether --firewall sets ufw's IPV6=yes: where the kernel has IPv6 and ufw
# does not read yes.
fw_ipv6_to_set() {
  [ -d "$KERNEL_IPV6" ] && ! fw_ipv6_yes
}

# Puts $1 in place of the last IPV6= line of ufw's defaults, or after their
# last line where there is none; "" takes that line out.
fw_put_ipv6() {
  [ -f "$UFW_DEFAULTS" ] &&
    fw_line=$1 awk '
      { line[NR] = $0 }
      /^IPV6=/ { last = NR }
      END {
        for (i = 1; i <= NR; i++) {
          if (i != last) print line[i]
          else if (ENVIRON["fw_line"] != "") print ENVIRON["fw_line"]
        }
        if (!last && ENVIRON["fw_line"] != "") print ENVIRON["fw_line"]
      }' "$UFW_DEFAULTS" > "$UFW_DEFAULTS.new" && chmod 0644 "$UFW_DEFAULTS.new" && mv -f "$UFW_DEFAULTS.new" "$UFW_DEFAULTS"
}

# The firewall's state, for aethera-firewall and the sync.
fw_write_state() {
  printf '%s\\n' "data_dir=$DATA_DIR" "panel_url=$PANEL_URL" "ssh_ports=$SSH_PORTS" \\
    "ssh_rules_added=$fw_added" "enabled_at=$fw_enabled_at" | fw_put "$FW_STATE_DIR/state" 0600
}

# Takes the firewall's lock, which aethera-firewall's confirm and off take
# too, on fd 9: from its first state write to its end, --firewall runs whole,
# and an earlier run's rollback that fires meanwhile waits for it, then finds
# this run's pending and turns it off whole.
fw_lock() {
  while :; do
    { command exec 9>>"$FW_STATE_DIR/lock"; } 2>/dev/null && flock 9 || return 1
    # An off that held it takes the folder away at its end: the lock counts
    # only on the file that is there now.
    [ "$FW_STATE_DIR/lock" -ef /proc/self/fd/9 ] && return 0
    exec 9>&-
    mkdir -p "$FW_STATE_DIR" && chmod 0700 "$FW_STATE_DIR" || return 1
  done
}

# Lets go of the lock (for all that inherited fd 9 too); nothing without it.
fw_unlock() {
  flock -u 9 2>/dev/null || true
  exec 9>&-
}

# Turns off what firewall_on did so far, then fails with $1. Lets go of the
# lock first: off takes it.
firewall_undo() {
  fw_unlock
  "$SBIN_DIR/aethera-firewall" off || true
  fail "$1"
}

# Fails with $1 before the command is written: without one, nothing would
# ever turn off what the state notes, so it goes again, and the next
# --firewall takes a new snapshot. An earlier --firewall's command keeps it.
firewall_unnote() {
  fw_unlock
  [ -f "$SBIN_DIR/aethera-firewall" ] || rm -rf "$FW_STATE_DIR"
  fail "$1"
}

# Waits until the runner has written its list of ports. A runner older than
# this installer never does, and nothing has changed when this gives up.
firewall_wait_ports() {
  fw_tries=0
  until [ -f "$DATA_DIR/${FIREWALL_DIR}/${PORTS_FILE}" ]; do
    if [ "$fw_tries" -ge 30 ]; then
      [ "$MODE" != install ] ||
        fail "The runner runs, but the firewall was not turned on: the runner has not written its list of ports in 30 s. It is older than this installer: update it (--update), then run --firewall again."
      fail "The runner has not written its list of ports in 30 s: it is older than this installer. Update it (--update), then run --firewall again."
    fi
    fw_tries=$((fw_tries + 1))
    sleep 1
  done
}

# What listens now that the firewall keeps shut, said before it goes on: TCP
# ports this machine listens on beyond loopback, and ports that containers
# other than Aethera's publish, that are neither SSH's nor on the list as the
# sync applied it; on this machine, nor let in by an allow or limit rule of
# the owner's in ufw. It changes nothing, and says what it can without ss or
# Docker's answer.
firewall_closing() {
  fw_list=$("$LIB_DIR/firewall-sync" --data "$DATA_DIR" --ports 2>/dev/null | tr '\\n' ' ') || fw_list=
  # Each port a container publishes beyond loopback: <port>/<proto> <name>
  # <1 for Aethera's own, by its label>, by number.
  fw_published=
  fw_ids=$(docker ps -q 2>/dev/null) || fw_ids=
  if [ -n "$fw_ids" ]; then
    # $fw_ids unquoted: one id per word.
    fw_published=$(docker inspect --format '{{.Name}}|{{index .Config.Labels "aethera.type"}}|{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{$p}}@{{.HostIp}}@{{.HostPort}} {{end}}{{end}}' $fw_ids 2>/dev/null |
      awk -F'|' '{
        name = $1
        sub(/^\\//, "", name)
        own = ($2 != "" && $2 != "<no value>") ? 1 : 0
        n = split($3, binding, " ")
        for (i = 1; i <= n; i++) {
          split(binding[i], part, "@")
          proto = part[1]
          sub(/.*\\//, "", proto)
          if (part[3] != "" && part[2] !~ /^(127\\.|::1$)/) print part[3] "/" proto, name, own
        }
      }' | awk '!seen[$0]++' | sort -n) || fw_published=
  fi
  fw_rules=$(LC_ALL=C LANGUAGE=C ufw show added 2>/dev/null) || fw_rules=
  fw_host=
  if command -v ss >/dev/null 2>&1; then
    for fw_port in $(ss -Hltn 2>/dev/null | awk '{
        at = $4
        port = at
        sub(/.*:/, "", port)
        sub(/:[^:]*$/, "", at)
        if (at !~ /^(127\\.|\\[::1\\]$|\\[::ffff:127\\.)/ && at !~ /%lo$/) print port
      }' | sort -un); do
      case " $SSH_PORTS $fw_list " in
        *" $fw_port "* | *" $fw_port/tcp "*) continue ;;
      esac
      # A published port is said with its container.
      if printf '%s\\n' "$fw_published" | grep -q "^$fw_port/tcp "; then continue; fi
      [ -z "$(fw_owner_rule "$fw_port" "$fw_rules")" ] || continue
      fw_host=\${fw_host:+$fw_host, }$fw_port/tcp
    done
  fi
  fw_others=$(printf '%s\\n' "$fw_published" | awk -v list=" $fw_list " '
    NF == 3 && $3 == 0 && index(list, " " $1 " ") == 0 { out = out (out == "" ? "" : ", ") $1 " (" $2 ")" }
    END { print out }') || fw_others=
  [ -n "$fw_host$fw_others" ] || return 0
  say "These listen now, but are neither SSH nor a port of Aethera's servers: the firewall keeps them shut."
  [ -z "$fw_host" ] || say "  on this machine: $fw_host"
  [ -z "$fw_others" ] || say "  published by containers other than Aethera's: $fw_others"
}

# Turns the firewall on, once every check has passed. SSH is allowed and the
# rollback armed before ufw denies anything new; a step that fails turns off
# what the ones before it did.
firewall_on() {
  firewall_wait_ports
  # Root's files: none is more open than its own chmod makes it.
  umask 077
  fw_failed="The firewall was not turned on (see above)."

  fw_installed=no
  if ! command -v ufw >/dev/null 2>&1; then
    say "Installing ufw..."
    { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ufw; } >/dev/null &&
      command -v ufw >/dev/null 2>&1 || fail "ufw could not be installed."
    fw_installed=yes
  fi

  # The machine's firewall as it was before the first --firewall, which off
  # puts back. Another --firewall keeps it.
  mkdir -p "$FW_STATE_DIR" && chmod 0700 "$FW_STATE_DIR" || firewall_unnote "$fw_failed"
  fw_lock || firewall_unnote "$fw_failed"
  if [ ! -f "$FW_STATE_DIR/before" ]; then
    fw_active=no
    if fw_ufw_active; then fw_active=yes; fi
    # ufw's DEFAULT_INPUT_POLICY: DROP (also when it is not set), ACCEPT or REJECT.
    case "$(sed -n 's/^DEFAULT_INPUT_POLICY="*\\([A-Z]*\\)"*$/\\1/p' "$UFW_DEFAULTS" 2>/dev/null | tail -n 1)" in
      ACCEPT) fw_incoming=allow ;;
      REJECT) fw_incoming=reject ;;
      *) fw_incoming=deny ;;
    esac
    # Whether ip6tables has a DOCKER-USER, Docker's: where not, the one the
    # early unit makes at boot is the firewall's, and off takes it away.
    fw_user6=no
    if command -v ip6tables >/dev/null 2>&1 && ip6tables -S DOCKER-USER >/dev/null 2>&1; then fw_user6=yes; fi
    printf '%s\\n' "ufw_active=$fw_active" "default_incoming=$fw_incoming" "ufw_installed=$fw_installed" \\
      "iptables_policies=$(fw_policies iptables)" "ip6tables_policies=$(fw_policies ip6tables)" "ip6tables_docker_user=$fw_user6" |
      fw_put "$FW_STATE_DIR/before" 0600 || firewall_unnote "$fw_failed"
  fi

  # The SSH rules a run before added stay noted, for off.
  fw_added=$(fw_value ssh_rules_added state)
  fw_enabled_at=
  fw_write_state || firewall_unnote "$fw_failed"

  # The command first: from here on, its off undoes what was done.
  mkdir -p "$SBIN_DIR" "$LIB_DIR" || firewall_unnote "$fw_failed"
  fw_put "$SBIN_DIR/aethera-firewall" 0755 <<'AETHERA_FIREWALL_COMMAND' || firewall_unnote "$fw_failed"
__FIREWALL_COMMAND__
AETHERA_FIREWALL_COMMAND
  fw_put "$LIB_DIR/firewall-sync" 0755 <<'AETHERA_FIREWALL_SYNC' || firewall_undo "$fw_failed"
__FIREWALL_SYNC__
AETHERA_FIREWALL_SYNC
  fw_put "$UNIT_DIR/aethera-firewall.path" 0644 <<AETHERA_FIREWALL_UNIT || firewall_undo "$fw_failed"
[Unit]
Description=Aethera firewall: follow the ports of Aethera's servers

[Path]
PathChanged=$DATA_DIR/${FIREWALL_DIR}/${PORTS_FILE}
Unit=aethera-firewall.service
TriggerLimitIntervalSec=0

[Install]
WantedBy=multi-user.target
AETHERA_FIREWALL_UNIT
  # Once per boot too: a list written while the machine was off is applied.
  # No start limit: a burst of changes must not stop the path unit.
  fw_put "$UNIT_DIR/aethera-firewall.service" 0644 <<AETHERA_FIREWALL_UNIT || firewall_undo "$fw_failed"
[Unit]
Description=Aethera firewall: apply the ports of Aethera's servers
After=ufw.service docker.service
StartLimitIntervalSec=0

[Service]
Type=oneshot
ExecStart=$LIB_DIR/firewall-sync --data $DATA_DIR

[Install]
WantedBy=multi-user.target
AETHERA_FIREWALL_UNIT
  # At boot, the jump to the block, which ufw loaded, before Docker starts
  # the containers: none is reached from outside unfiltered. In ip6tables
  # too, in a DOCKER-USER it makes there as Docker would.
  fw_put "$UNIT_DIR/aethera-firewall-early.service" 0644 <<AETHERA_FIREWALL_UNIT || firewall_undo "$fw_failed"
[Unit]
Description=Aethera firewall: in Docker's path before Docker starts
After=ufw.service
Before=docker.service

[Service]
Type=oneshot
ExecStart=$LIB_DIR/firewall-sync --data $DATA_DIR --jump --boot

[Install]
WantedBy=multi-user.target
AETHERA_FIREWALL_UNIT
  # A restart loses the rollback's timer, but not ufw's enable: while pending
  # is there at boot, this turns the firewall off again. After the early
  # unit, whose jump it would otherwise race.
  fw_put "$UNIT_DIR/aethera-firewall-pending.service" 0644 <<AETHERA_FIREWALL_UNIT || firewall_undo "$fw_failed"
[Unit]
Description=Aethera firewall: off again after a restart before it was confirmed
After=ufw.service aethera-firewall-early.service
ConditionPathExists=$FW_STATE_DIR/pending

[Service]
Type=oneshot
ExecStart=$SBIN_DIR/aethera-firewall off --rollback --restarted

[Install]
WantedBy=multi-user.target
AETHERA_FIREWALL_UNIT
  # Whether the firewall is on, for the node page: a manual ufw disable or a
  # jump that went missing changes no list, so nothing applies again. Once
  # at boot, after the list is applied, and every 2 minutes; a run that is
  # missed is not made up for.
  fw_put "$UNIT_DIR/aethera-firewall-status.service" 0644 <<AETHERA_FIREWALL_UNIT || firewall_undo "$fw_failed"
[Unit]
Description=Aethera firewall: tell the node page whether it is on
After=ufw.service docker.service aethera-firewall.service

[Service]
Type=oneshot
ExecStart=$LIB_DIR/firewall-sync --data $DATA_DIR --recheck

[Install]
WantedBy=multi-user.target
AETHERA_FIREWALL_UNIT
  fw_put "$UNIT_DIR/aethera-firewall-status.timer" 0644 <<AETHERA_FIREWALL_UNIT || firewall_undo "$fw_failed"
[Unit]
Description=Aethera firewall: tell the node page every 2 minutes whether it is on

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
AccuracySec=10s
Persistent=false

[Install]
WantedBy=timers.target
AETHERA_FIREWALL_UNIT
  mkdir -p -m 0755 "$DATA_DIR/${FIREWALL_DIR}" || firewall_undo "$fw_failed"
  { systemctl daemon-reload && systemctl enable aethera-firewall.service && systemctl enable aethera-firewall-early.service &&
    systemctl enable aethera-firewall-pending.service && systemctl enable aethera-firewall-status.service &&
    systemctl enable --now aethera-firewall.path && systemctl enable --now aethera-firewall-status.timer; } || firewall_undo "$fw_failed"

  # ufw keeps IPv6 rules, SSH's among them, only with IPV6=yes. Where the
  # kernel has IPv6, it is set before SSH is allowed, and the line before
  # noted for off: the one from before the first --firewall.
  if fw_ipv6_to_set; then
    # Asked before IPV6 changes: ufw status fails while ufw's defaults say
    # IPV6=yes and it still runs without its IPv6 chains.
    fw_reload6=
    if fw_ufw_active; then fw_reload6=1; fi
    if [ -z "$(fw_value ipv6_line before)" ]; then
      fw_line=$(grep '^IPV6=' "$UFW_DEFAULTS" 2>/dev/null | tail -n 1)
      fw_before=$(cat "$FW_STATE_DIR/before") &&
        printf '%s\\n' "$fw_before" "ipv6_line=\${fw_line:-none}" | fw_put "$FW_STATE_DIR/before" 0600 || firewall_undo "$fw_failed"
    fi
    fw_put_ipv6 IPV6=yes || firewall_undo "$fw_failed"
    fw_ipv6_yes ||
      firewall_undo "ufw does not read IPV6=yes from $UFW_DEFAULTS, and without it Docker's containers stay open over IPv6: the firewall was not turned on."
    # An active ufw loads its IPv6 chains now: ufw allow, below, adds the
    # rule to them too, and fails while ufw still runs without them. IPv6
    # then has ufw's rules and incoming policy, as IPv4 has them, until the
    # policy below denies.
    if [ -n "$fw_reload6" ]; then
      fw_reload || firewall_undo "$fw_failed"
    fi
  fi

  # SSH stays open: an allow rule for each of its ports, unless the owner lets
  # that port in already, in any form: an allow for everyone would widen a
  # rule for some sources only. A port is noted before its rule is added;
  # off deletes a rule only while it still has the comment.
  fw_rules=$(LC_ALL=C LANGUAGE=C ufw show added) || firewall_undo "$fw_failed"
  for fw_port in $SSH_PORTS; do
    if printf '%s\\n' "$fw_rules" | grep -Fqx "ufw allow $fw_port/tcp comment 'aethera-ssh'"; then
      fw_new=
    else
      fw_rule=$(fw_owner_rule "$fw_port" "$fw_rules")
      if [ -n "$fw_rule" ]; then
        say "SSH $fw_port: your rule stays: $fw_rule"
        continue
      fi
      fw_new=1
    fi
    case " $fw_added " in
      *" $fw_port "*) ;;
      *) fw_added=\${fw_added:+$fw_added }$fw_port ;;
    esac
    fw_write_state || firewall_undo "$fw_failed"
    if [ -n "$fw_new" ]; then
      ufw allow "$fw_port/tcp" comment aethera-ssh >/dev/null || firewall_undo "$fw_failed"
    fi
  done

  "$LIB_DIR/firewall-sync" --data "$DATA_DIR" || firewall_undo "$fw_failed"
  # Information alone: nothing in it stops the firewall going on.
  firewall_closing || true

  # The rollback, armed before ufw denies anything new: unless confirmed from
  # a new SSH session, it turns the firewall off again after 2 minutes. Until
  # confirm takes pending away, which the rollback looks for: also after a
  # restart, which loses the timer. The mark of an off before that did not go
  # through goes first: confirm takes this one.
  rm -f "$FW_STATE_DIR/off-started" || firewall_undo "$fw_failed"
  printf '%s\\n' "deadline=$(($(fw_since_boot) + ${ROLLBACK_SECONDS} * 100))" | fw_put "$FW_STATE_DIR/pending" 0600 ||
    firewall_undo "$fw_failed"
  systemctl stop aethera-firewall-rollback.timer >/dev/null 2>&1 || true
  systemctl reset-failed aethera-firewall-rollback.timer aethera-firewall-rollback.service >/dev/null 2>&1 || true
  # On the second: systemd's default accuracy of a minute would let it come later.
  fw_out=$(systemd-run --on-active=${ROLLBACK_SECONDS} --timer-property=AccuracySec=1s --unit=aethera-firewall-rollback "$SBIN_DIR/aethera-firewall" off --rollback 2>&1) || {
    printf '%s\\n' "$fw_out" >&2
    firewall_undo "$fw_failed"
  }

  if [ "$(fw_value ufw_active before)" = yes ]; then
    say "ufw was on already: its rules stay. Incoming connections are now denied unless a rule allows them."
  fi
  ufw default deny incoming >/dev/null || firewall_undo "$fw_failed"
  if fw_ufw_active; then
    fw_reload || firewall_undo "$fw_failed"
  else
    ufw --force enable >/dev/null || firewall_undo "$fw_failed"
  fi
  # ufw loaded the block: the jump to it first in DOCKER-USER, and Docker's
  # published ports must pass through it, or the firewall goes off again.
  "$LIB_DIR/firewall-sync" --data "$DATA_DIR" --jump || firewall_undo "$fw_failed"
  "$LIB_DIR/firewall-sync" --data "$DATA_DIR" --check ||
    firewall_undo "The firewall was not turned on: Docker's published ports would not pass through it (see above)."
  # The status says on now: the sync's first apply ran before ufw was on.
  # Information alone: the timer says it again within 2 minutes.
  "$LIB_DIR/firewall-sync" --data "$DATA_DIR" --recheck ||
    say "The node page may show the firewall as off for up to 2 minutes (see above)."

  # In hundredths of a second: confirm takes an SSH session started after it,
  # also one a script opens right away.
  fw_enabled_at=$(fw_since_boot)
  fw_write_state || firewall_undo "$fw_failed"
  fw_unlock

  say "The node page shows whether the firewall is on, checked every 2 minutes (aethera-firewall-status.timer)."
  say "The firewall is on. Open: SSH and the ports of Aethera's servers."
  say "Open a NEW SSH session to this machine within 2 minutes and run: sudo aethera-firewall confirm"
  say "Without it, the firewall is turned off again."
}

# --firewall-off: off, where --firewall put the firewall on. No Docker needed.
firewall_off() {
  if [ -f "$SBIN_DIR/aethera-firewall" ]; then
    "$SBIN_DIR/aethera-firewall" off
  else
    say "Aethera's firewall is not on here."
  fi
}

# --uninstall: the firewall off, and the runner's folder for it gone. The data
# directory is the runner's ($1), or else the one in the firewall's state.
firewall_uninstall() {
  fw_data=$1
  [ -n "$fw_data" ] || fw_data=$(fw_value data_dir state)
  if [ -f "$SBIN_DIR/aethera-firewall" ]; then
    "$SBIN_DIR/aethera-firewall" off
  fi
  if [ -n "$fw_data" ] && { [ -e "$fw_data/${FIREWALL_DIR}" ] || [ -L "$fw_data/${FIREWALL_DIR}" ]; }; then
    check_dir "The data directory" "$fw_data"
    rm -rf -- "$fw_data/${FIREWALL_DIR}"
  fi
}`;
