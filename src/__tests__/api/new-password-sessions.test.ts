import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { SignJWT } from "jose";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { landing } from "../helpers/landing";
import { ends, goesOn } from "../helpers/streams";

// A new password is what one sets when someone else may know the old one. So
// it ends what was opened with that: an admin's reset every session of the
// account, a change of one's own every one but the one that changed it. Not
// when a token runs out: the next request with it is refused.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("@/lib/services/smtp-module.service", () => ({
  sendPasswordResetMail: vi.fn(async () => ({ sent: false })),
}));

/** Runs once a login's password was compared, and while a new password is hashed. */
const held = vi.hoisted(() => ({
  compared: null as null | (() => Promise<unknown>),
  hashing: null as null | { of: string; run: () => Promise<unknown> },
}));
vi.mock("@/lib/auth/password", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth/password")>();
  return {
    ...real,
    comparePassword: async (password: string, hash: string) => {
      const same = await real.comparePassword(password, hash);
      const run = held.compared;
      held.compared = null;
      await run?.();
      return same;
    },
    hashPassword: async (password: string) => {
      const hash = await real.hashPassword(password);
      if (held.hashing?.of === password) await held.hashing.run();
      return hash;
    },
  };
});

interface Cookie {
  value: string;
  maxAge?: number;
}

