import { describe, it, expect, vi } from "vitest";
import { errorResponse, badRequest } from "@/lib/api/errors";
import { withoutHostPaths } from "@/host/paths";

// What reaches a user never names a path on the host: not in an error of the
// file system, not in a message that happens to hold one.

describe("a path of the host in an error", () => {
  it.each([
    ["ENOENT: no such file or directory, open '/home/.aethera/run/proj-mc/x.txt'", "ENOENT: no such file or directory, open '<path>'"],
    ["Server data directory does not exist (/home/.aethera/run/proj-mc).", "Server data directory does not exist (<path>)."],
    ["Command failed: node \"/app/scripts/backup-worker.js\"", "Command failed: node \"<path>\""],
    ["EACCES: permission denied, mkdir 'C:\\Users\\x\\.aethera\\backup\\imports'", "EACCES: permission denied, mkdir '<path>'"],
    ["Port 25565 is already in use on the host", "Port 25565 is already in use on the host"],
    ["See https://example.com/a/b for help", "See https://example.com/a/b for help"],
    ["Could not read world/region/r.0.0.mca: EIO", "Could not read world/region/r.0.0.mca: EIO"],
  ])("is left out of %j", (message, expected) => {
    expect(withoutHostPaths(message)).toBe(expected);
  });

  it("does not reach the user in the answer to an error that is not the API's own", async () => {
    const err = Object.assign(new Error("ENOENT: no such file or directory, open '/home/.aethera/run/a'"), {
      code: "ENOENT",
      syscall: "open",
      path: "/home/.aethera/run/a",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const body = (await errorResponse(err).json()) as { error: string };

    expect(body.error).not.toContain("/home");
    // An error of the file system is told as the generic text (see error-generic).
    expect(body.error).toBe("Internal error");
  });

  it("leaves the API's own messages as they are", async () => {
    const body = (await errorResponse(badRequest("Server must be stopped to restore a backup")).json()) as {
      error: string;
    };

    expect(body.error).toBe("Server must be stopped to restore a backup");
  });
});
