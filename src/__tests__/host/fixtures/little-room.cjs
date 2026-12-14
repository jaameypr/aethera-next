// Loaded into a process with `node --require` by the restore tests: every
// disk says it has AETHERA_TEST_FREE_BYTES free, in whole 4 KiB blocks.
// Nothing else changes.
const fsp = require("node:fs/promises");

const free = Number(process.env.AETHERA_TEST_FREE_BYTES);
const original = fsp.statfs;
fsp.statfs = async function statfs(...args) {
  const seen = await original.apply(this, args);
  return { ...seen, bavail: Math.floor(free / 4096), bsize: 4096 };
};
