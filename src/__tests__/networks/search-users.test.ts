import { describe, it, expect, beforeAll, vi } from "vitest";
import { makeUser, setUpNetworkDb } from "./fixture";

// The user search the member dialogs use reads its query as text, not as a
// pattern, and finds neither the caller nor a disabled account.

const { session } = vi.hoisted(() => ({ session: { userId: "", roles: [] as string[] } }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/guards")>()),
  requireSession: vi.fn(async () => session),
}));

setUpNetworkDb();

let search: (q: unknown) => Promise<{ _id: string; username: string }[]>;
const names = (users: { username: string }[]) => users.map((u) => u.username);

beforeAll(async () => {
  const { searchUsersAction } = await import("@/app/(app)/actions/projects");
  search = (q) => searchUsersAction({ q } as never);
});

async function setUp() {
  const { UserModel } = await import("@/lib/db/models/user");
  session.userId = await makeUser("caller");
  const a = await makeUser("axb");
  await makeUser("a.b");
  await makeUser("paren(");
  const off = await makeUser("axb-off");
  await UserModel.updateOne({ _id: off }, { enabled: false });
  return { a };
}

describe("searchUsersAction", () => {
  it("finds accounts by part of the name, any case, and not a disabled one or the caller", async () => {
    await setUp();
    expect(names(await search("AXB"))).toHaveLength(1);
    expect(names(await search("AXB"))[0]).toMatch(/^axb\d+$/);
    expect(await search("caller")).toEqual([]);
  });

  it("escapes the text before it goes into $regex: a dot is a dot, a bracket does not break it", async () => {
    await setUp();
    // As a pattern, "a.b" would also find "axb…".
    expect(names(await search("a.b"))).toEqual([expect.stringMatching(/^a\.b\d+$/)]);
    // As a pattern these throw or match everything.
    expect(await search("(")).toHaveLength(1);
    expect(await search(".*")).toEqual([]);
    expect(await search("[")).toEqual([]);
    expect(await search("(a+)+$")).toEqual([]);
  });

  it("answers nothing for a query that is no text, is blank, or is far too long", async () => {
    await setUp();
    expect(await search(undefined)).toEqual([]);
    expect(await search({ $ne: "" })).toEqual([]);
    expect(await search("   ")).toEqual([]);
    expect(await search("a".repeat(5000))).toEqual([]);
  });
});
