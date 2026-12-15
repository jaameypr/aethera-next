import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { installScript } from "@/lib/nodes/install-script";
import { FIREWALL_SYNC } from "@/lib/nodes/firewall-sync";
import { FIREWALL_COMMAND } from "@/lib/nodes/install-firewall-command";
import { FIREWALL_FUNCTIONS } from "@/lib/nodes/install-firewall-sh";

// The install script, run by `sh` with uname, id and docker stood in for:
// what it refuses, and what it asks Docker to do. The real thing on a fresh
// Debian and Ubuntu: install-distros.docker.test.ts, on the node harness.
// Its firewall part, run: install-firewall.test.ts.

const IMAGE = `ghcr.io/jaameypr/aethera-runner:1.2.3@sha256:${"b".repeat(64)}`;
const TOKEN = "A".repeat(43);
const script = installScript({ panelUrl: "https://panel.example.com", runnerImage: IMAGE });

/** The system paths the firewall touches, by the constant each is in. */
const SYSTEM_PATHS: [string, string][] = [
  ["UFW_DIR", "/etc/ufw"],
  ["UFW_DEFAULTS", "/etc/default/ufw"],
  ["UNIT_DIR", "/etc/systemd/system"],
  ["LIB_DIR", "/usr/local/lib/aethera"],
  ["SBIN_DIR", "/usr/local/sbin"],
  ["FW_STATE_DIR", "/var/lib/aethera/firewall"],
  ["SSHD_RUN_DIR", "/run/sshd"],
  ["SSHD_FALLBACK", "/usr/sbin/sshd"],
  ["KERNEL_IPV6", "/proc/sys/net/ipv6"],
];

/** The scripts the installer writes out through quoted heredocs, by the line that ends each. */
const HEREDOCS: [string, string][] = [
  ["AETHERA_FIREWALL_SYNC", FIREWALL_SYNC],
  ["AETHERA_FIREWALL_COMMAND", FIREWALL_COMMAND],
];

