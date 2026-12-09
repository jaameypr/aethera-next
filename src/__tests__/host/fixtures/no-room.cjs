// Loaded into a process with `node --require` by the upload tests: every
// disk says it has 4 KiB free. Nothing else changes.
const fsp = require("node:fs/promises");

const original = fsp.statfs;
fsp.statfs = async function statfs(...args) {
  const seen = await original.apply(this, args);
  return { ...seen, bavail: 1, bsize: 4096 };
};
