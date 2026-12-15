/**
 * Bytes that come in pieces, put together as they come. A list of the pieces
 * has no limit of its own: whoever sends a few MiB one byte at a time has
 * millions of buffers made of them, many times what they hold. This is one
 * buffer, which doubles when it is full, so no byte is copied more than
 * about twice.
 */
export class Gathered {
  private held = Buffer.alloc(0);
  private size = 0;

  constructor(private readonly max: number) {}

  /** false, and nothing of the piece is kept, where there would be more than `max` bytes. */
  add(piece: Uint8Array): boolean {
    const needed = this.size + piece.byteLength;
    if (needed > this.max) return false;
    if (needed > this.held.byteLength) {
      const larger = Buffer.allocUnsafe(Math.min(this.max, Math.max(needed, 2 * this.held.byteLength, 4096)));
      this.held.copy(larger, 0, 0, this.size);
      this.held = larger;
    }
    this.held.set(piece, this.size);
    this.size = needed;
    return true;
  }

  /** What came so far, not copied: to be read before more is added. */
  bytes(): Buffer {
    return this.held.subarray(0, this.size);
  }
}
