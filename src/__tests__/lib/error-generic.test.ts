import { describe, it, expect, vi, afterEach } from "vitest";
import { errorResponse, badRequest } from "@/lib/api/errors";
import { HostError } from "@/host/errors";
import { withoutHostPaths } from "@/host/paths";

// What a client is told when something fails: the panel's own messages as
// they are, everything else as one generic text. The whole error goes to the
// server's log. No path of the host reaches the client either way.

afterEach(() => vi.restoreAllMocks());

const body = async (res: Response) => (await res.json()) as { error: string; code?: string };

describe("an error that reaches a client", () => {
  it("of the file system becomes one generic text, and is logged whole", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = Object.assign(new Error("EACCES: permission denied, open '/home/my files/world.dat'"), {
      code: "EACCES",
      errno: -13,
      syscall: "open",
      path: "/home/my files/world.dat",
    });

    const res = errorResponse(err);

    expect(res.status).toBe(500);
    expect(await body(res)).toEqual({ error: "Internal error", code: "INTERNAL_ERROR" });
    expect(logged.mock.calls.flat()).toContain(err);
  });

  it.each([
    ["a type error", new TypeError("Cannot read properties of undefined (reading 'x')")],
    ["a library's error with a status", Object.assign(new Error("(HTTP code 500) server error - mount /home/x"), { statusCode: 500 })],
  ])("of another kind (%s) becomes the generic text", async (_what, err) => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await body(errorResponse(err))).toEqual({ error: "Internal error", code: "INTERNAL_ERROR" });
  });

  it("of the panel's own keeps its text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await body(errorResponse(badRequest("Server must be stopped")))).error).toBe("Server must be stopped");
    expect((await body(errorResponse(new HostError("INVALID_NAME", "Not a plain file name")))).error).toBe(
      "Not a plain file name",
    );
    expect((await body(errorResponse(new Error("Server cannot be started from state: running")))).error).toBe(
      "Server cannot be started from state: running",
    );
  });
});

describe("a path of the host in a message", () => {
  it.each([
    ["EACCES: permission denied, open '/home/my files/world.dat'", "EACCES: permission denied, open '<path>'"],
    ["at file:///app/.next/server/chunk.js:10:5", "at <path>"],
    ["ENOENT:/home/.aethera/run/x", "ENOENT:<path>"],
    ['open "C:\\Users\\a b\\x.txt"', 'open "<path>"'],
    ["See https://example.com/a/b", "See https://example.com/a/b"],
  ])("is left out of %j", (message, expected) => {
    expect(withoutHostPaths(message)).toBe(expected);
  });
});
