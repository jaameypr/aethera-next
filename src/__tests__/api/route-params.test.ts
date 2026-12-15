import { describe, it, expect, vi, beforeAll } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { NextRequest } from "next/server";
import { canonicalParams, OBJECT_ID_PARAMS, requestedId } from "@/lib/api/object-id";

// The database reads an id in upper-case hex as the same one as its lower-case
// text, so an id param is given its one text before anything goes by it: in
// withAuth and withPermission, or by canonicalParams in a route (or a page)
// that reads its params itself. The scan below fails for a route that does
// neither, and for a param nobody said whether it is an ObjectId.

// Whose request it is does not matter here, and there is no database to ask (see closed-account.test).
vi.mock("@/lib/auth/account", () => ({ accountIsOpen: async () => true }));

const ID = "65fabc0000000000000000a1";
const UPPER = ID.toUpperCase();

describe("the ids of a request", () => {
  it("get their one text in the params that name an ObjectId, and only there", () => {
    const given = {
      id: UPPER,
      nodeId: UPPER,
      key: UPPER,
      name: UPPER,
      filename: UPPER,
      moduleId: UPPER,
      uploadId: UPPER,
      path: [UPPER, "World"],
    };
    expect(canonicalParams(given)).toEqual({ ...given, id: ID, nodeId: ID });
  });

  it("are left as they came when they are none, for the route to refuse", () => {
    for (const id of ["local", "NOT-AN-ID", `${UPPER}0`, "ABCDEFABCDEF", ""]) {
      expect(canonicalParams({ id })).toEqual({ id });
      expect(requestedId(id)).toBe(id);
    }
    expect(canonicalParams({ id: [UPPER] })).toEqual({ id: [UPPER] });
    expect(requestedId(null)).toBeNull();
    expect(requestedId(undefined)).toBeUndefined();
    expect(requestedId(7)).toBe(7);
    expect(requestedId(UPPER)).toBe(ID);
  });
});

describe("withAuth", () => {
  let token: string;
  beforeAll(async () => {
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.JWT_ISSUER = "aethera-test";
    process.env.JWT_ACCESS_TTL = "15m";
    ({ token } = await (await import("@/lib/auth/jwt")).signAccessToken(ID, []));
  });

  it("hands its handler the ids in their one text, and every other param as it came", async () => {
    const { withAuth } = await import("@/lib/auth/guards");
    const route = withAuth<{ id: string; path: string[] }>(async (_req, { params }) => Response.json(params));
    const req = new NextRequest("http://localhost/api/x", { headers: { cookie: `access_token=${token}` } });
    const res = await route(req, { params: Promise.resolve({ id: UPPER, path: ["World", UPPER] }) });
    expect(await res.json()).toEqual({ id: ID, path: ["World", UPPER] });
  });
});

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

/** The params that are no ObjectId, and what they are. A new param goes here or into OBJECT_ID_PARAMS. */
const OTHER_PARAMS: Record<string, string> = {
  key: "a project's key",
  path: "a file's path, every case of it",
  filename: "a file's name",
  name: "a player's, a CloudNet service's or a template's name",
  storage: "the name of a CloudNet template storage",
  prefix: "the first half of a template's name",
  playerId: "a player's UUID; the players service gives it its lower-case text",
  moduleId: "a module's name in the registry",
  modId: "a mod's id at Modrinth or CurseForge",
  guildId: "a Discord server's id, digits only",
  uploadId: "a UUID the browser made; the upload services take it in lower case only",
  transfer: "a transfer's random id (base64url), told by its case",
  index: "the number of a piece",
};

/** The routes with an id param that are not wrapped, and why. Each reads its params through canonicalParams. */
const NOT_WRAPPED: Record<string, string> = {
  "discord/internal/servers/[id]/logs": "the Discord module calls it, with its API key and no session",
};

const SRC = join(process.cwd(), "src");

function filesUnder(dir: string, names: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path, names);
    return names.test(name) ? [path] : [];
  });
}

