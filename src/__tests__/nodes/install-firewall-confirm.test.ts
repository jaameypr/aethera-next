import { describe, it, expect, beforeEach } from "vitest";
import { chmodSync, cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { FIREWALL_COMMAND } from "@/lib/nodes/install-firewall-command";
import { CHANGES, FILES, FIREWALL_CHANGES, IPV6, OFF_STARTED, OUTSIDE, PENDING, firewallKit, shell } from "./fixtures/firewall-kit";

// aethera-firewall's status and confirm, run with the kit of
// install-firewall.test.ts on a machine --firewall turned on; and the owner's
// SSH rules that make --firewall refuse. confirm asks /proc which process an
// SSH session's is and where its connection comes from: the test's is a copy
// of sh by the name of sshd, which starts as the command is run and holds the
// server's end of a TCP connection to SSH's port.

const WAITING = "Waiting for your confirmation: sudo aethera-firewall confirm, from a new SSH session.";
// A session reused through ssh's ControlMaster, or one in tmux, screen or mosh, is no new one.
const NEW_SESSION =
  "Run this from a NEW SSH session, opened after the firewall went on: that proves SSH still lets you in.\n" +
  "Open it with ssh -o ControlMaster=no -o ControlPath=none ..., and not inside tmux, screen or mosh.";
const FROM_HERE =
  "Run this from a NEW SSH session that comes from outside this machine: one from this machine itself proves nothing about the firewall.";
const USAGE = "Usage: aethera-firewall status | confirm | off [--rollback [--restarted]]";
const CONFIRMED = "Confirmed: the firewall stays on.\n";
const ALREADY = "Already confirmed: the firewall stays on.\n";
// Also after an off that did not go through: the owner finishes it.
const TOO_LATE = "Too late: the firewall was turned off again. If not every step of that went through, run sudo aethera-firewall off.\n";
const HALF_OFF = "Aethera's firewall is half switched off: not every step of turning it off went through. Run sudo aethera-firewall off.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Hundredths of a second since boot, as /proc/uptime says. */
function uptime() {
  const [seconds, hundredths] = readFileSync("/proc/uptime", "utf-8").split(" ")[0].split(".");
  return Number(seconds) * 100 + Number(hundredths);
}
const SECONDS = 100;

/**
 * When the nearest sshd process above this one started, in hundredths of a
 * second since boot, where the tests run in an SSH session; 0 where not.
 */
function sshStarted() {
  for (let pid = process.pid; pid > 0; ) {
    const status = readFileSync(`/proc/${pid}/status`, "utf-8");
    if (/^Name:\s*sshd(-session)?$/m.test(status)) {
      return Number(readFileSync(`/proc/${pid}/stat`, "utf-8").replace(/^[\s\S]*\) /, "").split(" ")[19]);
    }
    pid = Number(status.match(/^PPid:\s*(\d+)$/m)?.[1] ?? 0);
  }
  return 0;
}

