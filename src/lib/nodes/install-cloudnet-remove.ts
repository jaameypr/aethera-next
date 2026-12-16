/**
 * The install script's `--role cloudnet --uninstall [--purge]`: a CloudNet
 * node taken off its machine again. Same escaping as the install script's
 * TEMPLATE; it stands in CLOUDNET_FUNCTIONS (install-cloudnet.ts) and uses
 * its paths and functions, and the firewall's.
 *
 * - The install's first change is the mark it goes by, $CN_ETC/role, and the
 *   mark is the last thing taken away: an install or an uninstall that was
 *   cut short can be run again until nothing is left. Without the mark it
 *   removes nothing but a folder that holds its own note.
 * - It asks nothing of the panel, of CloudNet or of the runner: each may be
 *   gone. The install keeps this script on the node (cn_keep_script), for
 *   when there is no panel to get it from.
 * - It refuses, with nothing changed: not root, the panel's own machine
 *   (unless the mark's second line says `local`, a node next to the panel),
 *   a folder that is a link or has something mounted in it, and a user of
 *   the name that is not the install's.
 * - What stays without --purge, CloudNet's folder and the backups, is
 *   root's alone (0700) before its users are deleted: a uid that is free
 *   again must not open it to the next user.
 * - No link is followed: rm, chown and chmod work on what is there, never
 *   on what a link names, and the note is written only once nobody but root
 *   can reach its folder.
 * - ufw goes back to off, as the install found it (cn_ufw_none), unless the
 *   owner has rules of their own by now: then it stays as it is, with the
 *   rule for SSH. No SSH rule is taken away while ufw is on.
 */
