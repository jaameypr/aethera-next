import { describe, it, expect } from "vitest";
import { assertResultFits } from "@/lib/workers/backup-runner";

// What a host reports for a job is written down only when it fits the job:
// of the same type, and for a backup made, the archive it was asked for.

const SERVER = "65f000000000000000000001";
const create = { server: { id: SERVER }, filename: "a.tar.gz", backupId: "b1" };

describe("a job's result", () => {
  it("fits a backup made of the archive it was asked for", () => {
    expect(() =>
      assertResultFits("backup:create", create, { type: "backup:create", location: `${SERVER}/a.tar.gz`, size: 1 }),
    ).not.toThrow();
    expect(() => assertResultFits("backup:restore", { server: { id: SERVER } }, { type: "backup:restore" })).not.toThrow();
  });

  it("does not fit a job of another type", () => {
    expect(() =>
      assertResultFits("backup:restore", { server: { id: SERVER }, backupId: "b1" }, {
        type: "backup:create",
        location: `${SERVER}/undefined`,
        size: 2 ** 53 - 1,
      }),
    ).toThrow(/another job/);
    expect(() => assertResultFits("backup:create", create, { type: "backup:restore" })).toThrow(/another job/);
  });

  it("does not fit a job without a file name of its own, \"undefined\" included", () => {
    const result = { type: "backup:create" as const, location: `${SERVER}/undefined`, size: 1 };
    expect(() => assertResultFits("backup:create", { server: { id: SERVER } }, result)).toThrow(/another archive/);
    expect(() => assertResultFits("backup:create", { server: { id: SERVER }, filename: 7 }, result)).toThrow(/another archive/);
    expect(() => assertResultFits("backup:create", { filename: "undefined" }, result)).toThrow(/another archive/);
  });
});
