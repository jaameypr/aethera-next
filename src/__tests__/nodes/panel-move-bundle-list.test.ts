import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Two parts of aethera-migrate.sh, run by bash with nothing else of the
// script: the list of what a bundle holds (PIECES), which the restore reads
// again, and the temporary folders, which hold the panel's .env for a while.
// The whole move, on stand-in machines: panel-move-scripts.docker.test.ts.

const SCRIPT = readFileSync(path.resolve(__dirname, "../../../aethera-migrate.sh"), "utf-8").replace(/\r\n/g, "\n");
const LINES = SCRIPT.split("\n");

const where = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).stdout?.toString().trim() ?? "";
const shell = process.platform === "linux" && where("bash") !== "";

/** The lines from the one that starts with `from` up to the one that starts with `to`. */
function part(from: string, to: string): string {
  const start = LINES.findIndex((line) => line.startsWith(from));
  const end = LINES.findIndex((line, i) => i > start && line.startsWith(to));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return LINES.slice(start, end).join("\n");
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "aethera-bundle-list-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!shell)("the list of pieces in a bundle", () => {
  /** The folder the list's commands are looked for in first. */
  function tools(): string {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    const tool = (name: string, body: string) => {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    // The sums are not what is tested: no gigabytes are read for them.
    tool("sha256sum", `for f in "$@"; do printf '%064d  %s\\n' 0 "$f"; done`);
    // The database image's awk, which writes large numbers as 2.71489e+10.
    const mawk = where("mawk");
    if (mawk) tool("awk", `exec ${mawk} "$@"`);
    return bin;
  }

  it("gives pieces of 2 GiB and more as whole numbers, as the restore takes them", () => {
    const src = path.join(dir, "src");
    for (const folder of ["install", "data/world", "backup", "meta", "vol/panel_db"]) mkdirSync(path.join(src, folder), { recursive: true });
    mkdirSync(path.join(dir, "work"));
    const file = (name: string, size: number) => {
      writeFileSync(path.join(src, name), "");
      truncateSync(path.join(src, name), size);
    };
    file("install/.env", 12);
    file("data/world/level.dat", 2 ** 31);
    file("vol/panel_db/small", 7);
    // Sparse: as large as a world's backup, and no room taken.
    file("backup/a.tar.gz", 27 * 2 ** 30 + 1);
    file("backup/b.tar.gz", 5);
    writeFileSync(path.join(dir, "work/select"), "data\nbackup\nvol/panel_db\n");

    const list = part("LIST_SCRIPT=", "EOF").split("\n").slice(1).join("\n").replaceAll("/src", src).replaceAll("/work/", `${dir}/work/`);
    const run = spawnSync("sh", ["-c", list], { env: { PATH: `${tools()}:${process.env.PATH}` } as unknown as NodeJS.ProcessEnv });
    expect(run.stderr.toString()).toBe("");
    expect(run.status).toBe(0);
    // mawk 1.3.4 of 2020, as in the mongo:7 image, prints 2 GiB and more as
    // 2.14748e+09; newer ones do not, and this machine may have a newer one.
    expect(list).toContain('printf "%s %.0f %.0f\\n", p, files[p], bytes[p]');

    const pieces = readFileSync(path.join(src, "meta/PIECES"), "utf-8").trim().split("\n");
    expect([...pieces].sort()).toEqual([
      `backup 2 ${27 * 2 ** 30 + 6}`,
      "data 1 2147483648",
      "install 1 12",
      "volume:panel_db 1 7",
    ]);

    // The restore's own check of each line, as the script has it.
    const check = LINES.find((line) => line.includes('[[ "$line" =~ ^(install|data|backup|upload|'))?.replace(/\|\|\s*$/, "");
    expect(check).toBeTruthy();
    for (const line of pieces) {
      expect(spawnSync("bash", ["-c", `line="$1"; ${check}`, "check", line]).status, line).toBe(0);
    }
  });
});

describe("the temporary folders of aethera-migrate.sh", () => {
  it("are never made in $(...), where the script would forget them", () => {
    expect(SCRIPT).not.toMatch(/\$\(\s*new_tmp/);
  });

  it.skipIf(!shell).each([0, 1])("are removed when the script ends (exit %d), with what is in them", (code) => {
    const out = path.join(dir, "out");
    const tmp = path.join(dir, "tmp");
    mkdirSync(out);
    mkdirSync(tmp);
    const driver = [
      "set -euo pipefail",
      `die() { echo "$1" >&2; exit 1; }`,
      part("# ── Temporary files", "# ── Encryption"),
      "run() {",
      "  local work images",
      `  new_tmp work; new_tmp images "${out}"`,
      `  echo JWT_SECRET=x > "$work/.env"; echo image > "$images/a.tar"`,
      `  printf '%s\\n%s\\n' "$work" "$images"`,
      "}",
      "run",
      `exit ${code}`,
    ].join("\n");
    const run = spawnSync("bash", ["-c", driver], { env: { PATH: process.env.PATH, TMPDIR: tmp } as unknown as NodeJS.ProcessEnv });

    expect(run.stderr.toString()).toBe("");
    expect(run.status).toBe(code);
    const [work, images] = run.stdout.toString().trim().split("\n");
    expect(path.dirname(work)).toBe(tmp);
    expect(path.dirname(images)).toBe(out);
    expect(readdirSync(tmp)).toEqual([]);
    expect(readdirSync(out)).toEqual([]);
  });

  it.skipIf(!shell)("that cannot be made end the script", () => {
    const driver = [
      "set -euo pipefail",
      `die() { echo "$1" >&2; exit 1; }`,
      part("# ── Temporary files", "# ── Encryption"),
      `new_tmp work "${dir}/missing"`,
      "echo went on",
    ].join("\n");
    const run = spawnSync("bash", ["-c", driver]);
    expect(run.status).toBe(1);
    expect(run.stdout.toString()).toBe("");
    expect(run.stderr.toString()).toContain("Could not make a temporary folder");
  });
});
