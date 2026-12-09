// Loaded into a process with `node --require` by the upload tests: a new
// restore copy (restores/<uuid>.tar.gz) is opened but nothing can be written
// to it, as on a disk that is full. Nothing else changes.
const fs = require("node:fs");

const COPY = /restores[\\/][0-9a-f-]{36}\.tar\.gz$/;

function full() {
  return Object.assign(new Error("ENOSPC: no space left on device, write"), {
    code: "ENOSPC",
    syscall: "write",
    errno: -28,
  });
}

const original = fs.createWriteStream;
fs.createWriteStream = function createWriteStream(file, ...rest) {
  const stream = original.call(this, file, ...rest);
  if (COPY.test(String(file))) {
    stream._write = (_chunk, _encoding, callback) => callback(full());
    stream._writev = (_chunks, callback) => callback(full());
  }
  return stream;
};
