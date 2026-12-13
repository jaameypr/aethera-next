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
 * Aethera's block for that list at the end of ufw's after-files and reloads
 * an active ufw. The firewall's names and limits come from the rules the
 * runner shares, so the two cannot drift apart.
 */
export const FIREWALL_SYNC = `#!/usr/bin/python3 -I
# Aethera's firewall sync. It renders Aethera's block from the list of ports
# the runner writes, puts it at the end of ufw's after-files, reloads an
# active ufw and says what it did in the status next to the list. The block
# fills its own chain, aethera-forward; a jump first in Docker's DOCKER-USER
# leads there, which the sync puts after each reload, and never more. In
# after6.rules it also lets the list's ports in through ufw's
# ufw6-after-input, where Docker's userland proxy serves them over IPv6.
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
#
# The runner writes the list, so nothing in it is trusted: no link is
# followed, and anything but a short list of { port, proto } is refused. A
# refusal changes no rule but the jump, which it puts back where it is
# missing, and says why in the status. No shell is run.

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

# Every path of the system is in one of these three.
UFW_DIR = ${JSON.stringify(FIREWALL_PATHS.UFW_DIR)}
FW_STATE_DIR = ${JSON.stringify(FIREWALL_PATHS.FW_STATE_DIR)}
KERNEL_IPV6 = ${JSON.stringify(FIREWALL_PATHS.KERNEL_IPV6)}

FIREWALL_DIR = ${JSON.stringify(FIREWALL_DIR)}
PORTS_FILE = ${JSON.stringify(PORTS_FILE)}
STATUS_FILE = ${JSON.stringify(STATUS_FILE)}
PORTS_MAX = ${FIREWALL_PORTS_MAX}
FILE_MAX_BYTES = ${FIREWALL_FILE_MAX_BYTES}
SSH_PORTS_MAX = ${FIREWALL_SSH_PORTS_MAX}
ERROR_MAX = ${FIREWALL_ERROR_MAX}

SYNC_LOCK = "sync.lock"
AFTER_FILES = ("after.rules", "after6.rules")
BEGIN = "# BEGIN aethera"
END = "# END aethera"
PROTOS = ("tcp", "udp")
STATUS_KEYS = ("on", "ports", "sshPorts", "appliedAt", "error")
APPLIED_AT = re.compile("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
DIGITS = re.compile("[0-9]{1,5}")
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


def read_ports(dir_fd):
    """The list in ports.json, checked, as [(port, proto)] in order."""
    try:
        fd = open_plain(PORTS_FILE, dir_fd)
    except Missing:
        raise Refused("The runner has not written the list of ports yet") from None
    data = read_and_close(fd, FILE_MAX_BYTES + 1)
    if len(data) > FILE_MAX_BYTES:
        raise Refused(PORTS_FILE + " is larger than " + str(FILE_MAX_BYTES) + " bytes")
    value = parse_json(data, PORTS_FILE)
    if type(value) is not list:
        raise Refused(PORTS_FILE + " is not a list")
    if len(value) > PORTS_MAX:
        raise Refused(PORTS_FILE + " has more than " + str(PORTS_MAX) + " entries")
    for number, entry in enumerate(value, 1):
        if not is_entry(entry):
            raise Refused("Entry " + str(number) + " of " + PORTS_FILE + ' is not { "port": 1-65535, "proto": "tcp" or "udp" }')
    return ordered((entry["port"], entry["proto"]) for entry in value)


# ── The block ───────────────────────────────────────────────────────────────


FORWARD_CHAIN = ":aethera-forward - [0:0]"
INPUT6 = "ufw6-after-input"


def render_block(ports, ipv6=False):
    """Aethera's block: a NEW connection from outside to a container passes
    only on a port of the list, and only where Docker DNATed it to the
    container: a published port, never one a neighbour routes straight to a
    container's own address (--ctstate ORs its states, so DNAT is a second
    match). It never names DOCKER-USER: ufw loads its after-files with
    iptables-restore -n, which empties each chain they declare, the owner's
    rules in DOCKER-USER with it.

    The block for after6.rules (ipv6) also lets each port of the list in
    through ufw6-after-input: where a published port's container network has
    no IPv6, Docker's userland proxy serves it on [::], and an IPv6 client
    reaches it through INPUT, not FORWARD. Over IPv4 Docker DNATs it, through
    FORWARD alone, so after.rules has no such line. ufw6-after-input is ufw's
    own chain, declared earlier in after6.rules: the block never declares it,
    which would empty it. An owner's deny in ufw's user chains comes before
    it, and wins."""
    for port, proto in ports:
        if not is_port(port) or proto not in PROTOS:
            raise Refused("Not a port: " + repr((port, proto)))
    lines = [
        BEGIN,
        "# Aethera's firewall (aethera-firewall-sync): replaced whenever the servers' ports change.",
        "*filter",
        FORWARD_CHAIN,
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
    if ipv6:
        for port, proto in ordered(ports):
            lines.append("-A " + INPUT6 + " -p " + proto + " --dport " + str(port) + " -j ACCEPT")
    lines += ["COMMIT", END]
    return "\\n".join(lines) + "\\n"


def tested6(block):
    """The IPv6 block as ip6tables-restore --test takes it, with
    ufw6-after-input declared: ufw's chain is not there while ufw is inactive.
    The test loads nothing, so that declaration empties nothing."""
    return block.replace(FORWARD_CHAIN + "\\n", FORWARD_CHAIN + "\\n:" + INPUT6 + " - [0:0]\\n", 1)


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


def put_block(ports):
    """Puts the block for the list in ufw's after-files, each its own, and
    reloads an active ufw: whether ufw is active, so that the rules are
    live. Every check comes before the first change."""
    blocks = {AFTER_FILES[0]: render_block(ports), AFTER_FILES[1]: render_block(ports, ipv6=True)}
    changes = []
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
        if new != old:
            changes.append((path, old, new, mode))
    for command, block in tests:
        test_block(command, block)
    write_new(changes)
    if not ufw_active():
        return False
    code, out, err = run(["ufw", "reload"])
    if code != 0:
        failed = put_back(changes)
        again = run(["ufw", "reload"])
        reason = "ufw did not reload the new rules (" + said(code, out, err) + ")."
        if failed:
            reason += " Putting the rules from before back failed: " + "; ".join(failed) + "."
        else:
            reason += " The rules from before are back."
        if again[0] != 0:
            reason += " ufw did not reload them either (" + said(*again) + ")."
        raise Refused(reason)
    return True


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


# ── What it is asked ────────────────────────────────────────────────────────


def apply(data):
    """Applies the list. A refusal keeps on, ports and appliedAt as they were
    last applied and puts the reason in the status. It still puts the jump to
    the block first, as an apply does, wherever ufw loaded the block: the
    block in place stays in Docker's path, also when the early unit failed at
    boot. What it says of the refusal stays the same."""
    ssh = ssh_ports()
    try:
        dir_fd = open_folder(data)
    except Refused:
        ensure_jump()
        raise
    try:
        try:
            ports = read_ports(dir_fd)
            on = put_block(ports)
        except Refused as refused:
            ensure_jump()
            try:
                last = read_status(dir_fd)
            except Refused:
                last = {"on": False, "ports": [], "appliedAt": None}
            status = {"on": last["on"], "ports": last["ports"], "sshPorts": ssh, "appliedAt": last["appliedAt"], "error": str(refused)}
            try:
                write_status(dir_fd, status)
            except OSError as error:
                raise Refused(str(refused) + " (" + STATUS_FILE + " cannot be written: " + why(error) + ")") from None
            raise
        # ufw loaded the block: Docker's traffic reaches it through the jump.
        failed = "; ".join(ensure_jump()) if on else ""
        write_status(dir_fd, {"on": on, "ports": ports, "sshPorts": ssh, "appliedAt": now(), "error": failed or None})
        if failed:
            raise Refused(failed)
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
