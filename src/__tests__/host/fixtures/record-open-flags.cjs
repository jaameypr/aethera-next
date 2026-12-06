// Loaded into a process with `node --require` by the worker tests: writes
// the flags of every file the process opens through fs.promises.open into
// the file the environment names, one line each. Nothing else changes.
const fs = require("node:fs/promises");
const { appendFileSync } = require("node:fs");

const record = process.env.OPEN_FLAGS_FILE;
const original = fs.open;
fs.open = async function open(file, flags, ...rest) {
  if (record && typeof flags === "number") appendFileSync(record, `${flags} ${file}\n`);
  return original.call(this, file, flags, ...rest);
};
