import { describe, it, expect } from "vitest";
import { fitsShape } from "@/host/protocol/json-shape";

// What a JSON text costs to parse, told before it is parsed.

describe("the shape of a JSON text", () => {
  it("is as deep as its lists and objects are in each other", () => {
    const limits = { depth: 3, values: 100 };
    expect(fitsShape('{"a":[{"b":1},{"b":2}]}', limits)).toBe(true);
    expect(fitsShape('{"a":[{"b":[]}]}', limits)).toBe(false);
    expect(fitsShape("[".repeat(5_000_000), limits)).toBe(false);
  });

  it("has as many values as it names, empty lists and objects too", () => {
    expect(fitsShape("[1,2,3]", { depth: 1, values: 4 })).toBe(true);
    expect(fitsShape("[1,2,3,4]", { depth: 1, values: 4 })).toBe(false);
    expect(fitsShape(`[${"[],".repeat(1000)}1]`, { depth: 9, values: 1000 })).toBe(false);
    expect(fitsShape(`[${"{},".repeat(1000)}1]`, { depth: 9, values: 1000 })).toBe(false);
  });

  it("does not take what stands in a text for a list", () => {
    expect(fitsShape(JSON.stringify(['[[[[{{{{,,,,,,,,"\\', "\\\\[,"]), { depth: 1, values: 3 })).toBe(true);
    expect(fitsShape('["\\"[,', { depth: 1, values: 2 })).toBe(true);
  });
});
