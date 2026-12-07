import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The passphrase aethera-migrate.sh export can make for the bundle (Enter at
// its prompt, or --generate-passphrase), run by bash with nothing else of the
// script: what it makes, and where it shows it. The whole export, on stand-in
// machines: panel-move-scripts.docker.test.ts.

const SCRIPT = path.resolve(__dirname, "../../../aethera-migrate.sh");
const BASE32 = /^[A-Z2-7]{32}$/;

const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout?.toString().trim() ?? "";
const shell = process.platform === "linux" && spawnSync("sh", ["-c", "true"]).status === 0;
/** A terminal for the script to talk to (util-linux), and a way to run without one. */
const terminal = shell && where("script") !== "" && where("setsid") !== "";

/** The script's settings and helpers: everything above its temporary files and commands. */
function prelude(): string {
  const lines = readFileSync(SCRIPT, "utf-8").replace(/\r\n/g, "\n").split("\n");
  const end = lines.findIndex((line) => line.startsWith("# ── Temporary files"));
  expect(end).toBeGreaterThan(0);
  return lines.slice(0, end).join("\n");
}

/** One function of the script, as it is written there. */
function scriptFunction(name: string): string {
  const lines = readFileSync(SCRIPT, "utf-8").replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${name}() {`));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, i) => i > start && line === "}");
  return lines.slice(start, end + 1).join("\n");
}

describe.skipIf(!shell)("the passphrase aethera-migrate.sh makes", () => {
  it("is valid shell", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
  });

  it("is 32 characters of base32, a new one each time, made with plain POSIX tools", () => {
    // Run by sh, not bash: the function needs nothing bash has.
    const made = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const run = spawnSync("sh", ["-c", `${scriptFunction("generate_passphrase")}\ngenerate_passphrase`]);
      expect(run.status).toBe(0);
      const passphrase = run.stdout.toString();
      expect(passphrase).toMatch(BASE32);
      made.add(passphrase);
    }
    expect(made.size).toBe(20);
  });

  it("is refused without a terminal, before the export does anything", () => {
    // It is shown on the terminal only; with nobody there it would be lost.
    // Before: "Unknown option".
    const setsid = where("setsid");
    const run = spawnSync(setsid || "bash", [...(setsid ? ["-w", "bash"] : []), SCRIPT, "export", "--generate-passphrase"], {
      env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    const out = `${run.stdout}${run.stderr}`;
    expect(run.status).not.toBe(0);
    expect(out).not.toMatch(/Unknown option/);
    expect(out).toMatch(/shown on the terminal/);
  });
});

describe.skipIf(!terminal)("the passphrase aethera-migrate.sh makes, on a terminal", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "aethera-passphrase-"));
    writeFileSync(path.join(dir, "prelude.sh"), prelude());
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Runs read_passphrase (or `command`) on a terminal of its own, with `keys`
   * typed there, and hands back PASSPHRASE. What the terminal showed comes
   * back too; the script's own output goes to files, as when it is written
   * into a log.
   */
  function onTerminal(setup: string, keys: string, command = "read_passphrase 1") {
    for (const name of ["result", "stdout", "stderr"]) rmSync(path.join(dir, name), { force: true });
    const driver = path.join(dir, "driver.sh");
    writeFileSync(
      driver,
      [
        `source ${dir}/prelude.sh`,
        setup,
        `{ ${command} ; } > ${dir}/stdout 2> ${dir}/stderr`,
        `printf '%s' "$PASSPHRASE" > ${dir}/result`,
      ].join("\n"),
    );
    const run = spawnSync("script", ["-qec", `bash ${driver}`, "/dev/null"], {
      input: keys,
      env: { PATH: process.env.PATH, TERM: "dumb" } as unknown as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    const read = (name: string) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf-8") : "");
    return {
      status: run.status,
      terminal: run.stdout.toString(),
      passphrase: read("result"),
      output: read("stdout") + read("stderr"),
    };
  }

  it("is made when Enter is pressed at the prompt, and shown once, on the terminal only", () => {
    const run = onTerminal("", "\ny\n");

    expect(run.status).toBe(0);
    expect(run.passphrase).toMatch(BASE32);
    expect(run.terminal.split(run.passphrase)).toHaveLength(2);
    expect(run.terminal).toMatch(/Write it down/);
    expect(run.terminal).toMatch(/shown only this once/);
    // Not on the script's output, which may go into a log.
    expect(run.output).not.toContain(run.passphrase);
  });

  it("is made with --generate-passphrase, without asking for one", () => {
    const run = onTerminal("GENERATE_PASSPHRASE=1", "y\n");

    expect(run.status).toBe(0);
    expect(run.passphrase).toMatch(BASE32);
    expect(run.terminal).not.toMatch(/Enter: one is made for you/);
    expect(run.terminal.split(run.passphrase)).toHaveLength(2);
  });

  it("goes no further when it was not written down", () => {
    const run = onTerminal("", "\nn\n");

    expect(run.status).not.toBe(0);
    expect(run.passphrase).toBe("");
  });

  it("comes after questions that take y as yes", () => {
    // The script's questions ("Go on?") used to read every answer as no:
    // the answer went into a variable of the asking function of the same name.
    const ask = (keys: string) =>
      onTerminal("", keys, 'if confirm "Go on?"; then PASSPHRASE=yes; else PASSPHRASE=no; fi').passphrase;

    expect(ask("y\n")).toBe("yes");
    expect(ask("yes\n")).toBe("yes");
    expect(ask("n\n")).toBe("no");
    expect(ask("\n")).toBe("no");
  });

  it("is still the one typed when one is typed", () => {
    const run = onTerminal("", "my own passphrase 1\nmy own passphrase 1\n");

    expect(run.status).toBe(0);
    expect(run.passphrase).toBe("my own passphrase 1");
  });
});
