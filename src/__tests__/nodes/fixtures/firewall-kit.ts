import { afterEach, beforeAll, beforeEach, expect } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { installScript } from "@/lib/nodes/install-script";

// The kit for running the install script's firewall part (--firewall,
// --firewall-off) and the aethera-firewall command it writes: `sh` runs them
// with their system paths rewritten under a temp folder and every tool they
// call on PATH as a stub or a link. install-firewall.test.ts and
// install-firewall-confirm.test.ts use it.

const IMAGE = `ghcr.io/jaameypr/aethera-runner:1.2.3@sha256:${"b".repeat(64)}`;
export const TOKEN = "A".repeat(43);

/** The system paths of the firewall, each in one constant of the script; a run has them under its temp folder. */
const SYSTEM_PATHS = [
  "/etc/ufw",
  "/etc/default/ufw",
  "/etc/systemd/system",
  "/usr/local/lib/aethera",
  "/usr/local/sbin",
  "/var/lib/aethera/firewall",
  "/run/sshd",
  "/usr/sbin/sshd",
  "/proc/sys/net/ipv6",
  "/etc/docker/daemon.json",
];

/** The machine's own tools on PATH; every other name there is a stub. */
const LINKS = [
  "sh", "grep", "sed", "awk", "cat", "cp", "mv", "rm", "mkdir", "chmod", "sort", "tr", "cut", "head", "tail", "wc",
  "dirname", "basename", "tee", "getconf", "readlink", "python3", "flock",
];

/** The firewall's files, by their path on the machine. */
export const FILES = {
  before: "/var/lib/aethera/firewall/before",
  state: "/var/lib/aethera/firewall/state",
  command: "/usr/local/sbin/aethera-firewall",
  sync: "/usr/local/lib/aethera/firewall-sync",
  path: "/etc/systemd/system/aethera-firewall.path",
  service: "/etc/systemd/system/aethera-firewall.service",
  pendingUnit: "/etc/systemd/system/aethera-firewall-pending.service",
  earlyUnit: "/etc/systemd/system/aethera-firewall-early.service",
  statusUnit: "/etc/systemd/system/aethera-firewall-status.service",
  statusTimer: "/etc/systemd/system/aethera-firewall-status.timer",
};
/** The line of the installer's constant for the machine's process files, where --firewall looks for its SSH session. */
const PROC_LINE = "\nPROC_DIR=/proc\n";
/** There from --firewall until confirm, or the rollback, takes it away. */
export const PENDING = "/var/lib/aethera/firewall/pending";
/** What confirm and off take, one after the other. */
export const LOCK = "/var/lib/aethera/firewall/lock";
/** There from off's first change until off went through: confirm is too late then. */
export const OFF_STARTED = "/var/lib/aethera/firewall/off-started";

/** Logs, under the call, which of the firewall's files (and pending, and off's mark) are there at that moment. */
const HAS = `for f in ${[...Object.values(FILES), PENDING, OFF_STARTED].join(" ")}; do if [ -f "$STUB_DIR/root$f" ]; then echo "  has $f" >> "$STUB_DIR/calls.log"; fi; done`;

/**
 * The stubs, by name. Each logs its call to calls.log (the name and its
 * arguments, a line) and answers from STUB_* settings or from its state under
 * the test's folder ($STUB_DIR).
 */
