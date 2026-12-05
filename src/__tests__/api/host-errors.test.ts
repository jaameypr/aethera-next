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
