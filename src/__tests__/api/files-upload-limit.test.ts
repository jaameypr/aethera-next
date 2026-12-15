import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// POST /api/files takes a whole file in one multipart request. Next copies a
// request body through the middleware and passes on only its first 10 MB,
// ending the stream there without a word (body-streams: "Request body
// exceeded 10 MB ... Only the first 10 MB will be available"). The route
// must not keep a broken file, and must say why in a way a page can word.

vi.mock("@/lib/auth/guards", () => ({
  withAuth: (handler: (req: NextRequest, ctx: { session: { userId: string }; params: object }) => Promise<Response>) =>
    (req: NextRequest) => handler(req, { session: { userId: "u1" }, params: {} }),
}));
const stored: { name: string; size: number }[] = [];
vi.mock("@/lib/services/user-file.service", () => ({
  uploadUserFile: vi.fn(async (file: File) => {
    stored.push({ name: file.name, size: file.size });
    return { identifier: "x", originalFilename: file.name, sizeBytes: file.size };
  }),
  listUserFiles: vi.fn(async () => []),
}));

import { POST } from "@/app/api/files/route";
import { USER_FILE_MAX_BYTES } from "@/lib/utils/user-file-limit";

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

beforeEach(() => {
  stored.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("POST /api/files", () => {
  it("takes a file under the limit", async () => {
    const res = await POST(request(multipart(1 * MB)), { params: Promise.resolve({}) });
    expect(res.status).toBe(201);
    expect(stored).toEqual([{ name: "big.bin", size: 1 * MB }]);
  });

  it("keeps nothing of a body that was cut at 10 MB, and says the file is too large", async () => {
    const whole = multipart(12 * MB);
    // What the middleware passes on: the first 10 MB; the headers are the browser's own.
    const cut = whole.subarray(0, 10 * MB);
    const res = await POST(request(cut, { "content-length": String(whole.length) }), { params: Promise.resolve({}) });

    expect(stored).toEqual([]);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "FILE_TOO_LARGE", limit: USER_FILE_MAX_BYTES });
  });

  it("keeps nothing of a cut body that names no length, and says it did not arrive whole", async () => {
    const cut = multipart(12 * MB).subarray(0, 10 * MB);
    const res = await POST(request(cut), { params: Promise.resolve({}) });

    expect(stored).toEqual([]);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "FILE_TOO_LARGE", limit: USER_FILE_MAX_BYTES });
  });

  it("refuses a file over the limit that came whole (the limit is the same everywhere)", async () => {
    const res = await POST(request(multipart(USER_FILE_MAX_BYTES + 1)), { params: Promise.resolve({}) });
    expect(stored).toEqual([]);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "FILE_TOO_LARGE", limit: USER_FILE_MAX_BYTES });
  });

  it("takes a file exactly at the limit", async () => {
    const res = await POST(request(multipart(USER_FILE_MAX_BYTES)), { params: Promise.resolve({}) });
    expect(res.status).toBe(201);
  });
});

describe("the other routes that read a form (mods, plugins, datapacks, a server's files)", () => {
  it("refuse a body that was cut off at 10 MB as one that is too large, with a code", async () => {
    const { uploadForm } = await import("@/lib/api/upload-form");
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