const STUBS: Record<string, string[]> = {
  uname: ['case "$1" in -s) echo "${STUB_UNAME_S:-Linux}" ;; -m) echo "${STUB_UNAME_M:-x86_64}" ;; -n) echo "${STUB_UNAME_N-node-one.example}" ;; esac'],
  id: ['echo "${STUB_UID:-0}"'],
  sleep: ["true"],
  // get.docker.com, which a test may let the script ask for: it gives nothing.
  curl: ["exit 1"],
  // As in install-script.test.ts; info --format answers STUB_FW_BACKEND, or
  // fails as an old Docker does when STUB_FW_ERROR is set.
  docker: [
    'BRIDGES=$(printf "%s docker0\\n0123456789ab%s \\n" "$(printf "%064d" 0 | tr 0 a)" "$(printf "%052d" 0 | tr 0 c)")',
    '[ -z "${STUB_BRIDGES:-}" ] || BRIDGES=$STUB_BRIDGES',
    'case "$1" in',
    "  info) case \"$*\" in *--format*)",
    '    if [ -n "${STUB_FW_ERROR:-}" ]; then echo "template: :1:8: executing \\"\\" at <.FirewallBackend>: can\'t evaluate field FirewallBackend" >&2; exit 1; fi',
    '    printf "%s\\n" "${STUB_FW_BACKEND:-}" ;;',
    "  esac ;;",
    // ps -q and inspect of the ports: the running containers that publish
    // ports, STUB_PUBLISHED's lines, each "/<name>|<aethera.type>|<container
    // port/proto>@<host address>@<host port> ...".
    '  ps) case "$*" in *--filter*) printf "%b" "${STUB_SERVERS:-}" ;; "ps -q") [ -z "${STUB_PUBLISHED:-}" ] || echo c0ffee ;; *) printf "%b" "${STUB_PS:-}" ;; esac ;;',
    '  volume) [ -n "${STUB_VOLUME:-}" ] ;;',
    '  inspect) case "$*" in',
    '    *NetworkSettings.Ports*) printf "%b\\n" "${STUB_PUBLISHED:-}" ;;',
    '    *Config.Labels*) [ -n "${STUB_ROUTER+x}" ] && echo "found ${STUB_ROUTER}" ;;',
    '    *State.Running*) [ -n "${STUB_HELPER:-}" ] && echo true ;;',
    '    *Config.Image*) [ -n "${STUB_RUNNER:-}" ] && echo "${STUB_RUNNER_IMAGE:-ghcr.io/jaameypr/aethera-runner@sha256:0000}" ;;',
    '    *Config.Env*) [ -n "${STUB_RUNNER:-}" ] && printf "PATH=/bin\\nAETHERA_DATA_DIR=%s\\nAETHERA_BACKUP_DIR=%s\\n" "${STUB_DATA:-}" "${STUB_BACKUP:-}" ;;',
    '    *-f*) echo "running 0" ;;',
    // Without --type, the runner's key (a volume of the runner's name) answers too, as with Docker.
    '    *--type*) [ -n "${STUB_RUNNER:-}" ] ;;',
    '    *) [ -n "${STUB_RUNNER:-}" ] || [ -n "${STUB_VOLUME:-}" ] ;;',
    "  esac ;;",
    '  run) case "$*" in *" enroll "*) echo "[aethera] Enrolled as node x."; echo "[aethera] Key fingerprint: SHA256:${STUB_FP:-AbC_d-9}" ;; *" update-helper "*) exit "${STUB_HELPER_EXIT:-0}" ;; esac ;;',
    '  network) case "$*" in',
    // Docker's bridge networks: STUB_BRIDGES's lines, each "<id> <its bridge's name option, or nothing>".
    '    "network ls -q --no-trunc --filter driver=bridge") printf "%b\\n" "$BRIDGES" | sed "s/ .*//" ;;',
    '    "network inspect --format "*) shift 4; for id; do printf "%b\\n" "$BRIDGES" | grep "^$id" | sed "s/ *$//; s/^[^ ]*$/& <no value>/"; done ;;',
    '    "network ls "*) want=$(printf "%s" "$*" | sed -n "s/.*label=aethera\\.type=\\([a-z-]*\\).*/\\1/p")',
    '      printf "%b" "${STUB_NETS:-}" | while read -r name type; do',
    '        if [ -z "$want" ] || [ "$type" = "$want" ]; then echo "$name"; fi',
    "      done ;;",
    "  esac ;;",
    "  *) exit 0 ;;",
    "esac",
  ],
  // ufw, its state in $STUB_DIR/ufw-stub: active (there or not), rules (as
  // show added prints them), default (the incoming policy) and loaded6 (the
  // IPV6 line it last loaded with: as ufw does, its status and an allow fail
  // while it runs without IPv6 and its defaults say IPV6=yes) and jump6
  // (there while its ufw6-after-input jumps to aethera-input6, as the
  // after6.rules it last loaded said). A reload with STUB_UFW_RELOAD_OFF
  // leaves ufw off and exits 0, as one cut short leaves ENABLED=no; --force
  // enable fails with STUB_UFW_ENABLE_FAIL. What the
  // firewall reads of it, it answers in German, as on a German Ubuntu, unless
  // asked with LC_ALL=C and LANGUAGE unset or C (ufw's frontend asks python's
  // gettext, which takes LANGUAGE before LC_ALL); such an answer notes
  // "  in German" under its call.
  ufw: [
    's="$STUB_DIR/ufw-stub"',
    'mkdir -p "$s"',
    '[ -f "$s/rules" ] || : > "$s/rules"',
    'german=1',
    'loaded() {',
    '  grep "^IPV6=" "$STUB_DIR/root/etc/default/ufw" 2>/dev/null | tail -n 1 > "$s/loaded6" || true',
    '  if grep -qx -e "-A ufw6-after-input -j aethera-input6" "$STUB_DIR/root/etc/ufw/after6.rules" 2>/dev/null; then : > "$s/jump6"; else rm -f "$s/jump6"; fi',
    "}",
    // Whether ufw runs without IPv6 while its defaults say IPV6=yes: then its status and an allow fail.
    'unloaded() { [ -f "$s/active" ] && [ -f "$s/loaded6" ] && [ "$(cat "$s/loaded6")" != IPV6=yes ] && [ "$(grep "^IPV6=" "$STUB_DIR/root/etc/default/ufw" 2>/dev/null | tail -n 1)" = IPV6=yes ]; }',
    'if [ "${LC_ALL:-}" = C ]; then case "${LANGUAGE:-}" in "" | C) german= ;; esac; fi',
    '[ -z "$german" ] || case "$*" in status* | "show added" | "app info "*) echo "  in German" >> "$STUB_DIR/calls.log" ;; esac',
    'case "$*" in',
    '  status*)',
    '    if unloaded; then echo "ERROR: problem running" >&2; exit 1; fi',
    '    if [ -n "$german" ]; then if [ -f "$s/active" ]; then echo "Status: aktiv"; else echo "Status: inaktiv"; fi',
    '    elif [ -f "$s/active" ]; then echo "Status: active"; else echo "Status: inactive"; fi ;;',
    '  "show added")',
    '    if [ -n "$german" ]; then echo "Benutzerregeln hinzugefügt (siehe »ufw status« für aktive Firewall):"',
    "    else echo \"Added user rules (see 'ufw status' for running firewall):\"; fi",
    '    if [ -s "$s/rules" ]; then cat "$s/rules"; elif [ -n "$german" ]; then echo "(Keine)"; else echo "(None)"; fi ;;',
    '  "allow "*)',
    // ufw's frontend adds an IPv6 rule too only with IPV6=yes: what it saw then.
    '    l=$(grep "^IPV6=" "$STUB_DIR/root/etc/default/ufw" 2>/dev/null | tail -n 1); echo "  has ${l:-no IPV6 line}" >> "$STUB_DIR/calls.log"',
    '    if grep -Eq "^ufw allow $2( |\\$)" "$s/rules"; then echo "Skipping adding existing rule"',
    '    elif [ "${3:-}" = comment ]; then echo "ufw allow $2 comment \'$4\'" >> "$s/rules"; echo "Rule added"',
    '    else echo "ufw allow $2" >> "$s/rules"; echo "Rule added"; fi',
    '    if unloaded; then echo "ERROR: problem running" >&2; exit 1; fi ;;',
    '  "delete allow "*)',
    '    if grep -Eq "^ufw allow $3( |\\$)" "$s/rules"; then',
    '      grep -Ev "^ufw allow $3( |\\$)" "$s/rules" > "$s/rules.new" || true',
    '      mv "$s/rules.new" "$s/rules"; echo "Rule deleted"',
    '    else echo "Could not delete non-existent rule"; fi ;;',
    '  "default "*) echo "$2" > "$s/default"; [ ! -f "$s/active" ] || loaded; echo "Default incoming policy changed to \'$2\'" ;;',
    // An app's profile, from STUB_UFW_APPS's lines "<name>|<ports>".
    '  "app info "*)',
    '    shift 2; name="$*"',
    '    ports=$(printf "%s\\n" "${STUB_UFW_APPS:-}" | while IFS="|" read -r n p; do [ "$n" != "$name" ] || echo "$p"; done)',
    '    if [ -z "$ports" ]; then echo "ERROR: Could not find profile \'$name\'" >&2; exit 1; fi',
    '    if [ -n "$german" ]; then printf "Profil: %s\\nTitel: %s\\nBeschreibung: %s\\n\\nPort:\\n  %s\\n" "$name" "$name" "The owner\'s" "$ports"',
    '    else printf "Profile: %s\\nTitle: %s\\nDescription: %s\\n\\nPort:\\n  %s\\n" "$name" "$name" "The owner\'s" "$ports"; fi ;;',
    '  "--force enable")',
    '    if [ -n "${STUB_UFW_ENABLE_FAIL:-}" ]; then echo "ERROR: problem running ufw-init" >&2; exit 1; fi',
    '    : > "$s/active"; loaded; echo "Firewall is active and enabled on system startup" ;;',
    '  "--force disable")',
    '    if [ -n "${STUB_UFW_DISABLE_FAIL:-}" ]; then echo "ERROR: problem running ufw-init" >&2; exit 1; fi',
    '    rm -f "$s/active" "$s/jump6"; echo "Firewall stopped and disabled on system startup" ;;',
    '  reload)',
    '    if [ ! -f "$s/active" ]; then echo "Firewall not enabled (skipping reload)"',
    '    elif [ -n "${STUB_UFW_RELOAD_OFF:-}" ]; then rm -f "$s/active" "$s/jump6"; echo "Firewall reloaded"',
    '    else loaded; echo "Firewall reloaded"; fi ;;',
    '  *) echo "ERROR: Invalid syntax" >&2; exit 1 ;;',
    "esac",
  ],
  // Installing ufw puts its stub on PATH and, as the package does, its files
  // where they are missing; removing it takes the stub off and keeps the files.
  "apt-get": [
    'case "$*" in',
    "  *install*ufw*)",
    `    ${HAS}`,
    '    cp "$STUB_DIR/kit/ufw" "$STUB_DIR/bin/ufw"',
    '    mkdir -p "$STUB_DIR/root/etc/ufw" "$STUB_DIR/root/etc/default"',
    '    for f in after.rules after6.rules; do [ -f "$STUB_DIR/root/etc/ufw/$f" ] || printf "# ufw\'s %s\\n*filter\\nCOMMIT\\n" "$f" > "$STUB_DIR/root/etc/ufw/$f"; done',
    '    [ -f "$STUB_DIR/root/etc/default/ufw" ] || printf "IPV6=yes\\nDEFAULT_INPUT_POLICY=\\"DROP\\"\\n" > "$STUB_DIR/root/etc/default/ufw" ;;',
    '  *remove*ufw* | *purge*ufw*) rm -f "$STUB_DIR/bin/ufw" ;;',
    "esac",
  ],
  // The rollback's timer is armed while $STUB_DIR/armed is there; its service
  // runs while $STUB_DIR/rolling is. The status's timer runs while
  // $STUB_DIR/status-timer is there.
  systemctl: [
    'case "$*" in',
    '  "enable --now aethera-firewall-status.timer") : > "$STUB_DIR/status-timer" ;;',
    '  "disable --now aethera-firewall-status.timer") rm -f "$STUB_DIR/status-timer" ;;',
    '  *is-active*aethera-firewall-status.timer*) if [ -f "$STUB_DIR/status-timer" ]; then echo active; else echo inactive; exit 3; fi ;;',
    '  "show -p Version"*)',
    '    if [ -n "${STUB_NO_SYSTEMD:-}" ]; then echo "System has not been booted with systemd as init system (PID 1). Can\'t operate." >&2; exit 1; fi',
    "    echo 252 ;;",
    '  *is-active*firewalld*) [ -n "${STUB_FIREWALLD:-}" ] || exit 3 ;;',
    '  *is-enabled*firewalld*) [ -n "${STUB_FIREWALLD_ENABLED:-}" ] || exit 1 ;;',
    '  *is-enabled*nftables.service*) [ -n "${STUB_NFTABLES_ENABLED:-}" ] || exit 1 ;;',
    '  *is-active*aethera-firewall-rollback.timer*) [ -f "$STUB_DIR/armed" ] || exit 3 ;;',
    '  *is-active*aethera-firewall-rollback.service*) [ -f "$STUB_DIR/rolling" ] || exit 3 ;;',
    `  stop*aethera-firewall-rollback.timer*) ${HAS}; rm -f "$STUB_DIR/armed" ;;`,
    // Whether the block was still in after.rules when the sync's last run ended.
    '  "stop aethera-firewall.service") if grep -q "^# BEGIN aethera" "$STUB_DIR/root/etc/ufw/after.rules" 2>/dev/null; then echo "  has block in after.rules" >> "$STUB_DIR/calls.log"; fi ;;',
    `  daemon-reload) ${HAS} ;;`,
    "esac",
  ],
  // With STUB_SYSTEMD_RUN_PAUSE, a FIFO: it reads a line from it first, so a test holds --firewall there.
  "systemd-run": [HAS, '[ -z "${STUB_SYSTEMD_RUN_PAUSE:-}" ] || read go < "$STUB_SYSTEMD_RUN_PAUSE"', ': > "$STUB_DIR/armed"'],
  // sshd -T: a port line for each of STUB_SSH_PORTS (22 when unset), and a
  // listenaddress line, with its port as sshd -T prints it, for each line of
  // STUB_SSH_LISTEN (when unset: [::] and 0.0.0.0 on each port), among lines
  // that are no port; it fails, as Ubuntu's socket-activated SSH does, while
  // the (rewritten) privilege separation folder is missing.
  sshd: [
    '[ "${1:-}" = -T ] || exit 1',
    'if [ -n "${STUB_SSHD_FAIL:-}" ]; then echo "sshd_config line 3: Bad configuration option: Prot" >&2; exit 255; fi',
    'if [ ! -d "$STUB_DIR/root/run/sshd" ]; then echo "Missing privilege separation directory: /run/sshd" >&2; exit 255; fi',
    'echo "gatewayports no"',
    'for port in ${STUB_SSH_PORTS-22}; do echo "port $port"; done',
    'echo "addressfamily any"',
    'if [ -n "${STUB_SSH_LISTEN+x}" ]; then printf "%b\\n" "$STUB_SSH_LISTEN" | while read -r a; do [ -z "$a" ] || echo "listenaddress $a"; done',
    'else for port in ${STUB_SSH_PORTS-22}; do echo "listenaddress [::]:$port"; echo "listenaddress 0.0.0.0:$port"; done; fi',
    'echo "permitrootlogin without-password"',
  ],
  // Docker's chains are there, unless Docker keeps no rules here
  // (STUB_iptables_NO_DOCKER): DOCKER, and DOCKER-USER (unless
  // STUB_NO_DOCKER_USER, or until -N made one, which -X takes away while it
  // is empty: Docker's is in use), which starts with Aethera's jump as often
  // as $STUB_DIR/iptables-jumps says, then has STUB_DOCKER_USER's and
  // STUB_iptables_OWN's lines; FORWARD passes through it unless
  // STUB_iptables_NO_FORWARD. -S lists the built-in chains' policies,
  // STUB_POLICIES's lines (or else Docker's), among other lines, and warns of
  // legacy tables with STUB_LEGACY. (ip6tables: the same, with ip6tables for
  // iptables in each name.)
  iptables: [
    'n=$(cat "$STUB_DIR/iptables-jumps" 2>/dev/null || echo 0)',
    'none() { echo "iptables: No chain/target/match by that name." >&2; exit 1; }',
    'user() { [ -f "$STUB_DIR/iptables-made" ] || { [ -z "${STUB_NO_DOCKER_USER:-}" ] && [ -z "${STUB_iptables_NO_DOCKER:-}" ]; }; }',
    'case "$*" in',
    '  "-S")',
    '    [ -z "${STUB_LEGACY:-}" ] || echo "# Warning: iptables-legacy tables present, use iptables-legacy to see them" >&2',
    '    if [ -n "${STUB_iptables_EMPTY:-}" ]; then printf "%s\\n" "-P INPUT DROP" "-P FORWARD DROP" "-P OUTPUT DROP" "-A INPUT -i lo -j ACCEPT" "-A OUTPUT -o lo -j ACCEPT"; exit 0; fi',
    '    printf "%b\\n" "${STUB_POLICIES:--P INPUT ACCEPT\\n-P FORWARD DROP\\n-P OUTPUT ACCEPT}" "-N DOCKER-USER" "-A FORWARD -j DOCKER-USER" ;;',
    '  "-S DOCKER-USER")',
    "    user || none",
    '    echo "-N DOCKER-USER"',
    '    i=0; while [ "$i" -lt "$n" ]; do echo "-A DOCKER-USER -j aethera-forward"; i=$((i + 1)); done',
    '    printf "%b\\n" "${STUB_DOCKER_USER:-}" "${STUB_iptables_OWN:-}" | grep -vx -e "-N DOCKER-USER" -e "" || true ;;',
    '  "-S FORWARD") echo "-P FORWARD DROP"; [ -n "${STUB_iptables_NO_FORWARD:-}" ] || echo "-A FORWARD -j DOCKER-USER" ;;',
    '  "-S DOCKER") [ -z "${STUB_iptables_NO_DOCKER:-}" ] || none; echo "-N DOCKER" ;;',
    '  "-S aethera-forward") echo "-N aethera-forward" ;;',
    // ip6tables alone is asked these: ufw's chain is there while ufw is on, the jump from it while ufw loaded it.
    '  "-S ufw6-after-input") [ -f "$STUB_DIR/ufw-stub/active" ] || none; echo "-N ufw6-after-input" ;;',
    '  "-S aethera-input6" | "-C ufw6-after-input -j aethera-input6") [ -f "$STUB_DIR/ufw-stub/jump6" ] || none ;;',
    '  "-N DOCKER-USER") if user; then echo "iptables: Chain already exists." >&2; exit 1; fi; : > "$STUB_DIR/iptables-made" ;;',
    '  "-X DOCKER-USER") user || none; [ -f "$STUB_DIR/iptables-made" ] && [ "$n" = 0 ] || { echo "iptables: Too many links." >&2; exit 1; }; rm "$STUB_DIR/iptables-made" ;;',
    '  "-C DOCKER-USER -j aethera-forward") user || none; [ "$n" -gt 0 ] || { echo "iptables: Bad rule (does a matching rule exist in that chain?)." >&2; exit 1; } ;;',
    '  "-I DOCKER-USER 1 -j aethera-forward") user || none; echo $((n + 1)) > "$STUB_DIR/iptables-jumps" ;;',
    '  "-D DOCKER-USER -j aethera-forward")',
    "    user || none",
    '    if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$STUB_DIR/iptables-jumps"; else echo "iptables: Bad rule (does a matching rule exist in that chain?)." >&2; exit 1; fi ;;',
    "esac",
  ],
  // The block on stdin; it is rejected with STUB_RESTORE_EXIT.
  "iptables-restore": [
    'cat > "$STUB_DIR/iptables-restore.in"',
    'if [ "${STUB_RESTORE_EXIT:-0}" != 0 ]; then echo "iptables-restore: line 9 failed" >&2; exit "$STUB_RESTORE_EXIT"; fi',
  ],
  // -o addr show lists STUB_IP_ADDR's lines, or else lo's two addresses;
  // -o link show STUB_LINKS's, or else lo, eth0, Docker's two bridges and a veth.
  ip: [
    'case "$*" in',
    '  "route show default") echo "default via 10.0.0.1 dev ${STUB_ROUTE_DEV:-eth0}" ;;',
    '  "-6 route show default") echo "default via fe80::1 dev ${STUB_ROUTE6_DEV:-eth0} proto ra metric 1024 pref medium" ;;',
    '  "-o link show") printf "%b\\n" "${STUB_LINKS:-1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536\\n2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\\n3: docker0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\\n4: br-0123456789ab: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\\n5: veth1a2b3c4@if2: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500}" ;;',
    '  "-o addr show") printf "%s\\n" "${STUB_IP_ADDR:-1: lo    inet 127.0.0.1/8 scope host lo',
    '1: lo    inet6 ::1/128 scope host noprefixroute}" ;;',
    "esac",
  ],
  wall: ['[ $# -gt 0 ] || cat >> "$STUB_DIR/calls.log"'],
  // ss -Hltn: STUB_SS's lines, or else sshd on each of STUB_SSH_PORTS (22 when unset), IPv4 and IPv6.
  ss: [
    '[ "$*" = -Hltn ] || exit 1',
    'if [ -n "${STUB_SS+x}" ]; then printf "%b\\n" "$STUB_SS"',
    'else for port in ${STUB_SSH_PORTS-22}; do echo "LISTEN 0      128          0.0.0.0:$port      0.0.0.0:*"; echo "LISTEN 0      128             [::]:$port         [::]:*"; done; fi',
  ],
  // A package's status: installed for those in STUB_DPKG_INSTALLED,
  // config-files for those in STUB_DPKG_CONFIG_FILES, unknown for the rest.
  "dpkg-query": [
    "for p; do :; done",
    'case " ${STUB_DPKG_INSTALLED:-} " in *" $p "*) printf "installed"; exit 0 ;; esac',
    'case " ${STUB_DPKG_CONFIG_FILES:-} " in *" $p "*) printf "config-files"; exit 0 ;; esac',
    'echo "dpkg-query: no packages found matching $p" >&2; exit 1',
  ],
};
STUBS.ip6tables = STUBS.iptables.map((line) => line.replaceAll("iptables", "ip6tables"));
STUBS["ip6tables-restore"] = STUBS["iptables-restore"].map((line) => line.replaceAll("iptables", "ip6tables"));
// The filter table: $STUB_DIR/ip6tables-save.out, or else the built-in chains alone.
STUBS["ip6tables-save"] = [
  '[ "$*" = "-t filter" ] || exit 2',
  'cat "$STUB_DIR/ip6tables-save.out" 2>/dev/null || printf "%s\\n" "*filter" ":INPUT ACCEPT [0:0]" ":FORWARD DROP [0:0]" ":OUTPUT ACCEPT [0:0]" COMMIT',
];

