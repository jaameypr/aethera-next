import { FIREWALL_DIR, FIREWALL_SSH_PORTS_MAX, PORTS_FILE } from "@/host/rules/firewall";

/**
 * The sh parts of a node's firewall. Same escaping as the install script's
 * TEMPLATE: a backslash and a dollar sign before a brace are escaped.
 */

/** Seconds after --firewall until the rollback turns it off again, unless confirmed. */
const ROLLBACK_SECONDS = 120;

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
UFW_DIR=/etc/ufw
UFW_DEFAULTS=/etc/default/ufw
UNIT_DIR=/etc/systemd/system
LIB_DIR=/usr/local/lib/aethera
SBIN_DIR=/usr/local/sbin
FW_STATE_DIR=/var/lib/aethera/firewall
SSHD_RUN_DIR=/run/sshd
SSHD_FALLBACK=/usr/sbin/sshd
KERNEL_IPV6=/proc/sys/net/ipv6

# SSH ports the firewall keeps open at most, as many as its status names.
SSH_PORTS_MAX=${FIREWALL_SSH_PORTS_MAX}

# What --firewall needs of the machine, asked without Docker. SSH_PORTS gets
# the ports SSH listens on, which stay open: those of sshd -T's port lines,
# and the port of each of its listenaddress lines (a ListenAddress with a
# port of its own listens on that port only).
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
  fw_bridge=$(ip route show default 2>/dev/null | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | grep -Ex 'docker0|br-.*' | head -n 1)
  [ -z "$fw_bridge" ] ||
    fail "This machine's default route leaves through $fw_bridge, a Docker bridge: --firewall cannot tell outside from inside."
  fw_bridge=$(ip -6 route show default 2>/dev/null | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | grep -Ex 'docker0|br-.*' | head -n 1)
  [ -z "$fw_bridge" ] ||
    fail "This machine's IPv6 default route leaves through $fw_bridge, a Docker bridge: --firewall cannot tell outside from inside."

  fw_sshd=$(command -v sshd 2>/dev/null) || fw_sshd=$SSHD_FALLBACK
  [ -x "$fw_sshd" ] || fail "No SSH server found. --firewall keeps SSH open and must know its port."
  # Ubuntu's socket-activated SSH makes this folder only when a connection
  # comes in, and sshd -T fails without it.
  mkdir -p -m 0755 "$SSHD_RUN_DIR"
  fw_config=$("$fw_sshd" -T) || fail "sshd -T does not say SSH's port: --firewall turns nothing on."
  SSH_PORTS=
  fw_count=0
  for fw_port in $(printf '%s\\n' "$fw_config" | sed -n -e 's/^port \\([1-9][0-9]\\{0,4\\}\\)$/\\1/p' \\
    -e 's/^listenaddress [^ ]*:\\([1-9][0-9]\\{0,4\\}\\)\\( .*\\)\\{0,1\\}$/\\1/p'); do
    [ "$fw_port" -le 65535 ] || continue
    case " $SSH_PORTS " in
      *" $fw_port "*) continue ;;
    esac
    SSH_PORTS=\${SSH_PORTS:+$SSH_PORTS }$fw_port
    fw_count=$((fw_count + 1))
  done
  [ -n "$SSH_PORTS" ] || fail "sshd -T does not say SSH's port: --firewall turns nothing on."
  [ "$fw_count" -le "$SSH_PORTS_MAX" ] ||
    fail "SSH listens on more than $SSH_PORTS_MAX ports. --firewall keeps at most $SSH_PORTS_MAX SSH ports open."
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

  # An owner's deny or reject for an SSH port, for everyone, would shut SSH
  # out once ufw is on; an allow or a limit is fine.
  if command -v ufw >/dev/null 2>&1; then
    fw_owners=$(LC_ALL=C LANGUAGE=C ufw show added 2>/dev/null) || fw_owners=
    for fw_port in $SSH_PORTS; do
      fw_rule=$(printf '%s\\n' "$fw_owners" | grep -E "^ufw (deny|reject)( in)?( log| log-all)? ($fw_port|$fw_port/tcp)( |\\$)" | head -n 1)
      [ -z "$fw_rule" ] ||
        fail "ufw has a rule of yours that would shut SSH out: $fw_rule. Remove it first, then run --firewall again."
    done
  fi
  say "SSH listens on port(s) $SSH_PORTS: they stay open."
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
    fw_name=$(sed -n 's/^Name:[[:space:]]*//p' "/proc/$fw_pid/status" 2>/dev/null) || return 0
    case "$fw_name" in
      sshd | sshd-session)
        fw_session=$fw_pid
        break
        ;;
    esac
    fw_pid=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$fw_pid/status" 2>/dev/null) || return 0
    case "$fw_pid" in
      "" | 0 | *[!0-9]*) return 0 ;;
    esac
    fw_hops=$((fw_hops + 1))
  done
  [ -n "$fw_session" ] || return 0
  fw_inodes=
  for fw_fd in "/proc/$fw_session/fd/"*; do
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
  ' "/proc/$fw_session/net/tcp" "/proc/$fw_session/net/tcp6" 2>/dev/null || true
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
  # must be a Docker network's bridge, named br- and the first 12 of its id,
  # or as its options name it.
  fw_ids=$(docker network ls -q --no-trunc --filter driver=bridge 2>/dev/null) || fw_ids=
  fw_names=
  if [ -n "$fw_ids" ]; then
    # $fw_ids unquoted: one id per word.
    fw_names=$(docker network inspect --format '{{.Id}} {{index .Options "com.docker.network.bridge.name"}}' $fw_ids 2>/dev/null |
      awk '{ if (NF > 1 && $2 != "<no") print $2; else print "br-" substr($1, 1, 12) }') || fw_names=
  fi
  for fw_link in $(ip -o link show 2>/dev/null | awk -F': ' '{ sub(/@.*/, "", $2); print $2 }' | grep '^br-'); do
    printf '%s\\n' "$fw_names" | grep -Fqx -- "$fw_link" ||
      fail "$fw_link is not the bridge of a Docker network, but --firewall takes every br-* interface for Docker's: rename it, or do not use --firewall."
  done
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