export const CLOUDNET_REMOVE_FUNCTIONS = `# ── Removing a CloudNet node (--role cloudnet --uninstall) ──────────────────

# In each folder that stays: what it is, and the sign that it was Aethera's.
CN_KEPT_NOTE=AETHERA-KEPT.txt
# This script, kept on the node by the install: its way off without the panel.
CN_SCRIPT=$LIB_DIR/cloudnet-node.sh
# Every unit of a CloudNet node, in the order they stop: the runner first, so
# that the panel orders nothing more; CloudNet after all that could start it,
# and the cluster's WireGuard, which it listens on, after it.
CN_UNITS="aethera-runner.service aethera-cloudnet-helper.socket aethera-cloudnet-helper@.service aethera-cloudnet-files.socket aethera-cloudnet-files@.service aethera-cloudnet-update.service cloudnet.service aethera-wireguard.service"
# The cluster's interface, and the metric that marks the route for its range
# (host/cloudnet/helper/wireguard-system.ts).
CN_INTERFACE=aethera0
CN_ROUTE_METRIC=4294967294

# Keeps this panel's install script on the node. Without it the node is
# complete all the same.
cn_keep_script() {
  mkdir -p "$LIB_DIR" &&
    curl -fsSL --proto '=https' --tlsv1.2 --max-time 60 --max-filesize 4M \${CA_CERT:+--cacert "$CA_CERT"} \\
      -o "$CN_SCRIPT.new" "$PANEL_URL/api/nodes/install.sh" 2>/dev/null &&
    [ "$(head -n 1 "$CN_SCRIPT.new")" = '#!/bin/sh' ] && [ "$(tail -n 1 "$CN_SCRIPT.new")" = 'main "$@"' ] &&
    chmod 0700 "$CN_SCRIPT.new" && mv -f "$CN_SCRIPT.new" "$CN_SCRIPT" || {
    rm -f "$CN_SCRIPT.new"
    rmdir "$LIB_DIR" 2>/dev/null
    say "This script could not be kept on the node. To remove the node later, use the command the panel shows."
    return 0
  }
  say "To remove this node later, also without the panel: sudo sh $CN_SCRIPT --role cloudnet --uninstall"
}

# Whether an install marked this machine as a CloudNet node: its first
# change, and the last an uninstall takes away.
cn_marked() {
  [ ! -L "$CN_ETC" ] && [ -f "$CN_ETC/role" ] && [ ! -L "$CN_ETC/role" ] && [ "$(head -n 1 "$CN_ETC/role")" = cloudnet ]
}

# Whether the mark says that the node is next to the panel, on its machine.
cn_marked_local() {
  cn_marked && grep -qx local "$CN_ETC/role"
}

# Whether $1 is a folder an uninstall kept: its note is in it.
cn_is_kept() {
  [ ! -L "$1" ] && [ -d "$1" ] && [ -f "$1/$CN_KEPT_NOTE" ] && [ ! -L "$1/$CN_KEPT_NOTE" ]
}

# What is mounted inside the folder $1, on one line. chown, chmod and rm go
# into a mount, also one of the same disk, whose files are somebody else's.
# The folder itself may be a disk of its own.
cn_mounted() {
  [ -d "$1" ] && [ -r "$PROC_DIR/self/mountinfo" ] || return 0
  awk -v d="$(readlink -f "$1")/" 'index($5, d) == 1 { printf "%s%s", n++ ? ", " : "", $5 }' "$PROC_DIR/self/mountinfo"
}

# The folders with CloudNet's data that are here, in cn_data ("a and b").
cn_data_here() {
  cn_data=
  for cn_path in "$CN_DIR" "$CN_BACKUPS"; do
    [ -d "$cn_path" ] || continue
    cn_data="\${cn_data:+$cn_data and }$cn_path"
  done
}

# Asks for the uninstall; with --purge the word DELETE is to be typed.
cn_remove_ask() {
  [ -z "$ASSUME_YES" ] || return 0
  if [ -n "$PURGE" ]; then
    (: </dev/tty) 2>/dev/null || fail "There is nobody to ask. Add --yes to remove the node and delete its data without asking."
    printf '%s\\nType DELETE to go on: ' "$1" >/dev/tty
    answer=
    read -r answer </dev/tty || answer=
    [ "$answer" = DELETE ] || fail "Nothing was removed."
    return 0
  fi
  set +e
  ask_yes "$1"
  cn_asked=$?
  set -e
  case $cn_asked in
    0) ;;
    2) fail "There is nobody to ask. Add --yes to remove the node without asking." ;;
    *) fail "Nothing was removed." ;;
  esac
}

# Ends what still runs as the user $1, by what the kernel says of each process.
cn_end_user() {
  cn_uid=$(getent passwd "$1" 2>/dev/null | cut -d: -f3)
  case "$cn_uid" in "" | 0 | *[!0-9]*) return 0 ;; esac
  for cn_round in 1 2 3 4 5; do
    cn_found=
    for cn_proc in "$PROC_DIR"/[0-9]*; do
      [ "$(stat -c %u "$cn_proc" 2>/dev/null)" = "$cn_uid" ] || continue
      kill -KILL "\${cn_proc##*/}" 2>/dev/null && cn_found=1
    done
    [ -n "$cn_found" ] || return 0
    sleep 1
  done
}

# Takes each of ufw's rules on stdin (lines of "ufw show added") away, and
# prints the ones it could not, on one line.
cn_ufw_take() {
  cn_ufw_take_each | tr '\\n' ',' | sed 's/,$//; s|,|, |g'
}
cn_ufw_take_each() {
  while IFS= read -r cn_line; do
    [ -n "$cn_line" ] || continue
    cn_rule=\${cn_line#ufw }
    cn_rule=\${cn_rule%" comment '"*}
    # Words of a rule alone: they are split below.
    case "$cn_rule" in
      *[!A-Za-z0-9.:/,_\\ -]*) printf '%s\\n' "$cn_rule"; continue ;;
      route\\ *) set -- route delete \${cn_rule#route } ;;
      *) set -- delete $cn_rule ;;
    esac
    ufw "$@" </dev/null >/dev/null 2>&1 || printf '%s\\n' "$cn_rule"
  done
}

# ufw as it was before the install, which took only a ufw that was off and
# had no rule: every rule of Aethera's (its comment says so) goes, and ufw is
# off. With rules of the owner's it stays as it is, and the rules for SSH
# with it. What it did is in cn_ufw_undone, what it could not in cn_ufw_left.
cn_ufw_back() {
  cn_ufw_undone=
  cn_ufw_left=
  command -v ufw >/dev/null 2>&1 || return 0
  if ! cn_rules=$(LC_ALL=C LANGUAGE=C ufw show added 2>/dev/null); then
    cn_ufw_left="ufw does not say its rules (ufw show added fails), so it stays as it is. Its rules with a comment that starts with aethera- are the install's."
    return 0
  fi
  cn_ours=$(printf '%s\\n' "$cn_rules" | grep "^ufw .* comment 'aethera-[a-z0-9-]*'\\$")
  cn_theirs=$(printf '%s\\n' "$cn_rules" | grep '^ufw ' | grep -v " comment 'aethera-[a-z0-9-]*'\\$")
  cn_saved=$CN_HELPER_STATE/ufw-before
  # Next to the panel the firewall is the owner's, and a servers node's rules
  # may be in it: only the rules of the node next to the panel, of its
  # cluster and of the ports opened on it from the panel go.
  if [ -n "$cn_is_local" ]; then
    cn_not=$(printf '%s\\n' "$cn_ours" | grep " comment 'aethera-\\(cloudnet\\|wireguard\\|cluster\\|port\\)'\\$" | cn_ufw_take)
    [ -z "$cn_not" ] || cn_ufw_left="ufw did not take these rules away: $cn_not."
    return 0
  fi
  # An install that never came to the firewall.
  if [ -z "$cn_ours" ] && [ ! -d "$cn_saved" ]; then return 0; fi
  if [ -n "$cn_theirs" ]; then
    cn_ssh=$(printf '%s\\n' "$cn_ours" | grep " comment 'aethera-ssh'\\$")
    cn_not=$(printf '%s\\n' "$cn_ours" | grep -v " comment 'aethera-ssh'\\$" | cn_ufw_take)
    cn_ufw_undone="ufw has rules of yours, so it stays as it is, without the proxy's port and the ports opened from the panel."
    [ -z "$cn_ssh" ] || cn_ufw_undone="$cn_ufw_undone The install's rule for SSH stays too, so that you are not locked out: $(printf '%s' "$cn_ssh" | sed 's/ comment .*//; s/^ufw //' | tr '\\n' ',' | sed 's|,|, |g')."
    [ -z "$cn_not" ] || cn_ufw_left="ufw did not take these rules away: $cn_not."
    return 0
  fi
  ufw --force disable >/dev/null 2>&1
  if ! cn_ufw_off; then
    cn_ufw_left="ufw is still on, or does not say that it is off: its rules stay, SSH open, so that you are not locked out. Turn it off and take them away yourself (ufw reset)."
    return 0
  fi
  cn_not=$(printf '%s\\n' "$cn_ours" | cn_ufw_take)
  # ufw's defaults, unless somebody changed them after the install.
  if [ -f "$cn_saved/defaults" ] && cmp -s "$UFW_DEFAULTS" "$cn_saved/defaults.after"; then
    cp -p "$cn_saved/defaults" "$UFW_DEFAULTS" || cn_not="\${cn_not:+$cn_not, }$UFW_DEFAULTS"
  fi
  cn_ufw_undone="ufw is off again, as it was before the install: it closes no port of this machine any more."
  [ -z "$cn_not" ] || cn_ufw_left="ufw did not take these away: $cn_not."
}

# What other parts of a CloudNet node put on the machine, taken away here:
# its units are stopped, its state is still there. Each part adds a line, and
# what it could not take away to cn_more_left.
cn_remove_more() {
  cn_more_left=
  cn_wireguard_off
  # Next to the panel: the rights on its folders, the rules and the drop-ins.
  # After the cluster's interface: nothing comes in on it without those rules.
  [ -z "$cn_is_local" ] || cl_undo
}

# The cluster's WireGuard: its interface, and the route that keeps its range
# off the machine's own routes. The kernel is asked for them, not the helper's
# files: those may be gone already. They, and the key, go with their folder.
cn_wireguard_off() {
  command -v ip >/dev/null 2>&1 || return 0
  if ip link show dev "$CN_INTERFACE" >/dev/null 2>&1; then
    ip link delete dev "$CN_INTERFACE" >/dev/null 2>&1 || cn_more_left="$cn_more_left, the network interface $CN_INTERFACE"
  fi
  for cn_range in $(ip -4 route show 2>/dev/null | sed -n "s|^unreachable \\(10\\.[0-9.]*/24\\) .*metric $CN_ROUTE_METRIC\\( .*\\)*\$|\\1|p"); do
    ip route delete unreachable "$cn_range" metric "$CN_ROUTE_METRIC" >/dev/null 2>&1 ||
      cn_more_left="$cn_more_left, the route unreachable $cn_range"
  done
}

# Makes the folder $1 root's alone, with a note that says what it is.
cn_keep() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 0
  # The top first: from then on nobody but root is in it.
  chown -h root:root "$1" && chmod 0700 "$1" && chown -hR root:root "$1" && chmod -R go-rwx "$1" ||
    cn_not_kept="$cn_not_kept $1"
  # A folder of that name too, which CloudNet's user may have made.
  rm -rf "$1/$CN_KEPT_NOTE"
  (umask 077 && set -C && printf '%s\\n' "The CloudNet node of Aethera on this machine was removed on $(date -u +%Y-%m-%dT%H:%M:%SZ)." \\
    "This folder was kept: $2" "Only root can read it. Delete it when you do not need it any more: rm -rf $1" > "$1/$CN_KEPT_NOTE") 2>/dev/null ||
    cn_not_kept="$cn_not_kept $1/$CN_KEPT_NOTE"
}

cn_uninstall() {
  [ "$(id -u)" = 0 ] || fail "Run this as root (sudo)."
  cn_is_local=
  if cn_marked_local; then cn_is_local=1; fi
  # Data an uninstall kept here says that a node was next to the panel.
  if [ -z "$cn_is_local" ] && ! cn_is_kept "$CN_DIR" && ! cn_is_kept "$CN_BACKUPS" &&
    command -v docker >/dev/null 2>&1 && panel_machine 2>/dev/null; then
    fail "This is the panel's machine, and no CloudNet install marked it as a node. Nothing was removed."
  fi
  for cn_path in "$CN_ETC" "$CN_STATE" "$CN_HELPER_STATE" "\${CN_HELPER_STATE%/*}" "$CN_DIR" "$CN_BACKUPS"; do
    [ ! -L "$cn_path" ] ||
      fail "$cn_path is a link, which no CloudNet install makes, and the uninstall follows none. Nothing was removed: put the folder itself in its place, or remove the link, then run this again."
  done
  for cn_path in "$CN_STATE" "$CN_HELPER_STATE" "$CN_DIR" "$CN_BACKUPS"; do
    cn_mounts=$(cn_mounted "$cn_path")
    [ -z "$cn_mounts" ] ||
      fail "Something is mounted inside a folder of the node: $cn_mounts. Its files would be deleted, or taken from their owner. Nothing was removed: unmount it (umount), then run this again."
  done

  cn_data_here
  if ! cn_marked; then
    # An install that was cut short right after its first change.
    rmdir "$CN_ETC" 2>/dev/null || true
    cn_leftovers "$CN_DIR" "$CN_BACKUPS"
    [ -z "$cn_left" ] ||
      fail "On this machine: $cn_left. Nothing says that a CloudNet install made it ($CN_ETC/role is not there), so nothing was removed."
    for cn_path in "$CN_DIR" "$CN_BACKUPS"; do
      [ ! -e "$cn_path" ] || cn_is_kept "$cn_path" ||
        fail "$cn_path is there, but nothing says that a CloudNet install made it. Nothing was removed."
    done
    if [ -z "$cn_data" ]; then
      say "There is no CloudNet node on this machine: nothing to remove."
    elif [ -z "$PURGE" ]; then
      say "The CloudNet node was removed from this machine before. Its data is in $cn_data, readable by root only; --uninstall --purge deletes it."
    else
      cn_remove_ask "This DELETES $cn_data, the data of the CloudNet node that was on this machine, with every world, template and backup in it. Nothing brings it back."
      rm -rf --one-file-system "$CN_DIR" "$CN_BACKUPS" || true
      rmdir "\${CN_BACKUPS%/*}" 2>/dev/null || true
      cn_data_here
      [ -z "$cn_data" ] || fail "Not everything could be deleted: $cn_data (see above)."
      say "Done: CloudNet's data is deleted."
    fi
    return 0
  fi
  # The users as the install makes them: their home says so.
  for cn_user in "aethera-runner:$CN_STATE" "cloudnet:$CN_DIR"; do
    cn_home=$(getent passwd "\${cn_user%%:*}" 2>/dev/null | cut -d: -f6) || cn_home=
    [ -z "$cn_home" ] || [ "$cn_home" = "\${cn_user#*:}" ] ||
      fail "The user \${cn_user%%:*} on this machine is not the one the install makes (its home is $cn_home). Nothing was removed."
  done

  cn_what="Remove the CloudNet node from this machine? CloudNet and its services stop, and players on them are disconnected. The runner, its key, the node's units and users and the install's firewall rules go."
  if [ -n "$PURGE" ]; then
    cn_remove_ask "$cn_what
It also DELETES \${cn_data:-CloudNet's data} with every world, template and backup in it. Nothing brings them back."
  else
    cn_remove_ask "$cn_what \${cn_data:+The data stays in $cn_data, readable by root only.}"
  fi
  cn_remove
}

# The uninstall itself: every step goes on whatever the one before came to,
# and what is left at the end is said. Safe to run again.
cn_remove() {
  set +e
  # A dropped SSH session must not cut it short.
  trap '' HUP PIPE
  say "Stopping the runner..."
  # An update of CloudNet at work is not waited for: its stop would take CloudNet back first.
  systemctl kill -s KILL aethera-cloudnet-update.service >/dev/null 2>&1
  for cn_unit_name in $CN_UNITS; do
    [ "$cn_unit_name" != cloudnet.service ] || say "Stopping CloudNet and its services (they save their worlds first, which can take minutes)..."
    case "$cn_unit_name" in
      *@.service) systemctl stop "\${cn_unit_name%.service}*.service" >/dev/null 2>&1 ;;
      *)
        # Stopped on its own too: disable fails for a unit whose file is gone.
        systemctl disable --now "$cn_unit_name" >/dev/null 2>&1
        systemctl stop "$cn_unit_name" >/dev/null 2>&1
        ;;
    esac
  done
  for cn_unit_name in aethera-runner.service cloudnet.service; do
    case "$(systemctl is-active "$cn_unit_name" 2>/dev/null)" in
      active | activating | deactivating | reloading)
        fail "$cn_unit_name did not stop (systemctl status $cn_unit_name). Only services were stopped, nothing was removed: run this again."
        ;;
    esac
  done
  cn_end_user aethera-runner
  cn_end_user cloudnet
  for cn_unit_name in $CN_UNITS; do
    rm -f "$UNIT_DIR/$cn_unit_name" "$UNIT_DIR/multi-user.target.wants/$cn_unit_name" "$UNIT_DIR/sockets.target.wants/$cn_unit_name"
    rm -rf "$UNIT_DIR/$cn_unit_name.d"
  done
  # systemd leaves a socket it stopped listening on.
  rm -f "$CN_HELPER_SOCKET" "$CN_FILES_SOCKET"
  systemctl daemon-reload >/dev/null 2>&1
  systemctl reset-failed $CN_UNITS >/dev/null 2>&1

  cn_remove_more
  cn_ufw_back
  rm -f "$CN_BIN/aethera-runner" "$CN_BIN/aethera-runner.new" "$CN_BIN/aethera-runner.old"
  rm -rf --one-file-system "$CN_STATE" "$CN_HELPER_STATE"

  # Before the users go: no file of theirs may wait for the next user of their uid.
  cn_not_kept=
  if [ -n "$PURGE" ]; then
    rm -rf --one-file-system "$CN_DIR" "$CN_BACKUPS"
  else
    cn_keep "$CN_DIR" "CloudNet's data: its templates, static services and databases."
    cn_keep "$CN_BACKUPS" "the backups of CloudNet's static services."
  fi
  for cn_user in aethera-runner cloudnet; do
    userdel "$cn_user" >/dev/null 2>&1
    getent group "$cn_user" >/dev/null 2>&1 && groupdel "$cn_user" >/dev/null 2>&1
  done
  rm -f "$CN_SCRIPT"
  rmdir "$LIB_DIR" "\${CN_HELPER_STATE%/*}" 2>/dev/null
  set -e

  # The mark last, and only once nothing but the mark and the data is left.
  if [ -n "$PURGE" ]; then cn_leftovers "$CN_ETC"; else cn_leftovers "$CN_ETC" "$CN_DIR" "$CN_BACKUPS"; fi
  cn_left="$cn_left$cn_more_left"
  cn_left=\${cn_left#, }
  [ -z "$cn_not_kept" ] || cn_left="\${cn_left:+$cn_left, }not made root's alone:$cn_not_kept"
  [ -z "$cn_ufw_undone" ] || say "$cn_ufw_undone"
  [ -z "$cn_ufw_left" ] || say "$cn_ufw_left"
  [ -z "$cn_left" ] ||
    fail "Not everything could be removed: $cn_left. Run this again, or remove it by hand, with $CN_ETC last."
  rm -rf "$CN_ETC"
  if [ -n "$cn_is_local" ]; then
    say "What apt installed stays (Java and the rest), and Adoptium's apt source. The panel and its containers are as they were."
  else
    say "What apt installed stays (Java, ufw and the rest), and Adoptium's apt source."
  fi
  cn_data_here
  if [ -n "$PURGE" ]; then
    say "Done: the CloudNet node and its data are removed from this machine."
  else
    say "Done: the CloudNet node is removed from this machine.\${cn_data:+ Its data stays in $cn_data, readable by root only. --uninstall --purge deletes it.}"
  fi
  say "If the panel still shows this node, remove it there too."
}
`;
