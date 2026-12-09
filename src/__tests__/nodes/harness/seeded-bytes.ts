/** The piece at `index` of a seeded stream: the same bytes every time it is asked for. */
export function pieceAt(index: number, length: number): Uint8Array {
  const words = new Uint32Array(Math.ceil(length / 4));
  let a = (0x9e3779b9 ^ Math.imul(index + 1, 0x85ebca6b)) >>> 0;
  for (let i = 0; i < words.length; i++) {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    words[i] = (t ^ (t >>> 14)) >>> 0;
  }
  return new Uint8Array(words.buffer, 0, length);
}
