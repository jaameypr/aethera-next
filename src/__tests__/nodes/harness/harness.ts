import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

/**
 * The node harness: stand-ins for machines that become nodes of a test panel,
 * on the Docker of the machine the tests run on. Everything it makes is named
 * nodes-test-*; `down` removes all of it.
 *
 * - nodes-test-net: a network of their own, fixed addresses.
 * - nodes-test-registry: a registry, the stand-in for GHCR. The runner image
 *   is pushed there, and a node pulls it by digest, as from GHCR.
 * - nodes-test-node1: the stand-in for a VM, a Docker-in-Docker container.
 *   Its Docker listens on its socket only. /harness holds a throwaway CA, the
 *   test panel's certificate, the runner image's build and its pinned name.
 * - machine(): plain Debian or Ubuntu containers, to try the install script
 *   on a machine without Docker.
 * - cloudnetRunnerBinary(): the CloudNet runner as a single executable,
 *   built from this checkout as a release builds it.
 *
 * The test panel itself runs in the test process (test-panel.ts), on this
 * machine, at an https address the stand-ins reach (Docker Desktop: through
 * host.docker.internal; elsewhere: the network's gateway).
 *
 * By hand: npx tsx src/__tests__/nodes/harness/cli.ts up|image|cloudnet-runner|reset|status|down
 */

export const NETWORK = "nodes-test-net";
export const SUBNET = "172.31.250.0/24";
export const GATEWAY = "172.31.250.1";
export const REGISTRY = { name: "nodes-test-registry", ip: "172.31.250.10", volume: "nodes-test-registry-data" };
export const NODE1 = { name: "nodes-test-node1", ip: "172.31.250.21", volume: "nodes-test-node1-docker" };
export const REGISTRY_ADDRESS = `${REGISTRY.ip}:5000`;
/** Another one for each run of Docker rows beside another. */
export const PANEL_PORT = Number(process.env.NODES_TEST_PANEL_PORT ?? 8443);
// Every image below is pinned by digest, as every image the panel's own builds
// take: they run privileged, and a tag can be moved to other bytes.
/** The plain machines (and those that boot systemd, privileged) of the opt-in tests. */
export const DEBIAN_IMAGE =
  "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";
export const UBUNTU_IMAGE = "ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391";
/** Debian as a provider installs it, not cut down for a container. */
export const DEBIAN_FULL_IMAGE = "debian:12@sha256:1d04200c2ece1d4d75a2a6f8e11ebce7d86a2ae28b34bb2c9cbb3ee9f4953e75";
/** The oldest Ubuntu a CloudNet node may have. */
export const JAMMY_IMAGE = "ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb";
/** Stand-ins for the machine the panel runs on (panel-host.ts), each with a Docker of its own. */
export const PANEL_HOSTS = [
  { name: "nodes-test-cn-panel", image: DEBIAN_FULL_IMAGE, ip: "172.31.250.33", volume: "nodes-test-cn-panel-docker" },
  { name: "nodes-test-cn-panel-jammy", image: JAMMY_IMAGE, ip: "172.31.250.35", volume: "nodes-test-cn-panel-jammy-docker" },
  { name: "nodes-test-cn-panel-noble", image: UBUNTU_IMAGE, ip: "172.31.250.34", volume: "nodes-test-cn-panel-noble-docker" },
] as const;
/** The second node of a network whose first is on such a machine: a machine of CloudNet's own. */
export const PANEL_HOSTS_REMOTE = { name: "nodes-test-cn-panel-remote", ip: "172.31.250.45" } as const;
/** Another machine on the stand-ins' network, for a moment: one that may set its own routes. */
export const NEIGHBOUR = "nodes-test-cn-neighbour";
/** Where the stand-ins keep what the harness gives them. */
export const CA_FILE = "/harness/tls/ca.pem";

export const DIND_IMAGE =
  "docker:29.10.1-dind@sha256:788c403e819858c41171119a6fa32ac79431d3ea5b50596a9712a5a7db5a1679";
