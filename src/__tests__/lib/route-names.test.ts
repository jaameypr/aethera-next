import { describe, it, expect } from "vitest";
import { defaultRouteName } from "@/lib/routing/names";

describe("defaultRouteName", () => {
  it("drops hyphens at the ends and keeps those inside", () => {
    expect(defaultRouteName("-my-server-")).toBe("my-server");
  });
  it("lower-cases and drops every other character", () => {
    expect(defaultRouteName("My_Server.2")).toBe("myserver2");
  });
  it("gives \"server\" when nothing is left", () => {
    expect(defaultRouteName("---")).toBe("server");
    expect(defaultRouteName("")).toBe("server");
  });
  it("cuts to 63 characters", () => {
    expect(defaultRouteName("a".repeat(70))).toHaveLength(63);
  });
  it("does not end in a hyphen after the cut", () => {
    expect(defaultRouteName("a".repeat(62) + "-b")).toBe("a".repeat(62));
  });
});