/** A change to the firewall: any of these in calls.log. */
export const FIREWALL_CHANGES =
  /^(ufw (allow|delete|default|--force|reload)|apt-get (update|install|remove)|systemctl (enable|disable|start|stop|reset-failed|daemon-reload)|systemd-run|iptables -[ADFINXP]|ip6tables -[ADFINXP])/m;
/** What a refused run must not have done: any of these in calls.log is a change to the machine. */
export const CHANGES =
  /^(ufw (allow|delete|default|--force|reload)|apt-get (update|install|remove)|systemctl (enable|disable|start|stop|reset-failed|daemon-reload)|systemd-run|docker (pull|run|rm|volume rm)|curl|iptables -[ADFINXP]|ip6tables -[ADFINXP])/m;

/** The panel's command to turn the firewall on, as the rollback tells it. */
export const TRY_AGAIN = "curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --firewall";

/** Whether the kit runs here: Linux, with sh. */
export const shell = process.platform === "linux" && spawnSync("sh", ["-c", "true"]).status === 0;
const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout.toString().trim();
/** Whether util-linux's script is here: a terminal to answer the installer's question on. */
export const terminal = shell && where("script") !== "";

/** An address of this machine that is not loopback, as an SSH client from outside has: its first IPv4 one ("" without). */
export const OUTSIDE =
  Object.values(os.networkInterfaces())
    .flat()
    .find((at) => at?.family === "IPv4" && !at.internal)?.address ?? "";