describe("the install script's values", () => {
  it("takes no value that could end its quotes", () => {
    expect(() => installScript({ panelUrl: "https://x.example.com/'; rm -rf /", runnerImage: IMAGE })).toThrow();
    expect(() => installScript({ panelUrl: "https://x.example.com", runnerImage: "x$(id)" })).toThrow();
  });

  it("the header names --firewall and --firewall-off", () => {
    const header = script.slice(0, script.indexOf("\nset -eu\n"));
    expect(header).toMatch(/^# {3}--firewall {2,}\S/m);
    expect(header).toMatch(/^# {3}--firewall-off {2,}\S/m);
    expect(header).toContain("| sudo sh -s -- --firewall\n");
    expect(header).toContain("| sudo sh -s -- --firewall-off\n");
    expect(header).toContain("\n# It changes no firewall rule unless --firewall is given.");
    expect(header).not.toContain("It changes no firewall rule.");
  });

  it("writes the sync and the command through quoted heredocs, each as it is", () => {
    for (const [end, text] of HEREDOCS) {
      // No line of the script ends its heredoc early.
      expect(text.split("\n"), end).not.toContain(end);
      const start = script.indexOf(`<<'${end}'`);
      expect(start, end).toBeGreaterThan(-1);
      expect(script.indexOf(`<<'${end}'`, start + 1), end).toBe(-1);
      const from = script.indexOf("\n", start) + 1;
      expect(script.slice(from, script.indexOf(`\n${end}\n`, from) + 1), end).toBe(text);
    }
  });

  it("each system path appears once in each script, in its constant", () => {
    const count = (text: string, part: string) => text.split(part).length - 1;
    // The installer, less the scripts it writes out: each of them, as NAME=path.
    const installer = HEREDOCS.reduce(
      (text, [end]) => text.replace(new RegExp(`(<<'${end}'[^\\n]*\\n)[\\s\\S]*?\\n(${end}\\n)`), "$1$2"),
      script,
    );
    expect(installer.length).toBe(script.length - FIREWALL_SYNC.length - FIREWALL_COMMAND.length);
    for (const [name, at] of SYSTEM_PATHS) {
      expect(count(installer, at), at).toBe(1);
      expect(installer).toContain(`\n${name}=${at}\n`);
    }
    // The sync: the three it uses, as NAME = "path".
    expect(SYSTEM_PATHS.filter(([, at]) => FIREWALL_SYNC.includes(at)).map(([name]) => name)).toEqual([
      "UFW_DIR",
      "FW_STATE_DIR",
      "KERNEL_IPV6",
    ]);
    for (const [name, at] of SYSTEM_PATHS.filter(([, p]) => FIREWALL_SYNC.includes(p))) {
      expect(count(FIREWALL_SYNC, at), at).toBe(1);
      expect(FIREWALL_SYNC).toContain(`\n${name} = "${at}"\n`);
    }
    // The command: the five it uses, as NAME=path.
    expect(SYSTEM_PATHS.filter(([, at]) => FIREWALL_COMMAND.includes(at)).map(([name]) => name)).toEqual([
      "UFW_DEFAULTS",
      "UNIT_DIR",
      "LIB_DIR",
      "SBIN_DIR",
      "FW_STATE_DIR",
    ]);
    for (const [name, at] of SYSTEM_PATHS.filter(([, p]) => FIREWALL_COMMAND.includes(p))) {
      expect(count(FIREWALL_COMMAND, at), at).toBe(1);
      expect(FIREWALL_COMMAND).toContain(`\n${name}=${at}\n`);
    }
    // The firewall's part of the installer and the command name no other path
    // of the system: what they say or run is built from the constants
    // (/dev/null, /proc and the command's #!/bin/sh aside).
    for (const text of [FIREWALL_FUNCTIONS, FIREWALL_COMMAND.replace(/^#!\/bin\/sh\n/, "")]) {
      const rest = text
        .split("\n")
        .filter((line) => !/^[A-Z_]+=\//.test(line))
        .join("\n")
        .replaceAll("/dev/null", "")
        .replace(/\/proc\/[\w./-]*/g, "");
      expect(rest).not.toMatch(/(^|[\s"'=(])\/[a-z]/m);
    }
  });

  // Read, not run, so it holds on every system; the run below is Linux only.
  it("removes aethera-router only in the branch for Aethera's router label, and routing networks only by their labels", () => {
    const start = script.indexOf("uninstall_runner() {");
    const uninstall = script.slice(start, script.indexOf("\n}\n", start));
    expect(uninstall).toContain(
      `router=$(docker inspect --type container -f 'found {{index .Config.Labels "aethera.type"}}' "$ROUTER_NAME" 2>/dev/null || true)`,
    );
    const removals = uninstall.split("\n").filter((line) => /docker (rm|container rm|kill|stop)\b.*ROUTER_NAME/.test(line));
    expect(removals.map((line) => line.trim())).toEqual([
      `"found router") docker rm -f "$ROUTER_NAME" >/dev/null || fail "Could not remove the hostname router $ROUTER_NAME" ;;`,
    ]);
    // Every network it removes comes from a list Docker filtered by one of the two labels.
    const lists = uninstall.match(/docker network ls[^\n]*/g) ?? [];
    expect(lists).toEqual([
      "docker network ls --filter label=aethera.type=route-net --format '{{.Name}}') \\",
      "docker network ls --filter label=aethera.type=router-net --format '{{.Name}}'); do",
    ]);
    expect(uninstall.match(/docker network rm[^\n]*/g)).toEqual([
      'docker network rm "$network" >/dev/null || fail "Could not remove the routing network $network"',
    ]);
  });
});

const shell = process.platform === "linux" && spawnSync("sh", ["-c", "true"]).status === 0;

describe.skipIf(!shell)("the install script, run", () => {
  let dir: string;
  let bin: string;
  let bare: string;
  const log = () => (existsSync(path.join(dir, "docker.log")) ? readFileSync(path.join(dir, "docker.log"), "utf-8") : "");

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "aethera-install-"));
    bin = path.join(dir, "bin");
    bare = path.join(dir, "bare");
    mkdirSync(bin);
    mkdirSync(bare);
    const stub = (name: string, body: string, into = [bin, bare]) => {
      for (const d of into) {
        writeFileSync(path.join(d, name), `#!/bin/sh\n${body}\n`);
        chmodSync(path.join(d, name), 0o755);
      }
    };
    stub("uname", 'case "$1" in -s) echo "${STUB_UNAME_S:-Linux}" ;; -m) echo "${STUB_UNAME_M:-x86_64}" ;; -n) echo "${STUB_UNAME_N-node-one.example}" ;; esac');
    stub("id", 'echo "${STUB_UID:-0}"');
    stub("sleep", "true");
    // get.docker.com, when a test lets it: it "installs" a Docker that answers
    // only after it was started, and only on the third question.
    stub(
      "curl",
      [
        'echo "curl $*" >> "$STUB_DIR/docker.log"',
        'case "$*" in *get.docker.com*) [ -n "${STUB_GET_DOCKER:-}" ] || exit 1 ;; *) exit 1 ;; esac',
        'echo "cp \\"$STUB_DIR/docker-late\\" \\"$STUB_DIR/bare/docker\\""',
      ].join("\n"),
    );
    stub(
      "docker-late",
      [
        'echo "docker $*" >> "$STUB_DIR/docker.log"',
        'case "$1" in',
        '  info) n=$(cat "$STUB_DIR/info-count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$STUB_DIR/info-count"',
        '    [ -f "$STUB_DIR/started" ] && [ "$n" -ge 3 ] ;;',
        '  volume) exit 1 ;;',
        '  inspect) echo "running 0" ;;',
        '  *) exit 0 ;;',
        "esac",
      ].join("\n"),
      [dir],
    );
    // A machine without systemd: Docker's own init script starts it.
    stub("service", 'echo "service $*" >> "$STUB_DIR/docker.log"; [ "$1 $2" = "docker start" ] && : > "$STUB_DIR/started"', [bare]);
    stub(
      "docker",
      [
        'echo "docker $* TOKEN_ENV=${AETHERA_INSTALL_TOKEN:+set}" >> "$STUB_DIR/docker.log"',
        'case "$1" in',
        '  info) exit 0 ;;',
        '  ps) case "$*" in *--filter*) [ -z "${STUB_PS_FAIL:-}" ] || exit 1; printf "%b" "${STUB_SERVERS:-}" ;; *) printf "%b" "${STUB_PS:-}" ;; esac ;;',
        '  volume) [ -n "${STUB_VOLUME:-}" ] ;;',
        // The runner's container, when a test has one: its image, its settings, a helper under way.
        '  inspect) case "$*" in',
        // A container named aethera-router, when a test has one: its aethera.type label.
        '    *Config.Labels*) [ -n "${STUB_ROUTER+x}" ] && echo "found ${STUB_ROUTER}" ;;',
        '    *State.Running*) [ -n "${STUB_HELPER:-}" ] && echo true ;;',
        '    *Config.Image*) [ -n "${STUB_RUNNER:-}" ] && echo "${STUB_RUNNER_IMAGE:-ghcr.io/jaameypr/aethera-runner@sha256:0000}" ;;',
        '    *Config.Env*" aethera-runner") [ -n "${STUB_RUNNER:-}" ] && printf "PATH=/bin\\nAETHERA_DATA_DIR=%s\\nAETHERA_BACKUP_DIR=%s\\n${STUB_RUNNER_HARDENING:+AETHERA_SERVER_HARDENING=$STUB_RUNNER_HARDENING\\n}" "${STUB_DATA:-}" "${STUB_BACKUP:-}" ;;',
        // A server's container: its env turns autopause on when the test names it in STUB_AUTOPAUSE.
        '    *Config.Env*) eval "last=\\${$#}"; case " ${STUB_AUTOPAUSE:-} " in *" $last "*) printf "PATH=/bin\\nENABLE_AUTOPAUSE=${STUB_AUTOPAUSE_VALUE:-TRUE}\\n" ;; *) printf "PATH=/bin\\nTYPE=PAPER\\n" ;; esac ;;',
        '    *-f*) echo "running 0" ;;',
        '    *) [ -n "${STUB_RUNNER:-}" ] ;;',
        '  esac ;;',
        '  run) case "$*" in *" enroll "*) echo "[aethera] Enrolled as node x."; echo "[aethera] Key fingerprint: SHA256:${STUB_FP:-AbC_d-9}" ;; *" update-helper "*) exit "${STUB_HELPER_EXIT:-0}" ;; esac ;;',
        // The networks, when a test has some ("<name> <aethera.type>" a line): all, or those of the label asked for.
        '  network) case "$*" in',
        '    "network ls "*) want=$(printf "%s" "$*" | sed -n "s/.*label=aethera\\.type=\\([a-z-]*\\).*/\\1/p")',
        '      printf "%b" "${STUB_NETS:-}" | while read -r name type; do',
        '        if [ -z "$want" ] || [ "$type" = "$want" ]; then echo "$name"; fi',
        '      done ;;',
        '  esac ;;',
        '  *) exit 0 ;;',
        "esac",
      ].join("\n"),
      [bin],
    );
    // A PATH without Docker, with what the script needs besides.
    for (const tool of ["grep", "mkdir", "dirname", "basename", "sh", "cat", "cp"]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`]).stdout.toString().trim();
      symlinkSync(found, path.join(bare, tool));
    }
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function run(args: string[], env: Record<string, string> = {}, withDocker = true) {
    rmSync(path.join(dir, "docker.log"), { force: true });
    // Without a controlling terminal, as under curl | sudo sh on a machine nobody watches.
    const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout.toString().trim();
    const sh = where("sh");
    const setsid = where("setsid");
    const command = setsid || sh;
    const argv = [...(setsid ? [sh] : []), "-s", "--", ...args];
    const res = spawnSync(command, argv, {
      input: script,
      env: {
        PATH: withDocker ? `${bin}:/usr/bin:/bin` : bare,
        STUB_DIR: dir,
        ...env,
      } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  const dataDir = () => path.join(dir, "srv", "run");
  const backupDir = () => path.join(dir, "srv", "backup");
  const good = () => ["--token", TOKEN, "--data-dir", dataDir(), "--backup-dir", backupDir()];

  it.each([
    ["a user who is not root", { STUB_UID: "1000" }, /as root/],
    ["a machine that is not Linux", { STUB_UNAME_S: "Darwin" }, /runs Linux/],
    ["a machine that is neither amd64 nor arm64", { STUB_UNAME_M: "s390x" }, /amd64 or arm64/],
    ["the panel's own machine", { STUB_PS: "aethera-app ghcr.io/jaameypr/aethera-next:1.2.3\\n" }, /runs the Aethera panel/],
    ["a machine with a runner installed before", { STUB_VOLUME: "1" }, /installed on this machine before/],
  ])("refuses %s", (_what, env, message) => {
    const { status, out } = run(good(), env);
    expect(status).not.toBe(0);
    expect(out).toMatch(message);
    expect(log()).not.toMatch(/docker (pull|run)/);
  });

  it.each([
    ["no token", ["--data-dir", "/srv/x"]],
    ["a token that is no token", ["--token", "abc"]],
    ["a relative directory", ["--token", TOKEN, "--data-dir", "srv/run"]],
    ["a directory with a space", ["--token", TOKEN, "--data-dir", "/srv/my run"]],
    ["a directory that climbs", ["--token", TOKEN, "--data-dir", "/srv/../etc/x"]],
    ["the same directory twice", ["--token", TOKEN, "--data-dir", "/srv/a", "--backup-dir", "/srv/a"]],
    ["backups inside the data directory", ["--token", TOKEN, "--data-dir", "/srv/a", "--backup-dir", "/srv/a/backup"]],
    ["data inside the backup directory", ["--token", TOKEN, "--data-dir", "/srv/b/run", "--backup-dir", "/srv/b"]],
    ...[
      "/usr/local/aethera",
      "/opt",
      "/opt/aethera",
      "/root/aethera",
      "/home",
      "/var",
      "/var/lib",
      "/var/lib/docker",
      "/var/lib/docker/volumes/x",
      "/var/lib/aethera-runner",
      "/var/lib/containerd/x",
      "/bin/x",
      "/lib",
    ].map((folder) => [`the system's folder ${folder}`, ["--token", TOKEN, "--data-dir", folder]] as [string, string[]]),
    ...["/var/lib/docker", "/home", "/var"].map(
      (folder) => [`the backups in ${folder}`, ["--token", TOKEN, "--backup-dir", folder]] as [string, string[]],
    ),
    ["an option it does not know", ["--token", TOKEN, "--privileged"]],
  ])("refuses %s", (_what, args) => {
    const { status } = run(args);
    expect(status).not.toBe(0);
    expect(log()).not.toMatch(/docker (pull|run)/);
  });

  it.each([["/home/aethera/run", "/home/aethera/backup"], ["/srv/aethera", "/mnt/backup/aethera"], ["/var/aethera/run", "/data/backup"]])(
    "takes %s and %s as the data and the backup directory",
    (data, backup) => {
      // It gets past the folder checks to the next one, and makes no folder
      // outside the test's own.
      const parsed = run(["--token", TOKEN, "--data-dir", data, "--backup-dir", backup], {
        STUB_PS: "aethera-app ghcr.io/jaameypr/aethera-next:1\n",
      });
      expect(parsed.out).toMatch(/runs the Aethera panel/);
    },
  );

  describe("updating the runner (--update)", () => {
    it("refuses without a runner, with an option of the install, and with --purge", () => {
      for (const [args, env, message] of [
        [["--update"], {}, /no runner on this machine to update/],
        [["--update", "--token", TOKEN], { STUB_RUNNER: "1" }, /--token is for installing/],
        [["--update", "--purge"], { STUB_RUNNER: "1" }, /--purge goes with --uninstall only/],
        [["--update", "--uninstall"], { STUB_RUNNER: "1" }, /Give one of --update, --uninstall and --firewall-off/],
        [["--update"], { STUB_RUNNER: "1", STUB_HELPER: "1" }, /under way/],
      ] as [string[], Record<string, string>, RegExp][]) {
        const { status, out } = run(args, env);
        expect(status).not.toBe(0);
        expect(out).toMatch(message);
        expect(log()).not.toMatch(/docker (pull|run)/);
      }
    });

    it("pulls the panel's image and lets its helper replace the runner; no server is touched", () => {
      const { status, out } = run(["--update"], { STUB_RUNNER: "1", STUB_SERVERS: "abc123\n" });
      expect(out).toMatch(/servers keep running/);
      expect(status).toBe(0);
      const calls = log();
      expect(calls).toContain(`docker pull ${IMAGE}`);
      expect(calls).toMatch(
        new RegExp(
          `docker run --rm --name aethera-runner-update --label aethera.type=runner-update --network none ` +
            `-v /var/run/docker.sock:/var/run/docker.sock -v aethera-runner:/var/lib/aethera-runner ` +
            `${IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} update-helper --container aethera-runner --image `,
        ),
      );
      expect(calls).not.toMatch(/docker (stop|rm -f abc123|volume rm)/);
    });

    it("does nothing when the runner runs that image already", () => {
      const { status, out } = run(["--update"], { STUB_RUNNER: "1", STUB_RUNNER_IMAGE: `ghcr.io/jaameypr/aethera-runner@${IMAGE.split("@")[1]}` });
      expect(status).toBe(0);
      expect(out).toMatch(/runs .* already/);
      expect(log()).not.toMatch(/docker (pull|run)/);
    });

    it("says the runner from before runs again when the helper failed", () => {
      const { status, out } = run(["--update"], { STUB_RUNNER: "1", STUB_HELPER_EXIT: "1" });
      expect(status).not.toBe(0);
      expect(out).toMatch(/runner from before runs again/);
    });
  });

  describe("removing the runner (--uninstall)", () => {
    const folders = () => {
      const data = path.join(dir, "node", "run");
      const backup = path.join(dir, "node", "backup");
      mkdirSync(data, { recursive: true });
      mkdirSync(backup, { recursive: true });
      writeFileSync(path.join(data, "world.dat"), "x");
      return { data, backup, env: { STUB_RUNNER: "1", STUB_VOLUME: "1", STUB_DATA: data, STUB_BACKUP: backup, STUB_SERVERS: "abc123\ndef456\n" } };
    };

    it("asks first, and removes nothing when there is nobody to ask", () => {
      const { data, env } = folders();
      const { status, out } = run(["--uninstall"], env);
      expect(status).not.toBe(0);
      expect(out).toMatch(/nobody to ask/);
      expect(log()).not.toMatch(/docker (rm|volume rm)/);
      expect(existsSync(path.join(data, "world.dat"))).toBe(true);
    });

    it("removes the runner, its key and the servers' containers, and leaves their files", () => {
      const { data, env } = folders();
      const { status, out } = run(["--uninstall", "--yes"], env);
      expect(status).toBe(0);
      expect(out).toMatch(/files stay/);
      const calls = log();
      for (const removed of ["rm -f aethera-runner-update", "rm -f aethera-runner ", "rm -f aethera-runner-old", "rm -f abc123", "rm -f def456", "volume rm aethera-runner"]) {
        expect(calls).toContain(`docker ${removed}`);
      }
      expect(existsSync(path.join(data, "world.dat"))).toBe(true);
    });

    it("deletes the data and the backup directory with --purge", () => {
      const { data, backup, env } = folders();
      const { status, out } = run(["--uninstall", "--purge", "--yes"], env);
      expect(status).toBe(0);
      expect(out).toMatch(/Deleted/);
      expect(existsSync(data)).toBe(false);
      expect(existsSync(backup)).toBe(false);
    });

    it("removes the router and every routing network after the servers' containers", () => {
      const { env } = folders();
      const { status } = run(["--uninstall", "--yes"], {
        ...env,
        STUB_ROUTER: "router",
        STUB_NETS: "aethera-route-p1 route-net\naethera-route-p2 route-net\naethera-router-net router-net\nbridge\n",
      });
      expect(status).toBe(0);
      const calls = log().split("\n");
      const at = (call: string) => calls.findIndex((line) => line.startsWith(`docker ${call}`));
      expect(calls.some((line) => /^docker network ls .*label=aethera\.type=route-net/.test(line))).toBe(true);
      expect(calls.some((line) => /^docker network ls .*label=aethera\.type=router-net/.test(line))).toBe(true);
      const servers = Math.max(at("rm -f abc123"), at("rm -f def456"));
      for (const removed of [
        "rm -f aethera-router ",
        "network rm aethera-route-p1 ",
        "network rm aethera-route-p2 ",
        "network rm aethera-router-net ",
      ]) {
        expect(at(removed), removed).toBeGreaterThan(servers);
      }
      expect(at("network rm bridge")).toBe(-1);
    });

    it("leaves a container named aethera-router that is not Aethera's alone, and says so, and networks without Aethera's labels too", () => {
      const { env } = folders();
      for (const label of ["", "minecraft", "something-else"]) {
        const { status, out } = run(["--uninstall", "--yes"], {
          ...env,
          STUB_ROUTER: label,
          STUB_NETS: "aethera-route-p1 route-net\naethera-route-x\naethera-router-net other\n",
        });
        expect(status, out).toBe(0);
        expect(out).toContain("The container aethera-router is not Aethera's router: it is left alone.");
        const calls = log();
        expect(calls).not.toMatch(/docker rm -f aethera-router /);
        expect(calls).toContain("docker network rm aethera-route-p1 ");
        expect(calls).not.toContain("network rm aethera-route-x");
        expect(calls).not.toContain("network rm aethera-router-net");
      }
      // No container of that name: nothing to say.
      expect(run(["--uninstall", "--yes"], env).out).not.toContain("aethera-router");
    });

    it("refuses --purge when the runner does not say its folders, or names a system folder", () => {
      const missing = run(["--uninstall", "--purge", "--yes"], { STUB_RUNNER: "1", STUB_VOLUME: "1" });
      expect(missing.status).not.toBe(0);
      expect(missing.out).toMatch(/does not say its data and backup directories/);
      const system = run(["--uninstall", "--purge", "--yes"], { STUB_RUNNER: "1", STUB_DATA: "/var/lib/docker", STUB_BACKUP: "/srv/b" });
      expect(system.status).not.toBe(0);
      expect(log()).not.toMatch(/docker (rm|volume rm)/);
    });

    it("refuses on the panel's own machine, whose servers are the panel's", () => {
      const { env } = folders();
      const { status, out } = run(["--uninstall", "--yes"], { ...env, STUB_PS: "aethera-app ghcr.io/jaameypr/aethera-next:1.3.0\n" });
      expect(status).not.toBe(0);
      expect(out).toMatch(/runs the Aethera panel/);
      expect(log()).not.toMatch(/docker (rm|volume rm)/);
    });
  });

  it("ends with the node key's fingerprint, as the panel shows it", () => {
    const { status, out } = run(good());
    expect(status).toBe(0);
    const last = out.trim().split("\n").slice(-2).join("\n");
    expect(last).toMatch(/fingerprint SHA256:AbC_d-9\b/);
  });

  it.each([["my_host"], [""], ["-x"], ["a".repeat(64)]])("enrolls without a host name when the machine's (%j) is not one", (name) => {
    const { status } = run(good(), { STUB_UNAME_N: name });
    expect(status).toBe(0);
    const enroll = log().split("\n").find((l) => l.includes(" enroll "))!;
    expect(enroll).not.toContain("--hostname");
  });

  it("does not install Docker unasked when there is nobody to ask", () => {
    const { status, out } = run(good(), {}, false);
    expect(status).not.toBe(0);
    expect(out).toMatch(/nobody to ask/);
    expect(log()).not.toMatch(/curl/);
  });

  it("installs Docker when it may, starts it without systemd, and waits until it answers", () => {
    try {
      const { status, out } = run([...good(), "--yes"], { STUB_GET_DOCKER: "1" }, false);
      expect(out).toMatch(/The runner runs/);
      expect(status).toBe(0);
      const lines = log().split("\n");
      expect(lines).toContain("curl -fsSL https://get.docker.com");
      expect(lines).toContain("service docker start");
      expect(lines.filter((l) => l === "docker info").length).toBeGreaterThanOrEqual(3);
      expect(lines.some((l) => l.startsWith("docker run -d"))).toBe(true);
    } finally {
      for (const f of ["bare/docker", "started", "info-count"]) rmSync(path.join(dir, f), { force: true });
    }
  });

  it("enrolls with the token out of sight and starts the runner with no published port", () => {
    const { status, out } = run(good());
    expect(out).toMatch(/The runner runs/);
    expect(status).toBe(0);
    expect(existsSync(dataDir())).toBe(true);
    expect(existsSync(backupDir())).toBe(true);

    const lines = log().split("\n");
    expect(lines).toContain(`docker pull ${IMAGE} TOKEN_ENV=`);
    const enroll = lines.find((l) => l.includes(" enroll "))!;
    expect(enroll).toBe(
      `docker run --rm --hostname=node-one.example -v aethera-runner:/var/lib/aethera-runner -e AETHERA_INSTALL_TOKEN ${IMAGE} enroll --panel https://panel.example.com TOKEN_ENV=set`,
    );
    expect(log()).not.toContain(TOKEN);

    const start = lines.find((l) => l.startsWith("docker run -d"))!;
    expect(start).toContain("--restart unless-stopped");
    expect(start).toContain("-v /var/run/docker.sock:/var/run/docker.sock");
    expect(start).toContain(`-v ${dataDir()}:${dataDir()}`);
    expect(start).toContain(`-v ${backupDir()}:${backupDir()}`);
    expect(start).toContain(`${IMAGE} run`);
    expect(start).not.toMatch(/ -p | --publish|--network|--privileged|--net=/);
  });

  it("gives the runner the images allowed on this node besides itzg/minecraft-server", () => {
    const { status } = run([...good(), "--allowed-images", "ghcr.io/me/mc,registry.example.com:5000/me/mc"]);
    expect(status).toBe(0);
    const start = log().split("\n").find((l) => l.startsWith("docker run -d"))!;
    expect(start).toContain("-e AETHERA_ALLOWED_IMAGES=ghcr.io/me/mc,registry.example.com:5000/me/mc");

    const bad = run([...good(), "--allowed-images", "x;id"]);
    expect(bad.status).not.toBe(0);
    expect(bad.out).toMatch(/--allowed-images/);
  });

  it("gives the runner the pids limit of hardened servers (--pids-limit), checked as the panel does (#132)", () => {
    expect(run([...good(), "--pids-limit", "8192"]).status).toBe(0);
    const start = log().split("\n").find((l) => l.startsWith("docker run -d"))!;
    expect(start).toContain("-e AETHERA_SERVER_PIDS_LIMIT=8192");
    // Without it, the runner keeps its default of 4096.
    expect(run(good()).status).toBe(0);
    expect(log()).not.toContain("AETHERA_SERVER_PIDS_LIMIT");
    // The bounds themselves are taken.
    for (const edge of ["256", "4194304"]) {
      expect(run([...good(), "--pids-limit", edge]).status, edge).toBe(0);
      expect(log()).toContain(`-e AETHERA_SERVER_PIDS_LIMIT=${edge}`);
    }
    // Out of range or not a number: not used (the default stays), with a warning, and the install goes on.
    for (const bad of ["255", "4194305", "lots", "-1", "8192;id", "1e4", "99999999"]) {
      const res = run([...good(), "--pids-limit", bad]);
      expect(res.status, bad).toBe(0);
      expect(res.out, bad).toMatch(/--pids-limit .* is not a whole number from 256 to 4194304: the default, 4096, is used/);
      expect(log(), bad).not.toContain("AETHERA_SERVER_PIDS_LIMIT");
    }
  });

  it("gives the runner the range its routing networks are cut from (AETHERA_ROUTING_SUBNET)", () => {
    expect(run([...good(), "--routing-subnet", "10.50.0.0/16"]).status).toBe(0);
    const start = log().split("\n").find((l) => l.startsWith("docker run -d"))!;
    expect(start).toContain("-e AETHERA_ROUTING_SUBNET=10.50.0.0/16");
    // Without it, the runner keeps its default.
    expect(run(good()).status).toBe(0);
    expect(log()).not.toContain("AETHERA_ROUTING_SUBNET");

    // What the runner takes as well: on its boundary, each part at most 255.
    expect(run([...good(), "--routing-subnet", "172.16.4.0/22"]).status).toBe(0);

    for (const range of [
      "10.0.0.0/8",
      "10.213.0.0/23",
      "x;id",
      "10.213.5.0/16",
      "10.213.0.4/22",
      "300.0.0.0/16",
      "010.213.0.0/16",
      "10.213.0.0/16\nx",
    ]) {
      const bad = run([...good(), "--routing-subnet", range]);
      expect(bad.status, range).not.toBe(0);
      expect(bad.out).toContain(
        `--routing-subnet takes an IPv4 range from /16 to /22 that starts on its boundary, such as 10.213.0.0/16: ${range}`,
      );
      expect(log()).not.toMatch(/docker (pull|run)/);
    }
  });

  it("hardens the servers' containers unless told not to (AETHERA_SERVER_HARDENING)", () => {
    const startOf = () => log().split("\n").find((l) => l.startsWith("docker run -d"))!;
    expect(run(good()).status).toBe(0);
    expect(startOf()).toContain("-e AETHERA_SERVER_HARDENING=true");
    expect(run([...good(), "--server-hardening"]).status).toBe(0);
    expect(startOf()).toContain("-e AETHERA_SERVER_HARDENING=true");
    expect(run([...good(), "--no-server-hardening"]).status).toBe(0);
    expect(startOf()).toContain("-e AETHERA_SERVER_HARDENING=false");
    expect(startOf()).not.toContain("AETHERA_SERVER_HARDENING=true");
  });

  it("refuses both --server-hardening and --no-server-hardening, and either with --uninstall", () => {
    for (const args of [
      [...good(), "--server-hardening", "--no-server-hardening"],
      ["--uninstall", "--server-hardening"],
      ["--firewall-off", "--no-server-hardening"],
    ]) {
      const { status } = run(args, { STUB_RUNNER: "1" });
      expect(status, args.join(" ")).not.toBe(0);
      expect(log()).not.toMatch(/docker (pull|run|rm)/);
    }
  });

  describe("server hardening turned on or off with --update", () => {
    const SAME = { STUB_RUNNER: "1", STUB_RUNNER_IMAGE: `ghcr.io/jaameypr/aethera-runner@${IMAGE.split("@")[1]}` };
    const helper = () => log().split("\n").find((l) => l.includes(" update-helper ")) ?? "";

    it("replaces the runner with the setting, on the image it runs already", () => {
      expect(run(["--update", "--server-hardening"], { ...SAME, STUB_SERVERS: "aethera-mc-proj-a\n" }).status).toBe(0);
      expect(helper()).toMatch(/update-helper --container aethera-runner --image \S+ --server-hardening on/);

      expect(run(["--update", "--no-server-hardening"], SAME).status).toBe(0);
      expect(helper()).toMatch(/update-helper --container aethera-runner --image \S+ --server-hardening off/);
    });

    it("leaves the setting to the runner without either", () => {
      expect(run(["--update"], { STUB_RUNNER: "1" }).status).toBe(0);
      expect(helper()).not.toContain("--server-hardening");
    });

    it.each(["TRUE", "true", "on", "Yes", "1"])(
      "refuses to turn it on while a server's container has ENABLE_AUTOPAUSE=%s, naming it and the fix",
      (value) => {
        const { status, out } = run(["--update", "--server-hardening"], {
          ...SAME,
          STUB_SERVERS: "aethera-mc-proj-a\naethera-mc-proj-b\n",
          STUB_AUTOPAUSE: "aethera-mc-proj-b",
          STUB_AUTOPAUSE_VALUE: value,
        });
        expect(status).not.toBe(0);
        expect(out).toMatch(/aethera-mc-proj-b/);
        expect(out).not.toMatch(/aethera-mc-proj-a\b/);
        expect(out).toMatch(/remove ENABLE_AUTOPAUSE/i);
        expect(log()).not.toMatch(/docker (pull|run)/);
      },
    );

    it.each(["true", "on", "aus"])(
      "says it is on already and changes nothing when the runner hardens already (AETHERA_SERVER_HARDENING=%s)",
      (value) => {
        const { status, out } = run(["--update", "--server-hardening"], {
          ...SAME,
          STUB_RUNNER_HARDENING: value,
          STUB_SERVERS: "aethera-mc-proj-b\n",
          STUB_AUTOPAUSE: "aethera-mc-proj-b",
        });
        expect(status, out).toBe(0);
        expect(out).toMatch(/already, with server hardening on/);
        expect(out).not.toMatch(/is not turned on/);
        expect(log()).not.toMatch(/docker (pull|run)/);
      },
    );

    it("refuses to turn it on when Docker cannot list the servers' containers, and changes nothing", () => {
      const { status, out } = run(["--update", "--server-hardening"], { ...SAME, STUB_PS_FAIL: "1" });
      expect(status).not.toBe(0);
      expect(out).toMatch(/could not be read/);
      expect(log()).not.toMatch(/docker (pull|run)/);
    });

    it("says that a start or restart from the panel hardens a server, not Docker's own restarts", () => {
      const { status, out } = run(["--update", "--server-hardening"], SAME);
      expect(status, out).toBe(0);
      expect(out).toMatch(/next start or restart from the panel/);
      expect(out).toMatch(/Docker's own restarts/);
    });

    it("turns it off whatever the servers have", () => {
      const { status } = run(["--update", "--no-server-hardening"], {
        ...SAME,
        STUB_SERVERS: "aethera-mc-proj-b\n",
        STUB_AUTOPAUSE: "aethera-mc-proj-b",
      });
      expect(status).toBe(0);
      expect(helper()).toContain("--server-hardening off");
    });
  });
});
