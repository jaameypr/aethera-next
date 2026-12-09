// Loaded into a process with `node --require` by the worker tests: every
// inflate fails as the system's fault, not the data's. With
// AETHERA_TEST_INFLATE_FAILS=memory it runs out of memory (Z_MEM_ERROR);
// with "range", a buffer cannot be made (a RangeError without a code).
const zlib = require("node:zlib");

function failure() {
  if (process.env.AETHERA_TEST_INFLATE_FAILS === "range") {
    return new RangeError("Array buffer allocation failed");
  }
  return Object.assign(new Error("Cannot allocate memory"), { code: "Z_MEM_ERROR", errno: -4 });
}

// zlib's own functions are not writable, but can be defined anew.
const original = zlib.createInflateRaw;
Object.defineProperty(zlib, "createInflateRaw", {
  configurable: true,
  enumerable: true,
  value: function createInflateRaw(...args) {
    const stream = original.apply(this, args);
    stream._transform = (_chunk, _encoding, callback) => callback(failure());
    return stream;
  },
});
