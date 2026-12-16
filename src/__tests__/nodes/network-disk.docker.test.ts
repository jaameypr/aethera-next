import { createHash } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import type { BackupRow } from "@/lib/networks/network-backup-types";
import type { NetworkAccess } from "@/lib/networks/network-access";
import type { ServicePlace } from "@/lib/networks/service-disk";
import { exec, execAsync } from "./harness/harness";

// The files and backups of a static service (#60, #61) against a real
// CloudNet: the files helper and what the `cloudnet` user tries on it, what
// CloudNet does with a link in a template when it deletes (F5), a
// backup of a running world, a runner killed in the middle of one, the old
// world brought back, and a whole download.
//
// They need what network-state.docker.test.ts needs: the panel's database
// (the MONGODB_URI of this process) and its nodes' connections in this
// process, a network in it with one connected CloudNet node on a machine of
// the harness, and the task Survival (static, Paper, autoDeleteOnStop off)
// with minServiceCount 0 and none of its services there. The machine's disk
// needs 8 GB free. network-live.docker.test.ts makes that network and runs
// these rows on it:
//
//   NODES_TEST_LIVE=1 npx vitest run src/__tests__/nodes/network-live.docker.test.ts -t "the files and backups"
//
// In a process that has such a network by other means:
// NODES_TEST_DISK=1 NODES_TEST_STATE_NETWORK=<network id> NODES_TEST_STATE_MACHINE=<container>.

const ENABLED = process.env.NODES_TEST_DISK === "1";
/** Known once the network is there, which is after this file was read. */
let NETWORK = "";
let MACHINE = "";
const NAME = "Survival-1";
const FOLDER = `/opt/cloudnet/local/services/${NAME}`;
const KEPT = "/var/lib/aethera/cloudnet-backups";
const SOCKET = "/run/aethera-cloudnet-files.sock";
const MINUTE = 60_000;
/** A block far from the spawn's players, in a chunk the rows keep loaded. */
const BLOCK = "0 200 0";

let access: NetworkAccess;
let owner: string;
let node: string;
let place: ServicePlace;
let client: typeof import("@/lib/networks/cloudnet-client");
let states: typeof import("@/lib/networks/network-state");
let files: typeof import("@/lib/networks/service-files.service");
let backups: typeof import("@/lib/networks/network-backups.service");

async function until<T>(what: string, look: () => Promise<T | false | null | undefined>, timeoutMs: number): Promise<T> {
  for (const end = Date.now() + timeoutMs; ; ) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** A shell line as root on the machine: what it printed. */
function root(script: string, timeoutMs = MINUTE): string {
  const run = exec(MACHINE, script, { timeoutMs });
  if (run.status !== 0) throw new Error(`${script}: ${run.status}: ${run.out}`);
  return run.out.trim();
}
/** The same as the user CloudNet and every plugin run as; how it ended. */
const asCloudnet = (script: string) => exec(MACHINE, `runuser -u cloudnet -- sh -c '${script}'`);

const phase = async () => (await states.getNetworkState(NETWORK)).services.find((s) => s.name === NAME)?.phase ?? null;
const inPhase = (wanted: string, timeoutMs = 4 * MINUTE) => until(`${NAME} to be ${wanted}`, async () => (await phase()) === wanted, timeoutMs);

/** A line typed into the server, and what its log says after it until `answer` is there. */
async function says(command: string, answer: RegExp, timeoutMs = 30_000): Promise<string> {
  const from = Number(root(`wc -l < ${FOLDER}/logs/latest.log`));
  await client.cloudnetCommand(node, `service ${NAME} command ${command}`);
  return until(`${command}: ${answer}`, async () => {
    const lines = root(`tail -n +${from + 1} ${FOLDER}/logs/latest.log`);
    return answer.test(lines) && lines;
  }, timeoutMs);
}
/** The server turns saving on only where it was off. */
const savingIsOn = () => says("save-on", /Saving is already turned on|already (on|enabled)/i);
const blockIsThere = async () => /Test passed/.test(await says(`execute if block ${BLOCK} minecraft:diamond_block`, /Test (passed|failed)/));

/**
 * The chunks in an archive's region files, and how many of them are not
 * whole: each is somewhere in the file by the table in its first 4096 bytes,
 * with its length before it. (The file's own length says nothing: it is
 * filled up to a whole sector only once the server closes it.)
 */
const brokenChunks = (archive: string): string =>
  root(`d=$(mktemp -d) && tar -xzf ${archive} -C $d && find $d -name '*.mca' -size +0 -print0 | xargs -0 perl -e '
    my ($all, $broken) = (0, 0);
    for my $file (@ARGV) {
      open(my $in, "<:raw", $file) or die; my $size = -s $in; read($in, my $table, 4096) == 4096 or die "$file: no table";
      for my $at (unpack("N1024", $table)) {
        next unless $at; $all++;
        my $from = ($at >> 8) * 4096; my $head = "";
        seek($in, $from, 0); read($in, $head, 5);
        my ($length, $kind) = length($head) == 5 ? unpack("NC", $head) : (0, 0);
        $broken++ unless $length > 0 && $from + 4 + $length <= $size && ($kind & 127) >= 1 && ($kind & 127) <= 4;
      }
    }
    print "$all $broken\\n"'; s=$?; rm -rf $d; exit $s`);

const row = async (id: string): Promise<BackupRow> => {
  const found = (await backups.listNetworkBackups(access, NAME)).backups.find((b) => b.id === id);
  if (!found) throw new Error(`Backup ${id} is not in the list`);
  return found;
};
const made = (id: string, timeoutMs = 5 * MINUTE) =>
  until("the backup's end", async () => {
    const now = await row(id);
    return now.state !== "creating" && now;
  }, timeoutMs);
const create = async () => (await backups.createServiceBackup(place, owner)).id;
/** A refused promise's code. */
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => "not refused",
    (err: { code?: string }) => err.code,
  );