/** A browser: the cookies it has, as a server action and a request find them. */
class Browser {
  readonly cookies = new Map<string, Cookie>();
  get(name: string) {
    return this.cookies.get(name);
  }
  set(name: string, value: string, options: { maxAge?: number } = {}) {
    this.cookies.set(name, { value, maxAge: options.maxAge });
  }
  /** Takes the cookies an answer sets. */
  took(response: Response): Response {
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      const maxAge = /max-age=(\d+)/i.exec(line)?.[1];
      this.set(name, value, { maxAge: maxAge === undefined ? undefined : Number(maxAge) });
    }
    return response;
  }
  /** Another holder of the cookies it has now. */
  copy(): Browser {
    const other = new Browser();
    for (const [name, cookie] of this.cookies) other.cookies.set(name, cookie);
    return other;
  }
  request(path = "/api/x", body?: unknown): NextRequest {
    const cookie = [...this.cookies].map(([name, { value }]) => `${name}=${value}`).join("; ");
    return new NextRequest(`http://localhost${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
}

const current = vi.hoisted(() => ({ browser: null as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => current.browser }));

const OLD = "the-old-password";
const NEW = "the-new-password";
const PERMISSION = "files.manage";

let mongo: MongoMemoryServer;
let guards: typeof import("@/lib/auth/guards");
let service: typeof import("@/lib/services/user.service");
let sse: typeof import("@/lib/api/sse");
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let RefreshTokenModel: typeof import("@/lib/db/models/refresh-token").RefreshTokenModel;
let profile: typeof import("@/app/(app)/actions/profile");
let admin: typeof import("@/app/(app)/actions/admin");
let routes: Record<"login" | "refresh" | "change" | "reset", (req: NextRequest, context?: unknown) => Promise<Response>>;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  process.env.JWT_REFRESH_TTL = "7d";
  await (await import("@/lib/db/connection")).connectDB();
  guards = await import("@/lib/auth/guards");
  service = await import("@/lib/services/user.service");
  sse = await import("@/lib/api/sse");
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  RefreshTokenModel = (await import("@/lib/db/models/refresh-token")).RefreshTokenModel;
  profile = await import("@/app/(app)/actions/profile");
  admin = await import("@/app/(app)/actions/admin");
  routes = {
    login: (await import("@/app/api/auth/login/route")).POST as never,
    refresh: (await import("@/app/api/auth/refresh/route")).POST as never,
    change: (await import("@/app/api/users/[userId]/change-password/route")).POST as never,
    reset: (await import("@/app/api/users/[userId]/reset-password/route")).POST as never,
  };
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

let ID: string;
let ADMIN: string;

beforeEach(async () => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  held.compared = null;
  held.hashing = null;
  await UserModel.deleteMany({});
  await RefreshTokenModel.deleteMany({});
  const create = async (username: string, permission: string) =>
    String(
      (await service.createUser({ username, password: OLD, permissions: [{ name: permission, allow: true }] })).user._id,
    );
  ID = await create("alice", PERMISSION);
  ADMIN = await create("root", "*");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function login(usernameOrEmail = "alice", { password = OLD, remember = false } = {}): Promise<Browser> {
  const browser = new Browser();
  const response = await routes.login(browser.request("/api/auth/login", { usernameOrEmail, password, remember }));
  expect(response.status).toBe(200);
  browser.took(response);
  return browser;
}

const context = (params: Record<string, string> = {}) => ({ params: Promise.resolve(params) });
const refresh = async (browser: Browser) => browser.took(await routes.refresh(browser.request("/api/auth/refresh", {}))).status;

/** What every guard says to the browser's access token. */
async function access(browser: Browser) {
  current.browser = browser;
  const settled = (guard: Promise<unknown>) => guard.then(() => "in", (err: Error) => err.message);
  return {
    auth: (await guards.withAuth(async () => Response.json({}))(browser.request(), context())).status,
    permission: (await guards.withPermission(PERMISSION, async () => Response.json({}))(browser.request(), context())).status,
    page: await settled(guards.requireSession()),
    permitted: await settled(guards.requirePermission(PERMISSION)),
    confirmed: !!(await guards.getConfirmedSession()),
  };
}
const IN = { auth: 200, permission: 200, page: "in", permitted: "in", confirmed: true };
const OUT = { auth: 401, permission: 401, page: "redirect /login", permitted: "redirect /login", confirmed: false };

const usable = (userId: string) => RefreshTokenModel.countDocuments({ userId, revoked: false });

/** Both its tokens are refused, whichever is tried. */
async function expectOut(browser: Browser) {
  expect(await access(browser)).toEqual(OUT);
  expect(await refresh(browser.copy())).toBe(401);
}
/** It is in, and stays so when its access token runs out. */
async function expectIn(browser: Browser) {
  expect(await access(browser)).toEqual(IN);
  expect(await refresh(browser)).toBe(200);
  expect(await access(browser)).toEqual(IN);
}

const change = (browser: Browser, currentPassword = OLD) => {
  current.browser = browser;
  return profile.changePasswordAction({ currentPassword, newPassword: NEW });
};

describe("an admin's reset of a password", () => {
  it("ends every session of the account, and none of another's", async () => {
    const [here, there, root] = [await login(), await login("alice", { remember: true }), await login("root")];
    expect(await access(here)).toEqual(IN);

    const { tempPassword } = await service.resetPassword(ID);
    expect(await usable(ID)).toBe(0);
    await expectOut(here);
    await expectOut(there);
    await expectIn(root);

    await expectIn(await login("alice", { password: tempPassword }));
  });

  it("ends them each time, not only the first", async () => {
    const first = await service.resetPassword(ID);
    const between = await login("alice", { password: first.tempPassword });
    await expectIn(between);
    await service.resetPassword(ID);
    await expectOut(between);
  });

  it("ends a session that went on after a change of the password", async () => {
    const browser = await login();
    await change(browser);
    await service.resetPassword(ID);
    await expectOut(browser);
  });

  it("is not undone by a token that was exchanged a moment before", async () => {
    // Within the grace of an exchanged token the session's current one is given again.
    const browser = await login();
    const before = browser.copy();
    expect(await refresh(browser)).toBe(200);
    expect(await refresh(before.copy())).toBe(200);

    await service.resetPassword(ID);
    expect(await refresh(before)).toBe(401);
    expect(await refresh(browser)).toBe(401);
    expect(await usable(ID)).toBe(0);
  });

  it.each([
    ["before it reads the account", () => UserModel, "findById"],
    ["before it stores the next token", () => RefreshTokenModel, "updateOne"],
    ["after it stored the next token", () => RefreshTokenModel, "exists"],
  ] as const)("is not undone by a refresh that is under way: %s", async (_when, model, method) => {
    const browser = await login();
    const of = model() as unknown as Record<string, (...args: unknown[]) => unknown>;
    const real = of[method].bind(of);
    const spy = vi.spyOn(of, method).mockImplementationOnce(async (...args: unknown[]) => {
      await service.resetPassword(ID);
      return real(...args);
    });

    await refresh(browser);
    expect(spy).toHaveBeenCalled();
    await expectOut(browser);
    expect(await usable(ID)).toBe(0);
  });

  it("is not undone by a login that had already compared the old password", async () => {
    held.compared = () => service.resetPassword(ID);
    await expectOut(await login());
  });
});

describe("a change of one's own password", () => {
  it("ends every session but the one that changed it, which goes on without a login", async () => {
    const [here, there] = [await login(), await login("alice", { remember: true })];
    const copied = here.copy(); // whoever has this browser's old cookies is out too

    expect(await change(here)).toEqual({ success: true });
    expect(await usable(ID)).toBe(1);
    await expectOut(there);
    await expectOut(copied);
    await expectIn(here);
  });

  it("does so through the API, which gives the new tokens as cookies only", async () => {
    const [here, there] = [await login(), await login()];
    const response = here.took(
      await routes.change(
        here.request(`/api/users/${ID}/change-password`, { currentPassword: OLD, newPassword: NEW }),
        context({ userId: ID }),
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    await expectOut(there);
    await expectIn(here);
  });

  it.each([true, false])("keeps the login remembered or not (%s)", async (remember) => {
    const browser = await login("alice", { remember });
    await change(browser);
    expect(browser.get("refresh_token")?.maxAge !== undefined).toBe(remember);
    expect(await refresh(browser)).toBe(200);
    expect(browser.get("refresh_token")?.maxAge !== undefined).toBe(remember);
  });

  it("does not take a login's word for another account's", async () => {
    // The refresh cookie of someone else says nothing of this session.
    const [browser, other] = [await login(), await login("root", { remember: true })];
    browser.cookies.set("refresh_token", other.get("refresh_token")!);
    await change(browser);
    expect(browser.get("refresh_token")?.maxAge).toBeUndefined();
    await expectIn(other);
  });

  it("ends nothing when it is refused, and gives no tokens", async () => {
    const [here, there] = [await login(), await login()];
    const before = new Map(here.cookies);
    expect(await change(here, "a-wrong-password").catch(() => "refused")).not.toEqual({ success: true });
    expect(here.cookies).toEqual(before);

    await expectIn(here);
    await expectIn(there);
  });

  it("gives none either when an admin set another one meanwhile", async () => {
    const browser = await login();
    const { hold, landed } = landing("accounts", () => service.resetPassword(ID));
    held.hashing = { of: NEW, run: hold };
    expect(await change(browser)).toEqual({ refusal: "CHANGED_MEANWHILE" });
    await landed();
    await expectOut(browser);
  });
});

describe("an admin's reset of their own password", () => {
  // Else the page with the only copy of the new password would be gone with the session.
  it("leaves them the session they did it in, and ends their others", async () => {
    const [here, there] = [await login("root"), await login("root")];
    current.browser = here;
    const result = await admin.resetUserPasswordAction(ADMIN.toUpperCase());
    expect(result).toEqual({ tempPassword: expect.any(String), emailSent: false });
    await expectOut(there);
    await expectIn(here);
  });

  it("does so through the API too", async () => {
    const [here, there] = [await login("root"), await login("root")];
    const response = here.took(
      await routes.reset(here.request(`/api/users/${ADMIN}/reset-password`, {}), context({ userId: ADMIN })),
    );
    expect(await response.json()).toEqual({ tempPassword: expect.any(String), emailSent: false });
    await expectOut(there);
    await expectIn(here);
  });

  it("gives them no tokens for a reset of someone else's", async () => {
    const [root, alice] = [await login("root"), await login()];
    const before = new Map(root.cookies);
    current.browser = root;
    await admin.resetUserPasswordAction(ID);
    const response = await routes.reset(root.request(`/api/users/${ID}/reset-password`, {}), context({ userId: ID }));
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(root.cookies).toEqual(before);
    await expectOut(alice);
    await expectIn(root);
  });
});

describe("a session from before tokens carried the account's number", () => {
  /** What the version before gave: nothing in either token, nor on the account, names a number. */
  async function from(): Promise<Browser> {
    const sign = (claims: Record<string, unknown>) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256" })
        .setSubject(ID)
        .setIssuer("aethera-test")
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(new TextEncoder().encode(process.env.JWT_SECRET));
    await RefreshTokenModel.collection.insertOne({
      userId: new mongoose.Types.ObjectId(ID),
      jti: "before",
      familyId: "before",
      expiresAt: new Date(Date.now() + 600_000),
      revoked: false,
      persistent: true,
    } as never);
    const browser = new Browser();
    browser.set("access_token", await sign({ roles: [], type: "access" }));
    browser.set("refresh_token", await sign({ jti: "before", type: "refresh" }));
    return browser;
  }

  it("goes on after the update", async () => {
    await expectIn(await from());
  });

  it("ends with the next new password", async () => {
    const browser = await from();
    await service.resetPassword(ID);
    await expectOut(browser);
  });
});

describe("a stream that is open when the account gets a new password", () => {
  const abort = new AbortController();
  const open = (browser: Browser, before?: () => Promise<unknown>) =>
    guards.withAuth(async () => {
      await before?.();
      return sse.sseResponse(abort.signal, () => {});
    })(browser.request(), context());
  afterAll(() => abort.abort());

  it("ends within a minute, another session's of the same account goes on", async () => {
    const [here, there] = [await login(), await login()];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const others = await open(there);
    expect(await goesOn(others)).toBe(true);

    await change(here);
    const mine = await open(here);
    vi.advanceTimersByTime(60_000);
    expect(await ends(others)).toBe(true);
    expect(await goesOn(mine)).toBe(true);
  });

  it("ends when it was set while the stream was being opened", async () => {
    expect(await ends(await open(await login(), () => service.resetPassword(ID)))).toBe(true);
  });
});
