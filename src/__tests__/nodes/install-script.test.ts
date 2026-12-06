import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { installScript } from "@/lib/nodes/install-script";

// The install script, run by `sh` with uname, id and docker stood in for:
// what it refuses, and what it asks Docker to do. The real thing on a fresh
// Debian and Ubuntu: install-distros.docker.test.ts, on the node harness.

const IMAGE = `ghcr.io/jaameypr/aethera-runner:1.2.3@sha256:${"b".repeat(64)}`;
const TOKEN = "A".repeat(43);
const script = installScript({ panelUrl: "https://panel.example.com", runnerImage: IMAGE });

describe("the install script's values", () => {
  it("takes no value that could end its quotes", () => {
    expect(() => installScript({ panelUrl: "https://x.example.com/'; rm -rf /", runnerImage: IMAGE })).toThrow();
    expect(() => installScript({ panelUrl: "https://x.example.com", runnerImage: "x$(id)" })).toThrow();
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
        '  ps) printf "%b" "${STUB_PS:-}" ;;',
        '  volume) [ -n "${STUB_VOLUME:-}" ] ;;',
        '  inspect) echo "running 0" ;;',
        '  run) case "$*" in *" enroll "*) echo "[aethera] Enrolled as node x."; echo "[aethera] Key fingerprint: SHA256:${STUB_FP:-AbC_d-9}" ;; esac ;;',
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
});
