/**
 * Bytes or a stream, read in pieces of a given size: what both ends of a
 * transfer cut a file into. Holds no more than one piece and the chunk read
 * past it.
 */
export class PieceReader {
  private chunks: Uint8Array[] = [];
  private buffered = 0;
  private ended = false;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | null;

  constructor(source: Uint8Array | ReadableStream<Uint8Array>) {
    if (source instanceof Uint8Array) {
      if (source.byteLength) this.chunks.push(source);
      this.buffered = source.byteLength;
      this.ended = true;
      this.reader = null;
    } else {
      this.reader = source.getReader();
    }
  }

  /** The next `max` bytes; fewer only at the end, none once it is there. */
  async take(max: number): Promise<Uint8Array> {
    while (this.buffered < max && !this.ended) await this.readChunk();
    const size = Math.min(max, this.buffered);
    const first = this.chunks[0];
    if (first && first.byteLength >= size) {
      const bytes = first.subarray(0, size);
      if (first.byteLength === size) this.chunks.shift();
      else this.chunks[0] = first.subarray(size);
      this.buffered -= size;
      return bytes;
    }
    const out = new Uint8Array(size);
    let at = 0;
    while (at < size) {
      const chunk = this.chunks[0];
      const part = Math.min(chunk.byteLength, size - at);
      out.set(chunk.subarray(0, part), at);
      at += part;
      if (part === chunk.byteLength) this.chunks.shift();
      else this.chunks[0] = chunk.subarray(part);
    }
    this.buffered -= size;
    return out;
  }

  /** Whether nothing more will come; reads until it knows. */
  async atEnd(): Promise<boolean> {
    while (this.buffered === 0 && !this.ended) await this.readChunk();
    return this.buffered === 0;
  }

  /** Lets go of what is held, and of the stream. */
  cancel(): void {
    this.chunks = [];
    this.buffered = 0;
    if (this.reader && !this.ended) void this.reader.cancel().catch(() => {});
    this.ended = true;
  }

  private async readChunk(): Promise<void> {
    const { done, value } = await this.reader!.read();
    if (done) {
      this.ended = true;
      return;
    }
    if (value && value.byteLength) {
      this.chunks.push(value);
      this.buffered += value.byteLength;
    }
  }
}