/** Whether this machine has IPv6's loopback, ::1. */
export const IPV6 = shell && existsSync("/proc/net/if_inet6") && /^0{31}1 /m.test(readFileSync("/proc/net/if_inet6", "utf-8"));

/**
 * A TCP connection from `peer` to `port`, both on this machine, and the
 * server's end of it. "::ffff:<IPv4>" is an IPv4 client of a server that
 * listens on IPv6 and IPv4 at once, as the kernel shows it then.
 */
async function connection(peer: string, port: number) {
  const mapped = peer.startsWith("::ffff:");
  const client = mapped ? peer.slice("::ffff:".length) : peer;
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host: mapped ? "::" : peer, ipv6Only: !mapped && net.isIPv6(peer) }, resolve);
  });
  const accepted = new Promise<net.Socket>((resolve) => server.once("connection", resolve));
  const own = net.connect({ host: client, port, localAddress: client });
  await new Promise<void>((resolve, reject) => {
    own.once("connect", resolve);
    own.once("error", reject);
  });
  const socket = await accepted;
  return {
    socket,
    close: () => {
      own.destroy();
      socket.destroy();
      server.close();
    },
  };
}

/**
 * The kit, for one describe: a temp folder for each test, with the stubs and
 * the installer rewritten into it, and what runs and reads them there.
 */
