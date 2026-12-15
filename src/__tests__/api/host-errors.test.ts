import { describe, it, expect, vi, beforeEach } from "vitest";
import { errorResponse } from "@/lib/api/errors";
import { HostError } from "@/host/errors";

// What a route answers when a call to a host fails.

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("a host that cannot be reached", () => {
  it("is answered with 503 and a code: the request was fine, the host is not there", async () => {
    const res = errorResponse(new HostError("HOST_UNREACHABLE", 'Host "node-7" is not known to this panel'));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Host "node-7" is not known to this panel',
      code: "HOST_UNREACHABLE",
    });
  });
});

describe("what a host refuses", () => {
  it.each([
    ["OUTSIDE_SERVER_DIR", "Access denied: path is outside the server directory"],
    ["INVALID_NAME", "File name must be a plain file name"],
    ["INVALID_SERVER_REF", "Not a valid server reference"],
  ] as const)("is a request that was wrong: %s is answered with 400", async (code, message) => {
    const res = errorResponse(new HostError(code, message));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message, code });
  });
});

describe("a refusal the page says in the user's language", () => {
  it("is answered with its reason as the code, keeping the status of the host's code", async () => {
    const text = "Not enough free space for this upload: 300 MiB needed (with room to spare), 10 MiB free";
    const res = errorResponse(new HostError("REFUSED", text, { reason: "NO_DISK_ROOM" }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: text, code: "NO_DISK_ROOM" });
  });

  it("says the limit it names, for the page to put into its own words", async () => {
    const limit = 20 * 1024 * 1024 * 1024;
    const res = errorResponse(new HostError("TOO_LARGE", "A file may be at most 20 GiB", { limit }));

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "A file may be at most 20 GiB", code: "TOO_LARGE", limit });
  });

  it("is a job's error with the same text, code and limit as a route's answer", async () => {
    const { publicError } = await import("@/lib/api/errors");

    expect(publicError(new HostError("REFUSED", "No room", { reason: "NO_DISK_ROOM" }))).toEqual({
      text: "No room",
      code: "NO_DISK_ROOM",
    });
    expect(publicError(new HostError("TOO_LARGE", "Too large", { limit: 7 }))).toEqual({
      text: "Too large",
      code: "TOO_LARGE",
      limit: 7,
    });
    expect(publicError(new Error("A plain text of the panel's"))).toEqual({ text: "A plain text of the panel's" });
  });

  it.each(["ENOSPC", "EDQUOT"])("says a disk that filled up while it was written to (%s) as such, for a later try", async (code) => {
    const full = Object.assign(new Error(`${code}: no space left on device, write`), { code, errno: -28, syscall: "write" });
    const res = errorResponse(full);

    // A 5xx: an upload's piece is sent again, and nothing of it is let go of.
    expect(res.status).toBe(507);
    expect(await res.json()).toEqual({ error: "The disk has no room left for this", code: "DISK_FULL" });
  });

  it("says a node's disk that filled up the same way, whatever protocol its runner speaks", async () => {
    const { NodeError } = await import("@/lib/nodes/remote-host");
    const res = errorResponse(new NodeError("ENOSPC", "ENOSPC: no space left on device, write"));

    expect(res.status).toBe(507);
    expect(await res.json()).toEqual({ error: "The disk has no room left for this", code: "DISK_FULL" });
  });

  it("names a place in a server's folder that holds no plain file", async () => {
    const { NotAPlainFileError } = await import("@/host/local/contained-file");
    const res = errorResponse(new NotAPlainFileError());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Not a plain file in the server's folder", code: "NOT_A_PLAIN_FILE" });
  });
});
