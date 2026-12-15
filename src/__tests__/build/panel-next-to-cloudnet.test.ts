import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// CloudNet runs plugins from the internet (#64). A node the panel installed
// next to itself has walls around it, and "local" in its role. No script
// puts a panel and its database beside any other CloudNet. And nothing on
// the machine names the database's password where every user can read it.

const REPO = path.resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(path.join(REPO, file), "utf-8").replaceAll("\r\n", "\n");
const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout?.toString().trim() ?? "";
const shell = process.platform === "linux" && where("bash") !== "" && where("setsid") !== "";

describe("the database's password", () => {
  it.each(["docker-compose.yml", "docker-compose.prod.yml"])("is in no command %s runs: its health is asked without a login", (file) => {
    const health = read(file).split("    healthcheck:\n").slice(1).map((part) => part.split("\n").filter((line) => /^ {6}/.test(line)).join("\n"));
    const mongo = health.find((one) => one.includes("mongosh"))!;
    // Not on localhost, where MongoDB answers while its first start sets it up.
    expect(mongo).toContain('mongosh --host "$$(hostname)" --quiet --eval "db.adminCommand(\'ping\')"');
    expect(health.join("\n")).not.toMatch(/MONGO_|PASS| -p /);
  });

  it("is in no arguments of the script that moves a panel", () => {
    expect(read("aethera-migrate.sh")).not.toMatch(/mongosh[^\n]* -p |--password/);
    expect(read("aethera-migrate.sh")).toContain("process.env.MONGO_INITDB_ROOT_PASSWORD");
  });
});

describe.skipIf(!shell)("a script that puts a panel on a machine with CloudNet", () => {
  let dir: string;
  const calls = () => (existsSync(path.join(dir, "calls.log")) ? readFileSync(path.join(dir, "calls.log"), "utf-8") : "");
  const at = (file: string) => path.join(dir, "etc", file);

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "aethera-next-to-"));
    mkdirSync(path.join(dir, "bin"));
    const stub = (name: string, body: string) => writeFileSync(path.join(dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    // STUB_PANEL: the panel's container is there already.
    stub("docker", 'echo "docker $*" >> "$STUB_DIR/calls.log"\ncase "$*" in "container inspect aethera-app") [ -n "${STUB_PANEL:-}" ] ;; esac');
    stub("curl", 'echo "curl $*" >> "$STUB_DIR/calls.log"\nexit 22');
    stub("id", '[ "$*" = -u ] && echo 0');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    rmSync(path.join(dir, "etc"), { recursive: true, force: true });
    rmSync(path.join(dir, "calls.log"), { force: true });
    rmSync(path.join(dir, "work"), { recursive: true, force: true });
    for (const folder of ["etc/aethera-runner", "etc/systemd/system", "work"]) mkdirSync(path.join(dir, folder), { recursive: true });
  });

  /** A script of the repository, with the machine's /etc in the test's folder. */
  function run(script: string, args: string[], env: Record<string, string> = {}) {
    const file = path.join(dir, "work", script);
    writeFileSync(file, read(script).replaceAll("/etc/aethera-runner", at("aethera-runner")).replaceAll("/etc/systemd", at("systemd")), { mode: 0o755 });
    const res = spawnSync(where("setsid"), ["-w", "bash", file, ...args], {
      cwd: path.join(dir, "work"),
      env: { PATH: `${dir}/bin:/usr/bin:/bin`, HOME: dir, STUB_DIR: dir, ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 60_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }
  const TEXT = "CloudNet runs on this machine, and nothing would keep it away from the panel and its database.";

  const SCRIPTS: [string, string[]][] = [
    ["install.sh", []],
    ["install.sh", ["--restore", "bundle"]],
    ["run.sh", []],
    ["run.sh", ["up"]],
    ["run.sh", ["start"]],
    ["run.sh", ["rebuild"]],
    ["run.sh", ["restart"]],
  ];
  const NODES: [string, () => void][] = [
    ["a CloudNet node of a panel elsewhere", () => writeFileSync(at("aethera-runner/role"), "cloudnet\n")],
    ["a CloudNet of its owner's", () => writeFileSync(at("systemd/system/cloudnet.service"), "[Service]\n")],
  ];

  for (const [what, make] of NODES) {
    it.each(SCRIPTS)(`${what}: %s %j is refused before anything changes`, (script, args) => {
      make();
      const { status, out } = run(script, args);
      expect(status, out).toBe(1);
      expect(out).toContain(TEXT);
      expect(calls()).not.toMatch(/curl|up -d|restart|pull/);
      expect(existsSync(path.join(dir, "work", ".env"))).toBe(false);
      expect(existsSync(path.join(dir, "work", "aethera"))).toBe(false);
    });
  }

  it("a move refuses it too, also when install.sh is an older one", () => {
    const script = read("aethera-migrate.sh");
    const restore = script.slice(script.indexOf("\ncmd_restore() {"));
    const check = restore.indexOf("! open_cloudnet_here ||");
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(restore.indexOf("docker pull"));
    // The three scripts stand alone, with one and the same question.
    const asks = ["install.sh", "run.sh", "aethera-migrate.sh"].map((file) => /\nopen_cloudnet_here\(\) \{\n[\s\S]*?\n\}\n/.exec(read(file))![0]);
    expect(new Set(asks).size).toBe(1);
  });

  it("with the panel's own node there, which has walls, nothing is refused", () => {
    writeFileSync(at("aethera-runner/role"), "cloudnet\nlocal\n");
    writeFileSync(at("systemd/system/cloudnet.service"), "[Service]\n");
    // On to the download, which the stand-in fails.
    const { out } = run("install.sh", []);
    expect(out).not.toContain("CloudNet runs on this machine");
    expect(calls()).toContain("curl ");
  });

  it("a panel that is there already is told, and can still be updated", () => {
    NODES[1][1]();
    const { out } = run("install.sh", [], { STUB_PANEL: "1" });
    expect(out).toContain("CloudNet runs on this machine, and nothing keeps it away from the panel and its database.");
    expect(calls()).toContain("curl ");
  });

  it.each([["down"], ["logs"], ["status"]])("run.sh %s goes on as before", (what) => {
    NODES[0][1]();
    writeFileSync(path.join(dir, "work", ".env"), "MONGO_PASS=x\n");
    const { status, out } = run("run.sh", [what]);
    expect(status, out).toBe(0);
  });
});
