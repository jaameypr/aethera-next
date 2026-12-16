import "server-only";

/**
 * The Content-Disposition of a download called `filename`, in any script
 * (RFC 6266). Encoded in a plain `filename`, some browsers save "my%20world.zip".
 */
export function attachment(filename: string): string {
  const name = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename*=UTF-8''${name}`;
}

/**
 * A file sent to a browser as a download, whatever it is: what a service's
 * plugins wrote is never shown as a page of the panel, and a browser is told
 * not to guess what it is. With a size, it notices one that broke off.
 */
export function fileResponse(file: { stream: ReadableStream<Uint8Array>; size: number | null; filename: string }): Response {
  return new Response(file.stream, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": attachment(file.filename),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cache-Control": "no-store",
      ...(file.size !== null ? { "Content-Length": String(file.size) } : {}),
    },
  });
}