# Turns off what firewall_on did so far, then fails with $1.
firewall_undo() {
  "$SBIN_DIR/aethera-firewall" off || true
  fail "$1"
}

# Waits until the runner has written its list of ports. A runner older than
# this installer never does, and nothing has changed when this gives up.
firewall_wait_ports() {
  fw_tries=0
  until [ -f "$DATA_DIR/${FIREWALL_DIR}/${PORTS_FILE}" ]; do
    if [ "$fw_tries" -ge 30 ]; then
      fw_why="The runner has not written its list of ports in 30 s: it is older than this installer. Update it (--update), then run --firewall again."
      [ "$MODE" != install ] || fw_why="The runner runs, but the firewall was not turned on: $fw_why"
      fail "$fw_why"
    fi
    fw_tries=$((fw_tries + 1))
    sleep 1
  done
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
  mkdir -p "$FW_STATE_DIR" && chmod 0700 "$FW_STATE_DIR" || fail "$fw_failed"
  if [ ! -f "$FW_STATE_DIR/before" ]; then
    fw_active=no
    if fw_ufw_active; then fw_active=yes; fi
    # ufw's DEFAULT_INPUT_POLICY: DROP (also when it is not set), ACCEPT or REJECT.
    case "$(sed -n 's/^DEFAULT_INPUT_POLICY="*\\([A-Z]*\\)"*$/\\1/p' "$UFW_DEFAULTS" 2>/dev/null | tail -n 1)" in
      ACCEPT) fw_incoming=allow ;;
      REJECT) fw_incoming=reject ;;
      *) fw_incoming=deny ;;
    esac
    printf '%s\\n' "ufw_active=$fw_active" "default_incoming=$fw_incoming" "ufw_installed=$fw_installed" \\
      "iptables_policies=$(fw_policies iptables)" "ip6tables_policies=$(fw_policies ip6tables)" |
      fw_put "$FW_STATE_DIR/before" 0600 || fail "$fw_failed"
  fi

  # The SSH rules a run before added stay noted, for off.
  fw_added=$(fw_value ssh_rules_added state)
  fw_enabled_at=
  fw_write_state || fail "$fw_failed"

  # The command first: from here on, its off undoes what was done.
  mkdir -p "$SBIN_DIR" "$LIB_DIR" || fail "$fw_failed"
  fw_put "$SBIN_DIR/aethera-firewall" 0755 <<'AETHERA_FIREWALL_COMMAND' || fail "$fw_failed"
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
  # the containers: none is reached from outside unfiltered.
  fw_put "$UNIT_DIR/aethera-firewall-early.service" 0644 <<AETHERA_FIREWALL_UNIT || firewall_undo "$fw_failed"
