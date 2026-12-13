import { describe, it, expect } from "vitest";
import { sizeText } from "@/host/rules/sizes";

// A refusal names a limit as a size to read, never as a raw count of bytes,
// and the page that says it in the user's language names it the same way.

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

describe("sizeText", () => {
  it("says a size in the largest binary unit it fills, to one decimal place", () => {
    expect(sizeText(20 * GiB)).toBe("20 GiB");
    expect(sizeText(20 * GiB + 1)).toBe("20 GiB");
    expect(sizeText(1536)).toBe("1.5 KiB");
    expect(sizeText(200_000)).toBe("195.3 KiB");
    expect(sizeText(3 * MiB)).toBe("3 MiB");
    expect(sizeText(5 * 1024 * GiB)).toBe("5 TiB");
  });

  it("goes up a unit where the rounding reaches it", () => {
    expect(sizeText(MiB - 1)).toBe("1 MiB");
    expect(sizeText(GiB - 1)).toBe("1 GiB");
  });

  it("says less than a KiB in bytes", () => {
    expect(sizeText(0)).toBe("0 bytes");
    expect(sizeText(1)).toBe("1 byte");
    expect(sizeText(1000)).toBe("1000 bytes");
  });
});
