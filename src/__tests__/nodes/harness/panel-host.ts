import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { PANEL_HOSTS, docker, exec, execAsync, machine, removeMachine, type Run } from "./harness";

/**
 * A stand-in for the machine the panel runs on (#64): Debian or Ubuntu with
 * systemd and a Docker of its own, in which the panel's compose stack stands
 * as docker-compose.prod.yml has it:
 *
 * - aethera-app: no panel, but a container as the panel's is (its name, its
 *   limit, the Docker socket, the folders at the same paths, its compose
 *   folder with a .env). It listens on 3000 and runs the real host code when
 *   asked (panel-host-entry.ts).
 * - aethera-mongo: the real MongoDB on 127.0.0.1, with a password.
 * - aethera-mc-demo-one: a small container in a server's place, on 25570.
 *
 * The test panel itself runs in the test process. What it asks of its own
 * machine goes to aethera-app, so the panel's code decides and the host code
 * asks this machine's Docker from inside a container, as in production.
 */

export type PanelHost = (typeof PANEL_HOSTS)[number];

const REPO = path.resolve(__dirname, "../../../..");
const APP_IMAGE = "node:26-slim";
const ENTRY = "/panel-host.cjs";
export const DATA = "/srv/aethera-data";
export const BACKUPS = "/srv/aethera-backups";
export const UPLOADS = "/srv/aethera-uploads";
export const COMPOSE = "/opt/aethera";
/** A server's game port on the stand-in. */
export const SERVER_PORT = 25570;

function ok(run: Run, what: string): string {
  if (run.status !== 0) throw new Error(`${what} failed (${run.status}): ${run.out}`);
  return run.out;
}

/** The host code as one file, with the verbs of panel-host-entry.ts. */
async function bundle(outfile: string): Promise<void> {
  const empty = path.join(REPO, "scripts", "runtime-empty-module.cjs");
  await build({
    absWorkingDir: REPO,
    entryPoints: [path.join(__dirname, "panel-host-entry.ts")],
    outfile,
    bundle: true,
    platform: "node",
    target: "node26",
    format: "cjs",
    logLevel: "warning",
    tsconfig: path.join(REPO, "tsconfig.json"),
    // As build-runtime.mjs: Docker is never reached over SSH here.
    alias: { ssh2: empty, "cpu-features": empty },
  });
}

/** A container that says "here" on 25565 to who connects, with a server's labels; `state`: created only, or running. */
export function serverContainer(m: PanelHost, identifier: string, port: number, state: "created" | "running"): void {
  const name = `aethera-mc-demo-${identifier}`;
  ok(
    exec(
      m.name,
      [
        `docker rm -f ${name} >/dev/null 2>&1`,
        `docker create --name ${name} --restart unless-stopped -m 256m --user 1000:1000 -p ${port}:25565 \\`,
        `  --label aethera.type=minecraft --label aethera.project=demo --label aethera.identifier=${identifier} \\`,
        `  ${APP_IMAGE} node -e 'require("net").createServer((s) => { s.on("error", () => {}); s.end("here\\n"); }).listen(25565)' >/dev/null`,
        ...(state === "running" ? [`docker start ${name} >/dev/null`] : []),
      ].join("\n"),
    ),
    name,
  );
}

/** (Re)makes the panel's container; `env` adds to its environment. */
export function panelContainer(m: PanelHost, panelUrl: string, env: string[] = []): void {
  ok(
    exec(
      m.name,
      [
        "set -e",
        "docker rm -f aethera-app >/dev/null 2>&1 || true",
        `docker run -d --name aethera-app --restart unless-stopped -m 1g -p 127.0.0.1:3000:3000 \\`,
        `  -v /var/run/docker.sock:/var/run/docker.sock -v ${DATA}:${DATA} -v ${BACKUPS}:${BACKUPS} -v ${UPLOADS}:${UPLOADS} \\`,
        `  -e APP_PUBLIC_URL=${panelUrl} -e AETHERA_DATA_DIR=${DATA} -e AETHERA_BACKUP_DIR=${BACKUPS} -e AETHERA_UPLOAD_DIR=${UPLOADS} \\`,
        ...env.map((line) => `  -e '${line}' \\`),
        `  --label com.docker.compose.project.working_dir=${COMPOSE} \\`,
        `  ${APP_IMAGE} node -e 'require("http").createServer((q, r) => r.end("panel")).listen(3000)' >/dev/null`,
        `docker cp ${ENTRY} aethera-app:${ENTRY}`,
      ].join("\n"),
      { timeoutMs: 600_000 },
    ),
    "aethera-app",
  );
}

