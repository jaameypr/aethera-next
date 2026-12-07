import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import semver from "semver";
import { isVersion } from "@/host/protocol/messages";

// .github/scripts/version.mjs: the version an image built by a workflow
// reports. An edge build (master, experimental) is a pre-release below the
// release it leads to, so a runner of a release never takes it for the same
// version or a newer one, and edge builds are ordered by their run. A
// release's tag must be package.json's version.

const SCRIPT = path.resolve(".github/scripts/version.mjs");

interface VersionScript {
  edgeVersion(input: { version: string; runNumber: string | number; sha: string }): string;
  tagMatches(input: { tag: string; version: string }): boolean;
}

let script: VersionScript;
let dir: string;

beforeAll(async () => {
  script = (await import(/* @vite-ignore */ SCRIPT)) as VersionScript;
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-version-script-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const SHA = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";

describe("the version of an edge build", () => {
  it("is package.json's version, -edge, the run and the commit", () => {
    expect(script.edgeVersion({ version: "1.3.0", runNumber: "142", sha: SHA })).toBe("1.3.0-edge.142.g0a1b2c3");
  });

  it.each([
    ["a commit with a leading zero", "0123456789abcdef0123456789abcdef01234567"],
    ["a commit of digits only", "1234567000000000000000000000000000000000"],
    ["a commit of letters only", "abcdefabcdefabcdefabcdefabcdefabcdefabcd"],
  ])("is a valid semantic version with %s", (_what, sha) => {
    const version = script.edgeVersion({ version: "1.3.0", runNumber: 7, sha });
    expect(semver.valid(version)).toBe(version);
    // The commit is an identifier of letters: never a number, never one with a leading zero.
    expect(semver.prerelease(version)?.at(-1)).toMatch(/^g[0-9a-f]{7}$/);
  });

  it("comes after the release before and before its own release", () => {
    const version = script.edgeVersion({ version: "1.3.0", runNumber: 142, sha: SHA });
    expect(semver.gt(version, "1.2.0")).toBe(true);
    expect(semver.gt(version, "1.2.9")).toBe(true);
    expect(semver.lt(version, "1.3.0")).toBe(true);
    expect(semver.lt(version, "1.3.1")).toBe(true);
  });

  it("orders edge builds by their run, whatever their commits", () => {
    const earlier = script.edgeVersion({ version: "1.3.0", runNumber: 9, sha: "f".repeat(40) });
    const later = script.edgeVersion({ version: "1.3.0", runNumber: 10, sha: "0".repeat(40) });
    expect(semver.lt(earlier, later)).toBe(true);
  });

  it("follows a version that is a pre-release itself, below the next one", () => {
    const version = script.edgeVersion({ version: "0.0.2-experimental.20", runNumber: 142, sha: SHA });
    expect(version).toBe("0.0.2-experimental.20.edge.142.g0a1b2c3");
    expect(semver.valid(version)).toBe(version);
    expect(semver.gt(version, "0.0.2-experimental.20")).toBe(true);
    expect(semver.lt(version, "0.0.2-experimental.21")).toBe(true);
    expect(semver.lt(version, "0.0.2")).toBe(true);
  });

  it("is a version a runner may report to the panel", () => {
    for (const version of ["1.3.0", "0.0.2-experimental.20", "10.20.30"]) {
      expect(isVersion(script.edgeVersion({ version, runNumber: 99999, sha: SHA }))).toBe(true);
    }
  });

  it.each([
    ["a package.json version that is none", { version: "1.3", runNumber: 1, sha: SHA }],
    ["one whose pre-release part would be too long for the panel", { version: `1.3.0-${"a".repeat(30)}`, runNumber: 1, sha: SHA }],
    ["no run number", { version: "1.3.0", runNumber: "", sha: SHA }],
    ["a run number with a leading zero", { version: "1.3.0", runNumber: "042", sha: SHA }],
    ["no commit", { version: "1.3.0", runNumber: 1, sha: "" }],
    ["a commit that is none", { version: "1.3.0", runNumber: 1, sha: "not-a-commit" }],
  ])("is refused for %s", (_what, input) => {
    expect(() => script.edgeVersion(input)).toThrow();
  });
});

describe("the tag of a release", () => {
  it.each([
    ["v1.3.0", "1.3.0", true],
    ["v0.1.0-experimental.1", "0.1.0-experimental.1", true],
    ["v1.3.0", "1.2.0", false],
    ["v1.3.0", "1.3.0-rc.1", false],
    ["v1.3.0-rc.1", "1.3.0", false],
    ["v1.3", "1.3.0", false],
  ])("%s with package.json at %s matches: %s", (tag, version, matches) => {
    expect(script.tagMatches({ tag, version })).toBe(matches);
  });
});

describe("the script, as a workflow runs it", () => {
  async function run(args: string[], env: Record<string, string>, version = "1.3.0") {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "aethera", version }));
    const res = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
      encoding: "utf-8",
      timeout: 30_000,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  }

  it("prints the edge version as an output of its step", async () => {
    const { status, stdout } = await run(["edge"], { GITHUB_RUN_NUMBER: "142", GITHUB_SHA: SHA });
    expect(status).toBe(0);
    expect(stdout).toBe("version=1.3.0-edge.142.g0a1b2c3\n");
  });

  it("fails, and prints no output, when it cannot name one", async () => {
    const { status, stdout, stderr } = await run(["edge"], { GITHUB_RUN_NUMBER: "", GITHUB_SHA: SHA });
    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/::error::/);
  });

  it("passes a tag that is package.json's version", async () => {
    const { status } = await run(["check-tag"], { GITHUB_REF_NAME: "v1.3.0" });
    expect(status).toBe(0);
  });

  it("fails a tag that is not, and says which version package.json has", async () => {
    const { status, stderr } = await run(["check-tag"], { GITHUB_REF_NAME: "v1.3.0" }, "1.2.0");
    expect(status).toBe(1);
    expect(stderr).toMatch(/::error::.*v1\.3\.0.*1\.2\.0/);
  });

  it("refuses a command it does not know", async () => {
    const { status } = await run(["release"], {});
    expect(status).not.toBe(0);
  });
});
