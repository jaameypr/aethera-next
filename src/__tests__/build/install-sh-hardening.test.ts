import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The panel's installer and server hardening (AETHERA_SERVER_HARDENING): a
// new installation has it on unless the owner says otherwise
// (--no-server-hardening, or AETHERA_SERVER_HARDENING=off in the
// installer's environment); one from before keeps what it had, which is off
// when its .env does not name it. Turning it on for an installation whose
// servers' containers turn the image's autopause on (ENABLE_AUTOPAUSE) is
// refused before anything changes, naming them and the fix.
//
// install.sh runs by bash without a terminal, with docker, curl and openssl
// stood in for: its files come from this checkout.

const REPO = path.resolve(__dirname, "../../..");
const SCRIPT = path.join(REPO, "install.sh");

const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout?.toString().trim() ?? "";
const shell = process.platform === "linux" && where("bash") !== "" && where("setsid") !== "";

describe.skipIf(!shell)("install.sh and server hardening", () => {
  let dir: string;
  let bin: string;
  let target: string;
  const log = () => (existsSync(path.join(dir, "calls.log")) ? readFileSync(path.join(dir, "calls.log"), "utf-8") : "");
  const env = () => readFileSync(path.join(target, ".env"), "utf-8");
  const setting = () => env().split("\n").filter((line) => line.startsWith("AETHERA_SERVER_HARDENING="));

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "aethera-install-sh-"));
    bin = path.join(dir, "bin");
    mkdirSync(bin);
    const stub = (name: string, body: string) => {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    // The files the installer downloads, from this checkout.
    stub(
      "curl",
      [
        'echo "curl $*" >> "$STUB_DIR/calls.log"',
        'out=; url=; while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done',
        'cp "$STUB_REPO/${url##*/}" "$out"',
      ].join("\n"),
    );
    stub("openssl", 'echo 0123456789abcdef0123456789abcdef');
    // The data folders a new .env names are the machine's (/home/.aethera): not made here.
    stub("mkdir", 'case "$*" in */home/.aethera/*) exit 0 ;; esac\nexec /bin/mkdir "$@"');
    // Docker: the servers' containers ("<name>" a line), and which of them turn autopause on.
    stub(
      "docker",
      [
        'echo "docker $*" >> "$STUB_DIR/calls.log"',
        'eval "last=\\${$#}"',
        'case "$1" in',
        '  info) [ -z "${STUB_INFO_FAIL:-}" ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; } ;;',
        '  ps) [ -z "${STUB_PS_FAIL:-}" ] || { echo "permission denied" >&2; exit 1; }; printf "%b" "${STUB_SERVERS:-}" ;;',
        '  inspect) case " ${STUB_AUTOPAUSE:-} " in',
        '    *" $last "*) printf "PATH=/usr/bin\\nENABLE_AUTOPAUSE=${STUB_AUTOPAUSE_VALUE:-TRUE}\\nTYPE=PAPER\\n" ;;',
        '    *) printf "PATH=/usr/bin\\nTYPE=PAPER\\n" ;;',
        '  esac ;;',
        '  *) exit 0 ;;',
        "esac",
      ].join("\n"),
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  beforeEach(() => {
    target = path.join(dir, `install-${Math.random().toString(36).slice(2)}`);
    rmSync(path.join(dir, "calls.log"), { force: true });
  });

  function run(args: string[] = [], extra: Record<string, string> = {}) {
    const res = spawnSync(where("setsid"), ["-w", "bash", SCRIPT, ...args], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: dir,
        STUB_DIR: dir,
        STUB_REPO: REPO,
        AETHERA_DIR: target,
        AETHERA_RAW_BASE: "https://files.test",
        ...extra,
      } as unknown as NodeJS.ProcessEnv,
      timeout: 60_000,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  /** An installation from before: an .env as an older installer left it. */
  function existing(lines: string[]) {
    mkdirSync(target, { recursive: true });
    writeFileSync(
      path.join(target, ".env"),
      [
        "MONGO_USER=aethera",
        "MONGO_PASS=0123",
        "JWT_SECRET=abc",
        "AETHERA_DATA_DIR=./.aethera/run",
        "AETHERA_BACKUP_DIR=./.aethera/backup",
        "AETHERA_WORLD_UPLOAD_DIR=./.aethera/world_upload",
        "MODULE_REGISTRY_URL=https://modules.getaethera.de/api/registry",
        ...lines,
        "",
      ].join("\n"),
    );
  }

  const started = () => /docker compose -f docker-compose\.prod\.yml up -d/.test(log());

  it("is valid bash", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
  });

  describe("a new installation", () => {
    it("has it on", () => {
      const { status, out } = run();
      expect(status, out).toBe(0);
      expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=true"]);
      expect(started()).toBe(true);
    });

    it.each([
      ["--no-server-hardening", [["--no-server-hardening"], {}]],
      ["AETHERA_SERVER_HARDENING=off", [[], { AETHERA_SERVER_HARDENING: "off" }]],
      ["AETHERA_SERVER_HARDENING=false", [[], { AETHERA_SERVER_HARDENING: "false" }]],
    ] as [string, [string[], Record<string, string>]][])("has it off with %s", (_how, [args, extra]) => {
      const { status, out } = run(args, extra);
      expect(status, out).toBe(0);
      expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=false"]);
    });

    it("refuses a value of AETHERA_SERVER_HARDENING it does not know, before anything is made", () => {
      const { status, out } = run([], { AETHERA_SERVER_HARDENING: "maybe" });
      expect(status).not.toBe(0);
      expect(out).toMatch(/AETHERA_SERVER_HARDENING/);
      expect(existsSync(path.join(target, ".env"))).toBe(false);
    });
  });

  describe("an installation from before", () => {
    it("keeps it off when its .env does not name it, and says so with how to turn it on", () => {
      existing([]);
      const { status, out } = run();
      expect(status, out).toBe(0);
      expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=false"]);
      expect(out).toMatch(/--server-hardening/);
    });

    it.each(["true", "false", "1"])("keeps AETHERA_SERVER_HARDENING=%s as it is", (value) => {
      existing([`AETHERA_SERVER_HARDENING=${value}`]);
      const { status, out } = run();
      expect(status, out).toBe(0);
      expect(setting()).toEqual([`AETHERA_SERVER_HARDENING=${value}`]);
    });

    it("has it turned on with --server-hardening", () => {
      existing(["AETHERA_SERVER_HARDENING=false"]);
      const { status, out } = run(["--server-hardening"], { STUB_SERVERS: "aethera-mc-proj-a\naethera-mc-proj-b\n" });
      expect(status, out).toBe(0);
      expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=true"]);
      expect(started()).toBe(true);
    });

    it("has it turned off with --no-server-hardening", () => {
      existing(["AETHERA_SERVER_HARDENING=true"]);
      expect(run(["--no-server-hardening"]).status).toBe(0);
      expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=false"]);
    });

    it.each(["TRUE", "true", "on", "Yes", "1"])(
      "refuses to turn it on while a server's container has ENABLE_AUTOPAUSE=%s, names it and the fix, and changes nothing",
      (value) => {
        existing(["AETHERA_SERVER_HARDENING=false"]);
        const before = env();
        const { status, out } = run(["--server-hardening"], {
          STUB_SERVERS: "aethera-mc-proj-a\naethera-mc-proj-b\n",
          STUB_AUTOPAUSE: "aethera-mc-proj-b",
          STUB_AUTOPAUSE_VALUE: value,
        });
        expect(status).not.toBe(0);
        expect(out).toMatch(/aethera-mc-proj-b/);
        expect(out).not.toMatch(/aethera-mc-proj-a\b/);
        expect(out).toMatch(/remove ENABLE_AUTOPAUSE/i);
        expect(env()).toBe(before);
        expect(log()).not.toMatch(/curl|docker compose .*(pull|up)/);
      },
    );

    it.each([
      ["Docker does not answer", { STUB_INFO_FAIL: "1" }, /Docker does not answer/],
      ["Docker cannot list the servers' containers", { STUB_PS_FAIL: "1" }, /could not be read/],
    ] as [string, Record<string, string>, RegExp][])(
      "refuses to turn it on when %s, and changes nothing",
      (_why, extra, message) => {
        existing(["AETHERA_SERVER_HARDENING=false"]);
        const before = env();
        const { status, out } = run(["--server-hardening"], { STUB_SERVERS: "aethera-mc-proj-a\n", ...extra });
        expect(status).not.toBe(0);
        expect(out).toMatch(message);
        expect(out).toMatch(/Nothing was changed/);
        expect(env()).toBe(before);
        expect(log()).not.toMatch(/curl|docker compose .*(pull|up)/);
      },
    );

    it("warns of a value in its .env it does not know: the panel takes it as on", () => {
      existing(["AETHERA_SERVER_HARDENING=aus"]);
      const { status, out } = run();
      expect(status, out).toBe(0);
      expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=aus"]);
      expect(out).toMatch(/AETHERA_SERVER_HARDENING=aus .*not a word it knows.*taken as on/);
    });

    // Compose reads a value in one pair of quotes without them, as the panel then gets it (#118).
    it.each([`"false"`, `'false'`, `"off"`, `"true"`, `'1'`])(
      "takes AETHERA_SERVER_HARDENING=%s as Compose does, without a warning, and keeps it as it is",
      (value) => {
        existing([`AETHERA_SERVER_HARDENING=${value}`]);
        const { status, out } = run();
        expect(status, out).toBe(0);
        expect(setting()).toEqual([`AETHERA_SERVER_HARDENING=${value}`]);
        expect(out).not.toMatch(/not a word it knows|taken as on/);
      },
    );

    it("turns it on with --server-hardening over a quoted false, after checking the servers", () => {
      existing([`AETHERA_SERVER_HARDENING="false"`]);
      const { status, out } = run(["--server-hardening"], { STUB_SERVERS: "aethera-mc-proj-a\n" });
      expect(status, out).toBe(0);
      expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=true"]);
      expect(log()).toMatch(/docker ps/);
    });

    it("refuses to turn it on over a quoted false while a server's container has ENABLE_AUTOPAUSE", () => {
      existing([`AETHERA_SERVER_HARDENING="false"`]);
      const before = env();
      const { status, out } = run(["--server-hardening"], {
        STUB_SERVERS: "aethera-mc-proj-b\n",
        STUB_AUTOPAUSE: "aethera-mc-proj-b",
      });
      expect(status).not.toBe(0);
      expect(out).toMatch(/aethera-mc-proj-b/);
      expect(env()).toBe(before);
    });

    // Compose also drops a " #…" comment after an unquoted value, and anything after a closing quote (#118 review I2).
    it.each([`false # off for now`, `"false" # x`, `'false'  # x`, `"false"x`, `off #`])(
      "takes AETHERA_SERVER_HARDENING=%s as Compose does, as off, without a warning",
      (value) => {
        existing([`AETHERA_SERVER_HARDENING=${value}`]);
        const { status, out } = run();
        expect(status, out).toBe(0);
        expect(setting()).toEqual([`AETHERA_SERVER_HARDENING=${value}`]);
        expect(out).not.toMatch(/not a word it knows|taken as on/);
      },
    );

    it.each([`false # x`, `"false" # x`, `aus`, `false#x`])(
      "turns it on with --server-hardening over AETHERA_SERVER_HARDENING=%s, after checking the servers",
      (value) => {
        existing([`AETHERA_SERVER_HARDENING=${value}`]);
        const { status, out } = run(["--server-hardening"], { STUB_SERVERS: "aethera-mc-proj-a\n" });
        expect(status, out).toBe(0);
        expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=true"]);
        expect(log()).toMatch(/docker ps/);
        expect(out).not.toMatch(/not a word it knows|taken as on/);
      },
    );

    it.each([`false # x`, `"false" # x`, `aus`])(
      "refuses to turn it on over AETHERA_SERVER_HARDENING=%s while a server's container has ENABLE_AUTOPAUSE",
      (value) => {
        existing([`AETHERA_SERVER_HARDENING=${value}`]);
        const before = env();
        const { status, out } = run(["--server-hardening"], {
          STUB_SERVERS: "aethera-mc-proj-b\n",
          STUB_AUTOPAUSE: "aethera-mc-proj-b",
        });
        expect(status).not.toBe(0);
        expect(out).toMatch(/aethera-mc-proj-b/);
        expect(env()).toBe(before);
      },
    );

    // Compose cuts a comment at " #" only: "false#x" and "false<tab># x" are not words it knows.
    it.each([`"aus"`, `"false`, `"false'`, `false#x`, `false\t# x`])("still warns of AETHERA_SERVER_HARDENING=%s: not a word it knows", (value) => {
      existing([`AETHERA_SERVER_HARDENING=${value}`]);
      const { status, out } = run();
      expect(status, out).toBe(0);
      expect(out).toMatch(/not a word it knows.*taken as on/);
    });

    it("says that a start or restart from the panel hardens a server, not Docker's own restarts", () => {
      existing(["AETHERA_SERVER_HARDENING=false"]);
      const { status, out } = run(["--server-hardening"]);
      expect(status, out).toBe(0);
      expect(out).toMatch(/next start or restart from the panel/);
      expect(out).toMatch(/Docker's own restarts/);
    });

    it("does not look at the servers when it is on already", () => {
      existing(["AETHERA_SERVER_HARDENING=true"]);
      const { status } = run(["--server-hardening"], { STUB_SERVERS: "aethera-mc-proj-b\n", STUB_AUTOPAUSE: "aethera-mc-proj-b" });
      expect(status).toBe(0);
      expect(setting()).toEqual(["AETHERA_SERVER_HARDENING=true"]);
    });
  });

  it("finds the setting only commented out in .env.example: no installer from before copies it into an .env", () => {
    const example = readFileSync(path.join(REPO, ".env.example"), "utf-8").split("\n");
    expect(example.filter((line) => /^\s*AETHERA_SERVER_HARDENING\s*=/.test(line))).toEqual([]);
    expect(example).toContain("# AETHERA_SERVER_HARDENING=true");
  });

  it("run.sh makes a new .env with server hardening on", () => {
    const work = path.join(dir, `run-${Math.random().toString(36).slice(2)}`);
    mkdirSync(work);
    writeFileSync(path.join(work, ".env.example"), readFileSync(path.join(REPO, ".env.example")));
    const res = spawnSync("bash", [path.join(REPO, "run.sh"), "up"], {
      cwd: work,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, STUB_DIR: dir } as unknown as NodeJS.ProcessEnv,
      timeout: 60_000,
    });
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    const made = readFileSync(path.join(work, ".env"), "utf-8").split("\n");
    expect(made.filter((line) => line.startsWith("AETHERA_SERVER_HARDENING="))).toEqual(["AETHERA_SERVER_HARDENING=true"]);
  });

  it.each([
    [["--server-hardening", "--no-server-hardening"], /one of/],
    [["--privileged"], /Unknown option/],
  ])("refuses %j before anything is made", (args, message) => {
    const { status, out } = run(args);
    expect(status).not.toBe(0);
    expect(out).toMatch(message);
    expect(existsSync(path.join(target, ".env"))).toBe(false);
  });

  // Compose reads .env by compose-go's dotenv: of several lines that set a key
  // the last wins, and a line may start with blanks and "export ", or say
  // "KEY: value". The installer reads it so too (#117 review F1).
  describe("an .env read as Compose reads it", () => {
    /** Every line that sets AETHERA_SERVER_HARDENING, in any form Compose reads. */
    const definitions = () => env().split("\n").filter((line) => /^\s*(export\s+)?AETHERA_SERVER_HARDENING\s*[=:]/.test(line));

    const OFF_FORMS = [
      "AETHERA_SERVER_HARDENING=false",
      "export AETHERA_SERVER_HARDENING=false",
      "  AETHERA_SERVER_HARDENING=false",
      "\texport AETHERA_SERVER_HARDENING=false",
      "AETHERA_SERVER_HARDENING: false",
      "AETHERA_SERVER_HARDENING = false",
    ];

    // Scenario A: on once, turned off by a line added below it.
    it.each(OFF_FORMS)(
      "turns it on with --server-hardening when a later line %j turns it off, after checking the servers",
      (off) => {
        existing(["AETHERA_SERVER_HARDENING=true", off]);
        const { status, out } = run(["--server-hardening"], { STUB_SERVERS: "aethera-mc-proj-a\n" });
        expect(status, out).toBe(0);
        expect(log()).toMatch(/docker ps/);
        expect(definitions()).toEqual(["AETHERA_SERVER_HARDENING=true"]);
        expect(out).toMatch(/Server hardening turned on/);
      },
    );

    it.each(OFF_FORMS.slice(1))("refuses to turn it on over %j while a server's container has ENABLE_AUTOPAUSE", (off) => {
      existing(["AETHERA_SERVER_HARDENING=true", off]);
      const before = env();
      const { status, out } = run(["--server-hardening"], {
        STUB_SERVERS: "aethera-mc-proj-b\n",
        STUB_AUTOPAUSE: "aethera-mc-proj-b",
      });
      expect(status).not.toBe(0);
      expect(out).toMatch(/aethera-mc-proj-b/);
      expect(env()).toBe(before);
    });

    // Scenario B: set in a form a line-start match misses; an update must not add a false that wins.
    it.each([
      [["export AETHERA_SERVER_HARDENING=true"]],
      [["   AETHERA_SERVER_HARDENING=true"]],
      [["AETHERA_SERVER_HARDENING: true"]],
      [["AETHERA_SERVER_HARDENING = true"]],
      [["AETHERA_SERVER_HARDENING=false", "export AETHERA_SERVER_HARDENING=true"]],
    ])("keeps %j as it is on an update, with no false added", (lines) => {
      existing(lines);
      const { status, out } = run();
      expect(status, out).toBe(0);
      expect(definitions()).toEqual(lines);
      expect(out).not.toMatch(/stays off|not a word it knows/);
      expect(log()).not.toMatch(/docker ps/);
    });

    it("does not count a line that only looks like it: a comment, or another key", () => {
      existing(["# AETHERA_SERVER_HARDENING=true", "AETHERA_SERVER_HARDENING_OLD=true"]);
      const { status, out } = run();
      expect(status, out).toBe(0);
      expect(definitions()).toEqual(["AETHERA_SERVER_HARDENING=false"]);
      expect(out).toMatch(/stays off/);
    });

    it("turns it off with --no-server-hardening over every line that sets it", () => {
      existing(["export AETHERA_SERVER_HARDENING=true", "AETHERA_SERVER_HARDENING: yes"]);
      const { status, out } = run(["--no-server-hardening"]);
      expect(status, out).toBe(0);
      expect(definitions()).toEqual(["AETHERA_SERVER_HARDENING=false"]);
    });

    it("writes any key it sets over every line that sets it, and adds a key on a line of its own", () => {
      mkdirSync(target, { recursive: true });
      writeFileSync(
        path.join(target, ".env"),
        ["MONGO_USER=aethera", "MONGO_PASS=0123", "JWT_SECRET=abc", "export AETHERA_TAG=old", "AETHERA_TAG: older", "APP_PORT=3000"].join("\n"),
      );
      const { status, out } = run();
      expect(status, out).toBe(0);
      const lines = env().split("\n");
      expect(lines.filter((line) => /AETHERA_TAG/.test(line))).toHaveLength(1);
      expect(lines.filter((line) => /AETHERA_TAG/.test(line))[0]).toMatch(/^AETHERA_TAG=/);
      // The .env ended without a newline: what is added starts on a line of its own.
      expect(lines).toContain("APP_PORT=3000");
      expect(definitions()).toEqual(["AETHERA_SERVER_HARDENING=false"]);
    });

    // Blanks inside a value stay, as the panel keeps them: "fal se" is no word it knows, so on (#117 review F2).
    it("reads a word with blanks inside as one it does not know, as the panel does", () => {
      existing(["AETHERA_SERVER_HARDENING=fal se"]);
      const { status, out } = run(["--no-server-hardening"]);
      expect(status, out).toBe(0);
      expect(definitions()).toEqual(["AETHERA_SERVER_HARDENING=false"]);
      expect(out).toMatch(/Server hardening turned off/);
    });
  });

  describe("the .env's mode (it holds the panel's secrets)", () => {
    const mode = () => statSync(path.join(target, ".env")).mode & 0o777;
    // Whoever runs the installer has a wide umask: the .env is still the owner's alone.
    const run022 = (args: string[] = []) => {
      const res = spawnSync(where("setsid"), ["-w", "sh", "-c", 'umask 022; exec bash "$0" "$@"', SCRIPT, ...args], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, STUB_DIR: dir, STUB_REPO: REPO, AETHERA_DIR: target, AETHERA_RAW_BASE: "https://files.test" } as unknown as NodeJS.ProcessEnv,
        timeout: 60_000,
      });
      return { status: res.status, out: `${res.stdout}${res.stderr}` };
    };

    it("is 0600 when a new installation creates it, and after every key the installer sets", () => {
      const { status, out } = run022();
      expect(status, out).toBe(0);
      expect(mode()).toBe(0o600);
    });

    it("is made 0600 on the next run when an older installer left it open, and stays so after keys are added", () => {
      mkdirSync(target, { recursive: true });
      writeFileSync(path.join(target, ".env"), "MONGO_USER=aethera\nMONGO_PASS=0123\nJWT_SECRET=abc\nAETHERA_TAG=old\n");
      chmodSync(path.join(target, ".env"), 0o644);
      const { status, out } = run022();
      expect(status, out).toBe(0);
      expect(mode()).toBe(0o600);
    });
  });
});
