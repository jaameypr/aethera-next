import { FIREWALL_PATHS } from "./install-firewall-paths";
import { ROLLBACK_SECONDS } from "./install-firewall-sh";

/**
 * aethera-firewall: root's sh in /usr/local/sbin, which --firewall writes
 * out. It says what the firewall lets in, takes the confirmation from a new
 * SSH session, and turns the firewall off (which is what the rollback runs).
 * The installer's turning on (install-firewall-sh.ts) tells what it writes in
 * the state and the snapshot. Same escaping as the install script's TEMPLATE.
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
UFW_DEFAULTS=${FIREWALL_PATHS.UFW_DEFAULTS}
UNIT_DIR=${FIREWALL_PATHS.UNIT_DIR}
LIB_DIR=${FIREWALL_PATHS.LIB_DIR}
SBIN_DIR=${FIREWALL_PATHS.SBIN_DIR}
FW_STATE_DIR=${FIREWALL_PATHS.FW_STATE_DIR}

# Seconds from --firewall to the rollback, which confirm stops.
ROLLBACK_SECONDS=${ROLLBACK_SECONDS}

# What finishes an off that did not go through, as the texts name it.
TURN_OFF="sudo aethera-firewall off"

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
  while :; do
    { command exec 9>>"$FW_STATE_DIR/lock"; } 2>/dev/null || return 0
    flock 9
    # An off that held it takes the folder away at its end: the lock counts
    # only on the file that is there now, as --firewall's does.
    [ "$FW_STATE_DIR/lock" -ef /proc/self/fd/9 ] && return 0
    exec 9>&-
  done
}

# Whether ufw is on, as ufw status says.
ufw_on() {
  ufw status 2>/dev/null | grep -qx 'Status: active'
}

# ufw reload, of an ufw that is on, and ufw on after it: a reload cut short
# (a sync's ufw, ended with the sync) leaves ufw's ENABLED=no, and the next
# reload then skips, exit code 0. Then ufw --force enable; where that does
# not turn it on, it says so and fails.
reload_on() {
  ufw reload >/dev/null || return 1
  ! ufw_on || return 0
  say "ufw was off after its reload: turning it on again."
  ufw --force enable >/dev/null && ufw_on && return 0
  printf '%s\\n' "ufw is off after its reload, and ufw --force enable did not turn it on: run sudo ufw enable." >&2
  return 1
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

# What the firewall lets in, as the sync last applied it, whether an off did
# not go through, and whether the rollback still waits for confirm. It
# changes nothing.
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
  [ ! -f "$FW_STATE_DIR/off-started" ] ||
    say "Aethera's firewall is half switched off: not every step of turning it off went through. Run $TURN_OFF."
  shown=0
  "$LIB_DIR/firewall-sync" --data "$(value data_dir state)" --show || shown=$?
  # is-active prints inactive, and fails, for a timer that does not run.
  timer=$(systemctl is-active aethera-firewall-status.timer 2>/dev/null) || true
  say "The node page learns every 2 minutes whether it is on: aethera-firewall-status.timer is \${timer:-unknown}."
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
# rollback looks for, before it stops the rollback's timer. Once an off has
# begun, it is too late: also when a step of that off failed, which leaves
# pending, but not the firewall.
confirm() {
  root confirm
  lock
  late="Too late: the firewall was turned off again. If not every step of that went through, run $TURN_OFF."
  [ ! -f "$FW_STATE_DIR/off-started" ] || fail "$late"
  if [ ! -f "$FW_STATE_DIR/pending" ]; then
    if [ -f "$FW_STATE_DIR/state" ]; then
      say "Already confirmed: the firewall stays on."
      return 0
    fi
    fail "$late"
  fi
  enabled=$(value enabled_at state)
  session=$(session_process)
  start=
  [ -z "$session" ] || start=$(started "$session")
  # A session reused through ssh's ControlMaster is the old one; tmux, screen
  # and mosh run apart from any SSH session.
  digits "$enabled" && digits "$start" && [ "$start" -gt "$enabled" ] ||
    fail "Run this from a NEW SSH session, opened after the firewall went on: that proves SSH still lets you in.
Open it with ssh -o ControlMaster=no -o ControlPath=none ..., and not inside tmux, screen or mosh."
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

# Of ip6tables-save's filter table on stdin: every chain and rule but ufw's
# and Aethera's, without the built-in chains' policies, for
# ip6tables-restore -n. ufw's own for loopback, which it puts in INPUT and
# OUTPUT when IPV6 is not yes, among ufw's.
ip6_others() {
  awk '
    /^#/ { next }
    /^:(INPUT|FORWARD|OUTPUT) / { next }
    $0 == "-A INPUT -i lo -j ACCEPT" || $0 == "-A OUTPUT -o lo -j ACCEPT" { next }
    /^:(ufw6?-|aethera-)/ { next }
    /^-A (ufw6?-|aethera-)/ { next }
    / -[jg] (ufw6?-|aethera-)/ { next }
    { print }'
}

# ufw's rules and settings as they were before --firewall: the SSH rules it
# added go (only while they still have its comment: an owner's rule for the
# same port stays), and its IPV6 line and incoming policy come back.
ufw_as_before() {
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
}

# Turns the firewall off and puts the machine's firewall back as it was before
# --firewall. Each step is tried, also after one that failed, unless it could
# keep SSH shut then. After a step that failed, its command, the sync and the
# state stay, so that off can run again. $1 is "rollback" when no
# confirmation came in time, and "restarted" when the machine restarted
# before it came: neither changes anything once confirm has taken pending
# away.
off() {
  root off
  lock
  if [ ! -f "$FW_STATE_DIR/state" ] && [ ! -f "$UNIT_DIR/aethera-firewall.path" ] && [ ! -f "$UNIT_DIR/aethera-firewall.service" ] &&
    [ ! -f "$UNIT_DIR/aethera-firewall-early.service" ] && [ ! -f "$UNIT_DIR/aethera-firewall-pending.service" ] &&
    [ ! -f "$UNIT_DIR/aethera-firewall-status.service" ] && [ ! -f "$UNIT_DIR/aethera-firewall-status.timer" ]; then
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

  # Its mark, under the lock and before its first change: from here on a
  # confirm is too late, also when a step fails. It goes with the state.
  # (true, not the special builtin :, whose failed redirection ends sh.)
  if [ -d "$FW_STATE_DIR" ]; then
    true > "$FW_STATE_DIR/off-started" || failed=1
  fi

  systemctl stop aethera-firewall-rollback.timer >/dev/null 2>&1 || true
  systemctl disable --now aethera-firewall.path >/dev/null 2>&1 || true
  # The status's timer early too: a run of it after --remove would say on
  # while ufw still has the block's chain loaded.
  systemctl disable --now aethera-firewall-status.timer >/dev/null 2>&1 || true
  systemctl stop aethera-firewall-status.service >/dev/null 2>&1 || true
  systemctl disable aethera-firewall-status.service >/dev/null 2>&1 || true
  # A sync that runs could put the block back after --remove: systemd ends it
  # with SIGTERM before the stop returns, and its lock and its writes (a temp
  # file, then a rename) keep the files whole.
  systemctl stop aethera-firewall.service >/dev/null 2>&1 || true
  systemctl disable aethera-firewall.service >/dev/null 2>&1 || true
  systemctl disable aethera-firewall-early.service >/dev/null 2>&1 || true
  # Not --now: off may run in it, at boot.
  systemctl disable aethera-firewall-pending.service >/dev/null 2>&1 || true
  rm -f "$UNIT_DIR/aethera-firewall.path" "$UNIT_DIR/aethera-firewall.service" "$UNIT_DIR/aethera-firewall-early.service" \\
    "$UNIT_DIR/aethera-firewall-pending.service" "$UNIT_DIR/aethera-firewall-status.service" "$UNIT_DIR/aethera-firewall-status.timer" || failed=1
  systemctl daemon-reload || failed=1
  # A unit whose last run failed stays listed, without its file, until this.
  systemctl reset-failed aethera-firewall.path aethera-firewall.service aethera-firewall-early.service \\
    aethera-firewall-status.service aethera-firewall-status.timer >/dev/null 2>&1 || true

  # The block out of ufw's after-files; the rollback says why in the status.
  if [ -n "$data" ]; then
    case "$1" in
      rollback) "$LIB_DIR/firewall-sync" --data "$data" --remove --reason "Not confirmed within 2 minutes: turned off again." || failed=1 ;;
      restarted) "$LIB_DIR/firewall-sync" --data "$data" --remove --reason "The machine restarted before the firewall was confirmed." || failed=1 ;;
      *) "$LIB_DIR/firewall-sync" --data "$data" --remove || failed=1 ;;
    esac
  fi

  if command -v ufw >/dev/null 2>&1; then
    # ufw on before: its rules as before, then a reload. Off before, or a
    # snapshot that cannot say: off first, so that deleting its SSH rules
    # shuts nothing; after a disable that failed, ufw may be on still, and
    # they stay.
    if [ "$active" = yes ]; then
      # ufw with IPV6 other than yes empties ip6tables' filter table as it
      # starts: Docker's IPv6 chains and rules with it, which were there
      # before --firewall set IPV6 (at boot Docker starts after ufw). Taken
      # now, and loaded again once ufw has emptied the table.
      others6=
      if [ -n "$ipv6" ] && command -v ip6tables-save >/dev/null 2>&1; then
        others6=$(ip6tables-save -t filter 2>/dev/null | ip6_others) || others6=
      fi
      ufw_as_before
      if reload_on; then
        if [ -n "$others6" ] && ! ip6tables -S 2>/dev/null | grep -q '^-N '; then
          printf '%s\\n' "$others6" | ip6tables-restore -n || failed=1
        fi
      else
        failed=1
      fi
    elif ufw --force disable >/dev/null; then
      disabled=1
      ufw_as_before
    else
      failed=1
    fi
  fi

  # The block's chain, which ufw leaves in place when it reloads or stops,
  # and every jump to it in DOCKER-USER first. In ip6tables also its
  # aethera-input6, which nothing of ufw's jumps to once it reloaded the
  # after6.rules without the block, or stopped.
  for tool in iptables ip6tables; do
    command -v "$tool" >/dev/null 2>&1 || continue
    tries=0
    while [ "$tries" -lt 100 ] && "$tool" -D DOCKER-USER -j aethera-forward >/dev/null 2>&1; do
      tries=$((tries + 1))
    done
    "$tool" -F aethera-forward >/dev/null 2>&1 || true
    "$tool" -X aethera-forward >/dev/null 2>&1 || true
  done
  if command -v ip6tables >/dev/null 2>&1; then
    ip6tables -F aethera-input6 >/dev/null 2>&1 || true
    ip6tables -X aethera-input6 >/dev/null 2>&1 || true
  fi
  # Where ip6tables had no DOCKER-USER before --firewall, the one the early
  # unit made at boot goes too while it is empty: one that Docker took for
  # its own, which a rule of FORWARD jumps to, -X leaves.
  if [ "$(value ip6tables_docker_user before)" = no ] && command -v ip6tables >/dev/null 2>&1 &&
    [ "$(ip6tables -S DOCKER-USER 2>/dev/null)" = "-N DOCKER-USER" ]; then
    ip6tables -X DOCKER-USER >/dev/null 2>&1 || true
  fi

  # Not after a disable that failed: off, run again, turns ufw off with it.
  if [ "$installed" = yes ] && [ -n "$disabled" ]; then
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

  # Its own files, this command last; after a step that failed, they stay
  # for off to run again.
  if [ -z "$failed" ]; then
    rm -f "$LIB_DIR/firewall-sync" || failed=1
    rm -rf "$FW_STATE_DIR" || failed=1
    rm -f "$SBIN_DIR/aethera-firewall" || failed=1
  fi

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
  [ -z "$failed" ] || fail "Not every step of turning Aethera's firewall off went through (see above): once that is fixed, run $TURN_OFF again."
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