const REGISTRY_IMAGE = "registry:2.8.3@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
const REPO = path.resolve(__dirname, "../../../..");

export interface Harness {
  /** The runner image, pinned: what the panel gets as AETHERA_RUNNER_IMAGE. */
  runnerImage: string;
  /** The test panel's https address, as the stand-ins reach it. */
  panelUrl: string;
  /** Where the test panel listens on this machine. */
  listenHost: string;
  ca: string;
  cert: string;
  key: string;
}

export interface Run {
  status: number | null;
  out: string;
}

export function docker(args: string[], options: { input?: string | Buffer; timeoutMs?: number } = {}): Run {
  const res = spawnSync("docker", args, {
    input: options.input,
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
  });
  return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

function must(run: Run, what: string): string {
  if (run.status !== 0) throw new Error(`${what} failed:\n${run.out}`);
  return run.out;
}

/** A shell command on a stand-in, as over SSH: no terminal, nothing on stdin. */
export function exec(container: string, script: string, options: { input?: string; timeoutMs?: number } = {}): Run {
  return docker(["exec", ...(options.input !== undefined ? ["-i"] : []), container, "sh", "-c", script], {
    input: options.input ?? "",
    timeoutMs: options.timeoutMs,
  });
}

/**
 * The same, without blocking: for anything that talks to the test panel,
 * which answers from this very process.
 */
export function execAsync(
  container: string,
  script: string,
  options: { input?: string; timeoutMs?: number } = {},
): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn("docker", ["exec", ...(options.input !== undefined ? ["-i"] : []), container, "sh", "-c", script], {
      env: { ...process.env, MSYS_NO_PATHCONV: "1" },
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 120_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out });
    });
    child.stdin.end(options.input ?? "");
  });
}

export function running(container: string): boolean {
  return docker(["inspect", "-f", "{{.State.Running}}", container]).out.trim() === "true";
}

function exists(kind: "network" | "volume" | "container", name: string): boolean {
  return docker([kind, "inspect", name]).status === 0;
}

function network(): void {
  if (exists("network", NETWORK)) return;
  must(docker(["network", "create", "--subnet", SUBNET, "--gateway", GATEWAY, NETWORK]), "network");
}

function registry(): void {
  if (running(REGISTRY.name)) return;
  if (exists("container", REGISTRY.name)) must(docker(["rm", "-f", REGISTRY.name]), "old registry");
  must(
    docker([
      "run", "-d", "--name", REGISTRY.name,
      "--network", NETWORK, "--ip", REGISTRY.ip,
      "-v", `${REGISTRY.volume}:/var/lib/registry`,
      REGISTRY_IMAGE,
    ]),
    "registry",
  );
}

function waitFor(what: string, check: () => boolean, timeoutMs: number): void {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`${what}: gave up after ${timeoutMs / 1000} s`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
}

function node1(log: (line: string) => void): void {
  if (!running(NODE1.name)) {
    if (exists("container", NODE1.name)) must(docker(["rm", "-f", NODE1.name]), "old node1");
    log("Starting nodes-test-node1 (Docker in Docker)...");
    must(
      docker([
        "run", "-d", "--name", NODE1.name, "--hostname", "node1", "--privileged",
        "--network", NETWORK, "--ip", NODE1.ip,
        "-v", `${NODE1.volume}:/var/lib/docker`,
        DIND_IMAGE,
        // Its socket only: no Docker port on the stand-in's network.
        "dockerd", "--host=unix:///var/run/docker.sock", `--insecure-registry=${REGISTRY_ADDRESS}`,
      ]),
      "node1",
    );
  }
  waitFor("Docker in nodes-test-node1", () => exec(NODE1.name, "docker info >/dev/null 2>&1").status === 0, 60_000);
  if (exec(NODE1.name, "command -v curl && command -v sudo && command -v openssl").status !== 0) {
    log("Installing curl, sudo and openssl in nodes-test-node1...");
    must(exec(NODE1.name, "apk add --no-cache curl sudo openssl ca-certificates >/dev/null", { timeoutMs: 300_000 }), "apk add");
  }
}

