import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Metafile } from "esbuild";
import { PROTOCOL } from "@/host/protocol/messages";

// The CloudNet runner is one executable, built from src/host/cloudnet with
// esbuild and then made a single executable by Node (--build-sea). What it
// holds is pinned here from esbuild's own list of inputs: no npm package, no
// servers runner, no Docker host, no Docker socket, and only the root
// helper's system.ts may start a process.

const REPO = path.resolve(__dirname, "..", "..", "..");

type Built = { bundle: string; seaConfig: string; metafile: Metafile };
type Script = {
  buildCloudnetRunner(o: { outDir: string; version?: string }): Promise<Built>;
  seaConfigFor(outDir: string): Record<string, unknown>;
};

let outDir: string;
let built: Built;
let script: Script;

beforeAll(async () => {
  outDir = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-bundle-"));
  script = (await import(/* @vite-ignore */ path.join(REPO, "scripts", "build-cloudnet-runner.mjs"))) as Script;
  built = await script.buildCloudnetRunner({ outDir, version: "9.8.7-test.1" });
}, 120_000);

afterAll(async () => {
  await rm(outDir, { recursive: true, force: true });
});

const inputs = () => Object.keys(built.metafile.inputs).map((p) => p.replaceAll("\\", "/"));

describe("the CloudNet runner's bundle", () => {
  it("is built from the CloudNet entry, and holds the helper and the channel", () => {
    expect(inputs()).toContain("src/host/cloudnet/entry.ts");
    expect(inputs()).toContain("src/host/cloudnet/helper/system.ts");
    expect(inputs()).toContain("src/host/runner/channel.ts");
  });

  it("has no npm package", () => expect(inputs().filter((p) => p.includes("node_modules/"))).toEqual([]));

  // runner/transfer.ts is not one of them: it moves checked pieces between a node and the panel, whatever
  // they are, as the channel moves orders. The files of templates go through it (cloudnet/bulk.ts).
  it("has no servers code", () => {
    const banned = [/src\/host\/local\/(?!(write-whole|contained-file)\.ts$)/, /src\/host\/routing\//, /src\/host\/worker\//,
      /src\/host\/guard\.ts$/, /src\/host\/runner\/(handlers|runner|autonomy|events|streams|jobs|self-update)\.ts$/];
    expect(inputs().filter((p) => banned.some((b) => b.test(p)))).toEqual([]);
  });

  it("has neither the servers runner's order handler nor its program", () => {
    expect(inputs().filter((p) => /src\/host\/(runner\/(orders|main)|types)\.ts$/.test(p))).toEqual([]);
  });

  it("imports child_process only in the helper's system.ts", () => {
    const importers = Object.entries(built.metafile.inputs)
      .filter(([, i]) => i.imports.some((x) => /^(node:)?child_process$/.test(x.path)))
      .map(([p]) => p.replaceAll("\\", "/"));
    expect(importers).toEqual(["src/host/cloudnet/helper/system.ts"]);
  });

  it("starts no worker or cluster", () => {
    const importers = Object.entries(built.metafile.inputs)
      .filter(([, i]) => i.imports.some((x) => /^(node:)?(worker_threads|cluster)$/.test(x.path)))
      .map(([p]) => p.replaceAll("\\", "/"));
    expect(importers).toEqual([]);
  });

  it("names no Docker socket", () => expect(readFileSync(built.bundle, "utf8")).not.toMatch(/docker\.sock|\/run\/containerd/));
});

function run(...args: string[]) {
  const res = spawnSync(process.execPath, [built.bundle, ...args], {
    cwd: outDir,
    env: { ...process.env, AETHERA_RUNNER_STATE: path.join(outDir, "state") },
    timeout: 30_000,
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

describe("the CloudNet runner as built", () => {
  it("says the version it was built with, its protocol and its role", () => {
    const { status, out } = run("version");
    expect(status).toBe(0);
    expect(JSON.parse(out)).toEqual({ version: "9.8.7-test.1", protocol: PROTOCOL, role: "cloudnet" });
    expect(out).toContain('"role":"cloudnet"');
  });

  it("refuses to run before it was enrolled", () => {
    const { status, out } = run("run");
    expect(status).toBe(1);
    expect(out).toMatch(/not enrolled/);
  });

  it("prints its usage for anything else", () => {
    const { status, out } = run("frobnicate");
    expect(status).toBe(2);
    expect(out).toMatch(/Usage: aethera-runner/);
  });
});

describe("the single executable's config", () => {
  it("names the bundle and the executable, and nothing that would let the environment change how it starts", async () => {
    const written = JSON.parse(await readFile(built.seaConfig, "utf-8")) as Record<string, unknown>;
    expect(written).toEqual(script.seaConfigFor(outDir));
    expect(Object.keys(written).sort()).toEqual(
      ["disableExperimentalSEAWarning", "execArgvExtension", "main", "output", "useCodeCache", "useSnapshot"].sort(),
    );
    expect(written).toMatchObject({
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      execArgvExtension: "none",
    });
  });

  it("names its files relative to the repository, so the build runs in a container that mounts it", () => {
    expect(script.seaConfigFor(path.join(REPO, "dist", "cloudnet"))).toEqual({
      main: "dist/cloudnet/runner.cjs",
      output: "dist/cloudnet/aethera-runner",
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      execArgvExtension: "none",
    });
  });
});