export function firewallKit() {
  let sh: string;
  let setsid: string;
  let pty: string;
  let linked: string[][];
  beforeAll(() => {
    sh = where("sh");
    setsid = where("setsid");
    pty = where("script");
    linked = LINKS.map((tool) => [tool, where(tool)]).filter(([, found]) => found);
  });

  let dir: string;
  let root: string;
  let kit: string;
  let bin: string;
  let script: string;
  let machineScript: string;

  const dataDir = () => path.join(dir, "srv", "run");
  const backupDir = () => path.join(dir, "srv", "backup");
  const good = () => ["--token", TOKEN, "--data-dir", dataDir(), "--backup-dir", backupDir()];
  /** A node installed before: its runner, its key and its folders. */
  const node = (): Record<string, string> => ({ STUB_RUNNER: "1", STUB_VOLUME: "1", STUB_DATA: dataDir(), STUB_BACKUP: backupDir() });
  /** The runner's folder for the firewall, in the data directory. */
  const fwDir = () => path.join(dataDir(), ".aethera-firewall");
  /** A system path, as a run has it under its temp folder. */
  const sys = (at: string) => path.join(root, at);
  /** A text with the system paths rewritten as the script has them. */
  const rewrite = (text: string) => SYSTEM_PATHS.reduce((done, p) => done.replaceAll(p, root + p), text);
  const mode = (at: string) => statSync(at).mode & 0o777;
  /** The value of key in one of the firewall's key=value files. */
  const value = (file: string, key: string) => readFileSync(sys(file), "utf-8").match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];

  /**
   * What --firewall finds on a node whose runner writes its list of ports: the
   * list and, unless ufw is not installed, ufw's files.
   */
  function ready({ ufw = true, ports = true, defaults = 'IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n', ipv6 = true } = {}) {
    // The kernel's IPv6, as ufw asks for it.
    if (ipv6) mkdirSync(sys("proc/sys/net/ipv6"), { recursive: true });
    else rmSync(sys("proc"), { recursive: true, force: true });
    if (ports) {
      mkdirSync(fwDir(), { recursive: true });
      writeFileSync(path.join(fwDir(), "ports.json"), '{"ports":[{"port":25565,"proto":"tcp"}],"running":[{"port":25565,"proto":"tcp"}]}');
    }
    if (ufw) {
      mkdirSync(sys("etc/ufw"), { recursive: true });
      mkdirSync(sys("etc/default"), { recursive: true });
      writeFileSync(sys("etc/ufw/after.rules"), "# The owner's after.rules\n*filter\nCOMMIT\n");
      writeFileSync(sys("etc/ufw/after6.rules"), "# The owner's after6.rules\n*filter\nCOMMIT\n");
      writeFileSync(sys("etc/default/ufw"), defaults);
    }
  }

  /**
   * The ufw stub's state: whether it is active, its rules as show added prints
   * them, its incoming policy. ufw's own note of the rules, the tuples in
   * user.rules (IPv4) and user6.rules (IPv6), as `tuples` and `tuples6`
   * give them; when not given, one that lets every TCP port in, as if each
   * of the owner's rules were kept for both.
   */
  const ufwDir = () => path.join(dir, "ufw-stub");
  const EVERY_PORT = "### tuple ### allow tcp any 0.0.0.0/0 any 0.0.0.0/0 in\n";
  function ufwStub({ active = false, rules = "", tuples = EVERY_PORT, tuples6 = EVERY_PORT.replaceAll("0.0.0.0/0", "::/0") }) {
    mkdirSync(ufwDir(), { recursive: true });
    if (active) {
      writeFileSync(path.join(ufwDir(), "active"), "");
      const defaults = existsSync(sys("etc/default/ufw")) ? readFileSync(sys("etc/default/ufw"), "utf-8") : "";
      writeFileSync(path.join(ufwDir(), "loaded6"), `${defaults.split("\n").filter((line) => line.startsWith("IPV6=")).at(-1) ?? ""}\n`);
    }
    writeFileSync(path.join(ufwDir(), "rules"), rules);
    mkdirSync(sys("etc/ufw"), { recursive: true });
    writeFileSync(sys("etc/ufw/user.rules"), `*filter\n${tuples}COMMIT\n`);
    writeFileSync(sys("etc/ufw/user6.rules"), `*filter\n${tuples6}COMMIT\n`);
  }
  function ufwState() {
    const at = (name: string) => path.join(ufwDir(), name);
    return {
      active: existsSync(at("active")),
      rules: existsSync(at("rules")) ? readFileSync(at("rules"), "utf-8") : "",
      incoming: existsSync(at("default")) ? readFileSync(at("default"), "utf-8").trim() : null,
    };
  }

  /** The index of the first line of calls that starts with call, which must be there. */
  function index(calls: string, call: string) {
    const found = calls.split("\n").findIndex((line) => line.startsWith(call));
    expect(found, call).toBeGreaterThanOrEqual(0);
    return found;
  }
  /** Each call is there, and after the one before it. */
  function inOrder(calls: string, order: string[]) {
    const found = order.map((call) => index(calls, call));
    expect(found).toEqual([...found].sort((a, b) => a - b));
  }
  /** The "has" lines right under the first line that starts with call. */
  function had(calls: string, call: string) {
    const lines = calls.split("\n");
    const has: string[] = [];
    for (let i = index(calls, call) + 1; i < lines.length && lines[i].startsWith("  has "); i++) has.push(lines[i].slice(6));
    return has;
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "aethera-fw-install-"));
    root = path.join(dir, "root");
    kit = path.join(dir, "kit");
    bin = path.join(dir, "bin");
    // What every machine has: /run, systemd's folder and the sbin folders.
    for (const d of ["run", "etc/systemd/system", "usr/local/sbin", "usr/sbin", "var/lib"]) mkdirSync(path.join(root, d), { recursive: true });
    mkdirSync(kit);
    for (const [name, lines] of Object.entries(STUBS)) {
      writeFileSync(path.join(kit, name), ["#!/bin/sh", `echo "${name} $*" >> "$STUB_DIR/calls.log"`, ...lines, ""].join("\n"));
      chmodSync(path.join(kit, name), 0o755);
    }

    machineScript = rewrite(installScript({ panelUrl: "https://panel.example.com", runnerImage: IMAGE }));
    // --firewall looks for the SSH session it runs in among the machine's
    // processes. A run of the kit looks under its folder, where there are
    // none: the tests pass whether or not they run in an SSH session.
    // firewallCommandFrom's install looks at the machine's.
    script = machineScript.replace(PROC_LINE, `\nPROC_DIR=${path.join(root, "proc")}\n`);
    expect(script, PROC_LINE).not.toBe(machineScript);
    // A run must never reach the machine's own firewall, SSH or systemd.
    for (const p of SYSTEM_PATHS) expect(script.split(p).length, p).toBe(script.split(root + p).length);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** PATH for a run: the stubs and the links, less the names in `without`; calls.log starts empty. */
  function fresh(without: string[]) {
    rmSync(bin, { recursive: true, force: true });
    mkdirSync(bin);
    for (const [tool, found] of linked) if (!without.includes(tool)) symlinkSync(found, path.join(bin, tool));
    for (const name of Object.keys(STUBS)) if (!without.includes(name)) symlinkSync(path.join(kit, name), path.join(bin, name));
    rmSync(path.join(dir, "calls.log"), { force: true });
  }
  const callsLog = () => (existsSync(path.join(dir, "calls.log")) ? readFileSync(path.join(dir, "calls.log"), "utf-8") : "");

  /**
   * A process named `name` that starts now and runs a shell, which runs the
   * rest: a copy of sh by that name, as sshd is above an SSH session's shell.
   */
  function session(name: string) {
    const daemon = path.join(dir, "session", name);
    mkdirSync(path.dirname(daemon), { recursive: true });
    copyFileSync(realpathSync(sh), daemon);
    chmodSync(daemon, 0o755);
    return daemon;
  }

  /**
   * Runs the script as `curl ... | sudo sh -s -- <args>` does on a machine
   * nobody watches: no terminal, under umask 077 (so a mode the script does
   * not set shows). PATH holds the stubs and the links only, less the names
   * in `without`; each run starts with all the others there again. With
   * `command`, it runs the aethera-firewall command the script wrote instead,
   * as root runs it.
   */
  function run(args: string[], env: Record<string, string> = {}, { without = [] as string[], umask = "077", command = false } = {}) {
    fresh(without);
    const inner = command
      ? [sh, "-c", `umask ${umask} && exec "$0" "$@"`, sys(FILES.command), ...args]
      : [sh, "-c", `umask ${umask} && exec sh -s -- "$@"`, "sh", ...args];
    const res = spawnSync(setsid || sh, setsid ? inner : inner.slice(1), {
      input: command ? "" : script,
      env: { PATH: bin, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}`, stdout: `${res.stdout}`, calls: callsLog() };
  }
  /** Runs the aethera-firewall command the script wrote, as root runs it. */
  const firewallCommand = (args: string[], env: Record<string, string> = {}) => run(args, env, { command: true });

  /**
   * run(), started now: it ends when the promise does. With `beside`, PATH
   * and calls.log stay as the run before left them, for a run beside one
   * that runs still.
   */
  function start(args: string[], env: Record<string, string> = {}, { command = false, beside = false } = {}) {
    if (!beside) fresh([]);
    const inner = command
      ? [sh, "-c", 'umask 077 && exec "$0" "$@"', sys(FILES.command), ...args]
      : [sh, "-c", 'umask 077 && exec sh -s -- "$@"', "sh", ...args];
    const child = spawn(setsid || sh, setsid ? inner : inner.slice(1), {
      env: { PATH: bin, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (chunk) => (out += chunk));
    child.stderr?.on("data", (chunk) => (out += chunk));
    child.stdin?.end(command ? "" : script);
    let ended = false;
    const done = new Promise<{ status: number | null; out: string }>((resolve) =>
      child.on("close", (status) => {
        ended = true;
        resolve({ status, out });
      }),
    );
    return { done, ended: () => ended };
  }

  /**
   * Runs the command the script wrote as root runs it from an SSH session:
   * from a shell under a process named `from` (see session()) that holds the
   * server's end of a TCP connection from `peer` to `port`, as sshd holds its
   * client's. `peer` is an address of this machine (OUTSIDE when not given;
   * "" for no connection), `port` SSH's first in the state when not given.
   * PATH lacks the names in `without`. With `install`, it runs the install
   * script instead: true, looking for the SSH session it runs in among the
   * machine's processes; "kit", looking where run() makes it look.
   * With `when`, the command waits until `when` was called with the
   * process's start in hundredths of a second since boot, as /proc has it.
   */
  async function firewallCommandFrom(
    from: string,
    args: string[],
    {
      env = {},
      peer = OUTSIDE,
      port,
      when,
      without = [],
      install = false,
    }: { env?: Record<string, string>; peer?: string; port?: number; when?: (started: number) => void; without?: string[]; install?: boolean | "kit" } = {},
  ) {
    fresh(without);
    const link = peer ? await connection(peer, port ?? Number(value(FILES.state, "ssh_ports")?.split(" ")[0])) : undefined;
    // With install, the install script instead, as curl | sudo sh runs it.
    let target = sys(FILES.command);
    if (install) {
      target = path.join(dir, "install.sh");
      writeFileSync(target, install === "kit" ? script : machineScript);
      chmodSync(target, 0o755);
    }
    try {
      // The connection is the session process's alone (fd 3): its shell does not have it, as with sshd.
      const inner = [session(from), "-c", `read go && "$0" -c '"$0" "$@"; exit $?' "$@" 3>&-; exit $?`, sh, target, ...args];
      const child = spawn(setsid || inner[0], setsid ? inner : inner.slice(1), {
        env: { PATH: bin, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv,
        stdio: link ? ["pipe", "pipe", "pipe", link.socket] : "pipe",
      });
      let out = "";
      child.stdout?.on("data", (chunk) => (out += chunk));
      child.stderr?.on("data", (chunk) => (out += chunk));
      const status = new Promise<number | null>((resolve) => child.on("close", resolve));
      if (when) {
        // Field 22 of stat, after the name's ")": the start in clock ticks since boot, as hundredths of a second.
        const stat = readFileSync(`/proc/${child.pid}/stat`, "utf-8");
        const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
        when(Math.floor((ticks * 100) / Number(spawnSync("getconf", ["CLK_TCK"]).stdout.toString())));
      }
      child.stdin?.end("go\n");
      return { status: await status, out, calls: callsLog() };
    } finally {
      link?.close();
    }
  }

  /**
   * Holds the firewall's lock as confirm or off holds it, until release():
   * a confirm or an off started meanwhile waits for it.
   */
  async function holdLock() {
    const held = path.join(dir, "held");
    rmSync(held, { force: true });
    const child = spawn(where("flock"), [sys(LOCK), sh, "-c", ': > "$0"; read go', held], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr?.on("data", (chunk) => (err += chunk));
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
    for (let tries = 0; !existsSync(held); tries++) {
      if (tries > 400) throw new Error(`flock did not take the lock: ${err}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return {
      release: () => {
        child.stdin?.end("go\n");
        return closed;
      },
    };
  }

  /** Runs the script on a terminal, as an owner does who answers its question with `answer`. */
  function onTerminal(args: string[], env: Record<string, string>, answer: string) {
    fresh([]);
    writeFileSync(path.join(dir, "install.sh"), script);
    const res = spawnSync(pty, ["-qec", `sh ${path.join(dir, "install.sh")} ${args.join(" ")}`, "/dev/null"], {
      input: answer,
      env: { PATH: bin, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}`, calls: callsLog() };
  }

  /** Every file under the rewritten system paths, with its content. */
  function files(at = root): Record<string, string> {
    const found: Record<string, string> = {};
    for (const name of readdirSync(at)) {
      const full = path.join(at, name);
      if (lstatSync(full).isDirectory()) Object.assign(found, files(full));
      else found[path.relative(root, full)] = lstatSync(full).isSymbolicLink() ? "link" : readFileSync(full, "utf-8");
    }
    return found;
  }

  return {
    /** The test's temp folder ($STUB_DIR). */
    get dir() {
      return dir;
    },
    /** Where the system paths are, under it. */
    get root() {
      return root;
    },
    /** The stubs. */
    get kit() {
      return kit;
    },
    /** PATH of the last run. */
    get bin() {
      return bin;
    },
    dataDir,
    backupDir,
    good,
    node,
    fwDir,
    sys,
    rewrite,
    mode,
    value,
    ready,
    ufwStub,
    ufwState,
    index,
    inOrder,
    had,
    run,
    firewallCommand,
    start,
    firewallCommandFrom,
    holdLock,
    onTerminal,
    files,
  };
}