/** The host the stand-ins reach this machine at. */
function hostAddress(): { ip: string; listenHost: string } {
  const found = exec(NODE1.name, "nslookup host.docker.internal 2>/dev/null | awk '/^Address: / { print $2 }' | grep -E '^[0-9.]+$' | head -1").out.trim();
  // Docker Desktop forwards host.docker.internal to this machine's loopback.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(found)) return { ip: found, listenHost: "127.0.0.1" };
  return { ip: GATEWAY, listenHost: GATEWAY };
}

function tls(ip: string, log: (line: string) => void): void {
  const want = `IP:${ip}`;
  if (exec(NODE1.name, `grep -qx '${want}' /harness/tls/panel.ip 2>/dev/null`).status === 0) return;
  log(`Making a throwaway CA and a certificate for ${ip}...`);
  must(
    exec(
      NODE1.name,
      [
        "set -e",
        "rm -rf /harness/tls && mkdir -p /harness/tls && cd /harness/tls",
        "openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj '/CN=nodes-test CA'" +
          " -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -keyout ca.key -out ca.pem 2>/dev/null",
        "openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj '/CN=nodes-test panel' -keyout panel.key -out panel.csr 2>/dev/null",
        `printf 'subjectAltName=${want}\\nbasicConstraints=CA:FALSE\\nkeyUsage=critical,digitalSignature\\nextendedKeyUsage=serverAuth\\n' > panel.ext`,
        "openssl x509 -req -in panel.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 30 -extfile panel.ext -out panel.pem 2>/dev/null",
        `echo '${want}' > panel.ip`,
        // The stand-in trusts it as a VM would trust a public CA.
        "cp ca.pem /usr/local/share/ca-certificates/nodes-test-ca.crt && update-ca-certificates >/dev/null 2>&1",
      ].join("\n"),
    ),
    "certificates",
  );
}

export function version(): string {
  return (JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf-8")) as { version: string }).version;
}

/**
 * The CloudNet runner of this checkout as a release builds it
 * (release.yml's cloudnet-runner job): the bundle with `version`, then a
 * single executable made by the Node that Dockerfile.runner pins, in a
 * container of the harness. Returns the executable's path on this machine
 * (linux, this machine's architecture).
 *
 * `releaseKeyPem`: the key it takes updates from, in place of the release's
 * (cloudnet-bundle.mjs). `name`: the folder under dist/ it builds in, for
 * more than one build at a time.
 */
export function cloudnetRunnerBinary(
  runnerVersion: string,
  o: { releaseKeyPem?: string; name?: string } = {},
  log: (line: string) => void = console.log,
): string {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(runnerVersion)) throw new Error(`Not a version: ${runnerVersion}`);
  // In the checkout: sea-config.json names it relative to it.
  const dist = `dist/${o.name ?? "cloudnet-test"}`;
  const out = path.join(REPO, dist);
  rmSync(out, { recursive: true, force: true });
  log(`Bundling the CloudNet runner ${runnerVersion}...`);
  const build = o.releaseKeyPem
    ? ["src/__tests__/nodes/harness/cloudnet-bundle.mjs", dist, runnerVersion, o.releaseKeyPem]
    : ["scripts/build-cloudnet-runner.mjs", "--out", dist, "--version", runnerVersion];
  const bundle = spawnSync(process.execPath, build, { cwd: REPO, encoding: "utf-8" });
  if (bundle.status !== 0) throw new Error(`The CloudNet runner's bundle failed: ${bundle.stdout}${bundle.stderr}`);
  const nodeImage = pinnedNodeImage();
  log(`Making it a single executable with ${nodeImage}...`);
  // A name for each process: runs beside each other build at the same time.
  const name = `nodes-test-cn-sea-${process.pid}`;
  must(
    docker(
      ["run", "--rm", "--name", name, "-v", `${REPO}:/w`, "-w", "/w", nodeImage, "node", "--build-sea", `${dist}/sea-config.json`],
      { timeoutMs: 600_000 },
    ),
    "the single executable",
  );
  const binary = path.join(out, "aethera-runner");
  if (!existsSync(binary)) throw new Error(`No single executable at ${binary}`);
  return binary;
}

