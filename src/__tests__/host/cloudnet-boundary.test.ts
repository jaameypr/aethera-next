import { describe, it, expect } from "vitest";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { importDetails, sourceFiles } from "./imports";

// The CloudNet runner cannot drive Docker and runs no command from an order.
// Its code is what src/host/cloudnet loads: this test follows every value
// import from there and fails on one that reaches the servers runner, the
// local (Docker) host, the routing, a package, or a process (only the root
// helper's system.ts may start one, with a fixed argv).

const HOST_DIR = path.resolve(__dirname, "..", "..", "host");
const CLOUDNET_DIR = path.join(HOST_DIR, "cloudnet");

/** The runner files a CloudNet runner is built from. */
const RUNNER_ALLOWED = new Set([
  "runner/channel.ts",
  "runner/order-handler.ts",
  "runner/answer-error.ts",
  "runner/state.ts",
  "runner/enroll.ts",
  "runner/client.ts",
  "runner/version.ts",
  "runner/address.ts",
  "runner/announce.ts",
  "runner/stream.ts",
  // The files of templates, in pieces to and from the panel (#60): the panel's client, checksums, nothing of the host.
  "runner/transfer.ts",
]);
/** Of the local host: a file written whole, and the walk into a folder others write to. */
const LOCAL_ALLOWED = ["local/write-whole.ts", "local/contained-file.ts"];
/** The one file that may start a process: the root helper's, ufw and systemctl by absolute path. */
const MAY_START_A_PROCESS = new Set(["cloudnet/helper/system.ts"]);

function relative(file: string): string {
  return path.relative(HOST_DIR, file).split(path.sep).join("/");
}

/** Every host file each CloudNet file loads, following value imports only, with the packages each names. */
function reach(): { files: Set<string>; packages: { file: string; specifier: string }[] } {
  const files = new Set<string>();
  const packages: { file: string; specifier: string }[] = [];
  const visit = (file: string) => {
    const name = relative(file);
    if (files.has(name)) return;
    files.add(name);
    for (const { specifier, typeOnly } of importDetails(readFileSync(file, "utf-8"))) {
      if (typeOnly) continue;
      if (!specifier.startsWith(".")) {
        packages.push({ file: name, specifier });
        continue;
      }
      const base = path.resolve(path.dirname(file), specifier);
      const found = [`${base}.ts`, path.join(base, "index.ts")].find((one) => existsSync(one));
      if (!found) throw new Error(`Cannot resolve ${specifier} from ${name}`);
      visit(found);
    }
  };
  for (const file of sourceFiles(CLOUDNET_DIR)) visit(file);
  return { files, packages };
}

describe("what the CloudNet runner's code loads", () => {
  it("has code to check", () => {
    expect(sourceFiles(CLOUDNET_DIR).length).toBeGreaterThan(0);
  });

  it("reaches no servers runner, no local host but two file helpers, no routing, guard or host types", () => {
    const { files } = reach();
    for (const file of files) {
      if (file.startsWith("runner/")) expect(RUNNER_ALLOWED.has(file), `CloudNet code reaches ${file}`).toBe(true);
      if (file.startsWith("local/")) expect(LOCAL_ALLOWED, `CloudNet code reaches ${file}`).toContain(file);
      expect(file.startsWith("routing/"), `CloudNet code reaches ${file}`).toBe(false);
      expect(file.startsWith("worker/"), `CloudNet code reaches ${file}`).toBe(false);
      expect(["guard.ts", "types.ts", "index.ts", "container-spec.ts"], `CloudNet code reaches ${file}`).not.toContain(file);
    }
  });

  it("names no package but node's own, and only the root helper's system.ts starts a process", () => {
    for (const { file, specifier } of reach().packages) {
      expect(specifier.startsWith("node:"), `${file} loads ${specifier}`).toBe(true);
      if (specifier === "node:child_process" || specifier === "node:worker_threads" || specifier === "node:cluster") {
        expect(MAY_START_A_PROCESS.has(file), `${file} loads ${specifier}`).toBe(true);
      }
    }
  });
});