/** A TCP port no one listens on here. */
async function freePort() {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe.skipIf(!shell)("aethera-firewall status and confirm, run", () => {
  const fw = firewallKit();
  const { ready, run, firewallCommand, firewallCommandFrom, holdLock, node, sys, mode, files, fwDir, rewrite, ufwStub, ufwState } = fw;

  /** SSH's port in this test: one the session's connection can listen on. */
  let ssh = 0;
  beforeEach(async () => {
    ssh = await freePort();
  });

  /** Notes in the state that the firewall went on at that hundredth of a second since boot. */
  const wentOn = (second: number | "") =>
    writeFileSync(sys(FILES.state), readFileSync(sys(FILES.state), "utf-8").replace(/^enabled_at=.*$/m, `enabled_at=${second}`));
  /** A machine --firewall turned on, its rollback armed; with `at`, it went on at that hundredth of a second since boot. */
  function on(at?: number) {
    ready();
    const res = run(["--firewall"], { ...node(), STUB_SSH_PORTS: String(ssh) });
    expect(res.status, res.out).toBe(0);
    if (at !== undefined) wentOn(at);
  }
  const armed = () => existsSync(path.join(fw.dir, "armed"));
  /** Whether --firewall's pending is there: not confirmed yet. */
  const pending = () => existsSync(sys(PENDING));
  /** Armed again, as --firewall arms it. */
  const arm = () => {
    writeFileSync(path.join(fw.dir, "armed"), "");
    writeFileSync(sys(PENDING), "deadline=1\n");
  };
  /** The changes to the firewall in calls. */
  const changes = (calls: string) => calls.split("\n").filter((line) => FIREWALL_CHANGES.test(line));

  // ── confirm ───────────────────────────────────────────────────────────────

  it("confirm says it is confirmed already once pending is gone, and too late once the firewall is off", async () => {
    on(uptime() - 100 * SECONDS);
    // Confirmed before: pending is gone, the firewall stays on.
    rmSync(sys(PENDING));
    const again = await firewallCommandFrom("sshd", ["confirm"]);
    expect(again.status, again.out).toBe(0);
    expect(again.out).toBe(ALREADY);
    expect(changes(again.calls)).toEqual([]);

    // Turned off meanwhile, by the rollback or the owner: its state is gone.
    rmSync(sys("/var/lib/aethera/firewall"), { recursive: true });
    const late = await firewallCommandFrom("sshd", ["confirm"], { port: ssh });
    expect(late.status).toBe(1);
    expect(late.out).toBe(TOO_LATE);
    expect(changes(late.calls)).toEqual([]);

    // The command is root's, armed or not.
    on(uptime() - 100 * SECONDS);
    const user = await firewallCommandFrom("sshd", ["confirm"], { env: { STUB_UID: "1000" } });
    expect(user.status).toBe(1);
    expect(user.out).toBe("aethera-firewall must run as root: sudo aethera-firewall confirm\n");
    expect(user.calls).not.toMatch(/^systemctl /m);
    expect(armed()).toBe(true);
    expect(pending()).toBe(true);
  });

  it("confirm refuses a caller without an sshd process above it, and one whose SSH session is older than the firewall; the rollback stays armed", async () => {
    // Where the tests themselves run in an SSH session, it went on once that
    // had started: confirm, looking past the process it runs under, meets
    // that session as one older than the firewall.
    on(Math.max(uptime() - 100 * SECONDS, sshStarted()));
    const before = files();
    const refused = (res: { status: number | null; out: string; calls: string }, what: string) => {
      expect(res.status, what).toBe(1);
      expect(res.out, what).toBe(`${NEW_SESSION}\n`);
      expect(changes(res.calls), what).toEqual([]);
      expect(armed(), what).toBe(true);
      expect(pending(), what).toBe(true);
    };
    // No sshd above it: SSH's variables, which anyone can set, are not one.
    const forged = { SSH_CONNECTION: "203.0.113.5 50022 10.0.0.2 22", SSH_CLIENT: "203.0.113.5 50022 22", SSH_TTY: "/dev/pts/3" };
    refused(firewallCommand(["confirm"], forged), "no sshd");
    // A process started now, but no sshd's: a name is sshd or sshd-session, exactly.
    for (const name of ["tmux", "sshd-agent", "xsshd"]) refused(await firewallCommandFrom(name, ["confirm"], { env: forged }), name);
    // An SSH session older than the firewall, as the one that ran --firewall.
    on(uptime() + 1000 * SECONDS);
    for (const name of ["sshd", "sshd-session"]) refused(await firewallCommandFrom(name, ["confirm"]), name);
    // A firewall not on yet: --firewall has not noted when.
    on();
    wentOn("");
    refused(await firewallCommandFrom("sshd", ["confirm"]), "no enabled_at");
    // Besides the lock that confirm and --firewall take.
    const unlocked = (all: Record<string, unknown>) => Object.keys(all).filter((at) => !at.endsWith("/firewall/lock"));
    expect(unlocked(files())).toEqual(unlocked(before));
  });

  it.skipIf(!OUTSIDE)("confirm takes a caller under an sshd process started after the firewall went on, takes pending away and stops the rollback", async () => {
    on(uptime() - 100 * SECONDS);
    const ufw = ufwState();
    for (const name of ["sshd", "sshd-session"]) {
      arm();
      const { status, out, calls } = await firewallCommandFrom(name, ["confirm"]);
      expect(status, `${name}\n${out}`).toBe(0);
      expect(out).toBe(CONFIRMED);
      // That alone changes, besides pending.
      expect(changes(calls)).toEqual(["systemctl stop aethera-firewall-rollback.timer"]);
      expect(pending()).toBe(false);
      expect(armed()).toBe(false);
      expect(ufwState()).toEqual(ufw);
    }
    expect((await firewallCommandFrom("sshd", ["confirm"])).out).toBe(ALREADY);
  });

  it.skipIf(!OUTSIDE)("confirm takes an SSH session started a hundredth of a second after the firewall went on, not in the same one", async () => {
    on();
    // enabled_at is the hundredth of a second it went on: a session in that one may have begun before.
    // A session in the same whole second is a new one too, such as a script opens right away.
    const same = await firewallCommandFrom("sshd", ["confirm"], { when: (started) => wentOn(started) });
    expect(same.status, same.out).toBe(1);
    expect(same.out).toBe(`${NEW_SESSION}\n`);
    expect(armed()).toBe(true);
    expect(pending()).toBe(true);
    const later = await firewallCommandFrom("sshd", ["confirm"], { when: (started) => wentOn(started - 1) });
    expect(later.status, later.out).toBe(0);
    expect(later.out).toBe(CONFIRMED);
    expect(armed()).toBe(false);
    expect(pending()).toBe(false);
  });

  it.skipIf(!OUTSIDE)("confirm and off take turns: a confirm that waited for off is too late, an off --rollback that waited for confirm changes nothing", async () => {
    /** The run, and whether it has ended yet. */
    const started = (run: Promise<{ status: number | null; out: string; calls: string }>) => {
      const watched = { ended: false, run };
      void run.then(() => (watched.ended = true));
      return watched;
    };

    // The rollback's off holds the lock and turns everything off: a confirm
    // started meanwhile waits for it, then finds the firewall off.
    on(uptime() - 100 * SECONDS);
    let lock = await holdLock();
    const confirm = started(firewallCommandFrom("sshd", ["confirm"], { port: ssh }));
    await sleep(700);
    expect(confirm.ended, "confirm waits").toBe(false);
    rmSync(sys("/var/lib/aethera/firewall"), { recursive: true });
    await lock.release();
    const late = await confirm.run;
    expect(late.status, late.out).toBe(1);
    expect(late.out).toBe(TOO_LATE);
    expect(changes(late.calls)).toEqual([]);

    // A confirm holds the lock and takes pending away: the rollback's off,
    // started meanwhile, waits for it, then changes nothing.
    on(uptime() - 100 * SECONDS);
    const ufw = ufwState();
    lock = await holdLock();
    const rollback = started(firewallCommandFrom("sshd", ["off", "--rollback"], { peer: "" }));
    await sleep(700);
    expect(rollback.ended, "off waits").toBe(false);
    rmSync(sys(PENDING));
    await lock.release();
    const kept = await rollback.run;
    expect(kept.status, kept.out).toBe(0);
    expect(kept.out).toBe("Confirmed in time: the firewall stays on.\n");
    expect(changes(kept.calls)).toEqual([]);
    expect(existsSync(sys(FILES.state))).toBe(true);
    expect(ufwState()).toEqual(ufw);
  });

  it("an off that waited for the lock, which the off that held it took away with its folder, waits for the lock that is there now: a new --firewall's", async () => {
    on(uptime() - 100 * SECONDS);
    const folder = sys("/var/lib/aethera/firewall");
    const first = await holdLock();
    const run = firewallCommandFrom("sshd", ["off"], { peer: "" });
    let ended = false;
    void run.then(() => (ended = true));
    await sleep(700);
    expect(ended, "off waits").toBe(false);

    // The off that held it ended, its folder gone; a new --firewall made it
    // again, a new lock file in it, and holds that one.
    renameSync(folder, `${folder}.gone`);
    cpSync(`${folder}.gone`, folder, { recursive: true });
    rmSync(`${folder}.gone`, { recursive: true });
    const second = await holdLock();
    await first.release();
    await sleep(700);
    expect(ended, "off waits for the new lock").toBe(false);
    expect(existsSync(sys(OFF_STARTED))).toBe(false);

    await second.release();
    const done = await run;
    expect(done.status, done.out).toBe(0);
    expect(existsSync(folder)).toBe(false);
  });

  it.skipIf(!OUTSIDE)("confirm after a rollback whose off failed a step is too late and says to run off; status says it is half switched off", async () => {
    on(uptime() - 100 * SECONDS);
    // The rollback's off fails at a step, ufw's disable: its state and pending
    // stay for off to run again, but its units and the block are gone already.
    const rollback = run(["off", "--rollback"], { STUB_UFW_DISABLE_FAIL: "1" }, { command: true, umask: "000" });
    expect(rollback.status, rollback.out).toBe(1);
    expect(pending()).toBe(true);
    expect(existsSync(sys(FILES.path))).toBe(false);

    // A confirm from a new SSH session: too late, and nothing changes.
    const late = await firewallCommandFrom("sshd", ["confirm"]);
    expect(late.status, late.out).toBe(1);
    expect(late.out).toBe(TOO_LATE);
    expect(changes(late.calls)).toEqual([]);
    expect(pending()).toBe(true);
    // Off's mark, root's alone whatever the caller's umask.
    expect(mode(sys(OFF_STARTED))).toBe(0o600);

    // status says so, under whether ufw is on.
    const status = firewallCommand(["status"]);
    expect(status.status, status.out).toBe(0);
    expect(status.out.split("\n").slice(0, 2)).toEqual(["Aethera's firewall: on", HALF_OFF]);

    // off, run again, goes through, and its mark goes with the state.
    const off = firewallCommand(["off"]);
    expect(off.status, off.out).toBe(0);
    expect(off.out).toBe("Aethera's firewall is off. The machine's firewall is as it was before.\n");
    expect(existsSync(sys("/var/lib/aethera/firewall"))).toBe(false);

    // --firewall again after an off that failed: its own rollback waits for confirm.
    on(uptime() - 100 * SECONDS);
    expect(firewallCommand(["off", "--rollback"], { STUB_UFW_DISABLE_FAIL: "1" }).status).toBe(1);
    on(uptime() - 100 * SECONDS);
    expect(existsSync(sys(OFF_STARTED))).toBe(false);
    expect(firewallCommand(["status"]).out).not.toContain(HALF_OFF);
    const confirmed = await firewallCommandFrom("sshd", ["confirm"]);
    expect(confirmed.status, confirmed.out).toBe(0);
    expect(confirmed.out).toBe(CONFIRMED);

    // Off marks under the lock that confirm takes: not while a confirm holds it.
    const lock = await holdLock();
    const waiting = firewallCommandFrom("sshd", ["off"], { peer: "" });
    await sleep(700);
    expect(existsSync(sys(OFF_STARTED))).toBe(false);
    await lock.release();
    const done = await waiting;
    expect(done.status, done.out).toBe(0);
    expect(existsSync(sys("/var/lib/aethera/firewall"))).toBe(false);
  });

  it.skipIf(!OUTSIDE)("confirm refuses an SSH session from this machine itself, which ufw always lets in, and one it sees no connection of", async () => {
    on(uptime() - 100 * SECONDS);
    const refused = async (what: string, options: { peer?: string; port?: number }) => {
      const res = await firewallCommandFrom("sshd", ["confirm"], options);
      expect(res.status, `${what}\n${res.out}`).toBe(1);
      expect(res.out, what).toBe(`${FROM_HERE}\n`);
      expect(changes(res.calls), what).toEqual([]);
      expect(armed(), what).toBe(true);
    };
    // ssh localhost, over IPv4 and IPv6, and IPv4 to an sshd that listens on both.
    for (const peer of ["127.0.0.1", "127.5.6.7", ...(IPV6 ? ["::1", "::ffff:127.0.0.1"] : [])]) await refused(peer, { peer });
    // No connection at all, or one to another port than SSH's.
    await refused("no connection", { peer: "" });
    await refused("another port", { port: await freePort() });

    // From outside: over IPv4, and IPv4 to an sshd that listens on both.
    for (const peer of [OUTSIDE, ...(IPV6 ? [`::ffff:${OUTSIDE}`] : [])]) {
      arm();
      const res = await firewallCommandFrom("sshd", ["confirm"], { peer });
      expect(res.status, `${peer}\n${res.out}`).toBe(0);
      expect(res.out).toBe(CONFIRMED);
      expect(armed()).toBe(false);
      expect(pending()).toBe(false);
    }
  });

  it.skipIf(!OUTSIDE)("confirm refuses a session from one of this machine's own addresses, as ip -o addr show lists them or, without ip, the kernel's tables", async () => {
    on(uptime() - 100 * SECONDS);
    const refused = async (what: string, options: { peer?: string; env?: Record<string, string>; without?: string[] }) => {
      const res = await firewallCommandFrom("sshd", ["confirm"], options);
      expect(res.status, `${what}\n${res.out}`).toBe(1);
      expect(res.out, what).toBe(`${FROM_HERE}\n`);
      expect(changes(res.calls), what).toEqual([]);
      expect(armed(), what).toBe(true);
    };
    /** What ip -o addr show prints with this address on eth0, beside lo's. */
    const listed = (address: string) => ({
      STUB_IP_ADDR: `1: lo    inet 127.0.0.1/8 scope host lo\n2: eth0    ${address} scope global eth0`,
    });
    // OUTSIDE, an address of this machine, in ip's IPv4 and IPv6 forms; the
    // session from it over IPv4 and, as an IPv4 client of an IPv6 socket, over IPv6.
    const [a, b, c, d] = OUTSIDE.split(".").map(Number);
    const groups = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    const forms = [
      `inet ${OUTSIDE}/16 brd 10.255.255.255`,
      `inet ${OUTSIDE} peer 10.9.9.9/32`,
      `inet6 ::ffff:${OUTSIDE}/128`,
      `inet6 ::ffff:${groups}/128`,
      `inet6 0:0:0:0:0:FFFF:${groups}/128`,
    ];
    for (const form of forms) {
      for (const peer of [OUTSIDE, ...(IPV6 ? [`::ffff:${OUTSIDE}`] : [])]) await refused(`${form} / ${peer}`, { peer, env: listed(form) });
    }
    // Without ip: the kernel's own tables, which have OUTSIDE.
    for (const peer of [OUTSIDE, ...(IPV6 ? [`::ffff:${OUTSIDE}`] : [])]) await refused(`without ip / ${peer}`, { peer, without: ["ip"] });

    // Other addresses of this machine are no reason.
    const other = await firewallCommandFrom("sshd", ["confirm"], {
      env: { STUB_IP_ADDR: `${listed("inet 10.20.30.40/24").STUB_IP_ADDR}\n2: eth0    inet6 2001:db8::5/64 scope global` },
    });
    expect(other.status, other.out).toBe(0);
    expect(other.calls).toMatch(/^ip -o addr show$/m);
    expect(armed()).toBe(false);
  });

  // ── --firewall from an SSH session ────────────────────────────────────────

  it("--firewall refuses from an SSH session that came in on a port sshd -T does not list, before it changes anything", async () => {
    ready();
    const before = files();
    const other = await freePort();
    // As where a socket of systemd's listens on a port of its own for sshd, which sshd -T does not know.
    const refused = await firewallCommandFrom("sshd-session", ["--firewall"], { install: true, port: other, env: { ...node(), STUB_SSH_PORTS: String(ssh) } });
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toContain(`This session came in on port ${other}, which sshd -T does not list.`);
    expect(refused.calls).not.toMatch(CHANGES);
    expect(files()).toEqual(before);

    // From a session on SSH's port it goes on; without a session, as from a
    // script on the machine, too: as the kit runs it, which sees no session.
    const on = await firewallCommandFrom("sshd", ["--firewall"], { install: true, port: ssh, env: { ...node(), STUB_SSH_PORTS: String(ssh) } });
    expect(on.status, on.out).toBe(0);
    expect(on.out).toContain(`SSH listens on port(s) ${ssh}: they stay open.`);
    expect(firewallCommand(["off"]).status).toBe(0);
    const alone = await firewallCommandFrom("sh", ["--firewall"], { install: "kit", port: other, env: { ...node(), STUB_SSH_PORTS: String(ssh) } });
    expect(alone.status, alone.out).toBe(0);
  });

  it("the kit's runs of --firewall see no SSH session, also from inside one on a port sshd -T does not list", async () => {
    ready();
    // As where the tests themselves run in an SSH session that came in on another port.
    const other = await freePort();
    const res = await firewallCommandFrom("sshd-session", ["--firewall"], { install: "kit", port: other, env: { ...node(), STUB_SSH_PORTS: String(ssh) } });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain("The firewall is on.");
  });

  // ── status ────────────────────────────────────────────────────────────────

  it("status says on or off, the open ports, the last change, the error, whether Docker's traffic passes through it, the status's timer, and that it waits while the rollback is armed", () => {
    const FILTERED = "Docker's published ports: filtered";
    const TIMER = (state: string) => `The node page learns every 2 minutes whether it is on: aethera-firewall-status.timer is ${state}.`;
    // The command alone: the firewall is not on.
    writeFileSync(sys(FILES.command), rewrite(FIREWALL_COMMAND));
    chmodSync(sys(FILES.command), 0o755);
    const none = firewallCommand(["status"]);
    expect(none.status, none.out).toBe(0);
    expect(none.out).toBe("Aethera's firewall is not on here.\n");

    // On 100 s ago: the rollback, 120 s after, comes in about 20 s.
    const at = uptime() - 100 * SECONDS;
    on(at);
    const appliedAt = JSON.parse(readFileSync(path.join(fwDir(), "status.json"), "utf-8")).appliedAt;
    expect(appliedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const before = files();
    const status = firewallCommand(["status"]);
    expect(status.status, status.out).toBe(0);
    const shown = status.out.match(
      new RegExp(
        `^Aethera's firewall: on\nOpen for Aethera's servers: 25565/tcp\nSSH: ${ssh}/tcp\nLast change: ${appliedAt}\n${FILTERED}\n${TIMER("active")}\n` +
          `${WAITING}\nWithout it, the firewall is turned off again in about (\\d+) s\\.\n$`,
      ),
    );
    expect(shown, status.out).not.toBeNull();
    expect(Number(shown?.[1])).toBeLessThanOrEqual(20);
    expect(Number(shown?.[1])).toBeGreaterThanOrEqual(Math.floor((at + 120 * SECONDS - uptime()) / SECONDS));
    // It changes nothing.
    expect(changes(status.calls)).toEqual([]);
    expect(status.calls).not.toMatch(CHANGES);
    expect(files()).toEqual(before);

    // Docker's traffic that would not pass through the block.
    const bypassed = firewallCommand(["status"], { STUB_iptables_NO_FORWARD: "1" });
    expect(bypassed.status, bypassed.out).toBe(0);
    expect(bypassed.out).toContain(
      "Last change: " + appliedAt + "\nDocker's published ports: NOT filtered: iptables: FORWARD does not pass through DOCKER-USER\n",
    );

    // Past its time, the rollback may still be about to run.
    wentOn(uptime() - 200 * SECONDS);
    expect(firewallCommand(["status"]).out).toContain(`${WAITING}\nWithout it, the firewall is turned off again any moment now.\n`);

    // Confirmed, ufw off, and the sync's last error.
    rmSync(path.join(fw.dir, "armed"));
    rmSync(path.join(fw.dir, "ufw-stub", "active"));
    const written = JSON.parse(readFileSync(path.join(fwDir(), "status.json"), "utf-8"));
    writeFileSync(path.join(fwDir(), "status.json"), JSON.stringify({ ...written, error: "ports.json is not a list of ports" }));
    const off = firewallCommand(["status"]);
    expect(off.status, off.out).toBe(0);
    expect(off.out).toBe(
      `Aethera's firewall: off (ufw is inactive)\nOpen for Aethera's servers: 25565/tcp\nSSH: ${ssh}/tcp\nLast change: ${appliedAt}\nError: ports.json is not a list of ports\n${FILTERED}\n${TIMER("active")}\n`,
    );
    // The timer stopped.
    rmSync(path.join(fw.dir, "status-timer"));
    expect(firewallCommand(["status"]).out).toContain(`\n${FILTERED}\n${TIMER("inactive")}\n`);

    // The command is root's.
    const user = firewallCommand(["status"], { STUB_UID: "1000" });
    expect(user.status).toBe(1);
    expect(user.out).toBe("aethera-firewall must run as root: sudo aethera-firewall status\n");
    expect(user.calls).not.toMatch(/^(ufw|systemctl) /m);
  });

  it("prints the usage and exits 2 for an unknown verb", async () => {
    on(uptime() - 100 * SECONDS);
    for (const args of [
      [],
      ["nonsense"],
      ["status", "now"],
      ["confirm", "--yes"],
      ["off", "--now"],
      ["off", "--rollback", "x"],
      ["off", "--restarted"],
      ["off", "--restarted", "--rollback"],
      ["off", "--rollback", "--restarted", "x"],
      ["--rollback"],
    ]) {
      const { status, out, calls } = await firewallCommandFrom("sshd", args);
      expect(status, args.join(" ")).toBe(2);
      expect(out, args.join(" ")).toBe(`${USAGE}\n`);
      expect(calls, args.join(" ")).toBe("");
    }
    expect(armed()).toBe(true);
  });

  // ── The owner's rules that would shut SSH out ─────────────────────────────

  it("refuses --firewall, before anything changes, while the owner has a deny or reject rule for an SSH port", () => {
    ready();
    const env = { ...node(), STUB_SSH_PORTS: "22 2222" };
    for (const rule of ["ufw deny 22/tcp", "ufw reject 2222", "ufw deny log-all 22/tcp comment 'no ssh'", "ufw reject in 2222/tcp"]) {
      const rules = `ufw allow 80/tcp\n${rule}\nufw allow 2222/tcp\n`;
      ufwStub({ rules });
      const before = files();
      const { status, out, calls } = run(["--firewall"], env);
      expect(status, rule).not.toBe(0);
      expect(out, rule).toContain(`ufw has a rule of yours that would shut SSH out: ${rule}. Remove it first, then run --firewall again.`);
      expect(calls, rule).not.toMatch(CHANGES);
      expect(files(), rule).toEqual(before);
      expect(ufwState().rules, rule).toBe(rules);
    }

    // In one command with --token too, before Docker or the runner.
    ufwStub({ rules: "ufw deny 22/tcp\n" });
    const install = run([...fw.good(), "--firewall"]);
    expect(install.status).not.toBe(0);
    expect(install.out).toContain("ufw has a rule of yours that would shut SSH out: ufw deny 22/tcp.");
    expect(install.calls).not.toMatch(CHANGES);
  });

  it("turns on beside the owner's allow and limit rules for SSH, and a deny or reject for anything else", () => {
    ready();
    const rules = [
      "ufw allow 22/tcp",
      "ufw limit 2222/tcp",
      "ufw deny 2223/tcp",
      "ufw deny 220/tcp",
      "ufw reject 22/udp",
      "ufw deny out 22/tcp",
      "ufw deny from 203.0.113.9 to any port 22",
      "",
    ].join("\n");
    ufwStub({ rules });
    const { status, out } = run(["--firewall"], { ...node(), STUB_SSH_PORTS: "22 2222" });
    expect(status, out).toBe(0);
    expect(out).toContain("The firewall is on.");
    expect(ufwState().rules).toBe(rules);
  });
});