/** The Node image Dockerfile.runner pins. */
function pinnedNodeImage(): string {
  const image = /^FROM (node:\S+)/m.exec(readFileSync(path.join(REPO, "Dockerfile.runner"), "utf-8"))?.[1];
  if (!image) throw new Error("Dockerfile.runner pins no Node image");
  return image;
}

/** The image of a player (player-bot.cjs, offline mode), built when there is none yet. */
export function playerBotImage(): string {
  const tag = "nodes-test-player-bot";
  if (docker(["image", "inspect", tag]).status === 0) return tag;
  const dockerfile = [`FROM ${pinnedNodeImage()}`, "WORKDIR /bot", "RUN npm i --silent --no-audit --no-fund mineflayer@4.39.1"].join("\n");
  must(docker(["build", "-q", "-t", tag, "-"], { input: dockerfile, timeoutMs: 600_000 }), `build ${tag}`);
  return tag;
}

/** Builds the runner image from this checkout in node1 and pushes it to the registry. */
export function buildRunnerImage(log: (line: string) => void = console.log): string {
  const tag = `${REGISTRY_ADDRESS}/aethera-runner:${version()}`;
  log("Building the runner image in nodes-test-node1 from this checkout...");
  must(exec(NODE1.name, "rm -rf /harness/src && mkdir -p /harness/src/src"), "clean build folder");
  for (const item of ["package.json", "package-lock.json", "Dockerfile.runner", "scripts", "src/host"]) {
    must(docker(["cp", path.join(REPO, item), `${NODE1.name}:/harness/src/${item}`]), `copy ${item}`);
  }
  must(
    exec(NODE1.name, `docker build -q -f /harness/src/Dockerfile.runner -t ${tag} /harness/src`, { timeoutMs: 900_000 }),
    "runner image build",
  );
  must(exec(NODE1.name, `docker push -q ${tag}`, { timeoutMs: 300_000 }), "runner image push");
  const repoDigest = must(exec(NODE1.name, `docker inspect -f '{{index .RepoDigests 0}}' ${tag}`), "digest").trim();
  const digest = repoDigest.split("@")[1];
  if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? "")) throw new Error(`No digest for ${tag}: ${repoDigest}`);
  const pinned = `${tag}@${digest}`;
  must(exec(NODE1.name, `echo '${pinned}' > /harness/runner-image`), "note the image");
  log(`Runner image: ${pinned}`);
  return pinned;
}

/** The network and the registry only: for stand-ins that need no node (vm.ts). */
export function upRegistry(): void {
  network();
  registry();
}

/**
 * Brings up whatever of the harness is missing. `node1: "as it is"` for a run
 * that only takes its certificates: another one beside it may use the node.
 */
export function up(log: (line: string) => void = console.log, o: { node1?: "fresh" | "as it is" } = {}): Harness {
  network();
  registry();
  node1(log);
  const { ip, listenHost } = hostAddress();
  tls(ip, log);
  if (exec(NODE1.name, "test -s /harness/runner-image").status !== 0) buildRunnerImage(log);
  if (o.node1 !== "as it is") resetNode1();
  return info(listenHost, ip);
}

function info(listenHost: string, ip: string): Harness {
  const read = (file: string) => must(exec(NODE1.name, `cat ${file}`), `read ${file}`);
  return {
    runnerImage: read("/harness/runner-image").trim(),
    panelUrl: `https://${ip}:${PANEL_PORT}`,
    listenHost,
    ca: read("/harness/tls/ca.pem"),
    cert: read("/harness/tls/panel.pem"),
    key: read("/harness/tls/panel.key"),
  };
}

/**
 * node1 as a fresh VM again: no runner, no runner volume, no folders, and
 * the runner image not on it (the install pulls it).
 */
