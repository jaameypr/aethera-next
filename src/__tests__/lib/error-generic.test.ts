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

describe("a request that was wrong", () => {
  it("with a body that is no JSON is answered 400", async () => {
    let syntax: unknown;
    try {
      JSON.parse("{not json");
    } catch (err) {
      syntax = err;
    }

    const res = errorResponse(syntax);

    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("The request body is not valid JSON");
  });

  it("with an id that is no id is answered 400", async () => {
    const mongoose = (await import("mongoose")).default;
    const cast = new mongoose.Error.CastError("ObjectId", "not-an-id", "_id");

    const res = errorResponse(cast);

    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("Invalid id");
  });

  it("whose data the database refuses is answered 400 with what is wrong", async () => {
    const mongoose = (await import("mongoose")).default;
    const invalid = new mongoose.Error.ValidationError();
    invalid.addError("port", new mongoose.Error.ValidatorError({ message: "Path `port` is required.", path: "port" }));

    const res = errorResponse(invalid);

    expect(res.status).toBe(400);
    expect((await body(res)).error).toContain("Path `port` is required.");
  });
});

describe("the text a client is given for an error", () => {
  it("follows the same rule wherever it is given", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { publicErrorMessage } = await import("@/lib/api/errors");
    const fs = Object.assign(new Error("connect ENOENT /var/run/docker.sock"), { code: "ENOENT", syscall: "connect" });

    expect(publicErrorMessage(fs)).toBe("Internal error");
    expect(publicErrorMessage(badRequest("Server must be stopped"))).toBe("Server must be stopped");
    expect(publicErrorMessage(new Error("Server not found"))).toBe("Server not found");
    expect(publicErrorMessage("not an error", "Failed to start server")).toBe("Failed to start server");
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
