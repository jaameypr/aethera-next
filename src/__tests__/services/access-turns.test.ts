import { describe, it, expect } from "vitest";
import { changingAccounts, changingMembers } from "@/lib/services/access-turns";

// Changes of accounts, and those of one project's members, take turns. A turn
// taken within one that waits for it would wait for itself for ever, and
// silently stop every change after it: it is refused at once.

const gate = () => {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => (open = resolve));
  return { open, closed };
};

describe("the turns of access changes", () => {
  it("run one after the other, in the order they came, also after one that failed", async () => {
    const seen: string[] = [];
    const { open, closed } = gate();
    const first = changingMembers("a", async () => {
      await closed;
      seen.push("first");
      throw new Error("failed");
    });
    const second = changingMembers("a", async () => void seen.push("second"));
    // Another project's do not wait for them.
    await changingMembers("b", async () => void seen.push("other"));
    open();
    await expect(first).rejects.toThrow("failed");
    await second;
    expect(seen).toEqual(["other", "first", "second"]);
    expect(globalThis.aetheraAccessTurns?.size).toBe(0);
  });

  it.each([
    ["an account's within an account's", () => changingAccounts(() => changingAccounts(async () => 1))],
    ["a project's within the same project's", () => changingMembers("a", () => changingMembers("a", async () => 1))],
    ["a project's within another's", () => changingMembers("a", () => changingMembers("b", async () => 1))],
    ["an account's within a project's", () => changingMembers("a", () => changingAccounts(async () => 1))],
    [
      "a project's within the same project's within an account's",
      () => changingAccounts(() => changingMembers("a", () => changingMembers("a", async () => 1))),
    ],
  ])("refuse %s instead of waiting for ever", async (_what, nested) => {
    await expect(nested()).rejects.toThrow(/turn/);
    // And leave nothing behind that the next one would wait for.
    expect(await changingAccounts(() => changingMembers("a", async () => "next"))).toBe("next");
  });

  it("let a project's be taken within an account's: the one order there is", async () => {
    expect(await changingAccounts(() => changingMembers("a", async () => 1))).toBe(1);
  });

  it("do not count for work that runs on after its turn", async () => {
    const { open, closed } = gate();
    let later!: Promise<number>;
    await changingAccounts(async () => {
      later = closed.then(() => changingAccounts(async () => 1));
    });
    open();
    expect(await later).toBe(1);
  });
});
