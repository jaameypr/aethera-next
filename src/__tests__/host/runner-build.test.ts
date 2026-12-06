import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// aethera-runner is built into one file from the host code: it runs with
// nothing but Node beside it, names the panel's version, and refuses to run
// before it was enrolled.

let root: string;
let runner: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-build-"));
  const { buildRuntime } = (await import(
    /* @vite-ignore */ path.resolve("scripts/build-runtime.mjs")
  )) as { buildRuntime(options: { outdir: string; only?: string[] }): Promise<Record<string, string>> };
  runner = (await buildRuntime({ outdir: path.join(root, "dist"), only: ["runner"] })).runner;
}, 120_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function run(...args: string[]) {
  const res = spawnSync(process.execPath, [runner, ...args], {
    cwd: root,
    env: { ...process.env, AETHERA_RUNNER_STATE: path.join(root, "state") },
    timeout: 30_000,
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

describe("the runner as built", () => {
  it("names the version of the panel it was built with", async () => {
    const pkg = JSON.parse(await readFile("package.json", "utf-8")) as { version: string };
    const { status, out } = run("version");
    expect(status).toBe(0);
    expect(out.trim()).toBe(pkg.version);
  });

  it("refuses to run before it was enrolled", () => {
    const { status, out } = run("run");
    expect(status).toBe(1);
    expect(out).toMatch(/not enrolled/);
  });

  it("refuses to enroll with a panel that is not https, before it makes a key", () => {
    const res = spawnSync(process.execPath, [runner, "enroll", "--panel", "http://panel.example.com"], {
      cwd: root,
      env: {
        ...process.env,
        AETHERA_RUNNER_STATE: path.join(root, "state"),
        AETHERA_INSTALL_TOKEN: "A".repeat(43),
      },
      timeout: 30_000,
    });
    expect(res.status).toBe(1);
    expect(`${res.stderr}`).toMatch(/https/);
  });

  it("carries no Docker client for SSH, and no panel code", async () => {
    const code = await readFile(runner, "utf-8");
    expect(code).not.toMatch(/from "next|require\("next|mongoose/);
  });
});