/** The stand-in, up: a fresh machine with Docker, the panel's stack and one server. */
export async function panelHost(m: PanelHost, panelUrl: string): Promise<void> {
  machine(m.name, m.image, m.ip, { systemd: true, dockerVolume: m.volume, packages: ["iproute2", "procps", "iptables"] });
  // Docker's own packages, not Debian 12's: the router needs Docker 28.
  ok(
    await execAsync(m.name, "curl -fsSL https://get.docker.com | sh >/dev/null 2>&1; systemctl enable --now docker.service && docker info >/dev/null", {
      timeoutMs: 900_000,
    }),
    "Docker",
  );
  ok(
    exec(
      m.name,
      [
        "set -e",
        `mkdir -p ${DATA}/demo-one ${BACKUPS} ${UPLOADS} ${COMPOSE}`,
        `echo level > ${DATA}/demo-one/server.properties`,
        `echo JWT_SECRET=very-secret > ${COMPOSE}/.env`,
        // As an installation has them: readable by everyone but for the folders' own rights.
        `chmod 0755 ${DATA} ${DATA}/demo-one ${BACKUPS} ${UPLOADS} ${COMPOSE}; chmod 0644 ${COMPOSE}/.env`,
      ].join("\n"),
    ),
    "the panel's folders",
  );
  ok(
    await execAsync(
      m.name,
      [
        "set -e",
        `docker pull -q ${APP_IMAGE} >/dev/null && docker pull -q mongo:7 >/dev/null`,
        "docker run -d --name aethera-mongo --restart unless-stopped -m 512m -p 127.0.0.1:27017:27017 -v aethera-mongo-data:/data/db \\",
        "  -e MONGO_INITDB_ROOT_USERNAME=aethera -e MONGO_INITDB_ROOT_PASSWORD=db-secret mongo:7 >/dev/null",
      ].join("\n"),
      { timeoutMs: 900_000 },
    ),
    "aethera-mongo",
  );
  const dir = mkdtempSync(path.join(os.tmpdir(), "aethera-panel-host-"));
  try {
    const file = path.join(dir, "panel-host.cjs");
    await bundle(file);
    ok(docker(["cp", file, `${m.name}:${ENTRY}`]), "the host code");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  panelContainer(m, panelUrl);
  serverContainer(m, "one", SERVER_PORT, "running");
}

/** What the panel asks of its own machine, by the real host code in its container. */
export async function askPanelHost<T>(m: PanelHost, verb: string, args: string[] = [], input?: unknown): Promise<T> {
  if (![verb, ...args].every((arg) => /^[A-Za-z0-9._:-]+$/.test(arg))) throw new Error(`Not an argument: ${args.join(" ")}`);
  const run = await execAsync(m.name, `docker exec -i aethera-app node ${ENTRY} ${[verb, ...args].join(" ")}`, {
    input: input === undefined ? "" : JSON.stringify(input),
    timeoutMs: 300_000,
  });
  const line = run.out.trim().split("\n").at(-1) ?? "";
  if (run.status !== 0) throw Object.assign(new Error(run.out.trim()), { code: /^([A-Z_]+) /.exec(line)?.[1] });
  return JSON.parse(line) as T;
}

export function removePanelHost(m: PanelHost): void {
  removeMachine(m.name, m.volume);
}
