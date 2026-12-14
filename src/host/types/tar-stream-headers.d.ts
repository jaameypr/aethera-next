// The header reader of tar-stream (its file headers.js), which walkArchive
// uses to look at headers exactly as tar-stream's extract does.
declare module "tar-stream/headers" {
  export interface DecodedTarHeader {
    name: string;
    size: number;
    type: string;
  }
  export function decode(
    buf: Uint8Array,
    filenameEncoding?: string,
    allowUnknownFormat?: boolean,
  ): DecodedTarHeader | null;
  export function decodePax(buf: Uint8Array): Record<string, string>;
}
