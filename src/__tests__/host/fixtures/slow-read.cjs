// Loaded into a process with `node --require` by the backup tests: a file
// named slow.dat is read slowly, 64 KiB every 100 ms, as a large file on a
// slow disk would be. Nothing else changes.
const { Readable } = require("node:stream");
const fs = require("node:fs/promises");

const original = fs.open;
fs.open = async function open(file, ...rest) {
  const handle = await original.call(this, file, ...rest);
  if (String(file).endsWith("slow.dat")) {
    handle.createReadStream = () => {
      let left = 2 * 1024 * 1024;
      return new Readable({
        read() {
          if (left <= 0) {
            this.push(null);
            return;
          }
          setTimeout(() => {
            const size = Math.min(64 * 1024, left);
            left -= size;
            this.push(Buffer.alloc(size, 1));
          }, 100);
        },
      });
    };
  }
  return handle;
};
