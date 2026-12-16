import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { uploadForm } from "@/lib/api/upload-form";

// Next copies a request body through the middleware and passes on only its
// first 10 MB, ending the stream there without a word (body-streams: "Request
// body exceeded 10 MB ... Only the first 10 MB will be available"). A route
// that reads a form must not take a broken file for a whole one.

const MB = 1024 * 1024;
const BOUNDARY = "----aethera-test-boundary";

/** A multipart body as a browser makes it: the identifier, then the file. */
function multipart(fileBytes: number): Uint8Array {
  const head = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="identifier"\r\n\r\nmy-file\r\n` +
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  const body = Buffer.alloc(head.length + fileBytes + tail.length, 0x61);
  head.copy(body, 0);
  tail.copy(body, head.length + fileBytes);
  return body;
}

function request(body: Uint8Array, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/files", {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}`, ...headers },
    body: body as unknown as BodyInit,
  });
}

describe("the routes that read a form (mods, plugins, datapacks, a server's files)", () => {
  it("refuse a body that was cut off at 10 MB as one that is too large, with a code", async () => {
    const whole = multipart(12 * MB);
    const cut = whole.subarray(0, 10 * MB);
    await expect(uploadForm(request(cut, { "content-length": String(whole.length) }))).rejects.toMatchObject({
      statusCode: 413,
      code: "REQUEST_TOO_LARGE",
    });
    await expect(uploadForm(request(cut))).rejects.toMatchObject({ statusCode: 413, code: "REQUEST_TOO_LARGE" });
    expect((await uploadForm(request(multipart(1 * MB)))).get("identifier")).toBe("my-file");
  });
});
