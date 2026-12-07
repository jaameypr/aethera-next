import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REGISTRY_ADDRESS, docker, upRegistry } from "./harness/harness";
import { VM_NEW, VM_OLD, bash, copyInstallFiles, quote, removeVm, startVm, type Vm } from "./harness/vm";

// Moving the panel, the scripts for real: aethera-migrate.sh export on the
// stand-in of the old machine, install.sh --restore on the stand-in of the new
// one, and aethera-migrate.sh resume to go back. The panel's container is a
// stand-in image here (it only runs); the database, the module, its volume and
// image, the folders and the files are real. What the panel does with them is
// the other stand-in test (panel-move-node1.docker.test.ts). Opt in; it needs Docker:
//
//   NODES_TEST_PANEL_MOVE=1 npx vitest run src/__tests__/nodes/panel-move-scripts.docker.test.ts
//
// `npx tsx src/__tests__/nodes/harness/cli.ts down` removes the machines.

const ENABLED = process.env.NODES_TEST_PANEL_MOVE === "1";

/** A passphrase of this test, nothing else. */
const PASSPHRASE = "correct horse battery staple 7";
const TAG = "9.9.9";
const IMAGE_REPO = `${REGISTRY_ADDRESS}/aethera-next`;
const DIR = "/opt/aethera";
const DATA = "/home/.aethera/run";
const BACKUP = "/home/.aethera/backup";
// Not in .env: the folder compose mounts by default, which the export reads from the container.
const UPLOAD = "/app/.aethera/world_upload";
const NEW_URL = "https://new.panel.test";
const PULLED = `${REGISTRY_ADDRESS}/nodes-test-pulled`;
const SPACED = "imports/my world (1).tar.gz";
/** A file name with ": " in it, as `sha256sum -c` writes its answers. */
const COLON = "a: b.dat";
const MONGO_VOLUME = "aethera_mongo-data";
const MIGRATE = "/harness/src/aethera-migrate.sh";

function ok(vm: Vm, script: string, timeoutMs = 300_000): string {
  const run = bash(vm, script, { timeoutMs });
  if (run.status !== 0) throw new Error(`${vm.name}: ${script.slice(0, 120)}…\n${run.out}`);
  return run.out;
}

/** JavaScript in the machine's panel database; prints what it prints. */
function mongo(vm: Vm, js: string): string {
  const run = bash(
    vm,
    `JS=$(cat); docker exec -e AETHERA_JS="$JS" aethera-mongo sh -c 'mongosh -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --quiet aethera --eval "$AETHERA_JS"'`,
    { input: js, timeoutMs: 60_000 },
  );
  if (run.status !== 0) throw new Error(`${vm.name} mongo: ${run.out}`);
  return run.out.trim();
}

/** The passphrase goes in on stdin, which becomes descriptor 3: never an argument. */
function withPassphrase(vm: Vm, script: string, passphrase = PASSPHRASE, timeoutMs = 900_000) {
  return bash(vm, `exec 3<&0 </dev/null; export AETHERA_PASSPHRASE_FD=3; ${script}`, {
    input: `${passphrase}\n`,
    timeoutMs,
  });
}

const restore = (bundle: string, passphrase = PASSPHRASE) =>
  withPassphrase(
    VM_NEW,
    `cd /root && AETHERA_RAW_BASE=file:///harness/src bash /harness/src/install.sh --restore ${bundle} --yes`,
    passphrase,
  );

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitUntil(vm: Vm, check: string, timeoutMs: number): void {
  const end = Date.now() + timeoutMs;
  while (bash(vm, check).status !== 0) {
    if (Date.now() > end) throw new Error(`${vm.name}: not within ${timeoutMs / 1000} s: ${check}`);
    sleepMs(1000);
  }
}

/**
 * An export that waits for its passphrase on a pipe (descriptor 3), so the
 * test can change something after the export checked and before it stops the
 * panel; `givePassphrase` lets it go on.
 */
function exportHeld(out: string, flags = ""): void {
  ok(VM_OLD, "rm -f /tmp/pp /tmp/held.log /tmp/held.status && mkfifo /tmp/pp");
  const script = `exec 3<>/tmp/pp; cd /root; AETHERA_PASSPHRASE_FD=3 bash ${MIGRATE} export ${flags} --yes --out ${out} > /tmp/held.log 2>&1; echo $? > /tmp/held.status`;
  ok(VM_OLD, `nohup setsid bash -c ${quote(script)} >/dev/null 2>&1 &`);
  waitUntil(VM_OLD, "grep -q 'writes one bundle' /tmp/held.log", 180_000);
}

function givePassphrase(): { status: number; out: string } {
  expect(bash(VM_OLD, "cat > /tmp/pp", { input: `${PASSPHRASE}
` }).status).toBe(0);
  waitUntil(VM_OLD, "test -s /tmp/held.status", 900_000);
  const status = Number(ok(VM_OLD, "cat /tmp/held.status").trim());
  const out = ok(VM_OLD, "cat /tmp/held.log");
  ok(VM_OLD, "rm -f /tmp/pp");
  return { status, out };
}

/** A command as the user tester, who is not root. */
const asTester = (vm: Vm, script: string) => bash(vm, `su -s /bin/bash tester -c ${quote(script)}`);

const generationOf = (vm: Vm) => Number(mongo(vm, "print(db.panelidentities.findOne().generation)"));
const imageId = (vm: Vm, ref: string) => bash(vm, `docker image inspect -f '{{.Id}}' ${ref} 2>/dev/null`).out.trim();

const waitMongo = (vm: Vm) =>
  ok(vm, `for i in $(seq 1 90); do [ "$(docker inspect -f '{{.State.Health.Status}}' aethera-mongo 2>/dev/null)" = healthy ] && exit 0; sleep 2; done; exit 1`);

