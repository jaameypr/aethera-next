// Loaded into a process with `node --require` by the restore tests: every
// disk says it has AETHERA_TEST_FREE_BYTES free, in whole blocks of
// AETHERA_TEST_BLOCK bytes (4 KiB unless said), of the file system type
// AETHERA_TEST_FS_TYPE and with AETHERA_TEST_FREE_INODES inodes free, where
// said. With AETHERA_TEST_HOLD_DIR, the process waits once it has written a
// claim of room (room-claims): it says so with the file "claimed" in that
// folder, and goes on once there is a file "go". With AETHERA_TEST_CLAIM_LOG,
// each claim as it is written is added to that file, a line each. Nothing
// else changes.
const fsp = require("node:fs/promises");
const path = require("node:path");

const free = Number(process.env.AETHERA_TEST_FREE_BYTES);
const block = Number(process.env.AETHERA_TEST_BLOCK) || 4096;
const type = process.env.AETHERA_TEST_FS_TYPE ? Number(process.env.AETHERA_TEST_FS_TYPE) : undefined;
const inodes = process.env.AETHERA_TEST_FREE_INODES ? Number(process.env.AETHERA_TEST_FREE_INODES) : undefined;

const statfs = fsp.statfs;
fsp.statfs = async function (...args) {
  const seen = await statfs.apply(this, args);
  return {
    ...seen,
    bavail: Math.floor(free / block),
    bsize: block,
    ...(type !== undefined ? { type } : {}),
    ...(inodes !== undefined ? { ffree: inodes, files: Math.max(Number(seen.files), inodes + 1) } : {}),
  };
};

const log = process.env.AETHERA_TEST_CLAIM_LOG;
if (log) {
  const rename = fsp.rename;
  fsp.rename = async function (from, to) {
    const text = /claim-[a-f0-9-]{36}\.json$/.test(String(to)) ? await fsp.readFile(from, "utf-8") : null;
    await rename.call(this, from, to);
    if (text !== null) await fsp.appendFile(log, text + "\n");
  };
}

const hold = process.env.AETHERA_TEST_HOLD_DIR;
if (hold) {
  const rename = fsp.rename;
  const there = (file) => fsp.stat(file).then(() => true, () => false);
  fsp.rename = async function (from, to) {
    await rename.call(this, from, to);
    if (/claim-[a-f0-9-]{36}\.json$/.test(String(to))) {
      await fsp.writeFile(path.join(hold, "claimed"), "");
      while (!(await there(path.join(hold, "go")))) await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
}