describe.skipIf(!ENABLED)("the files and backups of a static service, against a real CloudNet", () => {
  beforeAll(async () => {
    NETWORK = process.env.NODES_TEST_STATE_NETWORK ?? "";
    MACHINE = process.env.NODES_TEST_STATE_MACHINE ?? "";
    expect(NETWORK && MACHINE, "NODES_TEST_STATE_NETWORK and _MACHINE are needed").toBeTruthy();
    await (await import("@/lib/db/connection")).connectDB();
    client = await import("@/lib/networks/cloudnet-client");
    states = await import("@/lib/networks/network-state");
    files = await import("@/lib/networks/service-files.service");
    backups = await import("@/lib/networks/network-backups.service");
    const { NetworkModel } = await import("@/lib/db/models/network");
    const { assertStillHolding } = await import("@/lib/networks/network-access");
    owner = String((await NetworkModel.findById(NETWORK).lean())?.owner);
    access = await assertStillHolding(NETWORK, owner, "network.backups");
    const connected = (await states.getNetworkState(NETWORK)).nodes.find((one) => one.connected);
    if (!connected) throw new Error("No node of the network is connected");
    node = connected.id;
    await client.cloudnetCommand(node, "create by Survival 1 --start");
    await inPhase("running", 6 * MINUTE);
    place = await (await import("@/lib/networks/service-disk")).servicePlace(access, NAME);
    await says(`forceload add 0 0`, /force ?load|forced/i);
    // What a run before this one left on the same network, where it did not come to its end.
    root(`rm -f ${FOLDER}/aethera-large.bin ${FOLDER}/made-after-the-backup`);
    for (const { id } of (await backups.listNetworkBackups(access, NAME)).backups) await backups.removeNetworkBackup(access, id, owner);
  }, 12 * MINUTE);

  afterAll(async () => {
    backups?.forgetNetworkBackups();
    states?.forgetNetworkStates();
    if (process.env.NODES_TEST_LIVE !== "1") await mongoose.disconnect();
  });

  it("F1: the folder is listed without CloudNet's own, and a file is written as the user `cloudnet`", async () => {
    const { entries } = await files.listServiceFolder(place, "");
    expect(entries.map((e) => e.name)).toContain("server.properties");
    expect(entries.map((e) => e.name)).not.toContain(".wrapper");
    expect(root(`ls -a ${FOLDER}`)).toContain(".wrapper");
    expect(await refusal(files.readServiceFile(place, ".wrapper/wrapper.json"))).not.toBe("not refused");

    await files.writeServiceFile(place, owner, "aethera-test.txt", "one", "none");
    expect(root(`stat -c '%U %a' ${FOLDER}/aethera-test.txt`)).toMatch(/^cloudnet 6/);
    expect((await files.readServiceFile(place, "aethera-test.txt")).content).toBe("one");
    await files.moveServiceFile(place, owner, "aethera-test.txt", "aethera-moved.txt");
    await files.removeServiceFile(place, owner, "aethera-moved.txt");
    expect(root(`test -e ${FOLDER}/aethera-moved.txt && echo there || echo gone`)).toBe("gone");
  }, 2 * MINUTE);

  it("F2: what a plugin could lay in the folder leads nowhere: links, links of folders, a pipe", async () => {
    for (const line of [
      `ln -s /etc/passwd ${FOLDER}/evil-file`,
      `ln -s /etc ${FOLDER}/evil-folder`,
      `ln -s ../Lobby-1 ${FOLDER}/evil-up`,
      `mkfifo ${FOLDER}/evil-pipe`,
    ]) {
      expect(asCloudnet(line).status, line).toBe(0);
    }
    for (const path of ["evil-file", "evil-folder/passwd", "evil-up/x", "evil-pipe"]) {
      expect(await refusal(files.readServiceFile(place, path)), path).toMatch(/^(LINK_REFUSED|NOT_FOUND)$/);
    }
    const before = root("sha256sum /etc/passwd");
    expect(await refusal(files.writeServiceFile(place, owner, "evil-folder/aethera", "x", "none"))).toBe("LINK_REFUSED");
    expect(root("test -e /etc/aethera && echo there || echo gone")).toBe("gone");
    // A delete takes the link, not what it leads to.
    for (const path of ["evil-file", "evil-folder", "evil-up", "evil-pipe"]) await files.removeServiceFile(place, owner, path);
    expect(root("sha256sum /etc/passwd")).toBe(before);
  }, 2 * MINUTE);

  it("F3: a path out of the folder is refused by the panel and by the node", async () => {
    const { cloudnetDiskOrder } = await import("@/lib/nodes/cloudnet.service");
    for (const path of ["../Lobby-1/x", "/etc/passwd", "a/../../x"]) {
      expect(await refusal(Promise.resolve().then(() => files.readServiceFile(place, path))), path).not.toBe("not refused");
      expect(await refusal(cloudnetDiskOrder(node, "cloudnet.files.list", { service: NAME, path })), path).toBe("REFUSED");
    }
    // To Linux a backslash is a letter like any other: this is one name, of nothing that is there.
    expect(await refusal(cloudnetDiskOrder(node, "cloudnet.files.list", { service: NAME, path: "a\\..\\b" }))).toBe("NOT_FOUND");
  }, MINUTE);

  it("F4: `cloudnet` reaches neither the helper's socket nor the backups", () => {
    expect(asCloudnet(`ls ${KEPT}`).status).not.toBe(0);
    expect(root(`stat -c '%U %a' ${KEPT}`)).toBe("aethera-runner 700");
    expect(root(`stat -c '%U %G %a' ${SOCKET}`)).toBe("root aethera-runner 660");
    expect(asCloudnet(`curl -s --max-time 3 --unix-socket ${SOCKET} http://x/`).status).not.toBe(0);
    // CloudNet's own process does not even see the folder's content as root would.
    expect(root("systemctl show -p InaccessiblePaths --value cloudnet.service")).toContain(KEPT);
  });

  let first = "";

  it("F5: CloudNet deletes what a link in a template leads to, so the panel deletes nothing where one is", async () => {
    const t = await import("@/lib/networks/templates.service");
    const { deleteTemplate } = await import("@/lib/networks/templates-client");
    const TEMPLATES = "/opt/cloudnet/local/templates/Links";
    const OUT = "/opt/cloudnet/aethera-outside";
    const at = (name: string) => t.templatePlace(access, node, { storage: "local", prefix: "Links", name });
    const user = (script: string) => expect(asCloudnet(script).status, script).toBe(0);
    const below = (folder: string) => root(`cd ${folder} && find . | sort | tr "\\n" " "`).trim();
    const outside = () => `${below(OUT)} ${root(`cat ${OUT}.txt`)}`;
    const WHOLE = ". ./a.txt ./sub ./sub/b.txt one";
    const makeOutside = () =>
      user(`rm -rf ${OUT} && mkdir -p ${OUT}/sub && echo a > ${OUT}/a.txt && echo b > ${OUT}/sub/b.txt && echo one > ${OUT}.txt`);
    const makeLinked = () => user(`rm -rf ${TEMPLATES}/linked && mkdir -p ${TEMPLATES}/linked/plugins && echo x > ${TEMPLATES}/linked/x.txt &&
      ln -s ${OUT} ${TEMPLATES}/linked/plugins/out && ln -s ${OUT}.txt ${TEMPLATES}/linked/file`);
    makeOutside();

    // A service's links do not come into a template with its folder: CloudNet copies what is behind them.
    user(`ln -sfn ${OUT} ${FOLDER}/aethera-out && ln -sfn ${OUT}.txt ${FOLDER}/aethera-file`);
    await client.cloudnetCommand(node, `service ${NAME} copy --template local:Links/copied`);
    const copied = `${TEMPLATES}/copied`;
    await until("the copy", async () => asCloudnet(`test -f ${copied}/aethera-out/sub/b.txt && test -f ${copied}/aethera-file && test -f ${copied}/server.properties`).status === 0, 2 * MINUTE);
    expect(root(`find ${copied} -type l`)).toBe("");
    user(`rm ${FOLDER}/aethera-out ${FOLDER}/aethera-file`);
    await t.removeTemplate(await at("copied"), owner);
    expect(root(`test -e ${copied} && echo there || echo gone`)).toBe("gone");
    expect(outside()).toBe(WHOLE);

    // What CloudNet does by itself. Should a later one no longer do it, the panel need not look for links.
    makeLinked();
    expect(await deleteTemplate(node, (await at("linked")).ref)).toBe(true);
    expect(root(`test -e ${TEMPLATES}/linked && echo there || echo gone`)).toBe("gone");
    expect(outside()).toBe(". one");
    // It passes over a link to nowhere: the template is still there, and said to be gone.
    user(`mkdir -p ${TEMPLATES}/nowhere && ln -s /nowhere ${TEMPLATES}/nowhere/link && echo x > ${TEMPLATES}/nowhere/x.txt`);
    expect(await deleteTemplate(node, (await at("nowhere")).ref)).toBe(true);
    expect(below(`${TEMPLATES}/nowhere`)).toBe(". ./link");
    expect(await refusal(t.removeTemplate(await at("nowhere"), owner))).toBe("TEMPLATE_HAS_LINKS");

    // The panel.
    makeOutside();
    makeLinked();
    const linked = await at("linked");
    const links = ["file", "plugins/out"].map((name) => `local/templates/Links/linked/${name}`);
    const err = await t.removeTemplate(linked, owner).catch((e: { links?: string[] }) => e);
    expect(err).toMatchObject({ code: "TEMPLATE_HAS_LINKS", more: false });
    expect([...(err as { links: string[] }).links].sort()).toEqual(links);
    expect(await refusal(t.emptyFolder(linked, owner, "plugins"))).toBe("TEMPLATE_HAS_LINKS");
    expect(await refusal(t.emptyFolder(linked, owner, "plugins/out/sub"))).toBe("TEMPLATE_HAS_LINKS");
    expect(await refusal(t.removeFile(linked, owner, "plugins/out/a.txt"))).toBe("TEMPLATE_HAS_LINKS");
    expect(outside()).toBe(WHOLE);
    // And CloudNet packs none with a link to a folder: a copy to another node would not be sent, and nobody told.
    expect(await refusal(t.downloadTemplate(linked, owner, null))).not.toBe("not refused");
    // A link to a file, named itself, goes alone.
    await t.removeFile(linked, owner, "file");
    await t.removeFile(linked, owner, "x.txt");
    expect(outside()).toBe(WHOLE);
    user(`rm ${TEMPLATES}/linked/plugins/out`);
    await t.removeTemplate(linked, owner);
    expect(root(`test -e ${TEMPLATES}/linked && echo there || echo gone`)).toBe("gone");
    expect(outside()).toBe(WHOLE);
    root(`rm -rf ${OUT} ${OUT}.txt ${TEMPLATES}`);
  }, 5 * MINUTE);

  it("B1: a backup of the running server: it runs on, saving is on again, and the world in it is whole", async () => {
    // A world these rows ran on before has the block already.
    await says(`setblock ${BLOCK} minecraft:air`, /Changed the block|Could not set/);
    await says(`setblock ${BLOCK} minecraft:diamond_block`, /Changed the block/);
    first = await create();
    const done = await made(first);
    expect(done).toMatchObject({ state: "ready", saved: "saved", error: null });
    expect(done.size).toBeGreaterThan(100_000);
    expect(await phase()).toBe("running");
    await savingIsOn();

    const archive = `${KEPT}/${first}.tar.gz`;
    const names = root(`tar -tzf ${archive}`);
    expect(names).toMatch(/world\/level\.dat/);
    expect(names).not.toMatch(/\.wrapper|^libraries\/|evil/m);
    // level.dat is gzip: it was not cut in the middle.
    root(`d=$(mktemp -d) && tar -xzf ${archive} -C $d && gzip -t $d/world/level.dat; s=$?; rm -rf $d; exit $s`);
    expect(Number(brokenChunks(archive).split(" ")[0])).toBeGreaterThan(50);
    expect(brokenChunks(archive)).toMatch(/ 0$/);
  }, 8 * MINUTE);

  it("B2: the runner killed in the middle of a backup: saving comes back on, and the backup is told as broken off", async () => {
    // Enough that the archive takes a while.
    root(`runuser -u cloudnet -- sh -c 'head -c 3000000000 /dev/urandom > ${FOLDER}/aethera-large.bin'`, 5 * MINUTE);
    const second = await create();
    await until("the archive being written", async () => Number(root(`cat ${KEPT}/*${second}*.part 2>/dev/null | head -c 1048576 | wc -c`) || 0) >= 1_048_576, 2 * MINUTE);
    root("systemctl kill -s KILL aethera-runner");
    const ended = await made(second, 4 * MINUTE);
    expect(ended).toMatchObject({ state: "failed", error: "INTERRUPTED" });
    await until("saving to be on", async () => savingIsOn().then(() => true, () => false), 3 * MINUTE);
    // Nothing of it is left, and the one before is still there.
    expect(root(`ls ${KEPT}`)).not.toContain(second);
    expect((await row(first)).state).toBe("ready");
    root(`rm -f ${FOLDER}/aethera-large.bin`);
    await backups.removeNetworkBackup(access, second, owner);
  }, 15 * MINUTE);

  it("B3: a restore brings the old world back, and starts the server again", async () => {
    await says(`setblock ${BLOCK} minecraft:air`, /Changed the block/);
    await says("save-all flush", /Saved the game/);
    expect(await blockIsThere()).toBe(false);
    root(`runuser -u cloudnet -- touch ${FOLDER}/made-after-the-backup`);

    await backups.restoreNetworkBackup(access, first, owner);
    const ended = await until("the restore's end", async () => {
      const { restore } = await row(first);
      return restore && restore.state !== "running" && restore;
    }, 10 * MINUTE);
    expect(ended).toMatchObject({ state: "done", error: null });
    await inPhase("running");
    expect(await blockIsThere()).toBe(true);
    expect(root(`test -e ${FOLDER}/made-after-the-backup && echo there || echo gone`)).toBe("gone");
    // The folders it worked with are gone, the service's own is CloudNet's user's.
    expect(root(`ls -A /opt/cloudnet/local/services | grep -v '^Survival-1$' | grep -i survival || true`)).toBe("");
    expect(root(`stat -c %U ${FOLDER}`)).toBe("cloudnet");
  }, 15 * MINUTE);

  it("B4: a restore while CloudNet keeps one running: maintenance meanwhile, and off again", async () => {
    await client.cloudnetCommand(node, "tasks task Survival set minServiceCount 1");
    const maintenance = async () => (await states.getNetworkState(NETWORK)).tasks.find((one) => one.name === "Survival");
    await until("the new minimum", async () => (await maintenance())?.minServices === 1, MINUTE);
    try {
      // It is on for a few seconds only, less than the panel's state may be old: CloudNet's own file says it.
      const wasOn = execAsync(
        MACHINE,
        `for i in $(seq 1200); do grep -q '"maintenance": true' /opt/cloudnet/local/tasks/Survival.json && exit 0; sleep 0.1; done; exit 1`,
        { timeoutMs: 3 * MINUTE },
      );
      await backups.restoreNetworkBackup(access, first, owner);
      await until("the restore's end", async () => (await row(first)).restore?.state === "done", 10 * MINUTE);
      expect((await wasOn).status).toBe(0);
      await until("the maintenance's end", async () => (await maintenance())?.maintenance === false, MINUTE);
      await inPhase("running");
      // Not a second one in its place.
      expect((await states.getNetworkState(NETWORK)).services.filter((s) => s.task === "Survival").map((s) => s.name)).toEqual([NAME]);
    } finally {
      await client.cloudnetCommand(node, "tasks task Survival set minServiceCount 0");
    }
  }, 15 * MINUTE);

  it("B5: a download is the archive, byte for byte", async () => {
    const { stream, size } = await backups.downloadNetworkBackup(access, first, owner);
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const piece of stream as unknown as AsyncIterable<Uint8Array>) {
      hash.update(piece);
      bytes += piece.byteLength;
    }
    expect(bytes).toBe(size);
    expect(hash.digest("hex")).toBe(root(`sha256sum ${KEPT}/${first}.tar.gz`).split(" ")[0]);
  }, 5 * MINUTE);

  it("B6: an archive somebody changed on the node is not given out as whole, nor restored", async () => {
    const archive = `${KEPT}/${first}.tar.gz`;
    root(`cp -p ${archive} /root/kept.tar.gz && printf x | dd of=${archive} bs=1 seek=5000 conv=notrunc 2>/dev/null`);
    try {
      const { stream } = await backups.downloadNetworkBackup(access, first, owner);
      await expect(
        (async () => {
          for await (const piece of stream as unknown as AsyncIterable<Uint8Array>) void piece;
        })(),
      ).rejects.toThrow();
      await backups.restoreNetworkBackup(access, first, owner);
      const ended = await until("the restore's end", async () => {
        const { restore } = await row(first);
        return restore && restore.state !== "running" && restore;
      }, 10 * MINUTE);
      expect(ended).toMatchObject({ state: "failed", error: "BACKUP_CHANGED" });
      // The files are those from before.
      await inPhase("running");
      expect(await blockIsThere()).toBe(true);
    } finally {
      root(`cp -p /root/kept.tar.gz ${archive} && rm /root/kept.tar.gz`);
    }
  }, 15 * MINUTE);

  it("B7: the network's rule: the oldest goes once there are more than it keeps", async () => {
    await backups.setBackupRule(access, owner, { keep: 2, days: null });
    try {
      const later = [];
      for (let i = 0; i < 2; i++) {
        later.push(await create());
        expect((await made(later[i])).state).toBe("ready");
      }
      const left = async () => (await backups.listNetworkBackups(access, NAME)).backups.map((b) => b.id);
      await until("the oldest to go", async () => !(await left()).includes(first), MINUTE);
      expect((await left()).sort()).toEqual([...later].sort());
      expect(root(`ls ${KEPT}`)).not.toContain(first);
    } finally {
      await backups.setBackupRule(access, owner, { keep: null, days: null });
    }
  }, 10 * MINUTE);

  it("B8: a stopped service is backed up as it is, without a start", async () => {
    await client.cloudnetCommand(node, `service ${NAME} stop`);
    await until("the stop", async () => (await phase()) !== "running", 2 * MINUTE);
    const id = await create();
    expect(await made(id)).toMatchObject({ state: "ready", saved: "stopped" });
    expect(await phase()).not.toBe("running");
  }, 6 * MINUTE);
});