const running = (vm: Vm, name: string) =>
  bash(vm, `docker inspect -f '{{.State.Running}}' ${name} 2>/dev/null`).out.trim() === "true";

/** The new machine as it was: no installation, nothing Docker made for one. */
function wipeNew(): void {
  ok(
    VM_NEW,
    [
      "docker rm -f $(docker ps -aq) >/dev/null 2>&1 || true",
      "docker volume rm $(docker volume ls -q) >/dev/null 2>&1 || true",
      "docker network rm aethera-net >/dev/null 2>&1 || true",
      `rm -rf ${DIR} /home/.aethera /app/.aethera`,
      `docker rmi aethera-mod-stats:1.0.0 ${PULLED}:latest >/dev/null 2>&1 || true`,
      "umount /root/small >/dev/null 2>&1 || true",
    ].join("; "),
  );
}

/** The bundle from the old machine to the new one, as the owner would copy it. */
function carry(from: string, to: string): void {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "nodes-test-bundle-"));
  try {
    const file = path.join(tmp, "bundle.aeb");
    expect(docker(["cp", `${VM_OLD.name}:${from}`, file]).status).toBe(0);
    expect(docker(["cp", file, `${VM_NEW.name}:${to}`]).status).toBe(0);
    // As scp or a USB stick leaves it for root: root's, and no one else may write it.
    ok(VM_NEW, `chown root:root ${to} && chmod 600 ${to}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * A bundle as plain tar, changed by `change` (a script in the unpacked
 * folder /root/craft, with the tar at /root/craft.tar), and encrypted again
 * with the passphrase: what only someone who knows it could make.
 */
function crafted(name: string, change: string): string {
  ok(
    VM_NEW,
    [
      "set -e",
      "rm -rf /root/craft /root/craft.tar && mkdir /root/craft",
      "export GNUPGHOME=$(mktemp -d)",
      "gpg --batch --quiet --pinentry-mode loopback --passphrase-file /root/.pass --decrypt /root/bundle.aeb > /root/craft.tar",
      "cd /root/craft",
      change,
      `rm -f /root/${name}`,
      `gpg --batch --quiet --pinentry-mode loopback --passphrase-file /root/.pass --symmetric --cipher-algo AES256 -o /root/${name} /root/craft.tar`,
    ].join("\n"),
  );
  return `/root/${name}`;
}


describe.skipIf(!ENABLED)("moving the panel: the scripts, on two stand-in machines", () => {
  /** The old panel's generation when the bundle was written. */
  let exportedGeneration = 0;
  /** The id of the pulled module's image on the old machine. */
  let pulledId = "";

  beforeAll(() => {
    upRegistry();
    startVm(VM_OLD);
    startVm(VM_NEW);
    for (const vm of [VM_OLD, VM_NEW]) ok(vm, "adduser -D -s /bin/bash tester");
    ok(VM_NEW, "docker pull -q alpine:3.20 >/dev/null", 300_000);
    // The passphrase for crafting test bundles, on the new machine only (the
    // old one is searched for it after the export).
    expect(bash(VM_NEW, "umask 077; cat > /root/.pass", { input: PASSPHRASE }).status).toBe(0);

    // The panel's image: a stand-in that only runs, in the registry by digest.
    // A module's image that is pulled (here: built under that name, never pushed).
    ok(
      VM_OLD,
      [
        "set -e",
        "mkdir -p /harness/stub && cd /harness/stub",
        `printf 'FROM alpine:3.20\\nSTOPSIGNAL SIGKILL\\nCMD ["sh", "-c", "while :; do sleep 3600; done"]\\n' > Dockerfile`,
        `docker build -q -t ${IMAGE_REPO}:${TAG} . >/dev/null`,
        `docker push -q ${IMAGE_REPO}:${TAG} >/dev/null`,
        `printf 'FROM alpine:3.20\\nLABEL pulled=1\\nSTOPSIGNAL SIGKILL\\nCMD ["sh", "-c", "while :; do sleep 3600; done"]\\n' > Dockerfile`,
        `docker build -q -t ${PULLED}:latest . >/dev/null`,
      ].join("\n"),
      600_000,
    );

    // The old machine: installed as the README says; the upload folder left
    // to compose's default; then data.
    ok(
      VM_OLD,
      [
        "set -e",
        `cd /root && AETHERA_RAW_BASE=file:///harness/src AETHERA_DIR=${DIR} AETHERA_TAG=${TAG} AETHERA_IMAGE=${IMAGE_REPO} bash /harness/src/install.sh </dev/null`,
        `echo AETHERA_IMAGE=${IMAGE_REPO} >> ${DIR}/.env`,
        `cd ${DIR} && sed -i '/^AETHERA_WORLD_UPLOAD_DIR=/d' .env && docker compose -f docker-compose.prod.yml up -d >/dev/null 2>&1`,
      ].join("\n"),
      900_000,
    );
    waitMongo(VM_OLD);
    mongo(
      VM_OLD,
      `
      const admin = new ObjectId();
      db.users.insertMany([
        { _id: admin, username: "root", email: "root@test", passwordHash: "x", roles: [], permissions: [] },
        { username: "second", email: "second@test", passwordHash: "x", roles: [], permissions: [] },
      ]);
      db.projects.insertOne({ key: "alpha", name: "Alpha", owner: admin, members: [] });
      const nodeId = new ObjectId();
      db.nodes.insertOne({ _id: nodeId, name: "berlin", state: "active", createdBy: admin });
      db.servers.insertOne({ name: "remote", projectKey: "alpha", identifier: "remote", runtime: "minecraft", image: "x", tag: "y", port: 25565, memory: 512, host: nodeId.toString(), status: "running", containerId: "a".repeat(64) });
      db.backups.insertMany([
        { serverId: new ObjectId(), name: "old", filename: "old.tar.gz", path: "${BACKUP}/old.tar.gz", size: 12, status: "completed", strategy: "sync" },
        { serverId: new ObjectId("000000000000000000000000"), name: "imp", filename: "imp.tar.gz", path: "${BACKUP}/imports/imp.tar.gz", size: 7, status: "completed", strategy: "import" },
        { serverId: new ObjectId("000000000000000000000000"), name: "spaced", filename: "my world (1).tar.gz", path: "${BACKUP}/${SPACED}", size: 7, status: "completed", strategy: "import" },
        { serverId: new ObjectId(), name: "n", filename: "n.tar.gz", path: new ObjectId().toString() + "/n.tar.gz", host: nodeId.toString(), status: "completed" },
      ]);
      db.userfiles.insertOne({ identifier: "f1", originalFilename: "a.png", storagePath: "${UPLOAD}/upload-1", mimeType: "image/png", sizeBytes: 5, userId: admin, expiresAt: new Date(Date.now() + 86400000) });
      db.installedmodules.insertMany([
        { moduleId: "stats", name: "Stats", version: "1.0.0", type: "docker", status: "running",
          manifest: { id: "stats", version: "1.0.0", docker: { build: { repository: "https://invalid.example/stats" }, volumes: { data: "/data" } } },
          config: [], sidebar: [], permissions: [], installedBy: admin },
        { moduleId: "pulled", name: "Pulled", version: "2.0.0", type: "docker", status: "running",
          manifest: { id: "pulled", version: "2.0.0", docker: { image: "${PULLED}" } },
          config: [], sidebar: [], permissions: [], installedBy: admin },
      ]);
      db.panelidentities.insertOne({ publicKey: "k", sealedPrivateKey: "s", generation: 3, panelId: "p1" });
      db.panelmoves.insertOne({ key: "panel", maintenance: { since: new Date(), reason: "move", by: admin },
        prepared: { at: new Date(), by: admin, address: { mode: "new", url: "${NEW_URL}", issuedAt: 1 }, servers: "nodes",
          leftovers: [{ name: "gone-1", travels: true }, { name: "gone-2", travels: false }], announcedTo: [], panelVersion: "${TAG}" },
        exported: null, restore: null });
      print("seeded");
      `,
    );
    ok(
      VM_OLD,
      [
        "set -e",
        `mkdir -p ${DATA}/gone-1/world ${DATA}/gone-2 ${BACKUP}/imports ${UPLOAD}`,
        `echo level > ${DATA}/gone-1/world/level.dat`,
        `echo colon > '${DATA}/gone-1/world/${COLON}'`,
        `echo stays > ${DATA}/gone-2/file`,
        `printf 'old-archive!' > ${BACKUP}/old.tar.gz`,
        `printf 'import!' > ${BACKUP}/imports/imp.tar.gz`,
        `printf 'spaced!' > '${BACKUP}/${SPACED}'`,
        `printf 'no record' > ${BACKUP}/stray.tar.gz`,
        `printf 'hello' > ${UPLOAD}/upload-1`,
        // A module built here: its image, its volume, its container.
        "mkdir -p /harness/mod && cd /harness/mod",
        `printf 'FROM alpine:3.20\\nSTOPSIGNAL SIGKILL\\nCMD ["sh", "-c", "while :; do sleep 3600; done"]\\n' > Dockerfile`,
        "docker build -q -t aethera-mod-stats:1.0.0 . >/dev/null",
        "docker volume create aethera-mod-stats-data >/dev/null",
        "docker run --rm -v aethera-mod-stats-data:/data alpine:3.20 sh -c 'echo module-data > /data/kept'",
        "docker run -d --name aethera-mod-stats --label aethera.type=module --network aethera-net -v aethera-mod-stats-data:/data aethera-mod-stats:1.0.0 >/dev/null",
        // A module whose image is pulled.
        `docker run -d --name aethera-mod-pulled --label aethera.type=module --network aethera-net ${PULLED}:latest >/dev/null`,
      ].join("\n"),
    );
  }, 60 * 60_000);

  afterAll(() => {
    if (process.env.NODES_TEST_KEEP !== "1") {
      removeVm(VM_OLD);
      removeVm(VM_NEW);
    }
  });

  it("runs as root only", () => {
    for (const command of ["export --yes", "resume --yes"]) {
      const run = asTester(VM_OLD, `cd /tmp && bash ${MIGRATE} ${command}`);
      expect(run.status).not.toBe(0);
      expect(run.out).toMatch(/must run as root/);
    }
    const restoring = asTester(
      VM_NEW,
      "cd /tmp && touch /tmp/x.aeb && AETHERA_RAW_BASE=file:///harness/src bash /harness/src/install.sh --restore /tmp/x.aeb --yes",
    );
    expect(restoring.status).not.toBe(0);
    expect(restoring.out).toMatch(/must run as root/);
    expect(running(VM_OLD, "aethera-app")).toBe(true);
  });

  it("refuses to export a move that was not prepared, and stops nothing", () => {
    mongo(VM_OLD, `db.panelmoves.updateOne({ key: "panel" }, { $rename: { prepared: "preparedAside" } })`);
    const run = withPassphrase(VM_OLD, `cd /root && bash ${MIGRATE} export --yes --out /root/never.aeb`);
    mongo(VM_OLD, `db.panelmoves.updateOne({ key: "panel" }, { $rename: { preparedAside: "prepared" } })`);
    expect(run.status).not.toBe(0);
    expect(run.out).toMatch(/not prepared/);
    expect(running(VM_OLD, "aethera-app")).toBe(true);
    expect(bash(VM_OLD, "test -e /root/never.aeb").status).not.toBe(0);
  });

  it("refuses servers of this machine without --include-local-servers", () => {
    mongo(VM_OLD, `db.servers.insertOne({ name: "here", projectKey: "alpha", identifier: "here", runtime: "minecraft", image: "x", tag: "y", port: 25570, memory: 512 })`);
    const run = withPassphrase(VM_OLD, `cd /root && bash ${MIGRATE} export --yes --out /root/never.aeb`);
    mongo(VM_OLD, `db.servers.deleteOne({ identifier: "here" })`);
    expect(run.status).not.toBe(0);
    expect(run.out).toMatch(/--include-local-servers/);
    expect(running(VM_OLD, "aethera-app")).toBe(true);
  });

  it("refuses while servers move between hosts, or a move waits for its confirmation, and stops nothing", () => {
    for (const [doc, says] of [
      [`{ state: "moving", pending: [], waitingFor: null, error: null }`, /moving between hosts/],
      [`{ state: "moved", pending: [], waitingFor: null, error: null }`, /waits? for (its|their) confirmation/],
    ] as const) {
      mongo(VM_OLD, `db.servermoves.insertOne(${doc})`);
      const run = withPassphrase(VM_OLD, `cd /root && bash ${MIGRATE} export --yes --out /root/never.aeb`);
      mongo(VM_OLD, "db.servermoves.deleteMany({})");
      expect(run.status, run.out).not.toBe(0);
      expect(run.out).toMatch(says);
      expect(running(VM_OLD, "aethera-app")).toBe(true);
      expect(bash(VM_OLD, "test -e /root/never.aeb").status).not.toBe(0);
    }
  });

  it("refuses before it stops anything when a recorded backup or a chosen folder cannot travel, and lists them", () => {
    mongo(
      VM_OLD,
      `db.backups.insertOne({ serverId: new ObjectId(), name: "lost", filename: "lost.tar.gz", path: "${BACKUP}/lost.tar.gz", status: "completed", strategy: "sync" });
       db.panelmoves.updateOne({ key: "panel" }, { $push: { "prepared.leftovers": { name: "gone-3", travels: true } } })`,
    );
    const run = withPassphrase(VM_OLD, `cd /root && bash ${MIGRATE} export --yes --out /root/never.aeb`);
    mongo(
      VM_OLD,
      `db.backups.deleteOne({ name: "lost" }); db.panelmoves.updateOne({ key: "panel" }, { $pull: { "prepared.leftovers": { name: "gone-3" } } })`,
    );
    expect(run.status).not.toBe(0);
    expect(run.out).toContain(`${BACKUP}/lost.tar.gz`);
    expect(run.out).toContain("gone-3");
    expect(run.out).toMatch(/Nothing was stopped/);
    for (const name of ["aethera-app", "aethera-mongo", "aethera-mod-stats", "aethera-mod-pulled"]) {
      expect(running(VM_OLD, name)).toBe(true);
    }
  });

  it("refuses before it stops anything when the bundle's disk has not enough room", () => {
    ok(VM_OLD, "mkdir -p /root/small && mount -t tmpfs -o size=1m tmpfs /root/small");
    try {
      const run = withPassphrase(VM_OLD, `cd /root && bash ${MIGRATE} export --yes --out /root/small/b.aeb`);
      expect(run.status).not.toBe(0);
      expect(run.out).toMatch(/not enough free space/i);
      expect(running(VM_OLD, "aethera-app")).toBe(true);
      expect(ok(VM_OLD, "ls -A /root/small").trim()).toBe("");
    } finally {
      ok(VM_OLD, "umount /root/small; rmdir /root/small");
    }
  });

  it("after a failure once the panel stopped: removes the partial bundle and says how to go back; a second run keeps the list of what the first stopped", () => {
    const statsId = ok(VM_OLD, "docker inspect -f '{{.Id}}' aethera-mod-stats").trim().slice(0, 12);

    // The bundle's name is taken by the time the bundle is written.
    exportHeld("/root/fail.aeb");
    ok(VM_OLD, "mkdir /root/fail.aeb");
    const first = givePassphrase();
    ok(VM_OLD, "rmdir /root/fail.aeb 2>/dev/null || rm -rf /root/fail.aeb");
    expect(first.status, first.out).not.toBe(0);
    expect(first.out).toMatch(/sudo bash aethera-migrate\.sh resume/);
    expect(ok(VM_OLD, "find /root -name '*.partial' | wc -l").trim()).toBe("0");
    expect(running(VM_OLD, "aethera-app")).toBe(false);
    expect(ok(VM_OLD, `cat ${DIR}/.aethera-migrate/stopped`)).toContain(statsId);

    // The owner starts the panel by hand (its modules stay stopped), runs the
    // export again, and a job starts after the export checked.
    ok(VM_OLD, `cd ${DIR} && docker compose -f docker-compose.prod.yml up -d >/dev/null 2>&1`);
    waitMongo(VM_OLD);
    exportHeld("/root/fail.aeb");
    mongo(VM_OLD, `db.asyncjobs.insertOne({ type: "backup", status: "running", createdAt: new Date() })`);
    const second = givePassphrase();
    mongo(VM_OLD, "db.asyncjobs.deleteMany({})");
    expect(second.status, second.out).not.toBe(0);
    expect(second.out).toMatch(/job\(s\) are running/);
    expect(second.out).toMatch(/sudo bash aethera-migrate\.sh resume/);
    expect(ok(VM_OLD, `cat ${DIR}/.aethera-migrate/stopped`)).toContain(statsId);

    // Back to the old panel, its modules too.
    const back = bash(VM_OLD, `cd /root && bash ${MIGRATE} resume --yes`, { timeoutMs: 600_000 });
    expect(back.status, back.out).toBe(0);
    for (const name of ["aethera-app", "aethera-mod-stats", "aethera-mod-pulled"]) expect(running(VM_OLD, name)).toBe(true);
  }, 30 * 60_000);

  it("exports: stops everything, deletes nothing, and writes a bundle that cannot be read without the passphrase", () => {
    exportedGeneration = generationOf(VM_OLD);
    pulledId = imageId(VM_OLD, `${PULLED}:latest`);
    expect(pulledId).toMatch(/^sha256:/);
    const run = withPassphrase(
      VM_OLD,
      [
        // Every process's arguments, five times a second, while the export runs.
        "( while :; do ps -o args >> /tmp/ps.log 2>/dev/null; sleep 0.2; done ) & MON=$!",
        `cd /root && bash ${MIGRATE} export --yes --out /root/bundle.aeb; status=$?`,
        "kill $MON",
        "exit $status",
      ].join("\n"),
    );
    expect(run.status, run.out).toBe(0);
    expect(run.out).toMatch(/The bundle is written and checked/);

    for (const name of ["aethera-app", "aethera-mongo", "aethera-mod-stats", "aethera-mod-pulled"]) {
      expect(running(VM_OLD, name)).toBe(false);
    }
    ok(VM_OLD, `test -f ${DATA}/gone-1/world/level.dat && test -f ${DATA}/gone-2/file && test -f ${BACKUP}/old.tar.gz && test -f ${DIR}/.env`);
    expect(ok(VM_OLD, "stat -c %a /root/bundle.aeb").trim()).toBe("600");

    // Encrypted: not a tar, nothing of the files in it, and a wrong passphrase opens nothing.
    expect(bash(VM_OLD, "tar -tf /root/bundle.aeb >/dev/null 2>&1").status).not.toBe(0);
    expect(bash(VM_OLD, "grep -c -a -e module-data -e old-archive -e JWT_SECRET /root/bundle.aeb").out.trim()).toBe("0");
    const wrong = bash(
      VM_OLD,
      "H=$(mktemp -d); gpg --homedir $H --batch --pinentry-mode loopback --passphrase-fd 0 --decrypt /root/bundle.aeb > /dev/null",
      { input: "not the passphrase\n" },
    );
    expect(wrong.status).not.toBe(0);

    // The passphrase was in no process's arguments, and is in no file.
    expect(ok(VM_OLD, "wc -l < /tmp/ps.log").trim()).not.toBe("0");
    expect(bash(VM_OLD, "grep -F -c -f - /tmp/ps.log", { input: `${PASSPHRASE}\n` }).out.trim()).toBe("0");
    const found = bash(
      VM_OLD,
      "grep -r -l -F -f - /root /tmp /var/tmp /opt /home /app /harness /etc 2>/dev/null | grep -v '^/tmp/ps.log$' || true",
      { input: `${PASSPHRASE}\n` },
    );
    expect(found.out.trim()).toBe("");
  }, 30 * 60_000);

  it("refuses a changed bundle and a wrong passphrase, and touches nothing", () => {
    carry("/root/bundle.aeb", "/root/bundle.aeb");
    ok(
      VM_NEW,
      "cp /root/bundle.aeb /root/changed.aeb && size=$(stat -c %s /root/changed.aeb) && printf 'XXXXXXXXXXXXXXXX' | dd of=/root/changed.aeb bs=1 seek=$((size / 2)) conv=notrunc 2>/dev/null",
    );
    for (const [bundle, passphrase] of [
      ["/root/changed.aeb", PASSPHRASE],
      ["/root/bundle.aeb", "not the passphrase at all"],
    ]) {
      const run = restore(bundle, passphrase);
      expect(run.status, run.out).not.toBe(0);
      expect(run.out).toMatch(/The bundle is refused/);
      expect(bash(VM_NEW, `test -e ${DIR}/.env`).status).not.toBe(0);
      expect(ok(VM_NEW, "docker ps -aq | wc -l").trim()).toBe("0");
      expect(ok(VM_NEW, "docker volume ls -q | wc -l").trim()).toBe("0");
    }
  }, 30 * 60_000);

  it("refuses a bundle that a user other than root could change between its two readings", () => {
    try {
      ok(VM_NEW, "cp /root/bundle.aeb /home/tester/b.aeb && chown tester /home/tester/b.aeb");
      const run = restore("/home/tester/b.aeb");
      expect(run.status, run.out).not.toBe(0);
      expect(run.out).toMatch(/only root can change/);
      expect(bash(VM_NEW, `test -e ${DIR}/.env`).status).not.toBe(0);
    } finally {
      ok(VM_NEW, "rm -f /home/tester/b.aeb");
      wipeNew();
    }
  }, 30 * 60_000);

  it("runs only the aethera-migrate.sh that wrote the bundle, and says when the files come from elsewhere", () => {
    try {
      ok(VM_NEW, `echo '# changed' >> ${MIGRATE}`);
      const run = restore("/root/bundle.aeb");
      expect(run.status, run.out).not.toBe(0);
      expect(run.out).toMatch(/not the one that wrote this bundle/);
      expect(run.out).toMatch(/AETHERA_RAW_BASE/);
      expect(bash(VM_NEW, `test -e ${DIR}/.env`).status).not.toBe(0);
    } finally {
      copyInstallFiles(VM_NEW);
      wipeNew();
    }
  }, 30 * 60_000);

  it("refuses a bundle whose files do not match its list, and one of a version it cannot run", () => {
    const badSum = crafted(
      "badsum.aeb",
      [
        "tar -xf /root/craft.tar meta/SHA256SUMS",
        // The first file of data/ gets another checksum in the list.
        `awk '!done && index($0, "  data/") == 65 { $0 = "${"0".repeat(64)}" substr($0, 65); done = 1 } { print }' meta/SHA256SUMS > sums && mv sums meta/SHA256SUMS`,
        "tar --delete -f /root/craft.tar meta/SHA256SUMS && tar -rf /root/craft.tar meta/SHA256SUMS",
      ].join("\n"),
    );
    const run = restore(badSum);
    expect(run.status, run.out).not.toBe(0);
    expect(run.out).toMatch(/does not match its list of contents/);

    for (const [name, sed, says] of [
      ["format.aeb", "s/^format=1$/format=2/", /format 2/],
      ["mongo8.aeb", "s/^mongo_version=.*/mongo_version=8.0.4/", /MongoDB 8\.0\.4/],
    ] as const) {
      const bundle = crafted(
        name,
        `tar -xf /root/craft.tar meta/MANIFEST && sed -i '${sed}' meta/MANIFEST && tar --delete -f /root/craft.tar meta/MANIFEST && tar -rf /root/craft.tar meta/MANIFEST`,
      );
      const refused = restore(bundle);
      expect(refused.status, refused.out).not.toBe(0);
      expect(refused.out).toMatch(says);
      expect(bash(VM_NEW, `test -e ${DIR}/.env`).status).not.toBe(0);
      expect(ok(VM_NEW, "docker ps -aq | wc -l").trim()).toBe("0");
    }
  }, 30 * 60_000);

  it("refuses a crafted bundle: a device file, a damaged list of pieces, a system folder to install into", () => {
    const cases: [string, string, RegExp][] = [
      ["device.aeb", "mkdir -p data && mknod data/zero c 1 5 && tar -rf /root/craft.tar data/zero", /special files/],
      [
        "pieces.aeb",
        "tar -xf /root/craft.tar meta/PIECES && sed -i '1s/^\\([^ ]*\\) .*/\\1 x 1/' meta/PIECES && tar --delete -f /root/craft.tar meta/PIECES && tar -rf /root/craft.tar meta/PIECES",
        /list of pieces/,
      ],
      [
        "etc.aeb",
        "tar -xf /root/craft.tar meta/MANIFEST && sed -i 's|^install_dir=.*|install_dir=/etc|' meta/MANIFEST && tar --delete -f /root/craft.tar meta/MANIFEST && tar -rf /root/craft.tar meta/MANIFEST",
        /system folder/,
      ],
    ];
    for (const [name, change, says] of cases) {
      try {
        const refused = restore(crafted(name, change));
        expect(refused.status, refused.out).not.toBe(0);
        expect(refused.out).toMatch(says);
        expect(bash(VM_NEW, `test -e ${DIR}/.env || test -e /etc/.env`).status).not.toBe(0);
        expect(ok(VM_NEW, "docker ps -aq | wc -l").trim()).toBe("0");
      } finally {
        ok(VM_NEW, "rm -f /etc/.env /etc/docker-compose.prod.yml /etc/.env.example /etc/cloudflared-setup.sh");
        wipeNew();
      }
    }
  }, 30 * 60_000);

  it("does not start a panel on a database that is not the bundle's (an empty volume makes a fresh one)", () => {
    const noDb = crafted(
      "nodb.aeb",
      [
        `tar --delete --wildcards -f /root/craft.tar 'vol/${MONGO_VOLUME}/*' 'vol/${MONGO_VOLUME}'`,
        "tar -xf /root/craft.tar meta/SHA256SUMS meta/PIECES",
        `sed -i '/  vol\\/${MONGO_VOLUME}\\//d' meta/SHA256SUMS && sed -i '/^volume:${MONGO_VOLUME} /d' meta/PIECES`,
        "tar --delete -f /root/craft.tar meta/SHA256SUMS meta/PIECES && tar -rf /root/craft.tar meta/SHA256SUMS meta/PIECES",
      ].join("\n"),
    );
    const run = restore(noDb);
    expect(run.status, run.out).not.toBe(0);
    expect(run.out).toMatch(/not the bundle's: the panel is not started/);
    expect(bash(VM_NEW, "docker inspect aethera-app >/dev/null 2>&1").status).not.toBe(0);
    expect(running(VM_NEW, "aethera-mongo")).toBe(false);
    wipeNew();
  }, 30 * 60_000);

  it("refuses an image in the bundle that carries names, and says exactly what to remove", () => {
    try {
      const tagged = crafted(
        "tagged.aeb",
        [
          "mkdir -p image && docker save -o image/stats.tar alpine:3.20",
          "tar --delete -f /root/craft.tar image/stats.tar && tar -rf /root/craft.tar image/stats.tar",
          "tar -xf /root/craft.tar meta/SHA256SUMS",
          `h=$(sha256sum image/stats.tar | cut -c1-64) && awk -v h="$h" 'index($0, "  image/stats.tar") == 65 { $0 = h substr($0, 65) } { print }' meta/SHA256SUMS > sums && mv sums meta/SHA256SUMS`,
          "tar --delete -f /root/craft.tar meta/SHA256SUMS && tar -rf /root/craft.tar meta/SHA256SUMS",
        ].join("\n"),
      );
      const run = restore(tagged);
      expect(run.status, run.out).not.toBe(0);
      expect(run.out).toMatch(/carries names/);
      expect(run.out).toContain(`docker volume rm ${MONGO_VOLUME}`);
      expect(run.out).toMatch(/docker compose -p aethera/);
      expect(bash(VM_NEW, "docker inspect aethera-app >/dev/null 2>&1").status).not.toBe(0);
    } finally {
      wipeNew();
    }
  }, 30 * 60_000);

  it("refuses an image that carries a tagged second image, however its list is written, and changes no image here", () => {
    const before = imageId(VM_NEW, "mongo:7");
    try {
      expect(before).toMatch(/^sha256:/);
      const evil = crafted(
        "evil.aeb",
        [
          "mkdir -p image && tar -xf /root/craft.tar image/stats.tar",
          "id=$(docker load -i image/stats.tar | sed -n 's/^Loaded image ID: //p') && test -n \"$id\"",
          "docker tag alpine:3.20 nodes-test-evil:1",
          "rm -rf /root/evil && mkdir /root/evil && docker save \"$id\" nodes-test-evil:1 | tar -xf - -C /root/evil",
          "docker rmi nodes-test-evil:1 >/dev/null && { docker rmi \"$id\" >/dev/null 2>&1 || true; }",
          // Only manifest.json names the second image, as mongo:7, with a space after "RepoTags":.
          "cd /root/evil && rm -f index.json oci-layout repositories",
          `sed -i 's/"nodes-test-evil:1"/"mongo:7"/; s/"RepoTags":\\[/"RepoTags": [/g' manifest.json`,
          "grep -q '\"RepoTags\": \\[\"mongo:7\"' manifest.json",
          "tar -cf /root/craft/image/stats.tar * && cd /root/craft && rm -rf /root/evil",
          "tar --delete -f /root/craft.tar image/stats.tar && tar -rf /root/craft.tar image/stats.tar",
          "tar -xf /root/craft.tar meta/SHA256SUMS",
          `h=$(sha256sum image/stats.tar | cut -c1-64) && awk -v h="$h" 'index($0, "  image/stats.tar") == 65 { $0 = h substr($0, 65) } { print }' meta/SHA256SUMS > sums && mv sums meta/SHA256SUMS`,
          "tar --delete -f /root/craft.tar meta/SHA256SUMS && tar -rf /root/craft.tar meta/SHA256SUMS",
        ].join("\n"),
      );
      const run = restore(evil);
      expect(run.status, run.out).not.toBe(0);
      expect(run.out).toMatch(/carries names/);
      expect(imageId(VM_NEW, "mongo:7")).toBe(before);
      expect(bash(VM_NEW, "docker inspect aethera-app >/dev/null 2>&1").status).not.toBe(0);
    } finally {
      wipeNew();
      // A restore that let the second image through took mongo:7: the next tests need it back.
      if (before) bash(VM_NEW, `docker tag ${before} mongo:7`);
    }
  }, 30 * 60_000);

  it("restores: same settings, database, modules and files at the same paths, the new address, a higher generation, in maintenance", () => {
    // A runner of a node runs on this machine already (a stand-in container).
    ok(VM_NEW, "docker run -d --name aethera-runner alpine:3.20 sh -c 'while :; do sleep 3600; done' >/dev/null");
    const run = restore("/root/bundle.aeb");
    expect(run.status, run.out).toBe(0);
    const [, from, to] = run.out.match(/Generation (\d+) → (\d+)/) ?? [];
    expect(Number(from)).toBe(exportedGeneration);
    expect(Number(to)).toBeGreaterThan(exportedGeneration);
    expect(Number(to)).toBeGreaterThanOrEqual(1_700_000_000);
    expect(run.out).toContain(NEW_URL);
    expect(run.out).toMatch(/Delete the bundle, or keep it offline/);

    expect(running(VM_NEW, "aethera-app")).toBe(true);
    const same = "grep -v -e '^AETHERA_LOCAL_HOST=' -e '^APP_PUBLIC_URL=' " + `${DIR}/.env | sha256sum`;
    expect(ok(VM_NEW, same)).toBe(ok(VM_OLD, same));
    expect(ok(VM_NEW, `grep '^AETHERA_LOCAL_HOST=' ${DIR}/.env`).trim()).toBe("AETHERA_LOCAL_HOST=off");
    expect(ok(VM_NEW, `grep '^APP_PUBLIC_URL=' ${DIR}/.env`).trim()).toBe(`APP_PUBLIC_URL=${NEW_URL}`);
    expect(ok(VM_NEW, `stat -c %a ${DIR}/.env`).trim()).toBe("600");
    expect(ok(VM_NEW, "docker inspect -f '{{json .NetworkSettings.Networks}}' aethera-runner")).toContain("aethera-net");

    ok(
      VM_NEW,
      `test -f ${DATA}/gone-1/world/level.dat && test -f '${DATA}/gone-1/world/${COLON}' && test -f ${BACKUP}/old.tar.gz && test -f ${BACKUP}/imports/imp.tar.gz && test -f '${BACKUP}/${SPACED}' && test -f ${UPLOAD}/upload-1`,
    );
    expect(bash(VM_NEW, `test -e ${DATA}/gone-2`).status).not.toBe(0);
    expect(bash(VM_NEW, `test -e ${BACKUP}/stray.tar.gz`).status).not.toBe(0);
    expect(ok(VM_NEW, "docker run --rm -v aethera-mod-stats-data:/data alpine:3.20 cat /data/kept").trim()).toBe("module-data");
    ok(VM_NEW, "docker image inspect aethera-mod-stats:1.0.0 >/dev/null");
    expect(imageId(VM_NEW, `${PULLED}:latest`)).toBe(pulledId);

    const record = JSON.parse(
      mongo(
        VM_NEW,
        `const m = db.panelmoves.findOne({ key: "panel" }); print(JSON.stringify({ restore: m.restore, maintenance: m.maintenance, prepared: m.prepared, exported: m.exported, generation: db.panelidentities.findOne().generation, users: db.users.countDocuments() }))`,
      ),
    );
    expect(record.generation).toBe(Number(to));
    expect(record.users).toBe(2);
    expect(record.maintenance.reason).toBe("restored");
    expect(record.prepared ?? null).toBeNull();
    expect(record.exported ?? null).toBeNull();
    expect(record.restore).toMatchObject({
      fromGeneration: exportedGeneration,
      generation: Number(to),
      panelVersion: TAG,
      includeLocalServers: false,
      localHostOff: true,
      repairs: null,
      counts: { users: 2, servers: 1, backups: 4, modules: 2, nodes: 1, userFiles: 1 },
    });
    expect([...record.restore.images].sort()).toEqual(["pulled", "stats"]);
    const pieces = Object.fromEntries(
      (record.restore.pieces as { piece: string; missing: number; files: number }[]).map((p) => [p.piece, p]),
    );
    expect(Object.keys(pieces).sort()).toEqual(
      ["backup", "data", "image:pulled", "image:stats", "install", `volume:${MONGO_VOLUME}`, "volume:aethera-mod-stats-data", "upload"].sort(),
    );
    for (const p of Object.values(pieces)) expect(p.missing).toBe(0);
    expect(pieces.backup.files).toBe(3);
  }, 30 * 60_000);

  it("gives a second restore of the same bundle a higher generation than the first", () => {
    const first = generationOf(VM_NEW);
    wipeNew();
    const run = restore("/root/bundle.aeb");
    expect(run.status, run.out).toBe(0);
    expect(generationOf(VM_NEW)).toBeGreaterThan(first);
  }, 30 * 60_000);

  it("goes back: the old panel starts again with a generation above the new one's, its modules too, and says what is lost", () => {
    const newGeneration = generationOf(VM_NEW);
    ok(VM_NEW, "docker stop aethera-app >/dev/null");
    const run = bash(VM_OLD, `cd /root && bash ${MIGRATE} resume --above ${newGeneration} --yes`, { timeoutMs: 600_000 });
    expect(run.status, run.out).toBe(0);
    expect(run.out).toMatch(/not on this panel/);
    expect(run.out).toMatch(/Delete the bundle, or keep it offline/);
    expect(run.out).toMatch(/tunnel/);
    expect(run.out).toMatch(/--include-local-servers/);
    for (const name of ["aethera-app", "aethera-mod-stats", "aethera-mod-pulled"]) expect(running(VM_OLD, name)).toBe(true);
    const state = JSON.parse(
      mongo(VM_OLD, `print(JSON.stringify({ generation: db.panelidentities.findOne().generation, reason: db.panelmoves.findOne({ key: "panel" }).maintenance.reason }))`),
    );
    expect(state.reason).toBe("resumed");
    expect(state.generation).toBeGreaterThan(newGeneration);
  }, 30 * 60_000);

  it("does not resume on a database that holds no export (an empty volume makes a fresh one)", () => {
    try {
      ok(VM_NEW, `cd ${DIR} && docker compose -f docker-compose.prod.yml down -v >/dev/null 2>&1`);
      const run = bash(VM_NEW, `cd ${DIR} && bash ${MIGRATE} resume --yes`, { timeoutMs: 600_000 });
      expect(run.status, run.out).not.toBe(0);
      expect(run.out).toMatch(/holds no export/);
      expect(running(VM_NEW, "aethera-app")).toBe(false);
      expect(running(VM_NEW, "aethera-mongo")).toBe(false);
    } finally {
      wipeNew();
    }
  }, 30 * 60_000);

  it("with --include-local-servers: the servers of this machine stop and travel with the whole data and backup folders", () => {
    ok(
      VM_OLD,
      [
        "set -e",
        `mkdir -p ${DATA}/alpha-survival/world && echo survival > ${DATA}/alpha-survival/world/level.dat`,
        "docker run -d --name alpha-survival alpine:3.20 sh -c 'while :; do sleep 3600; done' >/dev/null",
      ].join("\n"),
    );
    const containerId = ok(VM_OLD, "docker inspect -f '{{.Id}}' alpha-survival").trim();
    mongo(
      VM_OLD,
      `db.servers.insertOne({ name: "survival", projectKey: "alpha", identifier: "survival", runtime: "minecraft", image: "x", tag: "y", port: 25565, memory: 512, status: "running", containerId: "${containerId}" });
       db.panelmoves.updateOne({ key: "panel" }, { $set: { "prepared.servers": "include-local", maintenance: { since: new Date(), reason: "move", by: null } } })`,
    );
    const refused = withPassphrase(VM_OLD, `cd /root && bash ${MIGRATE} export --yes --out /root/never.aeb`);
    expect(refused.status).not.toBe(0);
    expect(refused.out).toMatch(/--include-local-servers/);

    const before = generationOf(VM_OLD);
    const run = withPassphrase(VM_OLD, `cd /root && bash ${MIGRATE} export --include-local-servers --yes --out /root/local.aeb`);
    expect(run.status, run.out).toBe(0);
    expect(running(VM_OLD, "alpha-survival")).toBe(false);
    expect(ok(VM_OLD, `cat ${DIR}/.aethera-migrate/stopped`)).toContain(containerId.slice(0, 12));

    wipeNew();
    carry("/root/local.aeb", "/root/local.aeb");
    // A machine with a runner does not take this machine's servers.
    ok(VM_NEW, "docker run -d --name aethera-runner alpine:3.20 sh -c 'while :; do sleep 3600; done' >/dev/null");
    const withRunner = restore("/root/local.aeb");
    expect(withRunner.status).not.toBe(0);
    expect(withRunner.out).toMatch(/A runner runs on this machine/);
    ok(VM_NEW, "docker rm -f aethera-runner >/dev/null");

    const restored = restore("/root/local.aeb");
    expect(restored.status, restored.out).toBe(0);
    ok(VM_NEW, `test -f ${DATA}/alpha-survival/world/level.dat && test -f ${DATA}/gone-2/file && test -f ${BACKUP}/stray.tar.gz`);
    const record = JSON.parse(mongo(VM_NEW, `print(JSON.stringify(db.panelmoves.findOne({ key: "panel" }).restore))`));
    expect(record).toMatchObject({ includeLocalServers: true, localHostOff: false, fromGeneration: before });
    expect(record.generation).toBeGreaterThan(before);
  }, 40 * 60_000);
});
