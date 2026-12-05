// Loaded into a process with `node --require` by the backup tests: a file
// named broken.dat fails to be read after its first chunk, as a disk that
// gives up in the middle of a file would. Nothing else changes.
const { Readable } = require("node:stream");
const fs = require("node:fs/promises");

const BROKEN = "broken.dat";

const original = fs.open;
fs.open = async function open(file, ...rest) {
  const handle = await original.call(this, file, ...rest);
  if (String(file).endsWith(BROKEN)) {
    handle.createReadStream = () => {
      let sent = false;
      return new Readable({
        read() {
          if (!sent) {
            sent = true;
            this.push(Buffer.alloc(1024, 1));
          } else {
            this.destroy(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
          }
        },
      });
    };
  }
  return handle;
};