[Unit]
Description=Aethera firewall: in Docker's path before Docker starts
After=ufw.service
Before=docker.service

[Service]
Type=oneshot
ExecStart=$LIB_DIR/firewall-sync --data $DATA_DIR --jump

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
  mkdir -p -m 0755 "$DATA_DIR/${FIREWALL_DIR}" || firewall_undo "$fw_failed"
  { systemctl daemon-reload && systemctl enable aethera-firewall.service && systemctl enable aethera-firewall-early.service &&
    systemctl enable aethera-firewall-pending.service && systemctl enable --now aethera-firewall.path; } || firewall_undo "$fw_failed"

  # ufw keeps IPv6 rules, SSH's among them, only with IPV6=yes. Where the
  # kernel has IPv6, it is set before SSH is allowed, and the line before
  # noted for off: the one from before the first --firewall.
  if [ -d "$KERNEL_IPV6" ] && ! fw_ipv6_yes; then
    if [ -z "$(fw_value ipv6_line before)" ]; then
      fw_line=$(grep '^IPV6=' "$UFW_DEFAULTS" 2>/dev/null | tail -n 1)
      fw_before=$(cat "$FW_STATE_DIR/before") &&
        printf '%s\\n' "$fw_before" "ipv6_line=\${fw_line:-none}" | fw_put "$FW_STATE_DIR/before" 0600 || firewall_undo "$fw_failed"
    fi
    fw_put_ipv6 IPV6=yes || firewall_undo "$fw_failed"
    fw_ipv6_yes ||
      firewall_undo "ufw does not read IPV6=yes from $UFW_DEFAULTS, and without it Docker's containers stay open over IPv6: the firewall was not turned on."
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

  # The rollback, armed before ufw denies anything new: unless confirmed from
  # a new SSH session, it turns the firewall off again after 2 minutes. Until
  # confirm takes pending away, which the rollback looks for: also after a
  # restart, which loses the timer.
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
    ufw reload >/dev/null || firewall_undo "$fw_failed"
  else
    ufw --force enable >/dev/null || firewall_undo "$fw_failed"
  fi
  # ufw loaded the block: the jump to it first in DOCKER-USER, and Docker's
  # published ports must pass through it, or the firewall goes off again.
  "$LIB_DIR/firewall-sync" --data "$DATA_DIR" --jump || firewall_undo "$fw_failed"
  "$LIB_DIR/firewall-sync" --data "$DATA_DIR" --check ||
    firewall_undo "The firewall was not turned on: Docker's published ports would not pass through it (see above)."

  # In hundredths of a second: confirm takes an SSH session started after it,
  # also one a script opens right away.
  fw_enabled_at=$(fw_since_boot)
  fw_write_state || firewall_undo "$fw_failed"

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

/**
 * aethera-firewall: root's sh in /usr/local/sbin, which --firewall writes
 * out. It says what the firewall lets in, takes the confirmation from a new
 * SSH session, and turns the firewall off (which is what the rollback runs).
 * The installer's turning on tells what it writes in the state and the
 * snapshot.
 */
