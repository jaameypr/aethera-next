// Builds the programs made only of host code into one file each, to run with
// nothing but Node beside them:
//
//   backup-worker.cjs   the backup worker (panel image and runner image)
//   runner.cjs          aethera-runner, the program on a node
//
//   node scripts/build-runtime.mjs [outdir [name…]]   (default: dist/runtime, all)
//
// Docker's client can reach a daemon over SSH; that needs a package with a
// part built for one machine. Neither program ever does that, so the package
// is replaced by an empty module and the files run on any Linux.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const ENTRIES = {
  "backup-worker": "src/host/worker/backup-worker.ts",
  runner: "src/host/runner/main.ts",
};

const EMPTY = path.join(REPO, "scripts", "runtime-empty-module.cjs");

/** The version the programs report: the panel's own, unless the build is told another. */
function version() {
  return (
    process.env.AETHERA_RUNTIME_VERSION ||
    createRequire(import.meta.url)("../package.json").version
  );
}

/**
 * Builds the entries (all, or those named in `only`) into `outdir` and says
 * where each file is.
 */
export async function buildRuntime({ outdir = path.join(REPO, "dist", "runtime"), only } = {}) {
  const names = only ?? Object.keys(ENTRIES);
  const built = {};
  for (const name of names) {
    const entry = ENTRIES[name];
    if (!entry) throw new Error(`Unknown entry: ${name}`);
    const outfile = path.join(outdir, `${name}.cjs`);
    await build({
      entryPoints: [path.join(REPO, entry)],
      outfile,
      bundle: true,
      platform: "node",
      target: "node20",
      format: "cjs",
      sourcemap: false,
      legalComments: "none",
      logLevel: "warning",
      alias: { ssh2: EMPTY, "cpu-features": EMPTY },
      define: {
        "process.env.AETHERA_RUNTIME_VERSION": JSON.stringify(version()),
      },
    });
    built[name] = outfile;
  }
  return built;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, ...names] = process.argv.slice(2);
  const outdir = dir ? path.resolve(dir) : undefined;
  const built = await buildRuntime({ outdir, only: names.length > 0 ? names : undefined });
  for (const [name, file] of Object.entries(built)) console.log(`${name}: ${path.relative(REPO, file)}`);
}
