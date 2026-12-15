// Builds the CloudNet runner: the host code of a CloudNet node
// (src/host/cloudnet) bundled into one file, and the config with which Node
// makes it a single executable.
//
//   node scripts/build-cloudnet-runner.mjs [--out <dir>] [--version <v>]   (default: dist/cloudnet)
//
//   <dir>/runner.cjs        the bundle: plain JavaScript, no npm package
//   <dir>/sea-config.json   for `node --build-sea <dir>/sea-config.json`, run from
//                           the repository with the Node that Dockerfile.runner pins;
//                           it writes <dir>/aethera-runner
//
// The bundle takes no alias: nothing is replaced, so what it holds is what
// the CloudNet code imports (the bundle test reads esbuild's list of inputs).

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = "src/host/cloudnet/entry.ts";

/** The version the runner reports: the panel's own, unless the build is told another. */
function defaultVersion() {
  return process.env.AETHERA_RUNTIME_VERSION || createRequire(import.meta.url)("../package.json").version;
}

/** A path as the config names it: relative to the repository (a container mounts it elsewhere), else absolute. */
function named(file) {
  const relative = path.relative(REPO, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return file.split(path.sep).join("/");
  return relative.split(path.sep).join("/");
}

/**
 * The config of the single executable for a build in `outDir`: the bundle
 * runs as it is, with no snapshot, no code cache, and no options taken from
 * NODE_OPTIONS or the command line (execArgvExtension "none").
 */
export function seaConfigFor(outDir) {
  const dir = path.resolve(outDir);
  return {
    main: named(path.join(dir, "runner.cjs")),
    output: named(path.join(dir, "aethera-runner")),
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    execArgvExtension: "none",
  };
}

/**
 * `plugins` are esbuild's, for the Docker test alone: its releases are signed
 * with a throwaway key, which its runner must hold (harness/cloudnet-bundle.mjs).
 * The command has no option for them: what it builds holds the release key.
 */
export async function buildCloudnetRunner({ outDir, version, plugins = [] } = {}) {
  const dir = path.resolve(outDir ?? path.join(REPO, "dist", "cloudnet"));
  await mkdir(dir, { recursive: true });
  const bundle = path.join(dir, "runner.cjs");
  const result = await build({
    absWorkingDir: REPO,
    entryPoints: [path.join(REPO, ENTRY)],
    outfile: bundle,
    bundle: true,
    platform: "node",
    target: "node26",
    format: "cjs",
    metafile: true,
    sourcemap: false,
    legalComments: "none",
    logLevel: "warning",
    plugins,
    define: {
      "process.env.AETHERA_RUNTIME_VERSION": JSON.stringify(version || defaultVersion()),
    },
  });
  const seaConfig = path.join(dir, "sea-config.json");
  await writeFile(seaConfig, `${JSON.stringify(seaConfigFor(dir))}\n`);
  return { bundle, seaConfig, metafile: result.metafile };
}

function option(args, name) {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  for (const arg of args.filter((one) => one.startsWith("--"))) {
    if (arg !== "--out" && arg !== "--version") throw new Error(`Unknown option: ${arg}`);
  }
  const out = option(args, "--out");
  const built = await buildCloudnetRunner({ outDir: out ? path.resolve(out) : undefined, version: option(args, "--version") });
  console.log(`bundle: ${path.relative(process.cwd(), built.bundle)}`);
  console.log(`sea config: ${path.relative(process.cwd(), built.seaConfig)}`);
}