export function resetNode1(): void {
  exec(
    NODE1.name,
    [
      "docker rm -f aethera-runner >/dev/null 2>&1",
      "docker volume rm aethera-runner >/dev/null 2>&1",
      "rm -rf /home/.aethera",
      `docker images --format '{{.Repository}}:{{.Tag}}' | grep '^${REGISTRY_ADDRESS}/' | xargs -r docker rmi >/dev/null 2>&1`,
      `docker images --digests --format '{{.Repository}}@{{.Digest}}' | grep '^${REGISTRY_ADDRESS}/' | xargs -r docker rmi >/dev/null 2>&1`,
      "true",
    ].join("; "),
  );
}

/**
 * The image of a machine that boots systemd, as a VM does:
 * nodes-test-<base>-<its digest's start>-systemd, so one built from another
 * base is not taken for it.
 */
export function systemdImage(base: string): string {
  const [name, digest] = base.split("@sha256:");
  const tag = `nodes-test-${name.replace(/[^a-z0-9]+/g, "-")}${digest ? `-${digest.slice(0, 12)}` : ""}-systemd`;
  if (docker(["image", "inspect", tag]).status === 0) return tag;
  const dockerfile = [
    `FROM ${base}`,
    "RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd systemd-sysv >/dev/null && rm -rf /var/lib/apt/lists/*",
    "STOPSIGNAL SIGRTMIN+3",
    'CMD ["/sbin/init"]',
  ].join("\n");
  must(docker(["build", "-q", "-t", tag, "-"], { input: dockerfile, timeoutMs: 900_000 }), `build ${tag}`);
  return tag;
}

/**
 * A plain machine without Docker: Debian or Ubuntu, curl and sudo (and any
 * `packages`), trusting the harness CA. With `systemd` it boots systemd as its
 * first process (and is privileged), so Docker can be installed and started on
 * it as on a VM.
 */
export function machine(
  name: string,
  image: string,
  ip: string,
  options: { systemd?: boolean; dockerVolume?: string; packages?: string[] } = {},
): void {
  const packages = options.packages ?? [];
  if (!packages.every((p) => /^[a-z0-9][a-z0-9.+-]*$/.test(p))) throw new Error(`Not a package name: ${packages.join(" ")}`);
  if (!name.startsWith("nodes-test-")) throw new Error(`A harness machine is named nodes-test-*: ${name}`);
  removeMachine(name, options.dockerVolume);
  const boot = options.systemd
    ? ["--privileged", "--cgroupns=host", "-v", "/sys/fs/cgroup:/sys/fs/cgroup:rw", "--tmpfs", "/run", "--tmpfs", "/run/lock", systemdImage(image)]
    : ["--init", image, "sleep", "infinity"];
  must(
    docker([
      "run", "-d", "--name", name, "--hostname", name.replace("nodes-test-", ""),
      "--network", NETWORK, "--ip", ip,
      // Docker's and containerd's storage on volumes: overlay cannot sit on the container's own overlay.
      ...(options.dockerVolume
        ? ["-v", `${options.dockerVolume}:/var/lib/docker`, "-v", `${options.dockerVolume}-containerd:/var/lib/containerd`]
        : []),
      ...boot,
    ]),
    name,
  );
  if (options.systemd) {
    waitFor(`systemd in ${name}`, () => /running|degraded/.test(exec(name, "systemctl is-system-running").out), 60_000);
  }
  must(
    exec(
      name,
      `export DEBIAN_FRONTEND=noninteractive; apt-get update -qq >/dev/null && apt-get install -y -qq curl ca-certificates sudo ${packages.join(" ")} >/dev/null`,
      { timeoutMs: 600_000 },
    ),
    `${name}: apt-get`,
  );
  const ca = must(exec(NODE1.name, `cat ${CA_FILE}`), "read the CA");
  must(
    exec(
      name,
      [
        "set -e",
        `mkdir -p /harness/tls && cat > ${CA_FILE}`,
        `cp ${CA_FILE} /usr/local/share/ca-certificates/nodes-test-ca.crt && update-ca-certificates >/dev/null 2>&1`,
        // The registry stand-in speaks plain http; GHCR does not need this.
        `mkdir -p /etc/docker && echo '{"insecure-registries":["${REGISTRY_ADDRESS}"]}' > /etc/docker/daemon.json`,
      ].join("\n"),
      { input: ca },
    ),
    `${name}: CA`,
  );
}