/** The params in a route's folder: [id], [...path], [[...path]]. */
const paramsOf = (route: string) => [...route.matchAll(/\[\[?(?:\.\.\.)?([^\]]+)\]/g)].map((m) => m[1]);
const namesAnId = (route: string) => paramsOf(route).some((p) => (OBJECT_ID_PARAMS as readonly string[]).includes(p));

/**
 * Whether the function `name` in this source returns nothing but what withAuth
 * or withPermission made: at once, or kept in a const first. A return is told
 * by its indentation (the function's own are two spaces in).
 */
function returnsWrapped(source: string, name: string): boolean {
  if (!/import \{[^}]*\bwith(?:Auth|Permission)\b[^}]*\} from "@\/lib\/auth\/guards"/.test(source)) return false;
  const start = new RegExp(`^export function ${name}\\b`);
  const body = source.split(/^(?=export\b)/m).find((part) => start.test(part)) ?? "";
  const made = [...body.matchAll(/^ {2}const (\w+) = with(?:Auth|Permission)[<(]/gm)].map((m) => m[1]);
  const returned = [...body.matchAll(/^ {2}return\b(.*)/gm)].map((m) => m[1].trim());
  return returned.length > 0 && returned.every((r) => /^with(Auth|Permission)[<(]/.test(r) || made.includes(r.replace(/;$/, "")));
}

/** Whether `name`, imported from `module`, is withAuth or withPermission, or a wrapper made of one of them. */
function canonicalises(name: string, module: string | undefined): boolean {
  if (module === "@/lib/auth/guards") return name === "withAuth" || name === "withPermission";
  const file = module?.startsWith("@/") ? `${join(SRC, module.slice(2))}.ts` : null;
  return file !== null && existsSync(file) && returnsWrapped(readFileSync(file, "utf-8"), name);
}

/** Whether a file reads its params anywhere but through canonicalParams. */
function readsRawParams(text: string): boolean {
  const rest = text.replace(/canonicalParams\(\s*await\s+[\w.]+\s*\)/g, "");
  return /\bawait\s+params\b|\.params\b|\buse\(\s*params\b/.test(rest);
}

/** What is wrong with a route file that has an id param; `notWrapped`: it is on the list. */
function problemsOf(text: string, notWrapped = false): string[] {
  const problems: string[] = [];
  for (const part of text.split(/^(?=export\b)/m).filter((p) => p.startsWith("export"))) {
    if (/^export (?:const (?:dynamic|runtime|revalidate|maxDuration)\b|type\b|interface\b)/.test(part)) continue;
    const wrapper = /^export const (?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) = (\w+)(?:<[^(]*>)?\(/.exec(part)?.[1];
    const imported = new RegExp(`import \\{[^}]*\\b${wrapper}\\b[^}]*\\} from "([^"]+)"`).exec(text)?.[1];
    if (wrapper && canonicalises(wrapper, imported)) continue;
    if (!notWrapped) problems.push(`not wrapped: ${part.split("\n")[0].trim()}`);
  }
  if (readsRawParams(text)) problems.push("reads its params itself, not through canonicalParams");
  return problems;
}

describe("every route and page with an id in its path", () => {
  const routes = filesUnder(join(SRC, "app", "api"), /^route\.tsx?$/).map((file) => ({
    route: relative(join(SRC, "app", "api"), file).split(sep).slice(0, -1).join("/"),
    text: readFileSync(file, "utf-8"),
  }));
  const pages = filesUnder(join(SRC, "app"), /^(page|layout|template|default)\.tsx$/).map((file) => ({
    page: relative(join(SRC, "app"), file).split(sep).join("/"),
    text: readFileSync(file, "utf-8"),
  }));

  it("has params the panel knows as an ObjectId, or as something else", () => {
    const known = new Set<string>([...OBJECT_ID_PARAMS, ...Object.keys(OTHER_PARAMS)]);
    const unknown = [...routes.map((r) => r.route), ...pages.map((p) => p.page)].flatMap((where) =>
      paramsOf(where)
        .filter((param) => !known.has(param))
        .map((param) => `${where}: ${param}`),
    );
    expect(unknown).toEqual([]);
    expect(OBJECT_ID_PARAMS.filter((param) => param in OTHER_PARAMS)).toEqual([]);
  });

  it("gets its ids in their one text: wrapped, or on the list and through canonicalParams", () => {
    const withId = routes.filter((r) => namesAnId(r.route));
    expect(withId.length).toBeGreaterThan(60);
    const problems = withId.flatMap((r) => problemsOf(r.text, r.route in NOT_WRAPPED).map((p) => `${r.route}: ${p}`));
    expect(problems).toEqual([]);
  });

  it("gets its ids in their one text in a page, too", () => {
    const withId = pages.filter((p) => namesAnId(p.page));
    expect(withId.length).toBeGreaterThan(0);
    expect(withId.filter((p) => readsRawParams(p.text)).map((p) => p.page)).toEqual([]);
  });

  it("keeps the list to the routes that need it", () => {
    for (const route of Object.keys(NOT_WRAPPED)) {
      const found = routes.find((r) => r.route === route);
      expect(found, route).toBeDefined();
      expect(problemsOf(found!.text), route).not.toEqual([]);
    }
  });

  it("takes a wrapper for one only if all it returns is withAuth's or withPermission's", () => {
    const guards = 'import { withAuth, type Session } from "@/lib/auth/guards";\n';
    const fn = (...lines: string[]) => `export function withOwn(handler: Handler) {\n${lines.join("\n")}\n}\n`;
    expect(returnsWrapped(guards + fn("  return withAuth<P>(async (req, ctx) => {", "    return handler(req, ctx);", "  });"), "withOwn")).toBe(true);
    expect(returnsWrapped(guards + fn("  const route = withAuth<P>(", "    handler,", "  );", "  return route;"), "withOwn")).toBe(true);
    expect(returnsWrapped(guards + fn("  const route = withAuth<P>(handler);", "  return handler;"), "withOwn")).toBe(false);
    expect(returnsWrapped(guards + fn("  return async (req, ctx) => handler(req, ctx);"), "withOwn")).toBe(false);
    expect(returnsWrapped(guards + fn("  return withAuth(handler);"), "withOther")).toBe(false);
    expect(returnsWrapped('import { withAuth } from "./own";\n' + fn("  return withAuth(handler);"), "withOwn")).toBe(false);
  });

  it("would name a new route that is not wrapped, or that reads its params itself", () => {
    const guards = 'import { withAuth } from "@/lib/auth/guards";\n';
    expect(problemsOf(`${guards}export const GET = withAuth<{ id: string }>(async (_req, { params }) => ok(params.id));`)).toEqual([]);
    expect(
      problemsOf("export async function GET(req: Request, ctx: Ctx) {\n  const { id } = await ctx.params;\n}"),
    ).toEqual(["not wrapped: export async function GET(req: Request, ctx: Ctx) {", "reads its params itself, not through canonicalParams"]);
    expect(problemsOf("export const GET = async (req: Request, { params }: Ctx) => ok((await params).id);")).toHaveLength(2);
    // A wrapper of another name, or one of the same name from elsewhere, is none of the panel's.
    expect(problemsOf('import { withAuth } from "@/lib/own";\nexport const GET = withAuth(async () => ok());')).toHaveLength(1);
    expect(problemsOf('import { runnerRoute } from "@/lib/nodes/gateway";\nexport const GET = runnerRoute(async () => ok());')).toHaveLength(1);
    // On the list, but reading the params as they came.
    expect(problemsOf("export async function GET(req: Request, ctx: Ctx) {\n  const p = await ctx.params;\n}", true)).toHaveLength(1);
    expect(problemsOf("export async function GET(req: Request, ctx: Ctx) {\n  const p = canonicalParams(await ctx.params);\n}", true)).toEqual([]);
  });
});
