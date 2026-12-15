import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { networkFixture, setUpNetworkDb } from "./fixture";

// Every network page asks requireNetworkPage first: who has no access gets
// the page that is not there (as if the network did not exist), who has
// access but not the page's permission is sent to /unauthorized.

const { NotFound, Redirect, session } = vi.hoisted(() => {
  class NotFound extends Error {}
  class Redirect extends Error {
    constructor(public to: string) {
      super(`redirect ${to}`);
    }
  }
  return { NotFound, Redirect, session: { userId: "", roles: [] as string[] } };
});

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new NotFound("not found");
  },
  redirect: (to: string) => {
    throw new Redirect(to);
  },
}));

vi.mock("@/lib/auth/guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/guards")>()),
  requireSession: vi.fn(async () => session),
}));

setUpNetworkDb();

let guard: typeof import("@/lib/networks/page-guard");
beforeAll(async () => {
  guard = await import("@/lib/networks/page-guard");
});

beforeEach(() => {
  session.userId = "";
});

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    if (err instanceof NotFound) return "notFound";
    if (err instanceof Redirect) return `redirect ${err.to}`;
    throw err;
  }
}

describe("a network page", () => {
  it("is not there for an outsider, nor for a superadmin who is no member", async () => {
    const f = await networkFixture();
    session.userId = f.users.outsider;
    expect(await outcome(guard.requireNetworkPage(f.key, "network.view"))).toBe("notFound");
    session.userId = f.users.superadmin;
    expect(await outcome(guard.requireNetworkPage(f.key, "network.view"))).toBe("notFound");
  });

  it("is not there for a key of no network", async () => {
    const f = await networkFixture();
    session.userId = f.users.owner;
    expect(await outcome(guard.requireNetworkPage("other", "network.view"))).toBe("notFound");
    expect(await outcome(guard.requireNetworkPage("../x", "network.view"))).toBe("notFound");
  });

  it("sends a manager away from the node console", async () => {
    const f = await networkFixture();
    session.userId = f.users.manager;
    expect(await outcome(guard.requireNetworkPage(f.key, "network.node-console"))).toBe("redirect /unauthorized");
    expect(await outcome(guard.requireNetworkPage(f.key, "network.view"))).toBe("ok");
  });

  it("opens for an admin, with the admin's access", async () => {
    const f = await networkFixture();
    session.userId = f.users.admin;
    const page = await guard.requireNetworkPage(f.key, "network.node-console");
    expect(page.access.role).toBe("admin");
    expect(page.session.userId).toBe(f.users.admin);
  });

  it("sends a session whose user was disabled to the login page", async () => {
    const f = await networkFixture();
    const { UserModel } = await import("@/lib/db/models/user");
    await UserModel.updateOne({ _id: f.users.admin }, { $set: { enabled: false } });
    session.userId = f.users.admin;
    expect(await outcome(guard.requireNetworkPage(f.key, "network.view"))).toBe("redirect /login");
  });

  it("sends a session whose user is gone to the login page", async () => {
    const f = await networkFixture();
    const { UserModel } = await import("@/lib/db/models/user");
    await UserModel.deleteOne({ _id: f.users.owner });
    session.userId = f.users.owner;
    expect(await outcome(guard.requireNetworkPage(f.key, "network.view"))).toBe("redirect /login");
  });
});
