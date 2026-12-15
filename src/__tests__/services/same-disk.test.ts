import { describe, it, expect } from "vitest";
import { onSameDisk } from "@/lib/utils/same-disk";

// Whether a host's data and backup folder are on one disk, as far as its
// figures tell: what goes to both must then fit into the one free space.

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

describe("the disks of a host's data and backups", () => {
  it("are one when their figures are the same", () => {
    expect(onSameDisk({ total: 100 * GiB, free: 10 * GiB }, { total: 100 * GiB, free: 10 * GiB })).toBe(true);
  });

  it("are one when something was written between the two looks at it", () => {
    expect(onSameDisk({ total: 100 * GiB, free: 10 * GiB }, { total: 100 * GiB, free: 10 * GiB - 30 * MiB })).toBe(true);
    expect(onSameDisk({ total: 100 * GiB, free: 10 * GiB - 30 * MiB }, { total: 100 * GiB, free: 10 * GiB })).toBe(true);
  });

  it("are two when their sizes differ, or what is free on them is far apart", () => {
    expect(onSameDisk({ total: 100 * GiB, free: 10 * GiB }, { total: 200 * GiB, free: 10 * GiB })).toBe(false);
    expect(onSameDisk({ total: 100 * GiB, free: 10 * GiB }, { total: 100 * GiB, free: 40 * GiB })).toBe(false);
  });

  it("are taken as one when the backup folder's could not be measured", () => {
    expect(onSameDisk({ total: 100 * GiB, free: 10 * GiB }, null)).toBe(true);
  });
});