export function removeMachine(name: string, dockerVolume?: string): void {
  if (!name.startsWith("nodes-test-")) throw new Error(`A harness machine is named nodes-test-*: ${name}`);
  docker(["rm", "-f", name]);
  if (dockerVolume?.startsWith("nodes-test-")) {
    docker(["volume", "rm", dockerVolume]);
    docker(["volume", "rm", `${dockerVolume}-containerd`]);
  }
}

/** Listening TCP sockets on a stand-in that another machine could reach (not loopback). */
export function reachableListeners(container: string): string[] {
  const out = exec(container, "netstat -tln 2>/dev/null || ss -tln").out;
  return out
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => /^tcp/.test(cols[0] ?? "") || cols[0] === "LISTEN")
    .map((cols) => cols[3] ?? "")
    // Java binds 127.0.0.1 as IPv4-mapped IPv6 ([::ffff:127.0.0.1]): loopback too.
    .filter((address) => address && !/^(127\.|\[?::1\]?:|::1:|\[?::ffff:127\.)/.test(address))
    .sort();
}

export function status(): Record<string, boolean> {
  return {
    [NETWORK]: exists("network", NETWORK),
    [REGISTRY.name]: running(REGISTRY.name),
    [NODE1.name]: running(NODE1.name),
    runnerImage: running(NODE1.name) && exec(NODE1.name, "test -s /harness/runner-image").status === 0,
  };
}

/** Removes everything the harness made, its images too. Images it pulled stay (Docker in Docker, the registry, debian, ubuntu). */
export function down(log: (line: string) => void = console.log): void {
  // The machines of a move of the panel (vm.ts) and of the firewall's test too.
  for (const name of [
    NODE1.name,
    REGISTRY.name,
    "nodes-test-debian",
    "nodes-test-ubuntu",
    "nodes-test-vm-old",
    "nodes-test-vm-new",
    "nodes-test-fw-debian",
    "nodes-test-fw-ubuntu",
    // The CloudNet install's test, its spike and the runner's build.
    "nodes-test-cn-debian",
    "nodes-test-cn-ubuntu",
    "nodes-test-cn-jammy",
    "nodes-test-cn-loop",
    "nodes-test-cn-spike",
    "nodes-test-cn-spike-jammy",
    // The network that runs, and its player.
    "nodes-test-live",
    "nodes-test-live-bot",
    // A build of the runner that was cut short.
    ...docker(["ps", "-a", "--filter", "name=^nodes-test-cn-sea-", "--format", "{{.Names}}"]).out.split("\n").filter(Boolean),
    "nodes-test-cn-sea",
    ...PANEL_HOSTS.map((m) => m.name),
    PANEL_HOSTS_REMOTE.name,
    NEIGHBOUR,
  ]) {
    if (exists("container", name)) {
      log(`Removing ${name}`);
      docker(["rm", "-f", name]);
    }
  }
  for (const volume of [
    NODE1.volume,
    REGISTRY.volume,
    "nodes-test-ubuntu-docker",
    "nodes-test-ubuntu-docker-containerd",
    "nodes-test-vm-old-docker",
    "nodes-test-vm-new-docker",
    "nodes-test-fw-debian-docker",
    "nodes-test-fw-debian-docker-containerd",
    "nodes-test-fw-ubuntu-docker",
    "nodes-test-fw-ubuntu-docker-containerd",
    ...PANEL_HOSTS.flatMap((m) => [m.volume, `${m.volume}-containerd`]),
  ]) {
    if (exists("volume", volume)) docker(["volume", "rm", volume]);
  }
  for (const image of docker(["images", "--format", "{{.Repository}}", "nodes-test-*"]).out.split("\n")) {
    if (image.startsWith("nodes-test-")) docker(["rmi", image]);
  }
  if (exists("network", NETWORK)) docker(["network", "rm", NETWORK]);
}
