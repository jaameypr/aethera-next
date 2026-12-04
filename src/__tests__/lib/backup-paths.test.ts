import { describe, it, expect } from "vitest";
import path from "node:path";
import { createRequire } from "node:module";
import { sanitizeBackupFilename, isInsideDir } from "@/lib/utils/backup-paths";

// The worker is a plain CommonJS script that runs outside Next. It carries its
// own copy of the two helpers, so both copies are held to the same cases.
const worker = createRequire(import.meta.url)(
  path.resolve(__dirname, "../../../scripts/backup-worker.js"),
) as {
  sanitizeBackupFilename: (input: unknown) => string;
  isInsideDir: (root: string, candidate: string) => boolean;
};

const implementations = [
  { name: "app", sanitize: sanitizeBackupFilename, inside: isInsideDir },
  { name: "worker", sanitize: worker.sanitizeBackupFilename, inside: worker.isInsideDir },
];

describe.each(implementations)("sanitizeBackupFilename ($name)", ({ sanitize }) => {
  it("keeps an ordinary archive name", () => {
    expect(sanitize("world-2026.tar.gz")).toBe("world-2026.tar.gz");
    expect(sanitize("My Server Backup.zip")).toBe("My Server Backup.zip");
  });

  it("drops directory parts, also Windows ones", () => {
    expect(sanitize("../../etc/cron.d/evil.tar.gz")).toBe("evil.tar.gz");
    expect(sanitize("x/../../../../tmp/evil.zip")).toBe("evil.zip");
    expect(sanitize("..\\..\\windows\\evil.zip")).toBe("evil.zip");
    expect(sanitize("/abs/path/backup.tgz")).toBe("backup.tgz");
  });

  it("never returns a name that can leave its directory", () => {
    for (const hostile of ["..", ".", "../", "....//", "a/..", "\0", "", "   "]) {
      const out = sanitize(hostile);
      expect(out).not.toMatch(/[\\/]/);
      expect(out).not.toMatch(/^\.+$/);
      expect(out.length).toBeGreaterThan(0);
    }
  });

  it("falls back for input that is not a string", () => {
    expect(sanitize(undefined)).toBe("upload.tar.gz");
    expect(sanitize({ toString: () => "../x" })).toBe("upload.tar.gz");
  });

  it("replaces characters outside the allowed set and limits the length", () => {
    expect(sanitize("a\nb;c|d.zip")).toBe("a_b_c_d.zip");
    const long = sanitize(`${"a".repeat(400)}.tar.gz`);
    expect(long.length).toBeLessThanOrEqual(150);
    expect(long.endsWith(".tar.gz")).toBe(true);
  });
});

describe.each(implementations)("isInsideDir ($name)", ({ inside }) => {
  const root = path.resolve("/data/run/proj/smp");

  it("accepts the directory itself and paths below it", () => {
    expect(inside(root, root)).toBe(true);
    expect(inside(root, path.join(root, "world", "level.dat"))).toBe(true);
    expect(inside(root, path.join(root, "..foo", "x"))).toBe(true);
  });

  it("rejects parents and unrelated paths", () => {
    expect(inside(root, path.resolve(root, ".."))).toBe(false);
    expect(inside(root, path.resolve(root, "../../other"))).toBe(false);
    expect(inside(root, path.resolve("/etc/passwd"))).toBe(false);
  });

  it("rejects a sibling directory that only shares the name prefix", () => {
    expect(inside(root, path.resolve(root, "../smp-test/plugins/evil.jar"))).toBe(false);
    expect(inside(root, `${root}2`)).toBe(false);
  });
});
