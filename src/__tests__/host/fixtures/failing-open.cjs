// Loaded into a process with `node --require` by the backup tests: a file
// named denied.dat cannot be opened (EACCES), as one the process may not
// read. Nothing else changes.
const fs = require("node:fs/promises");

const original = fs.open;
fs.open = async function open(file, ...rest) {
  if (String(file).endsWith("denied.dat")) {
    throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), {
      code: "EACCES",
      syscall: "open",
    });
  }
  return original.call(this, file, ...rest);
};
