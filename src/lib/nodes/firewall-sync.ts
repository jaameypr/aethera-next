import {
  FIREWALL_DIR,
  FIREWALL_ERROR_MAX,
  FIREWALL_FILE_MAX_BYTES,
  FIREWALL_PORTS_MAX,
  FIREWALL_SSH_PORTS_MAX,
  PORTS_FILE,
  STATUS_FILE,
} from "@/host/rules/firewall";
import { FIREWALL_PATHS } from "./install-firewall-paths";

/**
 * firewall-sync, the text of the script that the node installer's --firewall
 * puts on the machine. The installer's own firewall part:
 * install-firewall-sh.ts; aethera-firewall: install-firewall-command.ts.
 *
 * firewall-sync: root's python3 (which ufw depends on anyway), started by a
 * systemd path unit whenever the runner rewrites its list of ports. It puts
 * Aethera's block for that list at the end of ufw's after-files and loads it
 * into an active ufw's running tables: live, or the first time by ufw's
 * reload. The firewall's names and limits come from the rules the runner
 * shares, so the two cannot drift apart.
 */
export const FIREWALL_SYNC = `#!/usr/bin/python3 -I
# Aethera's firewall sync. It renders Aethera's block from the list of ports
# the runner writes, puts it at the end of ufw's after-files, loads it into
# an active ufw's running tables and says what it did in the status next to
# the list. The block fills its own chain, aethera-forward; a jump first in
# Docker's DOCKER-USER leads there, which the sync puts after each load, and
# never more. In after6.rules it also fills aethera-input6, which ufw's
# ufw6-after-input jumps to: it lets the ports whose container runs in, where
# Docker's userland proxy serves them over IPv6: not SSH's, and none while
# that proxy is not known to be on.
#
# A list change never reloads ufw: a reload stops ufw (its policies ACCEPT,
# its chains gone) and starts it again (its policies last), so INPUT lets
# everything in while it runs. Where the block is in the running tables, a
# live load refills Aethera's chains alone, in one commit, at every apply.
# ufw reloads only where a file changed and the block is not live yet, as on
# the first apply. Where ip(6)tables cannot tell whether it is live, the sync
# refuses and changes nothing.
#
#   firewall-sync --data <dir>                              apply the list
#   firewall-sync --data <dir> --remove [--reason <text>]   take the block out
#   firewall-sync --data <dir> --show                       print the status
#   firewall-sync --data <dir> --ports                      print the list as
#                                                           last applied
#   firewall-sync --data <dir> --jump [--boot]              put the jump first
#                                                           (--boot: before
#                                                           Docker starts)
#   firewall-sync --data <dir> --check                      whether Docker's
#                                                           traffic passes it
#   firewall-sync --data <dir> --recheck                    the status's on and
#                                                           error as they are
#                                                           now; no rule changes
#
# The runner writes the list, so nothing in it is trusted: no link is
# followed, and anything but a short list of { port, proto }, with the ones
# that run among them, is refused. A refusal changes no rule but the jump,
# which it puts back where it is missing, and says why in the status. No
# shell is run.

import argparse
import contextlib
import errno
import fcntl
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time

# Every path of the system is in one of these.
UFW_DIR = ${JSON.stringify(FIREWALL_PATHS.UFW_DIR)}
FW_STATE_DIR = ${JSON.stringify(FIREWALL_PATHS.FW_STATE_DIR)}
KERNEL_IPV6 = ${JSON.stringify(FIREWALL_PATHS.KERNEL_IPV6)}
PROC_DIR = ${JSON.stringify(FIREWALL_PATHS.PROC_DIR)}
DOCKER_DAEMON_JSON = ${JSON.stringify(FIREWALL_PATHS.DOCKER_DAEMON_JSON)}

FIREWALL_DIR = ${JSON.stringify(FIREWALL_DIR)}
PORTS_FILE = ${JSON.stringify(PORTS_FILE)}
STATUS_FILE = ${JSON.stringify(STATUS_FILE)}
PORTS_MAX = ${FIREWALL_PORTS_MAX}
FILE_MAX_BYTES = ${FIREWALL_FILE_MAX_BYTES}
SSH_PORTS_MAX = ${FIREWALL_SSH_PORTS_MAX}
ERROR_MAX = ${FIREWALL_ERROR_MAX}

SYNC_LOCK = "sync.lock"
# The last apply's refusal, which --recheck keeps in the status: root's, in
# the firewall's state folder; none after an apply that went through.
REFUSED_NOTE = "sync-refused"
AFTER_FILES = ("after.rules", "after6.rules")
BEGIN = "# BEGIN aethera"
END = "# END aethera"
PROTOS = ("tcp", "udp")
STATUS_KEYS = ("on", "ports", "sshPorts", "appliedAt", "error")
APPLIED_AT = re.compile("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
DIGITS = re.compile("[0-9]{1,5}")
PID = re.compile("[0-9]{1,10}")
COMMAND_SECONDS = 120
# Times a list is applied at most while it keeps changing as it is applied.
SETTLE_ROUNDS = 5
# The commands answer in English: "Status: active" is what is looked for.
ENV = dict(os.environ, LC_ALL="C", LANGUAGE="C")


class Refused(Exception):
    """A reason to change nothing."""


class Missing(Refused):
    """A file or folder that is not there."""


class KeyTwice(ValueError):
    """A JSON object with a key twice."""


def why(error):
    return error.strerror or str(error)


# ── Files ───────────────────────────────────────────────────────────────────


def open_folder(data):
    """The folder the runner and the sync share, opened without following a link."""
    path = os.path.join(data, FIREWALL_DIR)
    try:
        return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        raise Missing(path + " is missing") from None
    except OSError as error:
        if os.path.islink(path):
            raise Refused(path + " is a link") from None
        raise Refused("Cannot open " + path + ": " + why(error)) from None


def open_plain(name, dir_fd=None):
    """A plain file, opened for reading. It is looked at first, without
    following a link, and opened only if it is a plain file: opening a FIFO
    or a device can do something by itself. Then it is opened without
    following a link, waiting or taking a terminal, and only as the very file
    looked at."""
    try:
        seen = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        raise Missing(name + " is missing") from None
    except OSError as error:
        raise Refused("Cannot open " + name + ": " + why(error)) from None
    if stat.S_ISLNK(seen.st_mode):
        raise Refused(name + " is a link")
    if not stat.S_ISREG(seen.st_mode):
        raise Refused(name + " is not a plain file")
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC, dir_fd=dir_fd)
    except FileNotFoundError:
        raise Missing(name + " is missing") from None
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise Refused(name + " is a link") from None
        raise Refused("Cannot open " + name + ": " + why(error)) from None
    opened = os.fstat(fd)
    if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (seen.st_dev, seen.st_ino):
        os.close(fd)
        raise Refused(name + " was replaced while it was opened")
    return fd


def read_and_close(fd, limit=None):
    """The file's bytes, at most limit of them."""
    try:
        chunks = []
        left = limit
        while left is None or left > 0:
            chunk = os.read(fd, 65536 if left is None else left)
            if not chunk:
                break
            chunks.append(chunk)
            if left is not None:
                left -= len(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def write_and_sync(fd, data):
    while data:
        data = data[os.write(fd, data):]
    os.fsync(fd)


def unique_keys(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise KeyTwice(key)
        value[key] = item
    return value


def no_constant(name):
    raise ValueError(name)


def parse_json(data, name):
    """Strict JSON: UTF-8, no NaN or Infinity, no key twice."""
    try:
        return json.loads(data.decode("utf-8"), object_pairs_hook=unique_keys, parse_constant=no_constant)
    except KeyTwice:
        raise Refused(name + " has a key twice") from None
    except (ValueError, RecursionError):
        raise Refused(name + " is not JSON") from None


# ── The list ────────────────────────────────────────────────────────────────


def is_port(value):
    # type(...) is int: True and False are ints to python, but not ports.
    return type(value) is int and 1 <= value <= 65535


def is_entry(value):
    return type(value) is dict and len(value) == 2 and is_port(value.get("port")) and value.get("proto") in PROTOS


def ordered(ports):
    """Each port once: tcp first, then by number."""
    return sorted(set(ports), key=lambda port: (port[1], port[0]))


LISTS = ("ports", "running")


def read_ports(dir_fd):
    """ports.json, checked: (ports, running), each [(port, proto)] in order.
    ports is the list; running, the ports of the list whose container runs
    now. Each is a list of at most PORTS_MAX entries, and every port of
    running is on the list."""
    try:
        fd = open_plain(PORTS_FILE, dir_fd)
    except Missing:
        raise Refused("The runner has not written the list of ports yet") from None
    data = read_and_close(fd, FILE_MAX_BYTES + 1)
    if len(data) > FILE_MAX_BYTES:
        raise Refused(PORTS_FILE + " is larger than " + str(FILE_MAX_BYTES) + " bytes")
    value = parse_json(data, PORTS_FILE)
    if type(value) is not dict or sorted(value) != sorted(LISTS):
        raise Refused(PORTS_FILE + ' is not { "ports": [...], "running": [...] }')
    found = []
    for name in LISTS:
        entries = value[name]
        where = '"' + name + '" in ' + PORTS_FILE
        if type(entries) is not list:
            raise Refused(where + " is not a list")
        if len(entries) > PORTS_MAX:
            raise Refused(where + " has more than " + str(PORTS_MAX) + " entries")
        for number, entry in enumerate(entries, 1):
            if not is_entry(entry):
                raise Refused("Entry " + str(number) + " of " + where + ' is not { "port": 1-65535, "proto": "tcp" or "udp" }')
        found.append(ordered((entry["port"], entry["proto"]) for entry in entries))
    ports, running = found
    listed = set(ports)
    for port, proto in running:
        if (port, proto) not in listed:
            raise Refused('"running" in ' + PORTS_FILE + " has " + str(port) + "/" + proto + ', which "ports" has not')
    return ports, running


# ── The block ───────────────────────────────────────────────────────────────


FORWARD_CHAIN = ":aethera-forward - [0:0]"
INPUT6 = "ufw6-after-input"
INPUT6_CHAIN = "aethera-input6"
# The block's one line in a chain of ufw's: only ufw loads it, with its
# after6.rules, which empties that chain first. A live load leaves it out,
# or it would be there twice.
INPUT6_JUMP = "-A " + INPUT6 + " -j " + INPUT6_CHAIN


def render_block(ports, input6=None):
    """Aethera's block: a NEW connection from outside to a container passes
    only on a port of the list, and only where Docker DNATed it to the
    container: a published port, never one a neighbour routes straight to a
    container's own address (--ctstate ORs its states, so DNAT is a second
    match). It never names DOCKER-USER: ufw loads its after-files with
    iptables-restore -n, which empties each chain they declare, the owner's
    rules in DOCKER-USER with it.

    The block for after6.rules (input6 not None) also fills a chain of its
    own, aethera-input6, that lets each port of input6 in: where a published
    port's container network has no IPv6, Docker's userland proxy serves it
    on [::], and an IPv6 client reaches it through INPUT, not FORWARD. Over
    IPv4 Docker DNATs it, through FORWARD alone, so after.rules has no such
    chain. ufw's own ufw6-after-input, declared earlier in after6.rules,
    jumps to it: the block's last rule, INPUT6_JUMP, there also when input6
    is empty. The block never declares ufw's chain, which would empty it. An
    owner's deny in ufw's user chains comes before it, and wins. Which ports
    go there: inputs6()."""
    for port, proto in list(ports) + list(input6 or ()):
        if not is_port(port) or proto not in PROTOS:
            raise Refused("Not a port: " + repr((port, proto)))
    lines = [
        BEGIN,
        "# Aethera's firewall (aethera-firewall-sync): replaced whenever the servers' ports change.",
        "*filter",
        FORWARD_CHAIN,
    ]
    if input6 is not None:
        lines.append(":" + INPUT6_CHAIN + " - [0:0]")
    lines += [
        "-A aethera-forward -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN",
        "-A aethera-forward -i docker0 -j RETURN",
        "-A aethera-forward -i br-+ -j RETURN",
        "-A aethera-forward -i lo -j RETURN",
    ]
    for port, proto in ordered(ports):
        lines.append(
            "-A aethera-forward -p "
            + proto
            + " -m conntrack --ctstate NEW --ctorigdstport "
            + str(port)
            + " --ctdir ORIGINAL -m conntrack --ctstate DNAT -j RETURN"
        )
    lines += [
        "-A aethera-forward -o docker0 -m conntrack --ctstate NEW -j DROP",
        "-A aethera-forward -o br-+ -m conntrack --ctstate NEW -j DROP",
    ]
    if input6 is not None:
        for port, proto in ordered(input6):
            lines.append("-A " + INPUT6_CHAIN + " -p " + proto + " --dport " + str(port) + " -j ACCEPT")
        lines.append(INPUT6_JUMP)
    lines += ["COMMIT", END]
    return "\\n".join(lines) + "\\n"


def tested6(block):
    """The IPv6 block as ip6tables-restore --test takes it, with
    ufw6-after-input declared: ufw's chain is not there while ufw is inactive.
    The test loads nothing, so that declaration empties nothing."""
    return block.replace(FORWARD_CHAIN + "\\n", FORWARD_CHAIN + "\\n:" + INPUT6 + " - [0:0]\\n", 1)


def live_text(block):
    """The block as a live load takes it: Aethera's chains alone, without
    INPUT6_JUMP, the line in ufw's chain that a live load would add again."""
    return "".join(line for line in block.splitlines(True) if line.rstrip("\\r\\n") != INPUT6_JUMP)


def block_of(text):
    """Aethera's block in an after-file's text, its markers and all; None
    without one. The markers pair: replace_in checked them."""
    kept = []
    for line in text.splitlines(True):
        mark = line.rstrip("\\r\\n")
        if mark == BEGIN or kept:
            kept.append(line)
        if mark == END and kept:
            break
    return "".join(kept) or None


# Go's strconv.ParseBool, which dockerd's flags take: these are true.
TRUE_WORDS = ("1", "t", "T", "true", "TRUE", "True")
USERLAND_PROXY = "--userland-proxy="
CONFIG_FILE = "--config-file"
DAEMON_JSON_MAX_BYTES = 1 << 20
CMDLINE_MAX_BYTES = 1 << 20


def dockerd_args():
    """The arguments of each dockerd that runs, as the kernel's cmdline of
    it has them; None where one of them cannot be read, or the process
    files cannot be listed."""
    try:
        names = os.listdir(PROC_DIR)
    except OSError:
        return None
    found = []
    for name in names:
        if not PID.fullmatch(name):
            continue
        folder = os.path.join(PROC_DIR, name)
        try:
            with open(os.path.join(folder, "comm"), "rb") as comm:
                if comm.read(64).rstrip(b"\\n") != b"dockerd":
                    continue
        except OSError:
            # Gone meanwhile, or not ours to read: no dockerd is root's.
            continue
        try:
            with open(os.path.join(folder, "cmdline"), "rb") as cmdline:
                args = cmdline.read(CMDLINE_MAX_BYTES)
        except OSError:
            return None
        found.append([arg.decode("utf-8", "replace") for arg in args.split(b"\\0") if arg])
    return found


def userland_proxy():
    """Whether Docker's userland proxy is known to be on, which serves a
    published port on [::] where the container's network has no IPv6: only
    then do the INPUT lines let anything in that Docker holds.

    Off where a dockerd runs with --userland-proxy= anything Go does not read
    as true, or with a --config-file of its own (whose settings are not read
    here), or where daemon.json says "userland-proxy": anything but true.
    Unknown counts as off: no dockerd, a cmdline that cannot be read, or a
    daemon.json there that cannot be read or is not a JSON object of its own.
    Then no INPUT line is written, and over IPv6 the servers are shut, never
    a host's own listener open on a guess.

    Trust: both are root's. A dockerd's cmdline is what root started it
    with; a process of another user that calls itself dockerd can only add
    a cmdline that says off, as each dockerd must say on. daemon.json is
    root's file in /etc. The runner can write neither, only its list.

    The residual: the proxy is asked at each apply, so a change of Docker's
    settings counts from the next apply on; and between a container's stop
    and the apply the runner's next list brings (about a second's debounce,
    then the sync), its port stays let in over IPv6, with nothing of
    Docker's behind it."""
    found = dockerd_args()
    if not found:
        return False
    for args in found:
        for arg in args[1:]:
            if arg == CONFIG_FILE or arg.startswith(CONFIG_FILE + "="):
                return False
            if arg.startswith(USERLAND_PROXY) and arg[len(USERLAND_PROXY):] not in TRUE_WORDS:
                return False
    try:
        fd = os.open(DOCKER_DAEMON_JSON, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        return False
    data = read_and_close(fd, DAEMON_JSON_MAX_BYTES + 1)
    if len(data) > DAEMON_JSON_MAX_BYTES:
        return False
    try:
        value = parse_json(data, DOCKER_DAEMON_JSON)
    except Refused:
        return False
    return type(value) is dict and value.get("userland-proxy", True) is True


def inputs6(running, ssh):
    """The ports let in over IPv6 through INPUT: those of the list whose
    container runs (Docker's proxy holds no other), but none of SSH's (ssh),
    whichever protocol, whose rules are the owner's or aethera-ssh's alone;
    and none while Docker's userland proxy is not known to be on."""
    if not userland_proxy():
        return []
    return [(port, proto) for port, proto in running if port not in ssh]


def replace_block(text, block):
    """The text without Aethera's block, wherever it was, and with block (None:
    no block) at the end, after one newline. Every other byte stays."""
    kept = []
    inside = False
    start = 0
    while start < len(text):
        stop = text.find("\\n", start)
        stop = len(text) if stop < 0 else stop + 1
        line = text[start:stop]
        start = stop
        mark = line.rstrip("\\r\\n")
        if mark == BEGIN:
            if inside:
                raise Refused("the markers of Aethera's block do not pair: " + BEGIN + " twice")
            inside = True
        elif mark == END:
            if not inside:
                raise Refused("the markers of Aethera's block do not pair: " + END + " without " + BEGIN)
            inside = False
        elif not inside:
            kept.append(line)
    if inside:
        raise Refused("the markers of Aethera's block do not pair: " + BEGIN + " without " + END)
    rest = "".join(kept)
    if block is None:
        return rest
    if rest and not rest.endswith("\\n"):
        rest += "\\n"
    return rest + block


# ── ufw ─────────────────────────────────────────────────────────────────────


def run(command, stdin=b""):
    """(exit code, stdout, stderr) of a command, run without a shell."""
    try:
        done = subprocess.run(
            command, input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=ENV, timeout=COMMAND_SECONDS
        )
    except subprocess.TimeoutExpired:
        return 124, "", command[0] + " did not finish in " + str(COMMAND_SECONDS) + " s"
    except OSError as error:
        return 127, "", command[0] + ": " + why(error)
    return done.returncode, done.stdout.decode("utf-8", "replace"), done.stderr.decode("utf-8", "replace")


def said(code, out, err):
    return err.strip() or out.strip() or "exit code " + str(code)


def read_rules(name):
    """(path, text, mode) of one of ufw's after-files. The text keeps every byte."""
    path = os.path.join(UFW_DIR, name)
    fd = open_plain(path)
    mode = stat.S_IMODE(os.fstat(fd).st_mode)
    return path, read_and_close(fd).decode("latin-1"), mode


def replace_in(path, text, block):
    try:
        return replace_block(text, block)
    except Refused as refused:
        raise Refused(path + ": " + str(refused)) from None


def write_rules(path, text, mode):
    """Puts text in path at once: a temp file of the same mode, synced, then renamed."""
    fd, temp = tempfile.mkstemp(prefix="." + os.path.basename(path) + ".", dir=UFW_DIR)
    try:
        try:
            os.fchmod(fd, mode)
            write_and_sync(fd, text.encode("latin-1"))
        finally:
            os.close(fd)
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise
    folder = os.open(UFW_DIR, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(folder)
    finally:
        os.close(folder)


def put_back(changes):
    """Writes each file's old text again; what could not be, as texts."""
    failed = []
    for path, old, _new, mode in changes:
        try:
            write_rules(path, old, mode)
        except OSError as error:
            failed.append(path + " (" + why(error) + ")")
    return failed


def write_new(changes):
    """Writes each file's new text; on an error, the ones written go back."""
    done = []
    for change in changes:
        try:
            write_rules(change[0], change[2], change[3])
        except OSError as error:
            failed = put_back(done)
            reason = "Cannot write " + change[0] + ": " + why(error) + "."
            if failed:
                reason += " Putting the rules from before back failed: " + "; ".join(failed) + "."
            raise Refused(reason) from None
        done.append(change)


def test_block(command, block):
    code, out, err = run([command, "--test", "--noflush"], block.encode("ascii"))
    if code != 0:
        raise Refused(command + " --test rejects the block: " + said(code, out, err))


def ufw_active():
    code, out, _err = run(["ufw", "status"])
    return code == 0 and out.startswith("Status: active")


def put_block(ports, input6):
    """Puts the block for the list in ufw's after-files, each its own (the
    IPv6 one lets input6 in through INPUT too), and into the running tables
    of an active ufw. Whether ufw is active. Every check comes before the
    first change, whether the block is live too (a probe that cannot tell
    refuses).

    It never reloads ufw while the block is live: a reload stops ufw first
    (its policies ACCEPT, its chains gone) and starts it again (its policies
    last), so INPUT lets everything in while it runs. A live load refills
    Aethera's chains alone instead (load_live), at every apply, also where
    no file changed: after a sync killed between the files and the load, or
    two failures in a row, the running chains follow the files again. ufw
    reloads only where a file changed and the block is not live yet: on the
    first apply, or over a block of a release before aethera-input6."""
    blocks = {AFTER_FILES[0]: render_block(ports), AFTER_FILES[1]: render_block(ports, input6)}
    changes = []
    olds = {}
    tests = [("iptables-restore", blocks[AFTER_FILES[0]])]
    # In every after-file there is, whatever ufw's IPV6 says: ufw-init and
    # ufw's frontend read it each in their own way. after.rules is always ufw's.
    for name in AFTER_FILES:
        try:
            path, old, mode = read_rules(name)
        except Missing:
            if name == AFTER_FILES[0]:
                raise
            continue
        # Without the kernel's IPv6, ip6tables-restore has nothing to test it in.
        if name != AFTER_FILES[0] and os.path.isdir(KERNEL_IPV6):
            tests.append(("ip6tables-restore", tested6(blocks[name])))
        new = replace_in(path, old, blocks[name])
        olds[name] = old
        if new != old:
            changes.append((path, old, new, mode))
    for command, block in tests:
        test_block(command, block)
    active = ufw_active()
    loads = []
    live = False
    if active:
        loads = [("iptables-restore", blocks[AFTER_FILES[0]], block_of(olds[AFTER_FILES[0]]))]
        if AFTER_FILES[1] in olds and ipv6_loaded():
            loads.append(("ip6tables-restore", blocks[AFTER_FILES[1]], block_of(olds[AFTER_FILES[1]])))
        live = block_live(len(loads) > 1)
    if changes:
        write_new(changes)
    if not active:
        return False
    if live:
        load_live(changes, loads)
    elif changes:
        reload_with(changes)
    # Not live, and no file changed: no reload, which would let everything
    # in while it runs. ufw loads the files when it starts next.
    return True


def probe(command):
    """Whether ip(6)tables finds what command asks for: exit code 0 yes, 1 no
    (no such chain, no such rule). Any other answer (a timeout, a missing
    program, another error) cannot tell: a refusal, before any change, never
    taken for no, which would reload ufw and let everything in meanwhile."""
    code, out, err = run(command)
    if code in (0, 1):
        return code == 0
    raise Refused(
        "Cannot tell whether Aethera's block is live: " + " ".join(command) + " failed (" + said(code, out, err) + "). Nothing was changed."
    )


def chain_there(tool, chain):
    return probe([tool, "-S", chain])


def ipv6_loaded():
    """Whether ufw runs with IPv6, its after6.rules loaded: its ufw6-after-input
    is there. Never without the kernel's IPv6."""
    return os.path.isdir(KERNEL_IPV6) and chain_there("ip6tables", INPUT6)


def block_live(v6):
    """Whether the block ufw loaded is in the running tables as a live load
    refills it: aethera-forward in iptables, and where ufw runs with IPv6
    (v6) aethera-forward and aethera-input6 in ip6tables, and the jump from
    ufw6-after-input to it. A block of a release before aethera-input6 is not."""
    if not chain_there("iptables", "aethera-forward"):
        return False
    return not v6 or (
        chain_there("ip6tables", "aethera-forward")
        and chain_there("ip6tables", INPUT6_CHAIN)
        and probe(["ip6tables", "-C", INPUT6, "-j", INPUT6_CHAIN])
    )


def load_live(changes, loads):
    """Loads each block (tool, block, the block before or None) into the
    running tables with <tool> --noflush: a text that declares only
    Aethera's chains empties and refills them in one commit, ufw's chains and
    policies untouched, so nothing is let in or shut out meanwhile. A load
    that fails changes nothing: the files go back, and so do the loads before
    it."""
    done = []
    for tool, block, old in loads:
        code, out, err = run([tool, "--noflush"], live_text(block).encode("ascii"))
        if code != 0:
            failed = put_back(changes)
            for done_tool, done_old in done:
                if done_old is None or run([done_tool, "--noflush"], live_text(done_old).encode("latin-1"))[0] != 0:
                    failed.append(done_tool + " (the rules from before could not be loaded again)")
            reason = tool + " did not load the new rules (" + said(code, out, err) + ")."
            if failed:
                reason += " Putting the rules from before back failed: " + "; ".join(failed) + "."
            else:
                reason += " The rules from before are back."
            raise Refused(reason)
        done.append((tool, old))


def reload_with(changes):
    """Reloads ufw, with the after-files changed; where that fails, the files
    go back and ufw reloads again."""
    code, out, err = reload_ufw()
    if code != 0:
        failed = put_back(changes)
        again = reload_ufw()
        reason = "ufw did not reload the new rules (" + said(code, out, err) + ")."
        if failed:
            reason += " Putting the rules from before back failed: " + "; ".join(failed) + "."
        else:
            reason += " The rules from before are back."
        if again[0] != 0:
            reason += " ufw did not reload them either (" + said(*again) + ")."
        raise Refused(reason)


def reload_ufw():
    """ufw reload of an active ufw, and ufw on after it: a reload cut short
    leaves ufw's ENABLED=no, and the next one skips, exit code 0. Then ufw
    --force enable. (exit code, stdout, stderr)."""
    code, out, err = run(["ufw", "reload"])
    if code != 0 or ufw_active():
        return code, out, err
    print("ufw was off after its reload: turning it on again", file=sys.stderr)
    code, out, err = run(["ufw", "--force", "enable"])
    if code == 0 and ufw_active():
        return 0, out, err
    return 1, "", "ufw was off after its reload, and ufw --force enable did not turn it on (" + said(code, out, err) + ")"


# ── Docker's path ───────────────────────────────────────────────────────────

TOOLS = ("iptables", "ip6tables")
JUMP = "-A DOCKER-USER -j aethera-forward"
# ufw loads each with iptables-restore -n, which empties a chain a file declares.
LOADED_FILES = ("before.rules", "before6.rules") + AFTER_FILES


def declarations():
    """ufw's rule files that declare DOCKER-USER outside the block: each load
    of ufw's rules empties that chain, the jump with it. One text each."""
    found = []
    for name in LOADED_FILES:
        try:
            path, text, _mode = read_rules(name)
        except Refused:
            continue
        inside = False
        for line in text.split("\\n"):
            mark = line.rstrip("\\r")
            if mark == BEGIN:
                inside = True
            elif mark == END:
                inside = False
            elif not inside and mark.split()[:1] == [":DOCKER-USER"]:
                found.append(path + " declares DOCKER-USER: each load of ufw's rules empties it, the jump with it")
                break
    return found


def ensure_jump(boot=False):
    """Puts the jump from DOCKER-USER to the block's chain first, unless it is
    there, in iptables and ip6tables wherever ufw loaded that chain. Makes
    DOCKER-USER in iptables where Docker has not yet. In ip6tables only at
    boot, before Docker starts (boot), where Docker, if it keeps IPv6 rules,
    takes that one for its own as it starts, and its containers start behind
    the jump; off takes it away again, empty, where ip6tables had none before
    --firewall. Else only into the one Docker made: a Docker without IPv6
    rules makes none. What failed, one text per tool."""
    failed = []
    for tool in TOOLS:
        if run([tool, "-S", "aethera-forward"])[0] != 0:
            continue
        if tool == "iptables" or boot:
            run([tool, "-N", "DOCKER-USER"])
        elif run([tool, "-S", "DOCKER-USER"])[0] != 0:
            continue
        if run([tool, "-C", "DOCKER-USER", "-j", "aethera-forward"])[0] == 0:
            continue
        code, out, err = run([tool, "-I", "DOCKER-USER", "1", "-j", "aethera-forward"])
        if code != 0:
            failed.append(tool + ": the jump to aethera-forward could not be put first in DOCKER-USER (" + said(code, out, err) + ")")
    return failed


def bypasses():
    """Why Docker's published ports do not pass through the block: in
    iptables, and in ip6tables where Docker keeps rules too, FORWARD passes
    through DOCKER-USER and its first rule is the jump; and no rule file of
    ufw's empties DOCKER-USER when ufw loads it. Nothing when they do. It
    changes nothing."""
    found = []
    for tool in TOOLS:
        if tool != "iptables" and run([tool, "-S", "DOCKER"])[0] != 0:
            continue
        code, out, _err = run([tool, "-S", "FORWARD"])
        if code != 0 or "-A FORWARD -j DOCKER-USER" not in out.splitlines():
            found.append(tool + ": FORWARD does not pass through DOCKER-USER")
        code, out, _err = run([tool, "-S", "DOCKER-USER"])
        rules = [line for line in out.splitlines() if line.startswith("-A ")] if code == 0 else []
        if not rules or rules[0] != JUMP:
            found.append(tool + ": DOCKER-USER does not begin with the jump to aethera-forward")
    return found + declarations()


def jump(boot):
    failed = ensure_jump(boot)
    if failed:
        raise Refused("; ".join(failed))


# ── The status ──────────────────────────────────────────────────────────────


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def js_length(text):
    """The length JavaScript gives the text: a character beyond U+FFFF is two."""
    return sum(2 if ord(char) > 0xFFFF else 1 for char in text)


def clean(text):
    """Text for the status and a terminal: a line break is a space, any other
    control character a ?, and at most ERROR_MAX characters as JavaScript
    counts them."""
    kept = []
    length = 0
    for char in text:
        code = ord(char)
        if char in "\\r\\n":
            char = " "
        elif code < 32 or 127 <= code < 160 or 0xD800 <= code < 0xE000:
            char = "?"
        length += 2 if code > 0xFFFF else 1
        if length > ERROR_MAX:
            break
        kept.append(char)
    return "".join(kept)


def ssh_ports():
    """The SSH ports the firewall lets in: the ssh_ports= line of its state."""
    try:
        fd = open_plain(os.path.join(FW_STATE_DIR, "state"))
    except Refused:
        return []
    ports = []
    for line in read_and_close(fd, FILE_MAX_BYTES).decode("latin-1").split("\\n"):
        if line.startswith("ssh_ports="):
            for word in line[len("ssh_ports="):].split():
                if DIGITS.fullmatch(word) and is_port(int(word)) and int(word) not in ports:
                    ports.append(int(word))
            break
    return ports[:SSH_PORTS_MAX]


def is_status(value):
    return (
        type(value) is dict
        and sorted(value) == sorted(STATUS_KEYS)
        and type(value["on"]) is bool
        and type(value["ports"]) is list
        and len(value["ports"]) <= PORTS_MAX
        and all(is_entry(entry) for entry in value["ports"])
        and type(value["sshPorts"]) is list
        and len(value["sshPorts"]) <= SSH_PORTS_MAX
        and all(is_port(port) for port in value["sshPorts"])
        and (value["appliedAt"] is None or (type(value["appliedAt"]) is str and APPLIED_AT.fullmatch(value["appliedAt"]) is not None))
        and (value["error"] is None or (type(value["error"]) is str and js_length(value["error"]) <= ERROR_MAX))
    )


def read_status(dir_fd):
    """status.json, checked, with its ports as [(port, proto)]."""
    data = read_and_close(open_plain(STATUS_FILE, dir_fd), FILE_MAX_BYTES + 1)
    value = parse_json(data, STATUS_FILE) if len(data) <= FILE_MAX_BYTES else None
    if not is_status(value):
        raise Refused(STATUS_FILE + " is not a status of this sync")
    value["ports"] = [(entry["port"], entry["proto"]) for entry in value["ports"]]
    return value


def write_status(dir_fd, status):
    """Puts status.json in the folder at once, 0644, never through a link."""
    text = json.dumps({
        "on": status["on"] is True,
        "ports": [{"port": port, "proto": proto} for port, proto in status["ports"]],
        "sshPorts": status["sshPorts"][:SSH_PORTS_MAX],
        "appliedAt": status["appliedAt"],
        "error": None if status["error"] is None else clean(status["error"]),
    })
    temp = "." + STATUS_FILE + "." + os.urandom(8).hex()
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644, dir_fd=dir_fd)
    try:
        try:
            os.fchmod(fd, 0o644)
            write_and_sync(fd, (text + "\\n").encode("ascii"))
        finally:
            os.close(fd)
        os.replace(temp, STATUS_FILE, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except BaseException:
        try:
            os.unlink(temp, dir_fd=dir_fd)
        except OSError:
            pass
        raise
    os.fsync(dir_fd)


def note_refused(reason):
    """Notes the apply's refusal (None: it went through) in root's state
    folder, for --recheck, which keeps it in the status. A note that cannot
    be written is told on stderr, the journal's: the status says the refusal
    all the same, until the next recheck."""
    try:
        put_note(reason)
    except OSError as error:
        print("Cannot note the refusal for --recheck in " + FW_STATE_DIR + ": " + why(error), file=sys.stderr)


def put_note(reason):
    path = os.path.join(FW_STATE_DIR, REFUSED_NOTE)
    if reason is None:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        return
    temp = path + "." + os.urandom(8).hex()
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        try:
            write_and_sync(fd, clean(reason).encode("utf-8"))
        finally:
            os.close(fd)
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def noted_refusal():
    """The last apply's refusal, as note_refused noted it; None without one."""
    try:
        fd = open_plain(os.path.join(FW_STATE_DIR, REFUSED_NOTE))
    except Refused:
        return None
    return read_and_close(fd, 4 * ERROR_MAX).decode("utf-8", "replace") or None


NOT_FILTERED = "Docker's published ports are not filtered: "


def live(reasons, active):
    """The status's on and error as things stand: on while ufw is active
    (active) and Docker's published ports pass through the block (no
    bypasses); the error is the reasons that are not None (the apply's own),
    then, while ufw is active, why those ports do not pass. It changes
    nothing."""
    found = bypasses() if active else []
    told = [reason for reason in reasons if reason]
    if found:
        told.append(NOT_FILTERED + "; ".join(found))
    return active and not found, "; ".join(told) or None


# ── What it is asked ────────────────────────────────────────────────────────


def apply(data):
    """Applies the list. A refusal keeps ports and appliedAt as they were
    last applied, notes why for --recheck and puts it in the status. It still
    puts the jump to the block first, as an apply does, wherever ufw loaded
    the block: the block in place stays in Docker's path, also when the
    early unit failed at boot. on and the rest of the error are as they
    stand (live)."""
    ssh = ssh_ports()
    try:
        dir_fd = open_folder(data)
    except Refused:
        ensure_jump()
        raise
    try:
        try:
            ports, running = read_ports(dir_fd)
            active = put_block(ports, inputs6(running, ssh))
        except Refused as refused:
            ensure_jump()
            note_refused(str(refused))
            try:
                last = read_status(dir_fd)
            except Refused:
                last = {"ports": [], "appliedAt": None}
            on, error = live([str(refused)], ufw_active())
            status = {"on": on, "ports": last["ports"], "sshPorts": ssh, "appliedAt": last["appliedAt"], "error": error}
            try:
                write_status(dir_fd, status)
            except OSError as error:
                raise Refused(str(refused) + " (" + STATUS_FILE + " cannot be written: " + why(error) + ")") from None
            raise
        note_refused(None)
        # ufw loaded the block: Docker's traffic reaches it through the jump.
        failed = "; ".join(ensure_jump()) if active else ""
        on, error = live([failed], active)
        write_status(dir_fd, {"on": on, "ports": ports, "sshPorts": ssh, "appliedAt": now(), "error": error})
        if failed:
            raise Refused(failed)
    finally:
        os.close(dir_fd)


def recheck(data):
    """The status's on and error as they stand now (live), the last apply's
    refusal kept; its ports and appliedAt stay, and no rule changes. Run at
    the end of --firewall, at boot and every 2 minutes, so that the node page
    learns of an ufw disabled by hand or a jump that went missing. Nothing
    before the first apply wrote a status."""
    try:
        dir_fd = open_folder(data)
    except Missing:
        return
    try:
        try:
            last = read_status(dir_fd)
        except Missing:
            return
        on, error = live([noted_refusal()], ufw_active())
        write_status(dir_fd, {"on": on, "ports": last["ports"], "sshPorts": ssh_ports(), "appliedAt": last["appliedAt"], "error": error})
    finally:
        os.close(dir_fd)


def list_stamp(data):
    """What tells the list from one written after it: its file's identity,
    size and times (the runner replaces it by a rename). None without one.
    Never through a link."""
    try:
        dir_fd = open_folder(data)
    except Refused:
        return None
    try:
        info = os.stat(PORTS_FILE, dir_fd=dir_fd, follow_symlinks=False)
    except OSError:
        return None
    finally:
        os.close(dir_fd)
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def apply_settled(data):
    """Applies the list, and again while it changed meanwhile: systemd's path
    unit does not start the sync again for a change while the sync runs. At
    most SETTLE_ROUNDS times; the last one's outcome stands."""
    for turn in range(1, SETTLE_ROUNDS + 1):
        stamp = list_stamp(data)
        try:
            apply(data)
        except Refused:
            if turn == SETTLE_ROUNDS or list_stamp(data) == stamp:
                raise
            continue
        if list_stamp(data) == stamp:
            return


def remove(data, reason):
    """Takes the block out of both after-files, then deletes the status or,
    with a reason, writes it. It never reloads: the caller reloads ufw or
    turns it off."""
    changes = []
    for name in AFTER_FILES:
        try:
            path, old, mode = read_rules(name)
        except Missing:
            continue
        new = replace_in(path, old, None)
        if new != old:
            changes.append((path, old, new, mode))
    write_new(changes)
    try:
        dir_fd = open_folder(data)
    except Missing:
        return
    except Refused as refused:
        print("The block is out; " + STATUS_FILE + " is left alone: " + str(refused), file=sys.stderr)
        return
    try:
        if reason is None:
            try:
                os.unlink(STATUS_FILE, dir_fd=dir_fd)
            except FileNotFoundError:
                pass
        else:
            write_status(dir_fd, {"on": False, "ports": [], "sshPorts": [], "appliedAt": now(), "error": reason})
    finally:
        os.close(dir_fd)


def show(data):
    """Prints what the status says, for aethera-firewall status."""
    status = {"ports": [], "sshPorts": ssh_ports(), "appliedAt": None, "error": None}
    try:
        dir_fd = open_folder(data)
        try:
            status = read_status(dir_fd)
        finally:
            os.close(dir_fd)
    except Missing:
        pass
    except Refused as refused:
        status["error"] = str(refused)
    print("Open for Aethera's servers: " + (", ".join(str(port) + "/" + proto for port, proto in status["ports"]) or "none"))
    print("SSH: " + (", ".join(str(port) + "/tcp" for port in status["sshPorts"]) or "none"))
    print("Last change: " + (status["appliedAt"] or "never"))
    if status["error"]:
        print("Error: " + clean(status["error"]))
    found = bypasses()
    print("Docker's published ports: " + ("NOT filtered: " + "; ".join(found) if found else "filtered"))


def listed(data):
    """Prints the list as last applied, a port/proto a line, for the installer."""
    dir_fd = open_folder(data)
    try:
        status = read_status(dir_fd)
    finally:
        os.close(dir_fd)
    for port, proto in status["ports"]:
        print(str(port) + "/" + proto)


@contextlib.contextmanager
def locked():
    """The sync's lock in the firewall's state folder, held from reading the
    list to writing the status: one run at a time, whether the path unit,
    the installer or off started it."""
    fd = os.open(os.path.join(FW_STATE_DIR, SYNC_LOCK), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def main(argv):
    parser = argparse.ArgumentParser(
        prog="firewall-sync", allow_abbrev=False, description="Aethera's block in ufw's after-files, from the runner's list of ports."
    )
    parser.add_argument("--data", required=True, help="the runner's data directory")
    what = parser.add_mutually_exclusive_group()
    what.add_argument("--remove", action="store_true", help="take the block out; ufw is not reloaded")
    what.add_argument("--show", action="store_true", help="print the status")
    what.add_argument("--ports", action="store_true", help="print the list as last applied, a port/proto a line")
    what.add_argument("--jump", action="store_true", help="put the jump to the block first in DOCKER-USER; nothing is applied")
    what.add_argument("--check", action="store_true", help="whether Docker's published ports pass through the block")
    what.add_argument("--recheck", action="store_true", help="the status's on and error as they are now; no rule changes")
    parser.add_argument("--reason", help="with --remove: why, for the status")
    parser.add_argument("--boot", action="store_true", help="with --jump: at boot, before Docker starts; DOCKER-USER is made in ip6tables too")
    args = parser.parse_args(argv)
    if args.reason is not None and not args.remove:
        parser.error("--reason goes with --remove only")
    if args.boot and not args.jump:
        parser.error("--boot goes with --jump only")
    if not os.path.isabs(args.data):
        parser.error("--data takes an absolute path")
    sys.stdout.reconfigure(errors="replace")
    try:
        if args.show:
            show(args.data)
        elif args.ports:
            listed(args.data)
        elif args.check:
            found = bypasses()
            if found:
                print("Docker's published ports do not pass through the firewall: " + "; ".join(found), file=sys.stderr)
                return 1
        else:
            with locked():
                if args.remove:
                    remove(args.data, args.reason)
                elif args.jump:
                    jump(args.boot)
                elif args.recheck:
                    recheck(args.data)
                else:
                    apply_settled(args.data)
    except Refused as refused:
        print(clean(str(refused)), file=sys.stderr)
        return 1
    except OSError as error:
        print(clean(str(error)), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
`;