export const FIREWALL_COMMAND = `#!/bin/sh
# aethera-firewall: Aethera's firewall on this node, put here by the node
# installer's --firewall.
#
#   aethera-firewall status             what it lets in, and whether it waits
#                                       for confirm
#   aethera-firewall confirm            keep it on: run from a new SSH session
#                                       within 2 minutes of --firewall
#   aethera-firewall off [--rollback]   turn it off: the machine's firewall
#                                       is as it was before --firewall
#
# The rollback runs off --rollback, and after a restart before confirm,
# aethera-firewall-pending.service runs off --rollback --restarted.
set -eu

# Every path of the system it touches is in one of these.
UFW_DEFAULTS=/etc/default/ufw
UNIT_DIR=/etc/systemd/system
LIB_DIR=/usr/local/lib/aethera
SBIN_DIR=/usr/local/sbin
FW_STATE_DIR=/var/lib/aethera/firewall

# Seconds from --firewall to the rollback, which confirm stops.
ROLLBACK_SECONDS=${ROLLBACK_SECONDS}

# ufw answers in English: its rules are looked for in what it prints.
LC_ALL=C
LANGUAGE=C
export LC_ALL LANGUAGE
umask 077

say() { printf '%s\\n' "$*"; }
fail() {
  printf '%s\\n' "$*" >&2
  exit 1
}

usage() {
  printf '%s\\n' "Usage: aethera-firewall status | confirm | off [--rollback [--restarted]]" >&2
  exit 2
}

# Takes the firewall's lock, held until this command ends: confirm and off
# run one after the other, never at once. Nothing that runs under it takes it
# again. Without the state folder there is nothing to take turns on.
lock() {
  { command exec 9>>"$FW_STATE_DIR/lock"; } 2>/dev/null || return 0
  flock 9
}

# $1, the verb, is root's.
root() {
  [ "$(id -u)" = 0 ] || fail "aethera-firewall must run as root: sudo aethera-firewall $1"
}

# A value in one of the firewall's key=value files ($FW_STATE_DIR/$2), which
# are read, never sourced.
value() {
  sed -n "s/^$1=//p" "$FW_STATE_DIR/$2" 2>/dev/null | head -n 1
}

# Whether $1 is a whole number.
digits() {
  case "$1" in
    "" | *[!0-9]*) return 1 ;;
  esac
}

# Hundredths of a second since boot, as /proc/uptime counts them: the unit of
# enabled_at in the state.
since_boot() {
  awk '{ split($1, t, "."); printf "%.0f\\n", t[1] * 100 + t[2] }' /proc/uptime
}

# What the firewall lets in, as the sync last applied it, and whether the
# rollback still waits for confirm. It changes nothing.
status() {
  root status
  if [ ! -f "$FW_STATE_DIR/state" ]; then
    say "Aethera's firewall is not on here."
    return 0
  fi
  if ufw status 2>/dev/null | grep -qx 'Status: active'; then
    say "Aethera's firewall: on"
  else
    say "Aethera's firewall: off (ufw is inactive)"
  fi
  shown=0
  "$LIB_DIR/firewall-sync" --data "$(value data_dir state)" --show || shown=$?
  if systemctl is-active --quiet aethera-firewall-rollback.timer; then
    say "Waiting for your confirmation: sudo aethera-firewall confirm, from a new SSH session."
    # From when --firewall turned it on, which is just after it armed the
    # rollback.
    enabled=$(value enabled_at state)
    now=$(since_boot)
    if digits "$enabled" && digits "$now"; then
      left=$(((enabled + ROLLBACK_SECONDS * 100 - now) / 100))
      if [ "$left" -gt 0 ]; then
        say "Without it, the firewall is turned off again in about $left s."
      else
        say "Without it, the firewall is turned off again any moment now."
      fi
    fi
  fi
  return "$shown"
}

# The process of the SSH session this runs in: the nearest one above this
# one named sshd or sshd-session, which is the session's own. Nothing without
# one. It reads the kernel's process files only, never a variable its caller
# could set.
session_process() {
  pid=$$
  hops=0
  while [ "$hops" -lt 100 ]; do
    name=$(sed -n 's/^Name:[[:space:]]*//p' "/proc/$pid/status" 2>/dev/null) || return 0
    case "$name" in
      sshd | sshd-session)
        printf '%s\\n' "$pid"
        return 0
        ;;
    esac
    pid=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$pid/status" 2>/dev/null) || return 0
    digits "$pid" && [ "$pid" -gt 0 ] || return 0
    hops=$((hops + 1))
  done
}

# When process $1 began, in hundredths of a second since boot: field 22 of
# its stat, counted after the last ")" (its name's), in clock ticks. Nothing
# if unknown.
started() {
  ticks=$(awk '{ sub(/.*\\) /, ""); print $20 }' "/proc/$1/stat" 2>/dev/null) || return 0
  hertz=$(getconf CLK_TCK) || return 0
  digits "$ticks" && digits "$hertz" && [ "$hertz" -gt 0 ] || return 0
  printf '%s\\n' "$((ticks * 100 / hertz))"
}

# Where process $1's connections to SSH's ports come from: the peer of each
# of its sockets that the kernel's tcp and tcp6 tables of its network show
# established, on a local port SSH listens on. Each in hex, in network order:
# 8 digits for IPv4 (an IPv4 client of an IPv6 socket, ::ffff:a.b.c.d, too)
# and 32 for IPv6. The kernel prints them in 32-bit words, each little-endian
# on amd64 and arm64, the machines a node runs on.
session_peers() {
  inodes=
  for fd in "/proc/$1/fd/"*; do
    link=$(readlink "$fd" 2>/dev/null) || continue
    case "$link" in
      "socket:["*"]")
        link=\${link#socket:?}
        inodes="$inodes \${link%?}"
        ;;
    esac
  done
  ports=
  for port in $(value ssh_ports state); do
    if digits "$port"; then ports="$ports $(printf '%04X' "$port")"; fi
  done
  awk -v inodes="$inodes" -v ports="$ports" '
    function order(hex,    out, w, i) {
      out = ""
      for (w = 1; w < length(hex); w += 8)
        for (i = 6; i >= 0; i -= 2) out = out substr(hex, w + i, 2)
      if (substr(out, 1, 24) == "00000000000000000000FFFF") out = substr(out, 25)
      return out
    }
    BEGIN {
      n = split(inodes, list, " "); for (i = 1; i <= n; i++) mine[list[i]] = 1
      n = split(ports, list, " "); for (i = 1; i <= n; i++) ssh[list[i]] = 1
    }
    $4 == "01" && ($10 in mine) && split($2, here, ":") == 2 && (here[2] in ssh) { split($3, peer, ":"); print order(peer[1]) }
  ' "/proc/$1/net/tcp" "/proc/$1/net/tcp6" 2>/dev/null || true
}

# Whether a peer of session_peers is loopback: 127.0.0.0/8 or ::1.
loopback() {
  case "$1" in
    7F?????? | 00000000000000000000000000000001) return 0 ;;
  esac
  return 1
}

# This machine's own addresses, on every interface, in session_peers' form:
# as ip -o addr show lists them or, without ip, as the kernel's tables have
# them (the LOCAL entries of fib_trie, and if_inet6).
own_addresses() {
  {
    if command -v ip >/dev/null 2>&1; then
      ip -o addr show 2>/dev/null | awk '$3 == "inet" || $3 == "inet6" { sub(/\\/.*/, "", $4); print $4 }'
    else
      awk '$1 == "|--" { at = $2 } / host LOCAL/ { print at }' /proc/net/fib_trie 2>/dev/null
      awk '{ print $1 }' /proc/net/if_inet6 2>/dev/null
    fi
  } | awk '
    function group(g) { return toupper(substr("0000" g, length(g) + 1)) }
    {
      a = $1
      out = ""
      if (a ~ /^[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+$/) {
        split(a, o, ".")
        out = sprintf("%02X%02X%02X%02X", o[1], o[2], o[3], o[4])
      } else if (index(a, ":")) {
        # An IPv4 tail (::ffff:a.b.c.d) as two groups; then :: as the groups it stands for.
        n = split(a, part, ":")
        if (index(part[n], ".")) {
          split(part[n], o, ".")
          a = substr(a, 1, length(a) - length(part[n])) sprintf("%X:%X", o[1] * 256 + o[2], o[3] * 256 + o[4])
        }
        c = index(a, "::")
        head = c ? substr(a, 1, c - 1) : a
        tail = c ? substr(a, c + 2) : ""
        h = (head == "") ? 0 : split(head, hp, ":")
        t = (tail == "") ? 0 : split(tail, tp, ":")
        for (i = 1; i <= h; i++) out = out group(hp[i])
        for (i = h + t; i < 8; i++) out = out "0000"
        for (i = 1; i <= t; i++) out = out group(tp[i])
      } else if (length(a) == 32) {
        out = toupper(a)
      }
      if (substr(out, 1, 24) == "00000000000000000000FFFF") out = substr(out, 25)
      if (out != "") print out
    }
  '
}

# Keeps the firewall on: stops the rollback. Only from an SSH session that
# began after the firewall went on and comes from outside this machine, which
# shows that SSH still gets through: the session that ran --firewall began
# before, and ufw always lets this machine itself in (whatever its address:
# a connection to itself goes over lo). It takes pending away, which the
# rollback looks for, before it stops the rollback's timer.
confirm() {
  root confirm
  lock
  if [ ! -f "$FW_STATE_DIR/pending" ]; then
    if [ -f "$FW_STATE_DIR/state" ]; then
      say "Already confirmed: the firewall stays on."
      return 0
    fi
    fail "Too late: the firewall was turned off again."
  fi
  enabled=$(value enabled_at state)
  session=$(session_process)
  start=
  [ -z "$session" ] || start=$(started "$session")
  digits "$enabled" && digits "$start" && [ "$start" -gt "$enabled" ] ||
    fail "Run this from a NEW SSH session, opened after the firewall went on: that proves SSH still lets you in."
  outside="Run this from a NEW SSH session that comes from outside this machine: one from this machine itself proves nothing about the firewall."
  peers=$(session_peers "$session")
  [ -n "$peers" ] || fail "$outside"
  own=$(own_addresses)
  for peer in $peers; do
    if loopback "$peer" || printf '%s\\n' "$own" | grep -Fqx "$peer"; then fail "$outside"; fi
  done
  rm -f "$FW_STATE_DIR/pending"
  # A rollback that fires all the same finds pending gone and changes nothing.
  systemctl stop aethera-firewall-rollback.timer >/dev/null 2>&1 || true
  say "Confirmed: the firewall stays on."
}

# Puts $1 in place of the last IPV6= line of ufw's defaults; "" takes that
# line out.
put_ipv6() {
  [ -f "$UFW_DEFAULTS" ] || return 0
  ipv6_line=$1 awk '
    { line[NR] = $0 }
    /^IPV6=/ { last = NR }
    END {
      for (i = 1; i <= NR; i++) {
        if (i != last) print line[i]
        else if (ENVIRON["ipv6_line"] != "") print ENVIRON["ipv6_line"]
      }
      if (!last && ENVIRON["ipv6_line"] != "") print ENVIRON["ipv6_line"]
    }' "$UFW_DEFAULTS" > "$UFW_DEFAULTS.new" && chmod 0644 "$UFW_DEFAULTS.new" && mv -f "$UFW_DEFAULTS.new" "$UFW_DEFAULTS"
}

# Turns the firewall off and puts the machine's firewall back as it was before
# --firewall. Each step is tried, also after one that failed: a step left out
# could keep SSH shut. $1 is "rollback" when no confirmation came in time, and
# "restarted" when the machine restarted before it came: neither changes
# anything once confirm has taken pending away.
off() {
  root off
  lock
  if [ ! -f "$FW_STATE_DIR/state" ] && [ ! -f "$UNIT_DIR/aethera-firewall.path" ] && [ ! -f "$UNIT_DIR/aethera-firewall.service" ] &&
    [ ! -f "$UNIT_DIR/aethera-firewall-early.service" ] && [ ! -f "$UNIT_DIR/aethera-firewall-pending.service" ]; then
    say "Aethera's firewall is not on here."
    return 0
  fi
  if [ -n "$1" ] && [ ! -f "$FW_STATE_DIR/pending" ]; then
    say "Confirmed in time: the firewall stays on."
    return 0
  fi
  data=$(value data_dir state)
  panel=$(value panel_url state)
  added=$(value ssh_rules_added state)
  active=$(value ufw_active before)
  incoming=$(value default_incoming before)
  installed=$(value ufw_installed before)
  ipv6=$(value ipv6_line before)
  failed=
  disabled=

  systemctl stop aethera-firewall-rollback.timer >/dev/null 2>&1 || true
  systemctl disable --now aethera-firewall.path >/dev/null 2>&1 || true
  # It waits for a sync that runs: one could put the block back after --remove.
  systemctl stop aethera-firewall.service >/dev/null 2>&1 || true
  systemctl disable aethera-firewall.service >/dev/null 2>&1 || true
  systemctl disable aethera-firewall-early.service >/dev/null 2>&1 || true
  # Not --now: off may run in it, at boot.
  systemctl disable aethera-firewall-pending.service >/dev/null 2>&1 || true
  rm -f "$UNIT_DIR/aethera-firewall.path" "$UNIT_DIR/aethera-firewall.service" "$UNIT_DIR/aethera-firewall-early.service" \\
    "$UNIT_DIR/aethera-firewall-pending.service" || failed=1
  systemctl daemon-reload || failed=1

  # The block out of ufw's after-files; the rollback says why in the status.
  if [ -n "$data" ]; then
    case "$1" in
      rollback) "$LIB_DIR/firewall-sync" --data "$data" --remove --reason "Not confirmed within 2 minutes: turned off again." || failed=1 ;;
      restarted) "$LIB_DIR/firewall-sync" --data "$data" --remove --reason "The machine restarted before the firewall was confirmed." || failed=1 ;;
      *) "$LIB_DIR/firewall-sync" --data "$data" --remove || failed=1 ;;
    esac
  fi

  if command -v ufw >/dev/null 2>&1; then
    # Only the SSH rules --firewall added, and only while they still have its
    # comment: an owner's rule for the same port stays.
    rules=$(ufw show added 2>/dev/null) || rules=
    for port in $added; do
      case "$port" in
        *[!0-9]*) continue ;;
      esac
      if printf '%s\\n' "$rules" | grep -Fqx "ufw allow $port/tcp comment 'aethera-ssh'"; then
        ufw delete allow "$port/tcp" >/dev/null || failed=1
      fi
    done
    # ufw's IPV6 line as it was, where --firewall set it.
    if [ -n "$ipv6" ]; then
      [ "$ipv6" != none ] || ipv6=
      put_ipv6 "$ipv6" || failed=1
    fi
    case "$incoming" in
      deny | allow | reject) ufw default "$incoming" incoming >/dev/null || failed=1 ;;
    esac
    if [ "$active" = no ]; then
      if ufw --force disable >/dev/null; then disabled=1; else failed=1; fi
    else
      ufw reload >/dev/null || failed=1
    fi
  fi

  # The block's chain, which ufw leaves in place when it reloads or stops,
  # and every jump to it in DOCKER-USER first.
  for tool in iptables ip6tables; do
    command -v "$tool" >/dev/null 2>&1 || continue
    tries=0
    while [ "$tries" -lt 100 ] && "$tool" -D DOCKER-USER -j aethera-forward >/dev/null 2>&1; do
      tries=$((tries + 1))
    done
    "$tool" -F aethera-forward >/dev/null 2>&1 || true
    "$tool" -X aethera-forward >/dev/null 2>&1 || true
  done

  if [ "$installed" = yes ]; then
    DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq ufw >/dev/null || failed=1
  fi

  # ufw's disable set the built-in chains' policies to ACCEPT: as they were
  # before, Docker's DROP for FORWARD among them. Not after a disable that
  # failed, which may have left ufw on.
  if [ -n "$disabled" ]; then
    for tool in iptables ip6tables; do
      command -v "$tool" >/dev/null 2>&1 || continue
      for policy in $(value "\${tool}_policies" before); do
        case "$policy" in
          INPUT:ACCEPT | INPUT:DROP | FORWARD:ACCEPT | FORWARD:DROP | OUTPUT:ACCEPT | OUTPUT:DROP)
            "$tool" -P "\${policy%%:*}" "\${policy#*:}" || failed=1
            ;;
        esac
      done
    done
  fi

  # Its own files, this command last.
  rm -f "$LIB_DIR/firewall-sync" || failed=1
  rm -rf "$FW_STATE_DIR" || failed=1
  rm -f "$SBIN_DIR/aethera-firewall" || failed=1

  if [ -n "$1" ]; then
    told="it was not confirmed from a new SSH session within 2 minutes"
    [ "$1" != restarted ] || told="the machine restarted before it was confirmed from a new SSH session"
    told="Aethera's firewall was turned off again: $told. To try again: curl -fsSL $panel/api/nodes/install.sh | sudo sh -s -- --firewall"
    say "$told"
    if command -v wall >/dev/null 2>&1; then
      printf '%s\\n' "$told" | wall >/dev/null 2>&1 || true
    fi
  elif [ -z "$failed" ]; then
    say "Aethera's firewall is off. The machine's firewall is as it was before."
  fi
  [ -z "$failed" ] || fail "Aethera's firewall is off, but not every step went through (see above)."
}

case "\${1:-}" in
  status)
    [ "$#" = 1 ] || usage
    status
    ;;
  confirm)
    [ "$#" = 1 ] || usage
    confirm
    ;;
  off)
    shift
    case "$#:\${1:-}:\${2:-}" in
      0::) off "" ;;
      1:--rollback:) off rollback ;;
      2:--rollback:--restarted) off restarted ;;
      *) usage ;;
    esac
    ;;
  *) usage ;;
esac
`;
