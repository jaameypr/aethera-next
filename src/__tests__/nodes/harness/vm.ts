import { readFileSync } from "node:fs";
import path from "node:path";
import { DIND_IMAGE, REGISTRY_ADDRESS, NETWORK, docker, exec, type Run } from "./harness";

/**
 * Stand-ins for the two machines of a move of the panel (stage 7): the old
 * one, where the panel runs, and the new one, where it is restored. Each is a
 * Docker-in-Docker container on the harness network, with bash, curl and gpg
 * as a VM would have them, and the panel's install files of this checkout in
 * /harness/src (fetched from there as from GitHub: AETHERA_RAW_BASE).
 */

export interface Vm {
  name: string;
  ip: string;
  /** Its Docker storage. */
  volume: string;
}

export const VM_OLD: Vm = { name: "nodes-test-vm-old", ip: "172.31.250.31", volume: "nodes-test-vm-old-docker" };
export const VM_NEW: Vm = { name: "nodes-test-vm-new", ip: "172.31.250.32", volume: "nodes-test-vm-new-docker" };

const REPO = path.resolve(__dirname, "../../../..");
/** What install.sh fetches, and the move's own script. */
export const INSTALL_FILES = [
  "install.sh",
  "aethera-migrate.sh",
  "docker-compose.prod.yml",
  ".env.example",
  "cloudflared-setup.sh",
];

function must(run: Run, what: string): string {
  if (run.status !== 0) throw new Error(`${what} failed:\n${run.out}`);
  return run.out;
}

function waitFor(what: string, check: () => boolean, timeoutMs: number): void {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`${what}: gave up after ${timeoutMs / 1000} s`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
}

/** A fresh machine: its Docker storage is new, nothing of a run before is on it. */
export function startVm(vm: Vm, log: (line: string) => void = console.log): void {
  if (!vm.name.startsWith("nodes-test-")) throw new Error(`A harness machine is named nodes-test-*: ${vm.name}`);
  removeVm(vm);
  log(`Starting ${vm.name} (Docker in Docker)...`);
  must(
    docker([
      "run", "-d", "--name", vm.name, "--hostname", vm.name.replace("nodes-test-", ""), "--privileged",
      "--network", NETWORK, "--ip", vm.ip,
      "-v", `${vm.volume}:/var/lib/docker`,
      DIND_IMAGE,
      "dockerd", "--host=unix:///var/run/docker.sock", `--insecure-registry=${REGISTRY_ADDRESS}`,
    ]),
    vm.name,
  );
  waitFor(`Docker in ${vm.name}`, () => exec(vm.name, "docker info >/dev/null 2>&1").status === 0, 90_000);
  must(
    exec(vm.name, "apk add --no-cache bash curl gnupg tar coreutils openssl ca-certificates >/dev/null", {
      timeoutMs: 300_000,
    }),
    `${vm.name}: apk add`,
  );
  copyInstallFiles(vm);
}

/** The install files of this checkout into /harness/src, with Unix line ends. */
export function copyInstallFiles(vm: Vm): void {
  must(exec(vm.name, "rm -rf /harness/src && mkdir -p /harness/src"), "clean /harness/src");
  for (const file of INSTALL_FILES) {
    const text = readFileSync(path.join(REPO, file), "utf-8").replace(/\r\n/g, "\n");
    must(exec(vm.name, `cat > /harness/src/${file}`, { input: text }), `copy ${file}`);
  }
}

export function removeVm(vm: Vm): void {
  if (!vm.name.startsWith("nodes-test-") || !vm.volume.startsWith("nodes-test-")) {
    throw new Error(`A harness machine is named nodes-test-*: ${vm.name}`);
  }
  docker(["rm", "-f", vm.name]);
  docker(["volume", "rm", vm.volume]);
}

/** A bash script on the machine, as root over SSH. */
export function bash(vm: Vm, script: string, options: { input?: string; timeoutMs?: number } = {}): Run {
  return exec(vm.name, `bash -c ${quote(script)}`, options);
}

export function quote(text: string): string {
  return `'${text.replace(/'/g, `'"'"'`)}'`;
}
